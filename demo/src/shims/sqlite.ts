/**
 * node:sqlite on top of SQLite compiled to WebAssembly (sql.js). Statements are
 * kept as text and compiled when used, because exporting the database closes it
 * and takes every compiled statement with it.
 */
import type { Database, SqlJsStatic, SqlValue, Statement } from "sql.js";

let SQL: SqlJsStatic | undefined;
/** Must run before the first DatabaseSync. `initial` is the file the next database opens. */
let initial: Uint8Array | undefined;
export function useSqlite(engine: SqlJsStatic, file?: Uint8Array) { SQL = engine; initial = file; }

const check = (v: unknown): SqlValue => {
  if (v === null || typeof v === "number" || typeof v === "string" || v instanceof Uint8Array) return v;
  throw new TypeError(`Provided value cannot be bound to SQLite parameter: ${typeof v}`);
};

export class StatementSync {
  constructor(private db: DatabaseSync, private sql: string) {}
  private open(params: unknown[]): Statement {
    const s = this.db.compiled(this.sql);
    s.bind(params.map(check));
    return s;
  }
  get(...params: unknown[]) {
    const s = this.open(params);
    try { return s.step() ? s.getAsObject() : undefined; } finally { s.reset(); }
  }
  all(...params: unknown[]) {
    const s = this.open(params);
    const rows = [];
    try { while (s.step()) rows.push(s.getAsObject()); return rows; } finally { s.reset(); }
  }
  run(...params: unknown[]) {
    const s = this.open(params);
    try { while (s.step()); } finally { s.reset(); }
    return { changes: this.db.raw.getRowsModified(), lastInsertRowid: this.db.number("SELECT last_insert_rowid()") };
  }
}

export class DatabaseSync {
  /** The database behind the app, so the demo can save it. */
  static current: DatabaseSync | undefined;
  raw: Database;
  private statements = new Map<string, Statement>();
  constructor(_path: string) {
    if (!SQL) throw new Error("SQLite is not loaded");
    this.raw = new SQL.Database(initial);
    initial = undefined;
    DatabaseSync.current = this;
  }
  prepare(sql: string) { this.compiled(sql); return new StatementSync(this, sql); }
  exec(sql: string) { this.raw.exec(sql); }
  close() { this.raw.close(); }
  compiled(sql: string): Statement {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      // The list only grows with text that varies, such as filters and savepoints.
      if (this.statements.size > 400) { for (const old of this.statements.values()) old.free(); this.statements.clear(); }
      this.statements.set(sql, s);
    }
    return s;
  }
  number(sql: string): number { return Number(this.raw.exec(sql)[0].values[0][0]); }
  /** The database file. Settings of the connection are lost on the way, so they are made again. */
  save(): Uint8Array {
    this.statements.clear();
    const file = this.raw.export();
    this.raw.exec("PRAGMA foreign_keys = ON");
    return file;
  }
}
