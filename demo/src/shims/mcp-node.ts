/** `toNodeHandler` of @modelcontextprotocol/node for the small Express: no Node streams in between. */
import type { Req, Res } from "./express";

interface WebHandler { fetch(request: Request, options?: { authInfo?: unknown; parsedBody?: unknown }): Promise<Response> }

export const toNodeHandler = (handler: WebHandler) => async (req: Req, res: Res, parsedBody?: unknown) => {
  const post = req.method !== "GET" && req.method !== "HEAD";
  const request = new Request(`http://${req.header("host")}${req.url}`, { method: req.method, headers: req.headers, ...(post && parsedBody !== undefined ? { body: JSON.stringify(parsedBody) } : {}) });
  const auth = (req as { auth?: unknown }).auth;
  const answer = await handler.fetch(request, { ...(auth !== undefined && { authInfo: auth }), ...(parsedBody !== undefined && { parsedBody }) });
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  const body = new Uint8Array(await answer.arrayBuffer());
  res.end(body.length ? body : undefined);
};
