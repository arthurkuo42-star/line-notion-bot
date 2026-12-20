// 助理管理頁面：環境變數與白名單
//
// 必填（缺一個就不啟動 /staff，不影響其他功能）：
//   STAFF_WEB_ENABLED=1
//   STAFF_WEB_BASE_URL          例：https://xxx.up.railway.app（LINE Login callback 用）
//   LINE_LOGIN_CHANNEL_ID / LINE_LOGIN_CHANNEL_SECRET
//   STAFF_SESSION_SECRET        至少 32 字元的隨機字串
//   NOTION_ACTION_DB_ID / NOTION_CASE_DB_ID（小幫手已經在用）
//
// 白名單：ASSISTANT_CALENDARS 裡有 lineUserId 的律師（角色 lawyer）＋ ASSISTANT_STAFF 的助理（角色 staff）。
//   注意：LINE 使用者 ID 依 provider 而不同。LINE Login channel 要建在「泓品小幫手」同一個 provider 底下，ID 才會一致。
//   STAFF_WEB_USERS（選填，JSON 陣列）可以另外指定 [{"name":"…","lineUserId":"U…","role":"lawyer|staff"}]，
//   有設就只用這份名單。

function parseJsonArray(raw, label) {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch (err) {
    console.error(`⚠️ ${label} 不是合法 JSON：`, err.message);
    return [];
  }
}

const validUid = (s) => typeof s === "string" && /^U[0-9a-f]{32}$/i.test(s);

function buildWhitelist(env = process.env) {
  const users = new Map();
  const add = (name, uid, role) => {
    if (!validUid(uid)) return;
    const prev = users.get(uid);
    // 同一人同時是律師與助理時以律師為準
    if (prev && prev.role === "lawyer") return;
    users.set(uid, { name: String(name || "未命名"), lineUserId: uid, role });
  };
  const explicit = parseJsonArray(env.STAFF_WEB_USERS, "STAFF_WEB_USERS");
  if (explicit.length) {
    for (const u of explicit) add(u.name, u.lineUserId, u.role === "lawyer" ? "lawyer" : "staff");
    return users;
  }
  for (const c of parseJsonArray(env.ASSISTANT_CALENDARS, "ASSISTANT_CALENDARS")) add(c.lawyer || c.name, c.lineUserId, "lawyer");
  for (const s of parseJsonArray(env.ASSISTANT_STAFF, "ASSISTANT_STAFF")) add(s.name, s.lineUserId, "staff");
  return users;
}

function loadConfig(env = process.env) {
  const missing = [];
  const need = (k) => {
    if (!env[k]) missing.push(k);
    return env[k];
  };
  if (env.STAFF_WEB_ENABLED !== "1") return { enabled: false, reason: "STAFF_WEB_ENABLED 不是 1" };
  const cfg = {
    baseUrl: (need("STAFF_WEB_BASE_URL") || "").replace(/\/+$/, ""),
    channelId: need("LINE_LOGIN_CHANNEL_ID"),
    channelSecret: need("LINE_LOGIN_CHANNEL_SECRET"),
    sessionSecret: need("STAFF_SESSION_SECRET"),
    actionDb: need("NOTION_ACTION_DB_ID"),
    caseDb: need("NOTION_CASE_DB_ID"),
  };
  if (missing.length) return { enabled: false, reason: `缺 ${missing.join("、")}` };
  if (cfg.sessionSecret.length < 32) return { enabled: false, reason: "STAFF_SESSION_SECRET 至少要 32 字元" };
  if (!/^https:\/\//.test(cfg.baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cfg.baseUrl)) {
    return { enabled: false, reason: "STAFF_WEB_BASE_URL 必須是 https://（本機測試才可用 http://localhost）" };
  }
  cfg.secure = cfg.baseUrl.startsWith("https://");
  cfg.callbackUrl = `${cfg.baseUrl}/staff/callback`;
  cfg.whitelist = buildWhitelist(env);
  if (!cfg.whitelist.size) return { enabled: false, reason: "白名單是空的（ASSISTANT_CALENDARS／ASSISTANT_STAFF 沒有 lineUserId）" };
  return { enabled: true, ...cfg };
}

module.exports = { loadConfig, buildWhitelist, validUid };
