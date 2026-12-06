#!/usr/bin/env node
// สร้างข้อมูลผู้ใช้สำหรับ AUTH_USERS (รหัสผ่าน + TOTP)
// วิธีใช้ (Node 22.18+ / 24):  node scripts/auth-new-user.mjs <username> "<ชื่อที่แสดง>"
// สคริปต์จะถามรหัสผ่านแบบไม่แสดงบนจอ แล้วพิมพ์:
//   1) secret สำหรับเพิ่มในแอป Authenticator (พิมพ์เองหรือสร้าง QR ในเครื่องจากลิงก์ otpauth://)
//   2) JSON ของผู้ใช้ที่ต้องนำไปรวมใน AUTH_USERS บน Vercel
// รัน AUTH_TOTP_CHECK=1 เพื่อให้สคริปต์ขอรหัส 6 หลักจากแอปมาตรวจทันที (แนะนำ)
// ตั้ง AUTH_OUT_FILE=<path> เพื่อเขียน JSON ผู้ใช้ต่อท้ายไฟล์นั้น (บรรทัดละคน) แทนการพิมพ์ออกจอ
// ข้อมูลที่พิมพ์ออกมาเป็นความลับ — อย่า commit หรือส่งในแชต
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

// api/_auth.ts เป็น ESM TypeScript แต่โปรเจกต์ไม่มี "type":"module" — บอก Node ให้โหลดแบบ ESM
registerHooks({
  resolve(spec, ctx, next) {
    const r = next(spec, ctx);
    return r.url.endsWith(".ts") ? { ...r, format: "module-typescript" } : r;
  },
});
const { hashPassword, newTotpSecret, otpauthUri, verifyTotp } = await import("../api/_auth.ts");

const [username, displayName] = process.argv.slice(2);
if (!username || !/^[a-z0-9._-]{3,40}$/i.test(username)) {
  console.error('ใช้: node scripts/auth-new-user.mjs <username a-z0-9._- 3-40 ตัว> "<ชื่อที่แสดง>"');
  process.exit(1);
}

// ใช้ readline ตัวเดียวตลอด (ถ้าสร้างใหม่ทุกคำถาม อินพุตที่ค้างอยู่จะหาย)
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let hideInput = false;
const rawWrite = rl._writeToOutput.bind(rl);
rl._writeToOutput = (s) => {
  if (!hideInput || s.startsWith("\r\n") || s.startsWith("\n")) rawWrite(s);
};
const lines = rl[Symbol.asyncIterator](); // async iterator เก็บบรรทัดที่มาก่อนถามไว้ให้
async function ask(question, hidden) {
  process.stdout.write(question);
  hideInput = hidden;
  const { value = "" } = await lines.next();
  hideInput = false;
  if (hidden && process.stdin.isTTY) process.stdout.write("\n");
  return value;
}
process.on("exit", () => rl.close());

const pw = await ask("รหัสผ่าน (อย่างน้อย 12 ตัวอักษร): ", true);
if (pw.length < 12) {
  console.error("รหัสผ่านสั้นเกินไป (ต้อง ≥ 12 ตัวอักษร)");
  process.exit(1);
}
const pw2 = await ask("ยืนยันรหัสผ่าน: ", true);
if (pw !== pw2) {
  console.error("รหัสผ่านไม่ตรงกัน");
  process.exit(1);
}

const issuer = process.env.AUTH_ISSUER || "KPI Pakchong";
const secret = newTotpSecret();
const entry = { u: username.toLowerCase(), n: displayName || username, h: await hashPassword(pw), t: secret };

console.log("\n=== 1) เพิ่มบัญชีในแอป Authenticator ===");
console.log(`ชื่อบัญชี : ${issuer} (${entry.u})`);
console.log(`Secret key: ${secret.match(/.{1,4}/g).join(" ")}`);
console.log("ประเภท    : ตามเวลา (Time-based), 6 หลัก, 30 วินาที");
const uri = otpauthUri(issuer, entry.u, secret);
console.log(`otpauth   : ${uri}`);

// QR code (ไม่บังคับ): AUTH_QR_LIB=<โฟลเดอร์ที่ติดตั้ง npm qrcode ไว้> — สร้าง QR ในเครื่องเท่านั้น ไม่ส่งออกเน็ต
// แสดง QR บนจอ + เปิดเป็นรูปให้สแกน แล้วลบรูปทิ้งเมื่อสคริปต์จบ
if (process.env.AUTH_QR_LIB) {
  const { createRequire } = await import("node:module");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { unlinkSync } = await import("node:fs");
  const { spawn } = await import("node:child_process");
  const QR = createRequire(join(process.env.AUTH_QR_LIB, "x.js"))("qrcode");
  console.log("\nสแกน QR นี้ด้วยแอป Authenticator (กด + > สแกนคิวอาร์โค้ด):\n");
  console.log(await QR.toString(uri, { type: "terminal", small: true, errorCorrectionLevel: "M" }));
  const png = join(tmpdir(), `totp-${crypto.randomUUID()}.png`);
  await QR.toFile(png, uri, { width: 420, margin: 4, errorCorrectionLevel: "M" });
  process.on("exit", () => { try { unlinkSync(png); } catch {} });
  if (process.platform === "win32") spawn("cmd", ["/c", "start", '""', png], { detached: true, stdio: "ignore" }).unref();
  console.log("(เปิดรูป QR ขนาดใหญ่ในหน้าต่างใหม่แล้ว — รูปจะถูกลบเมื่อจบขั้นตอนนี้)");
}

if (process.env.AUTH_TOTP_CHECK === "1") {
  const code = await ask("\nกรอกรหัส 6 หลักที่แอปแสดงเพื่อทดสอบ: ", false);
  if (!(await verifyTotp(secret, code))) {
    console.error("รหัสไม่ถูกต้อง — ตรวจเวลาในมือถือ/คอมพิวเตอร์ แล้วรันสคริปต์ใหม่");
    process.exit(2);
  }
  console.log("ตรวจรหัสผ่านแอปสำเร็จ ✓");
}

if (process.env.AUTH_OUT_FILE) {
  appendFileSync(process.env.AUTH_OUT_FILE, JSON.stringify(entry) + "\n", "utf8");
  console.log(`\nบันทึกผู้ใช้ ${entry.u} แล้ว`);
} else {
  console.log("\n=== 2) นำ object นี้ไปใส่ใน JSON array ของ AUTH_USERS บน Vercel ===");
  console.log(JSON.stringify(entry));
}
rl.close();
