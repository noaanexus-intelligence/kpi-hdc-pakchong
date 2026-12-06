import { getSession, json } from "../_auth";

export async function GET(req: Request): Promise<Response> {
  const s = await getSession(req);
  if (!s) return json({ ok: false }, 401);
  return json({ ok: true, user: s.u, name: s.n, exp: s.exp });
}
