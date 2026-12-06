// Vercel Routing Middleware: บังคับ login 2 ชั้น (รหัสผ่าน + TOTP) ก่อนเข้าถึงทุกไฟล์และทุก API
// ยกเว้นหน้า login, API สำหรับ login/logout และโลโก้ที่หน้า login ใช้
// ถ้ายังไม่ได้ตั้ง AUTH_SECRET / AUTH_USERS จะปิดเว็บไว้ (fail-closed) แทนที่จะเปิดให้เข้าได้
import { getSecret, getUsers, readCookie, SESSION_COOKIE, verifySession } from "./api/_auth";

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

export default async function middleware(req: Request): Promise<Response | undefined> {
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
  if (session) return undefined; // ผ่าน — ส่งต่อไปยังไฟล์/ฟังก์ชันปกติ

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
