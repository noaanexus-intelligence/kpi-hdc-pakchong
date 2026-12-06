// ทดสอบระบบ 2FA: node --test scripts/auth.test.mjs  (Node 22.18+ / 24)
// ใช้ข้อมูลสมมติทั้งหมด
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// ให้ import "../_auth" (ไม่มีนามสกุล แบบที่ Vercel bundler ใช้) หาไฟล์ .ts เจอใน Node
registerHooks({
  resolve(spec, ctx, next) {
    let r;
    try {
      r = next(spec, ctx);
    } catch (e) {
      if (!(spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec))) throw e;
      r = next(spec + ".ts", ctx);
    }
    // ไฟล์ .ts ของโปรเจกต์เป็น ESM (ไม่มี "type":"module" ใน package.json)
    return r.url.endsWith(".ts") ? { ...r, format: "module-typescript" } : r;
  },
});

const auth = await import("../api/_auth.ts");
const SECRET = "test-secret-0123456789-abcdefghijklmnop";
const TOTP = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // "12345678901234567890" (RFC 6238 test key)
const PW = "correct horse battery";

async function setup() {
  const h = await auth.hashPassword(PW);
  process.env.AUTH_SECRET = SECRET;
  process.env.AUTH_USERS = JSON.stringify([{ u: "tester", n: "ผู้ทดสอบ", h, t: TOTP }]);
  delete process.env.AUTH_USERS_TEST;
  return h;
}

test("RFC 6238 test vectors (SHA1, 6 หลักท้าย)", async () => {
  // ค่าจาก RFC 6238 Appendix B (8 หลัก) ตัดเหลือ 6 หลักท้าย
  const cases = [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [2000000000, "279037"]];
  for (const [t, code] of cases) assert.equal(await auth.totpAt(TOTP, Math.floor(t / 30)), code);
});

test("verifyTotp ยอมรับ ±30 วินาที และปฏิเสธนอกช่วง/รูปแบบผิด", async () => {
  const now = 1234567890_000;
  const c = await auth.totpAt(TOTP, Math.floor(now / 30000));
  assert.ok(await auth.verifyTotp(TOTP, c, now));
  assert.ok(await auth.verifyTotp(TOTP, c, now + 30_000));
  assert.ok(!(await auth.verifyTotp(TOTP, c, now + 90_000)));
  assert.ok(!(await auth.verifyTotp(TOTP, "12345", now)));
  assert.ok(!(await auth.verifyTotp(TOTP, "abcdef", now)));
});

test("base32 encode/decode ไป-กลับ", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  assert.deepEqual(auth.base32Decode(auth.base32Encode(bytes)), bytes);
});

test("hashPassword / verifyPassword", async () => {
  const h = await auth.hashPassword(PW);
  assert.match(h, /^pbkdf2\$210000\$/);
  assert.ok(await auth.verifyPassword(PW, h));
  assert.ok(!(await auth.verifyPassword(PW + "x", h)));
  assert.ok(!(await auth.verifyPassword(PW, "garbage")));
});

test("session: ปลอมลายเซ็น/หมดอายุ/ผู้ใช้ถูกลบ ต้องไม่ผ่าน", async () => {
  await setup();
  const [user] = auth.getUsers();
  const tok = await auth.signSession(user, SECRET);
  assert.equal((await auth.verifySession(tok, SECRET)).u, "tester");
  assert.equal(await auth.verifySession(tok, SECRET + "x"), null);
  const [p, s] = tok.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "tester", n: "x", iat: 0, exp: 9e9 })).toString("base64url");
  assert.equal(await auth.verifySession(`${forged}.${s}`, SECRET), null);
  assert.equal(await auth.verifySession(`${p}.`, SECRET), null);
  assert.equal(await auth.verifySession(tok, SECRET, Date.now() + 13 * 3600_000), null);
  process.env.AUTH_USERS = JSON.stringify([{ u: "other", h: user.h, t: TOTP }]);
  assert.equal(await auth.verifySession(tok, SECRET), null);
});

test("middleware: fail-closed, redirect, 401, ผ่านเมื่อมี session", async () => {
  const { default: mw } = await import("../middleware.ts");
  delete process.env.AUTH_SECRET;
  assert.equal((await mw(new Request("https://x.test/"))).status, 503);
  await setup();
  assert.equal(await mw(new Request("https://x.test/login.html")), undefined);
  assert.equal(await mw(new Request("https://x.test/assets/images/new-hdc-logo.png")), undefined);
  assert.equal((await mw(new Request("https://x.test/assets/secret.json"))).status, 401);
  const r = await mw(new Request("https://x.test/index.html?a=1", { headers: { accept: "text/html" } }));
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "https://x.test/login.html?next=%2Findex.html%3Fa%3D1");
  assert.equal((await mw(new Request("https://x.test/data/kpi.json"))).status, 401);
  assert.equal((await mw(new Request("https://x.test/api/hdc/report"))).status, 401);
  const tok = await auth.signSession(auth.getUsers()[0], SECRET);
  const ok = await mw(new Request("https://x.test/data/kpi.json", { headers: { cookie: `a=b; kpi_session=${tok}` } }));
  assert.equal(ok, undefined);
});

test("login API: ต้องถูกทั้งรหัสผ่านและ TOTP", async () => {
  await setup();
  const { POST } = await import("../api/auth/login.ts");
  const call = (body, headers = {}) =>
    POST(new Request("https://x.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }));
  const code = await auth.totpAt(TOTP, Math.floor(Date.now() / 30000));
  const wrong = code === "000000" ? "111111" : "000000";

  assert.equal((await call({ username: "tester", password: PW, code: wrong })).status, 401);
  assert.equal((await call({ username: "tester", password: "nope", code })).status, 401);
  assert.equal((await call({ username: "ghost", password: PW, code })).status, 401);
  assert.equal((await call({ username: "tester", password: PW, code }, { origin: "https://evil.test" })).status, 403);

  const ok = await call({ username: "TESTER", password: PW, code });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /^kpi_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/);
  const token = cookie.split(";")[0].split("=")[1];
  assert.equal((await auth.verifySession(token, SECRET)).n, "ผู้ทดสอบ");
});

test("บัญชีผู้ทดสอบ (AUTH_USERS_TEST): รวมกับบัญชีหลัก หมดอายุตามเวลา x", async () => {
  const h = await setup();
  const now = Date.now();
  const sec = Math.floor(now / 1000);
  process.env.AUTH_USERS_TEST = JSON.stringify([
    { u: "qa1", n: "QA 1", h, t: TOTP, x: sec + 3600 },        // เหลือ 1 ชม.
    { u: "qa-old", h, t: TOTP, x: sec - 1 },                   // หมดแล้ว
    { u: "TESTER", n: "ปลอมเป็นบัญชีหลัก", h, t: TOTP, x: sec + 3600 }, // ซ้ำชื่อบัญชีหลัก -> ข้าม
    { u: "bad", h, t: TOTP, x: "never" },                      // x ผิดรูปแบบ -> ข้าม
  ]);
  assert.deepEqual(auth.getUsers(now).map((x) => x.u), ["tester", "qa1"]);
  assert.equal(auth.getUsers(now).find((x) => x.u === "tester").n, "ผู้ทดสอบ");

  // session ของผู้ทดสอบหมดตามบัญชี (1 ชม.) ไม่ใช่ 12 ชม.
  const qa = auth.getUsers(now).find((x) => x.u === "qa1");
  assert.equal(auth.sessionTtlFor(qa, now), 3600);
  const tok = await auth.signSession(qa, SECRET, now);
  assert.equal((await auth.verifySession(tok, SECRET, now)).exp, sec + 3600);
  assert.equal(await auth.verifySession(tok, SECRET, now + 3600_000), null);

  // ลบ AUTH_USERS_TEST = ผู้ทดสอบหลุดทันที แต่บัญชีหลักยังใช้ได้
  const adminTok = await auth.signSession(auth.getUsers(now)[0], SECRET, now);
  delete process.env.AUTH_USERS_TEST;
  assert.equal(await auth.verifySession(tok, SECRET, now), null);
  assert.equal((await auth.verifySession(adminTok, SECRET, now)).u, "tester");

  // AUTH_USERS_TEST ผิดรูปแบบต้องไม่ทำให้บัญชีหลักใช้ไม่ได้
  process.env.AUTH_USERS_TEST = "{not json";
  assert.deepEqual(auth.getUsers(now).map((x) => x.u), ["tester"]);
  // ไม่มี AUTH_USERS = ยังไม่ตั้งค่า แม้มีผู้ทดสอบ (ระบบปิดไว้ก่อน)
  process.env.AUTH_USERS_TEST = JSON.stringify([{ u: "qa1", h, t: TOTP, x: sec + 3600 }]);
  delete process.env.AUTH_USERS;
  assert.equal(auth.getUsers(now), null);
});

test("login API: ผู้ทดสอบได้คุกกี้อายุไม่เกินวันหมดอายุ และหมดแล้ว login ไม่ได้", async () => {
  const h = await setup();
  const { POST } = await import("../api/auth/login.ts");
  const call = (username) => POST(new Request("https://x.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: PW, code: "" }),
  }));
  const login = async (username) => {
    const code = await auth.totpAt(TOTP, Math.floor(Date.now() / 30000));
    return POST(new Request("https://x.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: PW, code }),
    }));
  };
  const sec = Math.floor(Date.now() / 1000);
  process.env.AUTH_USERS_TEST = JSON.stringify([
    { u: "qa1", h, t: TOTP, x: sec + 600 },
    { u: "qa-old", h, t: TOTP, x: sec - 10 },
  ]);
  const ok = await login("qa1");
  assert.equal(ok.status, 200);
  const maxAge = Number(ok.headers.get("set-cookie").match(/Max-Age=(\d+)/)[1]);
  assert.ok(maxAge > 590 && maxAge <= 600, `Max-Age=${maxAge}`);
  assert.equal((await login("qa-old")).status, 401);
  assert.equal((await call("qa1")).status, 400);
  // บัญชีหลักยังได้ 12 ชม.
  assert.match((await login("tester")).headers.get("set-cookie"), /Max-Age=43200$/);
});
