/** The remaining Node modules the server imports: files, paths and the network. */

/** Files the server may read. Only the invoice view is one. */
export const files = new Map<string, string>();
const named = (path: string) => [...files.keys()].find((f) => path.endsWith(f));
export const existsSync = (path: string) => named(path) !== undefined;
export function readFileSync(path: string) {
  const f = named(path);
  if (!f) throw new Error(`ENOENT: ${path}`);
  return files.get(f)!;
}
export const mkdirSync = () => undefined;

export const fileURLToPath = (url: string) => new URL(url).pathname;
export const dirname = (path: string) => path.slice(0, Math.max(1, path.lastIndexOf("/")));
export const join = (...parts: string[]) => new URL(parts.join("/").replace(/\/+/g, "/"), "file:///").pathname;

/** One request runs at a time in the demo (see backend/serve.ts), so "the current request" is a single value. */
export class AsyncLocalStorage<T> {
  private value: T | undefined;
  run<R>(value: T, fn: () => R): R { this.value = value; return fn(); }
  getStore() { return this.value; }
}

// Fetching a client's metadata document needs a server. Clients register directly here instead.
const offline = (): never => { throw new Error("not available in the demo"); };
export const lookup = offline;
export const request = offline;
export const isIP = (s: string) => (/^\d{1,3}(\.\d{1,3}){3}$/.test(s) ? 4 : s.includes(":") ? 6 : 0);
export class BlockList { addSubnet() {} addAddress() {} check() { return true; } }
