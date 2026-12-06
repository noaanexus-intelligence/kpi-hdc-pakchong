import {
  getSecret,
  getUsers,
  isSuspended,
  json,
  logEvent,
  newSessionId,
  sessionCookie,
  sessionTtlFor,
  signSession,
  verifyPassword,
  verifyTotp,
} from "../_auth";

// ใช้แทนเมื่อไม่พบชื่อผู้ใช้ เพื่อให้เวลาตอบสนองเท่ากัน (กันการเดาชื่อผู้ใช้จากเวลา)
const DUMMY_HASH = "pbkdf2$210000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const FAIL_DELAY_MS = 800;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // บางเบราว์เซอร์ไม่ส่ง Origin กับ same-origin request
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

export async function POST(req: Request): Promise<Response> {
  const secret = getSecret();
  const users = getUsers();
  if (!secret || !users) {
    return json({ ok: false, error: "ระบบยืนยันตัวตนยังไม่ได้ตั้งค่า (AUTH_SECRET / AUTH_USERS)" }, 503);
  }
  if (!sameOrigin(req)) return json({ ok: false, error: "forbidden" }, 403);
  if (!(req.headers.get("content-type") || "").includes("application/json")) {
    return json({ ok: false, error: "unsupported content type" }, 415);
  }

  let body: { username?: unknown; password?: unknown; code?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "bad request" }, 400);
  }
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const code = typeof body.code === "string" ? body.code : "";
  if (!username || !password || !code || password.length > 256) {
    await sleep(FAIL_DELAY_MS);
    return json({ ok: false, error: "กรุณากรอกชื่อผู้ใช้ รหัสผ่าน และรหัส 6 หลัก" }, 400);
  }

  const user = users.find((x) => x.u.toLowerCase() === username);
  // ตรวจทั้งสองปัจจัยเสมอ แล้วค่อยรวมผล — ไม่บอกว่าผิดที่ปัจจัยใด
  const passOk = await verifyPassword(password, user ? user.h : DUMMY_HASH);
  const codeOk = user ? await verifyTotp(user.t, code) : false;

  if (!user || !passOk || !codeOk) {
    console.warn(`[auth] login failed user=${JSON.stringify(username).slice(0, 40)} ip=${req.headers.get("x-forwarded-for") || "-"}`);
    await Promise.all([sleep(FAIL_DELAY_MS), logEvent(req, "login_fail", username)]);
    return json({ ok: false, error: "ชื่อผู้ใช้ รหัสผ่าน หรือรหัส 6 หลักไม่ถูกต้อง" }, 401);
  }

  // รหัสถูกแต่แอดมินระงับบัญชีไว้ (บอกเฉพาะคนที่รู้รหัสครบแล้ว)
  if (await isSuspended(user.u)) {
    console.warn(`[auth] login blocked (suspended) user=${user.u}`);
    await logEvent(req, "login_blocked", user.u);
    return json({ ok: false, error: "บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ" }, 403);
  }

  const now = Date.now();
  const sid = newSessionId();
  const token = await signSession(user, secret, now, sid);
  console.info(`[auth] login ok user=${user.u}`);
  await logEvent(req, "login_ok", user.u, sid);
  return json({ ok: true, name: user.n || user.u }, 200, {
    "Set-Cookie": sessionCookie(token, sessionTtlFor(user, now)),
  });
}
