// 助理管理頁面：簽章 cookie session、CSRF、cookie 解析（不依賴額外套件）
const crypto = require("crypto");

const ABSOLUTE_MS = 8 * 60 * 60 * 1000; // 登入後 8 小時一定要重登
const IDLE_MS = 2 * 60 * 60 * 1000; // 閒置 2 小時登出

const b64url = (buf) => Buffer.from(buf).toString("base64url");

function hmac(secret, data) {
  return crypto.createHmac("sha256", secret).update(data).digest("base64url");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// payload → "base64url(json).sig"
function sign(secret, payload) {
  const body = b64url(JSON.stringify(payload));
  return `${body}.${hmac(secret, body)}`;
}

function unsign(secret, token) {
  if (typeof token !== "string") return null;
  const i = token.lastIndexOf(".");
  if (i <= 0) return null;
  const body = token.slice(0, i);
  if (!safeEqual(token.slice(i + 1), hmac(secret, body))) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

function cookieString(name, value, { maxAgeSec, secure, path = "/staff" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, "HttpOnly", "SameSite=Lax"];
  if (secure) parts.push("Secure");
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  return parts.join("; ");
}

function newSession(user, now = Date.now()) {
  return {
    sid: crypto.randomBytes(16).toString("hex"),
    uid: user.lineUserId,
    name: user.name,
    role: user.role,
    iat: now,
    last: now,
  };
}

// 驗證時間；有效就回傳更新過 last 的 session
function checkSession(sess, now = Date.now()) {
  if (!sess || !sess.uid || !sess.sid) return null;
  if (now - sess.iat > ABSOLUTE_MS) return null;
  if (now - sess.last > IDLE_MS) return null;
  if (sess.iat > now + 60 * 1000) return null;
  return { ...sess, last: now };
}

const csrfToken = (secret, sess) => hmac(secret, `csrf:${sess.sid}`);
const checkCsrf = (secret, sess, token) => !!token && safeEqual(token, csrfToken(secret, sess));

const randomToken = () => crypto.randomBytes(16).toString("hex");

module.exports = {
  ABSOLUTE_MS,
  IDLE_MS,
  sign,
  unsign,
  parseCookies,
  cookieString,
  newSession,
  checkSession,
  csrfToken,
  checkCsrf,
  randomToken,
  safeEqual,
};
