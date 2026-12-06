import { json, sessionCookie } from "../_auth";

export async function POST(): Promise<Response> {
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
}
