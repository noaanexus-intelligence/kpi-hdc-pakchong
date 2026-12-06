import { getSession, json, logEvent, sessionCookie } from "../_auth";

export async function POST(req: Request): Promise<Response> {
  const s = await getSession(req);
  if (s) await logEvent(req, "logout", s.u, s.sid);
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
}
