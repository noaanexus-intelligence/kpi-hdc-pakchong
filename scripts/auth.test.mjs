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
// รายชื่อผู้ถูกระงับที่ fetch จำลองตอบกลับ (rpc auth_suspended_users)
const susp = { list: [], calls: 0 };

async function setup() {
  auth.resetSuspendedCache();
  susp.list = [];
  susp.calls = 0;
  const h = await auth.hashPassword(PW);
  process.env.AUTH_SECRET = SECRET;
  process.env.AUTH_USERS = JSON.stringify([{ u: "tester", n: "ผู้ทดสอบ", h, t: TOTP }]);
  delete process.env.AUTH_USERS_TEST;
  delete process.env.AUTH_LOG;
  delete process.env.AUTH_LOG_READ;
  delete process.env.AUTH_ADMINS;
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

// ---------- บันทึกการเข้าใช้ (AUTH_LOG) ----------
const LOG = { url: "https://example.supabase.co/", key: "sb_publishable_test", token: "t".repeat(40) };
function captureFetch() {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/rpc/auth_suspended_users")) {
      susp.calls++;
      return new Response(JSON.stringify(susp.list), { status: 200 });
    }
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response("1", { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

test("logEvent: ไม่ตั้ง AUTH_LOG = ไม่ส่งอะไร, ตั้งแล้วส่งข้อมูลครบ", async () => {
  await setup();
  const f = captureFetch();
  try {
    const req = new Request("https://kpi.test/index.html?x=1", {
      headers: {
        "x-forwarded-for": "1.2.3.4, 10.0.0.1",
        "x-vercel-ip-country": "TH",
        "x-vercel-ip-country-region": "30",
        "x-vercel-ip-city": "Pak%20Chong",
        "user-agent": "UA-test",
      },
    });
    assert.equal(await auth.logEvent(req, "page_view", "tester", "sid1"), false);
    assert.equal(f.calls.length, 0);
    process.env.AUTH_LOG = "{broken";
    assert.equal(await auth.logEvent(req, "page_view", "tester", "sid1"), false);
    process.env.AUTH_LOG = JSON.stringify(LOG);
    assert.equal(await auth.logEvent(req, "page_view", "tester", "sid1"), true);
    const c = f.calls[0];
    assert.equal(c.url, "https://example.supabase.co/rest/v1/rpc/log_auth_events");
    assert.equal(c.init.headers.apikey, LOG.key);
    assert.equal(c.init.headers.Authorization, undefined);
    assert.equal(c.body.p_token, LOG.token);
    assert.deepEqual(c.body.p_events, [{
      site: "kpi.test", ip: "1.2.3.4", country: "TH", region: "30", city: "Pak Chong",
      user_agent: "UA-test", path: "/index.html?x=1", event: "page_view", username: "tester", session_id: "sid1",
    }]);
    // ฐานข้อมูลล่ม/เน็ตหลุด ต้องไม่โยน error
    globalThis.fetch = async () => { throw new TypeError("network"); };
    assert.equal(await auth.logEvent(req, "page_view", "tester"), false);
  } finally {
    f.restore();
  }
});

test("middleware: บันทึกเฉพาะการเปิดหน้าเว็บของผู้ที่ login แล้ว ผ่าน waitUntil", async () => {
  await setup();
  process.env.AUTH_LOG = JSON.stringify(LOG);
  const { default: mw } = await import("../middleware.ts");
  const f = captureFetch();
  try {
    const sid = auth.newSessionId();
    const tok = await auth.signSession(auth.getUsers()[0], SECRET, Date.now(), sid);
    assert.equal((await auth.verifySession(tok, SECRET)).sid, sid);
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const html = { accept: "text/html", cookie: `kpi_session=${tok}` };
    assert.equal(await mw(new Request("https://x.test/", { headers: html }), ctx), undefined);
    assert.equal(await mw(new Request("https://x.test/data/kpi.json", { headers: { cookie: `kpi_session=${tok}` } }), ctx), undefined);
    assert.equal(await mw(new Request("https://x.test/api/x", { headers: html }), ctx), undefined);
    assert.equal(await mw(new Request("https://x.test/", { method: "HEAD", headers: html }), ctx), undefined);
    assert.equal((await mw(new Request("https://x.test/", { headers: { accept: "text/html" } }), ctx)).status, 302);
    await Promise.all(waits);
    assert.equal(waits.length, 1);
    assert.equal(f.calls.length, 1);
    const e = f.calls[0].body.p_events[0];
    assert.equal(e.event, "page_view");
    assert.equal(e.username, "tester");
    assert.equal(e.session_id, sid);
  } finally {
    f.restore();
  }
});

test("login/logout API: บันทึก login_ok, login_fail, logout พร้อม session id เดียวกัน", async () => {
  await setup();
  process.env.AUTH_LOG = JSON.stringify(LOG);
  const { POST: login } = await import("../api/auth/login.ts");
  const { POST: logout } = await import("../api/auth/logout.ts");
  const call = (body) => login(new Request("https://x.test/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const f = captureFetch();
  try {
    const code = await auth.totpAt(TOTP, Math.floor(Date.now() / 30000));
    assert.equal((await call({ username: "Ghost", password: PW, code })).status, 401);
    const ok = await call({ username: "tester", password: PW, code });
    assert.equal(ok.status, 200);
    const tok = ok.headers.get("set-cookie").split(";")[0].split("=")[1];
    const sid = (await auth.verifySession(tok, SECRET)).sid;
    assert.equal((await logout(new Request("https://x.test/api/auth/logout", { method: "POST", headers: { cookie: `kpi_session=${tok}` } }))).status, 200);
    assert.equal((await logout(new Request("https://x.test/api/auth/logout", { method: "POST" }))).status, 200);
    const ev = f.calls.map((c) => c.body.p_events[0]).map((e) => [e.event, e.username, e.session_id]);
    assert.deepEqual(ev, [["login_fail", "ghost", null], ["login_ok", "tester", sid], ["logout", "tester", sid]]);
  } finally {
    f.restore();
  }
});

// ---------- หน้า /admin ----------
test("isAdmin: ต้องอยู่ใน AUTH_ADMINS และเป็นบัญชีหลัก (ผู้ทดสอบไม่ได้)", async () => {
  const h = await setup();
  const sec = Math.floor(Date.now() / 1000);
  process.env.AUTH_USERS_TEST = JSON.stringify([{ u: "qa1", h, t: TOTP, x: sec + 3600 }]);
  const S = (u) => ({ u, n: u, iat: sec, exp: sec + 60 });
  assert.equal(auth.isAdmin(S("tester")), false); // ยังไม่ตั้ง AUTH_ADMINS
  process.env.AUTH_ADMINS = " Tester , qa1 ";
  assert.equal(auth.isAdmin(S("tester")), true);
  assert.equal(auth.isAdmin(S("qa1")), false);
  assert.equal(auth.isAdmin(S("ghost")), false);
  assert.equal(auth.isAdmin(null), false);
  assert.deepEqual(auth.listTesters(), [{ u: "qa1", n: "qa1", x: sec + 3600 }]);
  for (const p of ["/admin", "/admin/", "/admin/index.html", "/admin.html", "/api/admin/summary"]) assert.ok(auth.isAdminPath(p), p);
  for (const p of ["/administrator", "/api/adminx", "/"]) assert.ok(!auth.isAdminPath(p), p);
});

test("middleware: /admin เฉพาะแอดมิน", async () => {
  const h = await setup();
  const sec = Math.floor(Date.now() / 1000);
  process.env.AUTH_USERS_TEST = JSON.stringify([{ u: "qa1", h, t: TOTP, x: sec + 3600 }]);
  process.env.AUTH_ADMINS = "tester";
  const { default: mw } = await import("../middleware.ts");
  const users = auth.getUsers();
  const tokAdmin = await auth.signSession(users.find((x) => x.u === "tester"), SECRET);
  const tokQa = await auth.signSession(users.find((x) => x.u === "qa1"), SECRET);
  const req = (path, tok, accept = "text/html") => new Request(`https://x.test${path}`, { headers: { accept, cookie: `kpi_session=${tok}` } });
  assert.equal(await mw(req("/admin/", tokAdmin)), undefined);
  assert.equal(await mw(req("/api/admin/summary", tokAdmin, "*/*")), undefined);
  const page = await mw(req("/admin/", tokQa));
  assert.equal(page.status, 403);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  assert.ok(html.includes("<b>qa1</b>") && html.includes("/api/auth/logout") && html.includes("/login.html?next="));
  const api = await mw(req("/api/admin/events", tokQa, "*/*"));
  assert.equal(api.status, 403);
  assert.equal((await api.json()).error, "forbidden");
  assert.equal(await mw(req("/", tokQa)), undefined); // หน้าอื่นยังเข้าได้
});

// ---------- ระงับผู้ใช้ (สั่งจากหน้า /admin) ----------
test("isSuspended: ไม่ตั้ง AUTH_LOG = ไม่ตรวจ, อ่านรายชื่อแล้วจำไว้ 20 วินาที, ฐานข้อมูลล่มไม่ปิดเว็บ", async () => {
  await setup();
  const f = captureFetch();
  try {
    assert.equal(await auth.isSuspended("tester"), false);
    assert.equal(susp.calls, 0);
    process.env.AUTH_LOG = JSON.stringify(LOG);
    susp.list = ["tester"];
    assert.equal(await auth.isSuspended("Tester"), true);
    assert.equal(await auth.isSuspended("other"), false);
    assert.equal(susp.calls, 1); // ใช้ค่าที่จำไว้
    // ฐานข้อมูลล่ม: ใช้รายชื่อเดิมต่อ
    auth.resetSuspendedCache();
    assert.equal(await auth.isSuspended("tester"), true);
    globalThis.fetch = async () => { throw new TypeError("network"); };
    auth.resetSuspendedCache();
    assert.equal(await auth.isSuspended("tester"), false); // ยังไม่เคยอ่านได้ = ไม่บล็อก (fail-open)
    // ตอบกลับผิดรูปแบบก็ไม่บล็อก
    globalThis.fetch = async () => new Response('{"message":"forbidden"}', { status: 401 });
    auth.resetSuspendedCache();
    assert.equal(await auth.isSuspended("tester"), false);
  } finally {
    f.restore();
  }
});

test("middleware: ผู้ใช้ที่ถูกระงับถูกเตะออก (ลบคุกกี้) ทั้งหน้าเว็บและ API", async () => {
  await setup();
  process.env.AUTH_LOG = JSON.stringify(LOG);
  const { default: mw } = await import("../middleware.ts");
  const f = captureFetch();
  try {
    const sid = auth.newSessionId();
    const tok = await auth.signSession(auth.getUsers()[0], SECRET, Date.now(), sid);
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    susp.list = ["TESTER".toLowerCase()];
    const page = await mw(new Request("https://x.test/", { headers: { accept: "text/html", cookie: `kpi_session=${tok}` } }), ctx);
    assert.equal(page.status, 403);
    assert.match(page.headers.get("set-cookie"), /^kpi_session=;.*Max-Age=0/);
    assert.ok((await page.text()).includes("ถูกระงับ"));
    const api = await mw(new Request("https://x.test/data/kpi.json", { headers: { cookie: `kpi_session=${tok}` } }), ctx);
    assert.equal(api.status, 403);
    assert.equal((await api.json()).error, "suspended");
    await Promise.all(waits);
    assert.deepEqual(f.calls.map((c) => [c.body.p_events[0].event, c.body.p_events[0].username, c.body.p_events[0].session_id]), [["login_blocked", "tester", sid]]);
    // เปิดใช้คืน: เข้าได้ตามปกติ
    susp.list = [];
    auth.resetSuspendedCache();
    assert.equal(await mw(new Request("https://x.test/data/kpi.json", { headers: { cookie: `kpi_session=${tok}` } }), ctx), undefined);
  } finally {
    f.restore();
  }
});

test("login API: รหัสถูกแต่ถูกระงับ = 403 และบันทึก login_blocked, รหัสผิดยังเป็น 401", async () => {
  await setup();
  process.env.AUTH_LOG = JSON.stringify(LOG);
  const { POST: login } = await import("../api/auth/login.ts");
  const call = (body) => login(new Request("https://x.test/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const f = captureFetch();
  try {
    susp.list = ["tester"];
    const code = await auth.totpAt(TOTP, Math.floor(Date.now() / 30000));
    assert.equal((await call({ username: "tester", password: "wrong", code })).status, 401);
    const r = await call({ username: "tester", password: PW, code });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get("set-cookie"), null);
    assert.match((await r.json()).error, /ระงับ/);
    assert.deepEqual(f.calls.map((c) => c.body.p_events[0].event), ["login_fail", "login_blocked"]);
  } finally {
    f.restore();
  }
});
