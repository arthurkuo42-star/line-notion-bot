// 泓品助理管理頁面（/staff）：LINE 登入、待核對清單、案件詳情、核對寫回 Notion
// 環境變數沒設齊就不啟動（只印一行 log），不影響記帳 bot、泓品收發、小幫手。
// 設定方式見 SETUP-STAFF-WEB.md。
const express = require("express");
const { Client } = require("@notionhq/client");
const { loadConfig } = require("./config");
const S = require("./session");
const { authorizeUrl, exchangeAndVerify } = require("./line-login");
const { createData } = require("./notion-data");
const V = require("./views");

const SESSION_COOKIE = "hp_staff";
const OAUTH_COOKIE = "hp_oauth";
const FLASH_COOKIE = "hp_flash";
const TAB_KEYS = V.TABS.map(([k]) => k);

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

// 回跳網址只接受站內固定格式，避免 open redirect
function safeBack(back) {
  const s = String(back || "");
  return /^\/staff(\/case\/[0-9a-f]{32}|\?tab=(letters|actions|hearings|dates|ask))?$/.test(s) ? s : "/staff";
}

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "?";
}

// 簡單的記憶體速率限制（單一 Railway 實例夠用）
function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const key = clientIp(req);
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now > h.reset) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return res.status(429).send("太多次請求，請稍後再試。");
    if (hits.size > 5000) for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
    next();
  };
}

function audit(user, action, detail) {
  console.log(`🗂️ 助理管理頁面｜${user.name}（${user.uid}）｜${action}｜${JSON.stringify(detail)}`);
}

function registerStaffWeb(app, deps = {}) {
  const env = deps.env || process.env;
  const cfg = loadConfig(env);
  if (!cfg.enabled) {
    console.log(`ℹ️ 助理管理頁面未啟用（${cfg.reason}）`);
    return { enabled: false, reason: cfg.reason };
  }
  const now = deps.now || (() => new Date());
  const data =
    deps.data ||
    createData({ notion: deps.notion || new Client({ auth: env.NOTION_TOKEN }), actionDb: cfg.actionDb, caseDb: cfg.caseDb, now });
  const http = deps.http; // 測試用；正式環境 line-login 用 axios
  const secret = cfg.sessionSecret;

  const router = express.Router();
  router.use((req, res, next) => {
    res.set(SECURITY_HEADERS);
    next();
  });
  router.use(express.urlencoded({ extended: false, limit: "10kb" }));

  const setCookie = (res, name, value, maxAgeSec) => res.append("Set-Cookie", S.cookieString(name, value, { maxAgeSec, secure: cfg.secure }));
  const clearCookie = (res, name) => setCookie(res, name, "", 0);
  const setFlash = (res, ok, msg) => setCookie(res, FLASH_COOKIE, S.sign(secret, { ok, msg, exp: Date.now() + 60000 }), 60);

  // 讀 session：簽章、時效、而且人還在白名單上（移出白名單立即失效）
  router.use((req, res, next) => {
    const cookies = S.parseCookies(req.headers.cookie);
    req.cookiesParsed = cookies;
    const sess = S.checkSession(S.unsign(secret, cookies[SESSION_COOKIE]));
    const user = sess && cfg.whitelist.get(sess.uid);
    if (sess && user) {
      req.staff = { ...sess, name: user.name, role: user.role };
      setCookie(res, SESSION_COOKIE, S.sign(secret, req.staff), Math.floor(S.ABSOLUTE_MS / 1000));
      req.csrf = S.csrfToken(secret, req.staff);
    } else if (cookies[SESSION_COOKIE]) {
      clearCookie(res, SESSION_COOKIE);
    }
    const fl = S.unsign(secret, cookies[FLASH_COOKIE]);
    if (fl) {
      clearCookie(res, FLASH_COOKIE);
      if (fl.exp > Date.now()) req.flash = { ok: !!fl.ok, msg: String(fl.msg || "") };
    }
    next();
  });

  router.get("/app.css", (req, res) => {
    res.set("Cache-Control", "public, max-age=3600");
    res.type("text/css").send(V.CSS);
  });

  const authLimit = rateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });

  router.get("/login", authLimit, (req, res) => {
    const state = S.randomToken();
    const nonce = S.randomToken();
    setCookie(res, OAUTH_COOKIE, S.sign(secret, { state, nonce, exp: Date.now() + 10 * 60 * 1000 }), 600);
    res.redirect(302, authorizeUrl({ channelId: cfg.channelId, callbackUrl: cfg.callbackUrl, state, nonce }));
  });

  router.get("/callback", authLimit, async (req, res) => {
    const oauth = S.unsign(secret, req.cookiesParsed[OAUTH_COOKIE]);
    clearCookie(res, OAUTH_COOKIE);
    if (req.query.error) return res.status(401).send(V.loginPage({ error: "LINE 登入已取消。" }));
    const state = String(req.query.state || "");
    const code = String(req.query.code || "");
    if (!oauth || oauth.exp < Date.now() || !code || !S.safeEqual(state, oauth.state)) {
      return res.status(400).send(V.loginPage({ error: "登入逾時或驗證失敗，請重新登入。" }));
    }
    let who;
    try {
      who = await exchangeAndVerify({ code, nonce: oauth.nonce, channelId: cfg.channelId, channelSecret: cfg.channelSecret, callbackUrl: cfg.callbackUrl, http });
    } catch (err) {
      console.error("🗂️ 助理管理頁面：LINE 登入驗證失敗：", err?.response?.data || err?.message);
      return res.status(401).send(V.loginPage({ error: "LINE 登入驗證失敗，請重新登入。" }));
    }
    const user = cfg.whitelist.get(who.userId);
    if (!user) {
      console.warn(`🗂️ 助理管理頁面：白名單外的 LINE 帳號嘗試登入（${who.name || "未提供名稱"}，${who.userId}）`);
      return res.status(403).send(V.messagePage({ title: "沒有權限", msg: "這個 LINE 帳號沒有登記為所內人員。需要使用請洽郭律師。" }));
    }
    const sess = S.newSession(user, Date.now());
    setCookie(res, SESSION_COOKIE, S.sign(secret, sess), Math.floor(S.ABSOLUTE_MS / 1000));
    console.log(`🗂️ 助理管理頁面：${user.name}（${user.role}）登入`);
    res.redirect(302, "/staff");
  });

  const postLimit = rateLimiter({ windowMs: 60 * 1000, max: 60 });

  // 以下都要登入
  router.use((req, res, next) => {
    if (req.staff) return next();
    if (req.method === "GET") return res.status(200).send(V.loginPage());
    return res.status(401).send(V.loginPage({ error: "請先登入。" }));
  });

  const requireCsrf = (req, res, next) => {
    if (S.checkCsrf(secret, req.staff, req.body?.csrf)) return next();
    return res.status(403).send(V.messagePage({ title: "表單已失效", msg: "請重新整理頁面後再操作。", user: req.staff, csrf: req.csrf }));
  };

  router.post("/logout", postLimit, requireCsrf, (req, res) => {
    clearCookie(res, SESSION_COOKIE);
    console.log(`🗂️ 助理管理頁面：${req.staff.name} 登出`);
    res.status(200).send(V.loginPage());
  });

  router.get("/", async (req, res, next) => {
    try {
      const tab = TAB_KEYS.includes(req.query.tab) ? req.query.tab : "letters";
      const [letters, actions, hearings, dates, ask] = await Promise.all([
        data.listPending("letters"),
        data.listPending("actions"),
        data.listPending("hearings"),
        data.listHearingDates(),
        data.listAskLawyer(),
      ]);
      const lists = { letters, actions, hearings, dates, ask };
      const counts = Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length]));
      res.send(V.dashboard({ user: req.staff, csrf: req.csrf, tab, counts, items: lists[tab], flash: req.flash }));
    } catch (err) {
      next(err);
    }
  });

  router.get("/case/:id", async (req, res, next) => {
    try {
      const d = await data.getCaseDetail(req.params.id, { includeFee: req.staff.role === "lawyer" });
      if (!d) return res.status(404).send(V.messagePage({ title: "找不到案件", msg: "這件案子不存在，或不在主案件資料庫。", user: req.staff, csrf: req.csrf }));
      res.send(V.caseDetail({ user: req.staff, csrf: req.csrf, data: d, flash: req.flash }));
    } catch (err) {
      next(err);
    }
  });

  router.post("/review/:id", postLimit, requireCsrf, async (req, res, next) => {
    try {
      const status = String(req.body.status || "");
      const note = String(req.body.note || "");
      const r = await data.setReview(req.params.id, { status, note, user: req.staff });
      if (r.ok) {
        audit(req.staff, "助理核對", { page: r.page.id, title: r.page.title, status, note: note.slice(0, 200) });
        setFlash(res, true, `已標記「${r.page.title}」為${status}`);
      } else setFlash(res, false, r.error);
      res.redirect(303, safeBack(req.body.back));
    } catch (err) {
      next(err);
    }
  });

  router.post("/hearing/:id", postLimit, requireCsrf, async (req, res, next) => {
    try {
      const r = await data.confirmHearing(req.params.id, { expectedStart: String(req.body.expected || "") });
      if (r.ok) {
        audit(req.staff, "開庭日期核對", { case: r.page.id, title: r.page.title, start: r.page.start });
        setFlash(res, true, `已核對「${r.page.title}」的開庭日期`);
      } else setFlash(res, false, r.error);
      res.redirect(303, safeBack(req.body.back));
    } catch (err) {
      next(err);
    }
  });

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    console.error("🗂️ 助理管理頁面錯誤：", err?.body || err?.message || err);
    res.status(500).send(V.messagePage({ title: "暫時無法讀取", msg: "Notion 暫時沒有回應，請稍後重新整理。", user: req.staff, csrf: req.csrf }));
  });

  app.use("/staff", router);
  console.log(`🗂️ 助理管理頁面已啟用：${cfg.baseUrl}/staff（白名單 ${cfg.whitelist.size} 人）`);
  return { enabled: true };
}

module.exports = { registerStaffWeb, safeBack };
