// ระบบยืนยันตัวตน 2 ชั้น (รหัสผ่าน + TOTP) — ใช้ร่วมกันระหว่าง middleware.ts และ api/auth/*
// ไฟล์ที่ขึ้นต้นด้วย "_" ใน api/ จะไม่ถูก Vercel สร้างเป็น function
// ใช้ Web Crypto เท่านั้น จึงรันได้ทั้งใน Routing Middleware, Vercel Functions และ Node 24 (สคริปต์สร้างผู้ใช้)
//
// Environment variables ที่ต้องตั้งใน Vercel (Production + Preview):
//   AUTH_SECRET  สตริงสุ่มยาว ≥ 32 ตัวอักษร ใช้เซ็นคุกกี้ session (เปลี่ยนค่า = บังคับทุกคน login ใหม่)
//   AUTH_USERS   JSON array: [{"u":"username","n":"ชื่อที่แสดง","h":"pbkdf2$...","t":"BASE32TOTPSECRET"}]
//                สร้างด้วย: node scripts/auth-new-user.mjs <username> "<ชื่อที่แสดง>"
//   AUTH_USERS_TEST (ไม่บังคับ) บัญชีผู้ทดสอบ รูปแบบเดียวกัน + "x": เวลาหมดอายุ (unix วินาที)
//                เมื่อถึงเวลา x จะ login ไม่ได้ และ session ที่เปิดค้างจะใช้ไม่ได้ทันที
//                ลบตัวแปรนี้ (แล้ว redeploy) = ยกเลิกผู้ทดสอบทั้งหมดโดยไม่กระทบ AUTH_USERS
//                ชื่อผู้ใช้ที่ซ้ำกับ AUTH_USERS จะถูกข้าม (บัญชีหลักมีสิทธิ์ก่อน)
//   AUTH_LOG     (ไม่บังคับ) ส่งบันทึกการเข้าใช้ไปฐานข้อมูลกลาง (Supabase) รูปแบบ JSON:
//                {"url":"https://<ref>.supabase.co","key":"sb_publishable_...","token":"<ingest token>"}
//                ไม่ตั้ง = ไม่บันทึก (เว็บทำงานปกติ); ส่ง log ไม่สำเร็จก็ไม่กระทบการ login
//                ใช้ token เดียวกันอ่านรายชื่อผู้ใช้ที่ถูกระงับ (สั่งจากหน้า /admin) ด้วย
//   AUTH_ADMINS  (ไม่บังคับ) ชื่อผู้ใช้ที่เปิดหน้า /admin ได้ คั่นด้วยจุลภาค เช่น "admin00242"
//                ต้องเป็นบัญชีใน AUTH_USERS เท่านั้น (บัญชีผู้ทดสอบเป็นแอดมินไม่ได้)
//   AUTH_LOG_READ (ไม่บังคับ) รูปแบบเดียวกับ AUTH_LOG แต่ใช้ token ของแอดมิน (scope admin: อ่านบันทึก + ระงับผู้ใช้) สำหรับหน้า /admin

declare const process: { env: Record<string, string | undefined> };

export const SESSION_COOKIE = "kpi_session";
export const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 ชั่วโมง
const PBKDF2_ITERATIONS = 210_000;
const MIN_SECRET_LENGTH = 32;

export type AuthUser = { u: string; n?: string; h: string; t: string; x?: number };
export type Session = { u: string; n: string; iat: number; exp: number; sid?: string };

const enc = new TextEncoder();

// ---------- encoding helpers ----------
function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  return timingSafeEqual(enc.encode(a), enc.encode(b));
}

// ---------- configuration ----------
export function getSecret(): string | null {
  const s = process.env.AUTH_SECRET;
  return s && s.length >= MIN_SECRET_LENGTH ? s : null;
}

function parseUsers(raw: string | undefined): AuthUser[] | null {
  if (!raw) return null;
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return null;
    return list.filter(
      (x): x is AuthUser =>
        x &&
        typeof x.u === "string" &&
        typeof x.h === "string" &&
        typeof x.t === "string" &&
        (x.x === undefined || typeof x.x === "number"),
    );
  } catch {
    return null;
  }
}

// รวม AUTH_USERS (บังคับ) กับ AUTH_USERS_TEST (ไม่บังคับ) และตัดบัญชีที่หมดอายุแล้วออก
// ถ้า AUTH_USERS ไม่มี/ผิดรูปแบบ ถือว่ายังไม่ตั้งค่า (ระบบปิดไว้ก่อน)
export function getUsers(nowMs = Date.now()): AuthUser[] | null {
  const main = parseUsers(process.env.AUTH_USERS);
  if (!main || !main.length) return null;
  const now = Math.floor(nowMs / 1000);
  const seen = new Set<string>();
  const out: AuthUser[] = [];
  for (const user of [...main, ...(parseUsers(process.env.AUTH_USERS_TEST) || [])]) {
    const key = user.u.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (user.x !== undefined && user.x <= now) continue;
    out.push(user);
  }
  return out.length ? out : null;
}

// อายุ session (วินาที) ของผู้ใช้คนนี้ — ไม่เกิน 12 ชม. และไม่เกินเวลาหมดอายุของบัญชี
export function sessionTtlFor(user: AuthUser, nowMs = Date.now()): number {
  const now = Math.floor(nowMs / 1000);
  return user.x === undefined ? SESSION_TTL_SECONDS : Math.max(0, Math.min(SESSION_TTL_SECONDS, user.x - now));
}

export function isConfigured(): boolean {
  return getSecret() !== null && getUsers() !== null;
}

// ---------- password (PBKDF2-SHA256) ----------
async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64Url(salt)}$${toB64Url(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 5_000_000) return false;
  const expected = fromB64Url(parts[3]);
  const actual = await pbkdf2(password, fromB64Url(parts[2]), iterations);
  return timingSafeEqual(actual, expected);
}

// ---------- TOTP (RFC 6238: HMAC-SHA1, 30 วินาที, 6 หลัก) ----------
export function newTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

export async function totpAt(secretB32: string, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    base32Decode(secretB32) as BufferSource,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}

/** ยอมรับรหัสช่วงเวลาปัจจุบัน ±1 ช่วง (±30 วินาที) เผื่อนาฬิกามือถือคลาดเคลื่อน */
export async function verifyTotp(secretB32: string, code: string, nowMs = Date.now()): Promise<boolean> {
  const clean = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return false;
  const counter = Math.floor(nowMs / 1000 / 30);
  let ok = false;
  for (const d of [-1, 0, 1]) {
    // ตรวจครบทุกช่วงเสมอ เพื่อให้เวลาตอบสนองคงที่
    if (timingSafeEqualStr(await totpAt(secretB32, counter + d), clean)) ok = true;
  }
  return ok;
}

export function otpauthUri(issuer: string, account: string, secretB32: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---------- session cookie (HMAC-SHA256) ----------
async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

// รหัสประจำ session (ใช้โยง login กับการเปิดหน้าเว็บในบันทึกการเข้าใช้)
export function newSessionId(): string {
  return toB64Url(crypto.getRandomValues(new Uint8Array(9)));
}

export async function signSession(
  user: AuthUser,
  secret: string,
  nowMs = Date.now(),
  sid = newSessionId(),
): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const session: Session = { u: user.u, n: user.n || user.u, iat, exp: iat + sessionTtlFor(user, nowMs), sid };
  const payload = toB64Url(enc.encode(JSON.stringify(session)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload)));
  return `${payload}.${toB64Url(sig)}`;
}

export async function verifySession(token: string, secret: string, nowMs = Date.now()): Promise<Session | null> {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  let sig: Uint8Array;
  try {
    sig = fromB64Url(token.slice(dot + 1));
  } catch {
    return null;
  }
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), sig as BufferSource, enc.encode(payload));
  if (!valid) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(fromB64Url(payload))) as Session;
    if (typeof s.u !== "string" || typeof s.exp !== "number") return null;
    if (s.exp <= Math.floor(nowMs / 1000)) return null;
    // ผู้ใช้ที่ถูกลบออกหรือหมดอายุแล้วจะใช้ session เดิมไม่ได้
    const users = getUsers(nowMs);
    if (!users || !users.some((x) => x.u === s.u)) return null;
    return s;
  } catch {
    return null;
  }
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function sessionCookie(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

export async function getSession(req: Request): Promise<Session | null> {
  const secret = getSecret();
  if (!secret) return null;
  const token = readCookie(req, SESSION_COOKIE);
  return token ? verifySession(token, secret) : null;
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

// ---------- access log (บันทึกการเข้าใช้) ----------
export type AuthEvent = "login_ok" | "login_fail" | "logout" | "page_view" | "admin_view" | "login_blocked";
type LogConfig = { url: string; key: string; token: string };
type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function getLogConfig(name: "AUTH_LOG" | "AUTH_LOG_READ" = "AUTH_LOG"): LogConfig | null {
  const raw = process.env[name];
  if (!raw) return null;
  try {
    const c = JSON.parse(raw);
    return c && typeof c.url === "string" && c.url.startsWith("https://") && typeof c.key === "string" && typeof c.token === "string"
      ? c
      : null;
  } catch {
    return null;
  }
}

function decodeHeader(v: string | null): string | null {
  if (!v) return null;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

// ข้อมูลจาก request: เว็บไหน, IP, ตำแหน่งโดยประมาณ (จาก header ของ Vercel), เบราว์เซอร์, path
export function describeRequest(req: Request) {
  const url = new URL(req.url);
  const h = req.headers;
  const ip = (h.get("x-real-ip") || (h.get("x-forwarded-for") || "").split(",")[0]).trim();
  return {
    site: url.host,
    ip: ip || null,
    country: h.get("x-vercel-ip-country"),
    region: decodeHeader(h.get("x-vercel-ip-country-region")),
    city: decodeHeader(h.get("x-vercel-ip-city")),
    user_agent: h.get("user-agent"),
    path: url.pathname + url.search,
  };
}

// ส่ง 1 เหตุการณ์ไปฐานข้อมูลกลาง; ไม่โยน error และรอไม่เกิน 2 วินาที
export async function logEvent(
  req: Request,
  event: AuthEvent,
  username?: string | null,
  sessionId?: string | null,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<boolean> {
  const cfg = getLogConfig();
  if (!cfg) return false;
  try {
    const res = await fetchImpl(`${cfg.url.replace(/\/+$/, "")}/rest/v1/rpc/log_auth_events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.key },
      body: JSON.stringify({
        p_token: cfg.token,
        p_events: [{ ...describeRequest(req), event, username: username ?? null, session_id: sessionId ?? null }],
      }),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) console.warn(`[auth] access log failed status=${res.status}`);
    return res.ok;
  } catch {
    console.warn("[auth] access log failed (network)");
    return false;
  }
}

// ---------- ระงับผู้ใช้ (สั่งจากหน้า /admin, ใช้ร่วมทุกเว็บ) ----------
// อ่านรายชื่อผู้ที่ถูกระงับจากฐานข้อมูลกลางด้วย ingest token (AUTH_LOG) แล้วเก็บไว้ในหน่วยความจำ 20 วินาที
// ฐานข้อมูลติดต่อไม่ได้ = ใช้รายชื่อล่าสุดที่เคยอ่านได้ (ถ้ายังไม่เคยอ่านได้เลย ถือว่าไม่มีใครถูกระงับ)
// เพื่อไม่ให้ทุกคนรวมถึงแอดมินเข้าเว็บไม่ได้เมื่อฐานข้อมูลล่ม
const SUSPENDED_TTL_MS = 20_000;
let suspendedCache: { at: number; list: Set<string> } | null = null;
let suspendedLoading: Promise<Set<string>> | null = null;

export function resetSuspendedCache(): void {
  suspendedCache = null;
  suspendedLoading = null;
}

async function loadSuspended(fetchImpl: FetchLike): Promise<Set<string>> {
  const cfg = getLogConfig();
  if (!cfg) return new Set();
  try {
    const res = await fetchImpl(`${cfg.url.replace(/\/+$/, "")}/rest/v1/rpc/auth_suspended_users`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.key },
      body: JSON.stringify({ p_token: cfg.token }),
      signal: AbortSignal.timeout(1500),
    });
    const data = res.ok ? await res.json().catch(() => null) : null;
    if (!Array.isArray(data)) throw new Error(`status=${res.status}`);
    const list = new Set(data.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()));
    suspendedCache = { at: Date.now(), list };
    return list;
  } catch (e) {
    console.warn(`[auth] suspended list unavailable (${e instanceof Error ? e.message : "error"})`);
    // ลองใหม่ใน 5 วินาที โดยใช้รายชื่อเดิมไปก่อน
    const list = suspendedCache?.list ?? new Set<string>();
    suspendedCache = { at: Date.now() - SUSPENDED_TTL_MS + 5_000, list };
    return list;
  }
}

export async function isSuspended(
  username: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<boolean> {
  if (!getLogConfig()) return false;
  let list: Set<string>;
  if (suspendedCache && Date.now() - suspendedCache.at < SUSPENDED_TTL_MS) list = suspendedCache.list;
  else {
    suspendedLoading ??= loadSuspended(fetchImpl).finally(() => {
      suspendedLoading = null;
    });
    list = await suspendedLoading;
  }
  return list.has(username.toLowerCase());
}

export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // บางเบราว์เซอร์ไม่ส่ง Origin กับ same-origin request
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

// ---------- admin (หน้า /admin) ----------
// แอดมิน = ชื่ออยู่ใน AUTH_ADMINS และเป็นบัญชีหลักใน AUTH_USERS (ผู้ทดสอบเป็นแอดมินไม่ได้)
export function isAdmin(session: Session | null): boolean {
  if (!session) return false;
  const admins = (process.env.AUTH_ADMINS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const u = session.u.toLowerCase();
  if (!admins.includes(u)) return false;
  const main = parseUsers(process.env.AUTH_USERS) || [];
  return main.some((x) => x.u.toLowerCase() === u);
}

export function isAdminPath(pathname: string): boolean {
  return pathname === "/admin" || pathname === "/admin.html" || pathname.startsWith("/admin/") || pathname.startsWith("/api/admin/");
}

// รายชื่อผู้ทดสอบ + วันหมดอายุ (ไม่ส่ง hash / TOTP secret ออกไป)
export function listTesters(): { u: string; n: string; x: number | null }[] {
  return (parseUsers(process.env.AUTH_USERS_TEST) || []).map((t) => ({ u: t.u, n: t.n || t.u, x: t.x ?? null }));
}

// รายชื่อบัญชีหลัก (AUTH_USERS) + เป็นแอดมินหรือไม่ (ไม่ส่ง hash / TOTP secret ออกไป)
export function listMainUsers(): { u: string; n: string; admin: boolean }[] {
  const admins = (process.env.AUTH_ADMINS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return (parseUsers(process.env.AUTH_USERS) || []).map((x) => ({
    u: x.u,
    n: x.n || x.u,
    admin: admins.includes(x.u.toLowerCase()),
  }));
}

// เรียกฟังก์ชันของหน้า /admin ใน Supabase ด้วย token ของแอดมิน (AUTH_LOG_READ, scope admin)
export async function adminRpc(
  fn: "admin_auth_summary" | "admin_auth_events" | "admin_user_controls" | "admin_set_user_suspended",
  args: Record<string, unknown>,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const cfg = getLogConfig("AUTH_LOG_READ");
  if (!cfg) return { ok: false, status: 503, data: null };
  try {
    const res = await fetchImpl(`${cfg.url.replace(/\/+$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.key },
      body: JSON.stringify({ p_token: cfg.token, ...args }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) console.warn(`[admin] ${fn} failed status=${res.status}`);
    return { ok: res.ok, status: res.status, data };
  } catch {
    console.warn(`[admin] ${fn} failed (network)`);
    return { ok: false, status: 502, data: null };
  }
}
