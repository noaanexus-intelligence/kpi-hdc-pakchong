// Vercel Routing Middleware: บังคับ login 2 ชั้น (รหัสผ่าน + TOTP) ก่อนเข้าถึงทุกไฟล์และทุก API
// ยกเว้นหน้า login, API สำหรับ login/logout และโลโก้ที่หน้า login ใช้
// ถ้ายังไม่ได้ตั้ง AUTH_SECRET / AUTH_USERS จะปิดเว็บไว้ (fail-closed) แทนที่จะเปิดให้เข้าได้
import {
  getSecret,
  getUsers,
  isAdmin,
  isAdminPath,
  isSuspended,
  logEvent,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  verifySession,
} from "./api/_auth";

// Vercel ส่ง context.waitUntil มาให้ เพื่อส่ง log หลังตอบผู้ใช้แล้ว (ไม่ทำให้หน้าเว็บช้า)
type MiddlewareContext = { waitUntil?: (p: Promise<unknown>) => void };

export const config = {
  matcher: "/:path*",
};

const PUBLIC_PATHS = new Set([
  "/login",
  "/login.html",
  "/api/auth/login",
  "/api/auth/logout",
  "/favicon.ico",
  "/robots.txt",
]);
const PUBLIC_PREFIXES = ["/assets/"];

function isPublic(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true;
  // อนุญาตเฉพาะไฟล์รูปภาพใน assets/ (โลโก้หน้า login) ไม่รวม JSON/JS
  return PUBLIC_PREFIXES.some((p) => pathname.startsWith(p)) && /\.(png|jpe?g|svg|webp|ico|gif)$/i.test(pathname);
}

function wantsHtml(req: Request, pathname: string): boolean {
  if (pathname.startsWith("/api/")) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const accept = req.headers.get("accept") || "";
  return accept.includes("text/html") || pathname === "/" || pathname.endsWith(".html");
}

const escapeHtml = (v: string) =>
  v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

// หน้า 403 ของ /admin: บอกว่า login เป็นใคร + ปุ่มออกจากระบบเพื่อเข้าด้วยบัญชีแอดมิน
function forbiddenPage(name: string, user: string): string {
  const who = name === user ? escapeHtml(user) : `${escapeHtml(name)} (${escapeHtml(user)})`;
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>เฉพาะผู้ดูแลระบบ</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font-family:"Segoe UI","Noto Sans Thai",Tahoma,sans-serif;color:#0f2137;background:linear-gradient(160deg,#ecfdf5,#f8fafc 55%,#e0f2fe)}
.card{max-width:400px;width:100%;background:#fff;border-radius:18px;padding:30px 28px;box-shadow:0 20px 45px -20px rgba(15,23,42,.35);text-align:center}
.icon{width:52px;height:52px;margin:0 auto 10px;border-radius:50%;background:#fff3d6;color:#b45309;display:grid;place-items:center;font-size:26px;font-weight:700}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 6px;color:#475569;font-size:15px}b{color:#0f2137}
button,a.btn{display:block;width:100%;box-sizing:border-box;margin-top:14px;padding:12px;border-radius:10px;font:inherit;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none}
button{background:#0a7a5d;color:#fff;border:0}button:hover{background:#0b5a46}button[disabled]{opacity:.6}
a.btn{background:#fff;color:#0a7a5d;border:1px solid #0a7a5d}
</style></head><body><main class="card"><div class="icon">!</div><h1>เฉพาะผู้ดูแลระบบ</h1>
<p>ตอนนี้คุณเข้าสู่ระบบเป็น <b>${who}</b></p><p>บัญชีนี้ไม่มีสิทธิ์เปิดหน้านี้</p>
<button id="sw" type="button">ออกจากระบบ แล้วเข้าด้วยบัญชีผู้ดูแล</button><a class="btn" href="/">กลับหน้าหลัก</a></main>
<script>document.getElementById("sw").onclick=function(){this.disabled=true;fetch("/api/auth/logout",{method:"POST",credentials:"same-origin"}).catch(function(){}).then(function(){location.href="/login.html?next="+encodeURIComponent(location.pathname)})}</script>
</body></html>`;
}

// หน้าแจ้งเมื่อบัญชีถูกแอดมินระงับ (คุกกี้ session ถูกลบพร้อมกัน)
function suspendedPage(): string {
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>บัญชีถูกระงับ</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font-family:"Segoe UI","Noto Sans Thai",Tahoma,sans-serif;color:#0f2137;background:linear-gradient(160deg,#fef2f2,#f8fafc 55%,#e0f2fe)}
.card{max-width:400px;width:100%;background:#fff;border-radius:18px;padding:30px 28px;box-shadow:0 20px 45px -20px rgba(15,23,42,.35);text-align:center}
.icon{width:52px;height:52px;margin:0 auto 10px;border-radius:50%;background:#fee8e8;color:#dc2626;display:grid;place-items:center;font-size:26px;font-weight:700}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 6px;color:#475569;font-size:15px}
a.btn{display:block;margin-top:14px;padding:12px;border-radius:10px;font-size:15px;font-weight:600;text-decoration:none;background:#fff;color:#0a7a5d;border:1px solid #0a7a5d}
</style></head><body><main class="card"><div class="icon">!</div><h1>บัญชีนี้ถูกระงับการใช้งาน</h1>
<p>ผู้ดูแลระบบระงับสิทธิ์เข้าใช้ของบัญชีนี้ไว้</p><p>กรุณาติดต่อผู้ดูแลระบบ</p>
<a class="btn" href="/login.html">ไปหน้าเข้าสู่ระบบ</a></main></body></html>`;
}

export default async function middleware(req: Request, context?: MiddlewareContext): Promise<Response | undefined> {
  const url = new URL(req.url);
  const { pathname } = url;
  if (isPublic(pathname)) return undefined;

  const secret = getSecret();
  if (!secret || !getUsers()) {
    return new Response("ระบบยืนยันตัวตนยังไม่ได้ตั้งค่า กรุณาติดต่อผู้ดูแลระบบ", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const token = readCookie(req, SESSION_COOKIE);
  const session = token ? await verifySession(token, secret) : null;
  if (session) {
    // แอดมินระงับบัญชีนี้แล้ว: ลบคุกกี้ ไม่ให้เข้าต่อ (มีผลภายใน ~20 วินาทีหลังกดระงับ)
    if (await isSuspended(session.u)) {
      const html = wantsHtml(req, pathname);
      if (html) {
        const p = logEvent(req, "login_blocked", session.u, session.sid);
        if (context?.waitUntil) context.waitUntil(p);
        else await p;
      }
      return new Response(html ? suspendedPage() : JSON.stringify({ ok: false, error: "suspended" }), {
        status: 403,
        headers: {
          "Content-Type": html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": sessionCookie("", 0),
        },
      });
    }
    // หน้า /admin และ /api/admin/* เฉพาะแอดมิน (AUTH_ADMINS)
    if (isAdminPath(pathname) && !isAdmin(session)) {
      return wantsHtml(req, pathname)
        ? new Response(forbiddenPage(session.n || session.u, session.u), {
            status: 403,
            headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
          })
        : new Response(JSON.stringify({ ok: false, error: "forbidden" }), {
            status: 403,
            headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          });
    }
    // บันทึกเฉพาะการเปิดหน้าเว็บ (ไม่บันทึกไฟล์ JSON/รูป/API ทุกครั้ง)
    if (req.method === "GET" && wantsHtml(req, pathname)) {
      const p = logEvent(req, "page_view", session.u, session.sid);
      if (context?.waitUntil) context.waitUntil(p);
      else await p;
    }
    return undefined; // ผ่าน — ส่งต่อไปยังไฟล์/ฟังก์ชันปกติ
  }

  if (wantsHtml(req, pathname)) {
    const login = new URL("/login.html", url);
    const next = pathname + url.search;
    if (next !== "/") login.searchParams.set("next", next);
    return new Response(null, {
      status: 302,
      headers: { Location: login.toString(), "Cache-Control": "no-store" },
    });
  }
  return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
    status: 401,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
