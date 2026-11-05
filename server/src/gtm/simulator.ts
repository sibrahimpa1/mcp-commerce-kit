import { PLANS, PARTNER_DEFAULTS, exGst } from "../billing/plans.js";

/**
 * Pricing & packaging simulator.
 *
 * A 12-month cohort model: each month brings new installs; each cohort moves
 * through activation → trial → paid; paid accounts churn monthly. The levers
 * change those rates through simple, explicit response curves. Baseline rates
 * are calibrated from the observed funnel, so "no change" reproduces today.
 *
 * Elasticities are assumptions, shown in the UI and documented in the README,
 * not facts. Their job is to make trade-offs visible (e.g. a larger free quota
 * lifts activation but removes paywall pressure), then a launch test measures
 * the real values.
 */
export interface Levers {
  proPrice: number; // A$/month incl. GST
  businessPrice: number;
  freeQuota: number; // calls/month
  trialDays: number; // 0 = no trial
  overageCents: number; // per call above included, Pro
  partnerShare: number; // 0..1 of installs through agencies
  monthlyInstalls: number;
  installGrowth: number; // month-on-month, e.g. 0.08
}

export interface Baseline {
  activation: number; // installed → activated
  trialStart: number; // activated → trial
  trialToPaid: number;
  directPaid: number; // activated → paid without a trial
  businessMix: number; // share of new paid on Business
  churn: number; // monthly
  proOverageCentsPerAcct: number; // average monthly overage revenue (ex GST) per Pro account
  partnerActivationLift: number;
  partnerConversionLift: number;
  resellerShare: number; // of partner installs
  startingPaying: number; // paying accounts today (the projection starts from this base)
  startingPartnerPaying: number;
}

export const DEFAULT_LEVERS: Levers = {
  proPrice: PLANS.pro.monthlyCents / 100,
  businessPrice: PLANS.business.monthlyCents / 100,
  freeQuota: PLANS.free.includedCalls,
  trialDays: 14,
  overageCents: PLANS.pro.overageCentsPerCall,
  partnerShare: 0.15,
  monthlyInstalls: 900,
  installGrowth: 0.08,
};

export const DEFAULT_BASELINE: Baseline = {
  activation: 0.38,
  trialStart: 0.42,
  trialToPaid: 0.3,
  directPaid: 0.05,
  businessMix: 0.18,
  churn: 0.035,
  proOverageCentsPerAcct: 180,
  partnerActivationLift: 1.35,
  partnerConversionLift: 1.2,
  resellerShare: 0.45,
  startingPaying: 0,
  startingPartnerPaying: 0,
};

/** Response curves. Each returns a multiplier that is exactly 1 at the default lever value. */
export const CURVES = {
  /** Price elasticity of trial→paid conversion (≈ -1.1, SMB SaaS range -0.8…-1.5). */
  priceConversion: (price: number, ref: number) => Math.pow(price / ref, -1.1),
  /** Price slightly raises churn (elasticity +0.5). */
  priceChurn: (price: number, ref: number) => Math.pow(price / ref, 0.5),
  /** More free calls → more users reach activation, with diminishing returns. */
  quotaActivation: (q: number, ref: number) => (1 - Math.exp(-q / 30)) / (1 - Math.exp(-ref / 30)),
  /** More free calls → fewer users hit the paywall → less upgrade pressure. */
  quotaPressure: (q: number, ref: number) => Math.exp(-(q - ref) / 120),
  /** No trial cuts conversion; 14 days is the sweet spot, very long trials lose urgency. */
  trialLength: (d: number) => (d <= 0 ? 0.55 : Math.max(0.6, 1 - 0.00045 * (d - 14) ** 2 - (d < 7 ? 0.12 : 0))),
  /** Overage price elasticity of usage revenue (users ration calls when it's dear). */
  overageRevenue: (c: number, ref: number) => (c <= 0 ? 0 : (c / ref) * Math.pow(c / ref, -0.35)),
};

export interface MonthPoint {
  month: number;
  installs: number;
  newPaid: number;
  paying: number;
  mrrCents: number; // ex GST, after partner costs
  partnerCostCents: number;
}

export interface Projection {
  months: MonthPoint[];
  summary: {
    month12MrrCents: number;
    month12Paying: number;
    installToPaid: number;
    activation: number;
    trialToPaid: number;
    arpaCents: number;
    revenue12mCents: number;
    partnerCost12mCents: number;
  };
}

export function project(levers: Levers, base: Baseline = DEFAULT_BASELINE, months = 12): Projection {
  const ref = DEFAULT_LEVERS;
  const activation = Math.min(0.95, base.activation * CURVES.quotaActivation(levers.freeQuota, ref.freeQuota));
  const pressure = CURVES.quotaPressure(levers.freeQuota, ref.freeQuota);
  const trialStart = levers.trialDays > 0 ? Math.min(0.9, base.trialStart * (0.55 + 0.45 * pressure)) : 0;
  const priceMult = CURVES.priceConversion(levers.proPrice, ref.proPrice);
  const trialToPaid = Math.min(0.9, base.trialToPaid * priceMult * CURVES.trialLength(levers.trialDays) / CURVES.trialLength(ref.trialDays));
  const directPaid = Math.min(0.5, base.directPaid * priceMult * pressure * (levers.trialDays > 0 ? 1 : 2.2));
  const bizMix = Math.min(0.8, base.businessMix * Math.pow(levers.businessPrice / ref.businessPrice, -0.8) * Math.pow(levers.proPrice / ref.proPrice, 0.6));
  const churn = Math.min(0.5, base.churn * CURVES.priceChurn(levers.proPrice, ref.proPrice));

  const proNet = exGst(Math.round(levers.proPrice * 100));
  const bizNet = exGst(Math.round(levers.businessPrice * 100));
  const overage = base.proOverageCentsPerAcct * CURVES.overageRevenue(levers.overageCents, ref.overageCents);
  const arpaGross = (1 - bizMix) * (proNet + overage) + bizMix * bizNet;
  // Blended partner cost: resellers get a wholesale discount for life, referrers a share for 12 months.
  const partnerCostRate = base.resellerShare * PARTNER_DEFAULTS.wholesaleDiscount + (1 - base.resellerShare) * PARTNER_DEFAULTS.revShare;

  const out: MonthPoint[] = [];
  let paying = base.startingPaying, partnerPaying = base.startingPartnerPaying;
  let installsTotal = 0, paidTotal = 0;
  for (let m = 1; m <= months; m++) {
    const installs = levers.monthlyInstalls * Math.pow(1 + levers.installGrowth, m - 1);
    const pInst = installs * levers.partnerShare;
    const dInst = installs - pInst;
    const convDirect = activation * (trialStart * trialToPaid + (1 - trialStart) * directPaid);
    const convPartner = Math.min(0.95, activation * base.partnerActivationLift) * (trialStart * trialToPaid + (1 - trialStart) * directPaid) * base.partnerConversionLift;
    const newDirect = dInst * convDirect;
    const newPartner = pInst * convPartner;
    paying = paying * (1 - churn) + newDirect + newPartner;
    partnerPaying = partnerPaying * (1 - churn * 0.6) + newPartner;
    installsTotal += installs;
    paidTotal += newDirect + newPartner;
    const gross = paying * arpaGross;
    const partnerCost = partnerPaying * arpaGross * partnerCostRate;
    out.push({ month: m, installs: Math.round(installs), newPaid: Math.round(newDirect + newPartner), paying: Math.round(paying), mrrCents: Math.round(gross - partnerCost), partnerCostCents: Math.round(partnerCost) });
  }
  const last = out[out.length - 1];
  return {
    months: out,
    summary: {
      month12MrrCents: last.mrrCents,
      month12Paying: last.paying,
      installToPaid: paidTotal / installsTotal,
      activation,
      trialToPaid,
      arpaCents: Math.round(arpaGross),
      revenue12mCents: out.reduce((s, p) => s + p.mrrCents, 0),
      partnerCost12mCents: out.reduce((s, p) => s + p.partnerCostCents, 0),
    },
  };
}
