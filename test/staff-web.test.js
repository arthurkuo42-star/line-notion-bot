// 助理管理頁面：登入、權限、CSRF、核對寫回
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { registerStaffWeb, safeBack } = require("../web");
const S = require("../web/session");
const { loadConfig } = require("../web/config");
const { createData } = require("../web/notion-data");

const LAWYER = "U" + "a".repeat(32);
const STAFF = "U" + "b".repeat(32);
const STRANGER = "U" + "c".repeat(32);
const SECRET = "s".repeat(40);
const ACTION_DB = "11111111111111111111111111111111";
const CASE_DB = "22222222222222222222222222222222";
const PAGE = "33333333333333333333333333333333";
const CASE = "44444444444444444444444444444444";

const env = (extra = {}) => ({
  STAFF_WEB_ENABLED: "1",
  STAFF_WEB_BASE_URL: "http://localhost:3999",
  LINE_LOGIN_CHANNEL_ID: "2000000000",
  LINE_LOGIN_CHANNEL_SECRET: "chsecret",
  STAFF_SESSION_SECRET: SECRET,
  NOTION_ACTION_DB_ID: ACTION_DB,
  NOTION_CASE_DB_ID: CASE_DB,
  ASSISTANT_CALENDARS: JSON.stringify([{ name: "泓品-泓志", lawyer: "郭律師", lineUserId: LAWYER }, { name: "濬煬", lawyer: "吳律師" }]),
  ASSISTANT_STAFF: JSON.stringify([{ name: "助理A", lineUserId: STAFF }]),
  ...extra,
});

function fakeData() {
  const calls = [];
  const item = {
    id: PAGE,
    url: "https://notion.so/x",
    title: '<script>alert(1)</script>要補正',
    type: "行動",
    due: { start: "2026-12-24" },
    recordDate: null,
    lawyerProgress: "郭律處理中",
    review: "待核對",
    source: "小幫手",
    note: "",
    owners: [],
    caseIds: [CASE],
    cases: [{ id: CASE, name: "115A001-測試-給付" }],
  };
  return {
    calls,
    listPending: async (k) => (k === "actions" ? [item] : []),
    listAskLawyer: async () => [],
    listHearingDates: async () => [],
    getCaseDetail: async (id, opts) => {
      calls.push(["detail", id, opts]);
      return null;
    },
    setReview: async (id, args) => {
      calls.push(["review", id, args.status, args.note, args.user.name]);
      return { ok: true, page: { id, title: "要補正" } };
    },
    confirmHearing: async (id, args) => {
      calls.push(["hearing", id, args.expectedStart]);
      return { ok: true, page: { id, title: "案", start: args.expectedStart } };
    },
  };
}

async function start(deps) {
  const app = express();
  const origLog = console.log;
  console.log = () => {};
  let r;
  try {
    r = registerStaffWeb(app, deps);
  } finally {
    console.log = origLog;
  }
  const server = await new Promise((ok) => {
    const s = app.listen(0, () => ok(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, server, r };
}

const quiet = async (fn) => {
  const o = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    [console.log, console.warn, console.error] = o;
  }
};

function sessionCookie(uid, role, name, overrides = {}) {
  const sess = { ...S.newSession({ lineUserId: uid, role, name }), ...overrides };
  return { cookie: `hp_staff=${encodeURIComponent(S.sign(SECRET, sess))}`, csrf: S.csrfToken(SECRET, sess) };
}

const getCookie = (res, name) => (res.headers.getSetCookie() || []).find((c) => c.startsWith(`${name}=`));

test("設定不齊就不啟動", () => {
  assert.equal(loadConfig({}).enabled, false);
  assert.match(loadConfig(env({ LINE_LOGIN_CHANNEL_SECRET: "" })).reason, /LINE_LOGIN_CHANNEL_SECRET/);
  assert.match(loadConfig(env({ STAFF_SESSION_SECRET: "short" })).reason, /32/);
  assert.match(loadConfig(env({ STAFF_WEB_BASE_URL: "http://evil.example" })).reason, /https/);
  const ok = loadConfig(env());
  assert.equal(ok.enabled, true);
  assert.equal(ok.whitelist.size, 2);
  assert.equal(ok.whitelist.get(LAWYER).role, "lawyer");
  assert.equal(ok.whitelist.get(STAFF).role, "staff");
});

test("STAFF_WEB_USERS 有設就只用這份名單", () => {
  const cfg = loadConfig(env({ STAFF_WEB_USERS: JSON.stringify([{ name: "X", lineUserId: STRANGER, role: "staff" }]) }));
  assert.deepEqual([...cfg.whitelist.keys()], [STRANGER]);
});

test("safeBack 只接受站內固定格式", () => {
  assert.equal(safeBack("/staff?tab=actions"), "/staff?tab=actions");
  assert.equal(safeBack(`/staff/case/${CASE}`), `/staff/case/${CASE}`);
  assert.equal(safeBack("https://evil.example"), "/staff");
  assert.equal(safeBack("//evil.example"), "/staff");
  assert.equal(safeBack("/staff?tab=x&y=1"), "/staff");
});

test("session：竄改、過期、閒置都無效", () => {
  const s = S.newSession({ lineUserId: LAWYER, role: "lawyer", name: "郭律師" }, 1000);
  const tok = S.sign(SECRET, s);
  assert.deepEqual(S.unsign(SECRET, tok), s);
  assert.equal(S.unsign(SECRET, tok.slice(0, -2) + "xx"), null);
  assert.equal(S.unsign("other-secret-other-secret-other-secret", tok), null);
  assert.ok(S.checkSession(s, 1000 + 60 * 1000));
  assert.equal(S.checkSession(s, 1000 + S.IDLE_MS + 1), null);
  assert.equal(S.checkSession({ ...s, last: 1000 + S.ABSOLUTE_MS }, 1000 + S.ABSOLUTE_MS + 1), null);
});

test("沒登入：只看到登入頁，不讀資料；POST 一律 401", async () => {
  const data = fakeData();
  let read = false;
  data.listPending = async () => {
    read = true;
    return [];
  };
  const { base, server } = await start({ env: env(), data });
  try {
    const r = await fetch(`${base}/staff`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /用 LINE 登入/);
    assert.equal(read, false);
    assert.equal(r.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    const p = await fetch(`${base}/staff/review/${PAGE}`, { method: "POST", body: new URLSearchParams({ status: "已核對正確" }) });
    assert.equal(p.status, 401);
    assert.equal(data.calls.length, 0);
    const bad = await fetch(`${base}/staff`, { headers: { cookie: "hp_staff=forged.sig" } });
    assert.match(await bad.text(), /用 LINE 登入/);
  } finally {
    server.close();
  }
});

test("LINE 登入：state/nonce、白名單、白名單外 403", async () => {
  const seen = [];
  let sub = LAWYER;
  const http = {
    post: async (url, body) => {
      seen.push([url, body]);
      if (url.includes("/token")) return { data: { id_token: "idtok" } };
      const nonce = new URLSearchParams(body).get("nonce");
      return { data: { iss: "https://access.line.me", aud: "2000000000", sub, nonce, name: "測試" } };
    },
  };
  const { base, server } = await start({ env: env(), data: fakeData(), http });
  try {
    const login = await fetch(`${base}/staff/login`, { redirect: "manual" });
    assert.equal(login.status, 302);
    const loc = new URL(login.headers.get("location"));
    assert.equal(loc.origin + loc.pathname, "https://access.line.me/oauth2/v2.1/authorize");
    assert.equal(loc.searchParams.get("redirect_uri"), "http://localhost:3999/staff/callback");
    assert.equal(loc.searchParams.get("scope"), "openid profile");
    const state = loc.searchParams.get("state");
    const oauth = getCookie(login, "hp_oauth").split(";")[0];
    assert.match(getCookie(login, "hp_oauth"), /HttpOnly/);

    // state 不符
    const bad = await quiet(() => fetch(`${base}/staff/callback?code=c&state=wrong`, { headers: { cookie: oauth }, redirect: "manual" }));
    assert.equal(bad.status, 400);
    // 沒有 oauth cookie
    const noCookie = await quiet(() => fetch(`${base}/staff/callback?code=c&state=${state}`, { redirect: "manual" }));
    assert.equal(noCookie.status, 400);

    // 正常
    const ok = await quiet(() => fetch(`${base}/staff/callback?code=c&state=${state}`, { headers: { cookie: oauth }, redirect: "manual" }));
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get("location"), "/staff");
    const sc = getCookie(ok, "hp_staff");
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Lax/);
    assert.match(sc, /Path=\/staff/);
    const verifyCall = seen.find(([u]) => u.includes("/verify"));
    assert.ok(new URLSearchParams(verifyCall[1]).get("nonce"));
    const dash = await fetch(`${base}/staff?tab=actions`, { headers: { cookie: sc.split(";")[0] } });
    assert.match(await dash.text(), /郭律師（律師）/);

    // 白名單外
    sub = STRANGER;
    const l2 = await fetch(`${base}/staff/login`, { redirect: "manual" });
    const st2 = new URL(l2.headers.get("location")).searchParams.get("state");
    const deny = await quiet(() =>
      fetch(`${base}/staff/callback?code=c&state=${st2}`, { headers: { cookie: getCookie(l2, "hp_oauth").split(";")[0] }, redirect: "manual" })
    );
    assert.equal(deny.status, 403);
    assert.equal(getCookie(deny, "hp_staff")?.includes("Max-Age=28800"), undefined);
  } finally {
    server.close();
  }
});

test("登入後：清單會跳脫 HTML；移出白名單的 session 立即失效", async () => {
  const { base, server } = await start({ env: env(), data: fakeData() });
  try {
    const { cookie } = sessionCookie(STAFF, "staff", "助理A");
    const html = await (await fetch(`${base}/staff?tab=actions`, { headers: { cookie } })).text();
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;要補正/);
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /📌 行動 <b>1<\/b>/);
    assert.match(html, /助理A（助理）/);
    const gone = sessionCookie(STRANGER, "staff", "前助理");
    assert.match(await (await fetch(`${base}/staff`, { headers: { cookie: gone.cookie } })).text(), /用 LINE 登入/);
  } finally {
    server.close();
  }
});

test("核對：沒有 CSRF 拒絕；有 CSRF 才寫，回跳只到站內", async () => {
  const data = fakeData();
  const { base, server } = await start({ env: env(), data });
  try {
    const { cookie, csrf } = sessionCookie(STAFF, "staff", "助理A");
    const noCsrf = await fetch(`${base}/staff/review/${PAGE}`, {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams({ status: "已核對正確" }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(data.calls.length, 0);

    const ok = await quiet(() =>
      fetch(`${base}/staff/review/${PAGE}`, {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ csrf, status: "已修正", note: "截止日 12/24→12/22", back: "https://evil.example" }),
        redirect: "manual",
      })
    );
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/staff");
    assert.deepEqual(data.calls[0], ["review", PAGE, "已修正", "截止日 12/24→12/22", "助理A"]);
    assert.ok(getCookie(ok, "hp_flash"));

    const h = await quiet(() =>
      fetch(`${base}/staff/hearing/${CASE}`, {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ csrf, expected: "2027-01-05T09:10:00.000+08:00", back: "/staff?tab=dates" }),
        redirect: "manual",
      })
    );
    assert.equal(h.headers.get("location"), "/staff?tab=dates");
    assert.deepEqual(data.calls[1], ["hearing", CASE, "2027-01-05T09:10:00.000+08:00"]);
  } finally {
    server.close();
  }
});

test("案件詳情：委任費只給律師看", async () => {
  const data = fakeData();
  const { base, server } = await start({ env: env(), data });
  try {
    await fetch(`${base}/staff/case/${CASE}`, { headers: { cookie: sessionCookie(STAFF, "staff", "助理A").cookie } });
    await fetch(`${base}/staff/case/${CASE}`, { headers: { cookie: sessionCookie(LAWYER, "lawyer", "郭律師").cookie } });
    assert.deepEqual(data.calls.map((c) => c[2].includeFee), [false, true]);
  } finally {
    server.close();
  }
});

// ── notion-data：寫入的防護 ──
function fakeNotion(pages) {
  const updates = [];
  return {
    updates,
    pages: {
      retrieve: async ({ page_id }) => {
        const p = pages[page_id.replace(/-/g, "")];
        if (!p) throw Object.assign(new Error("nf"), { status: 404 });
        return p;
      },
      update: async (args) => updates.push(args),
    },
    databases: { query: async () => ({ results: [], has_more: false }) },
  };
}

const rich = (s) => ({ type: "rich_text", rich_text: s ? [{ plain_text: s }] : [] });

test("setReview：只寫案件行動總表、狀態要合法、備註追加稽核行", async () => {
  const notion = fakeNotion({
    [PAGE]: { id: PAGE, parent: { database_id: ACTION_DB }, properties: { 名稱: { type: "title", title: [{ plain_text: "要補正" }] }, 核對備註: rich("舊紀錄") } },
    [CASE]: { id: CASE, parent: { database_id: CASE_DB }, properties: {} },
  });
  const d = createData({ notion, actionDb: ACTION_DB, caseDb: CASE_DB, now: () => new Date("2026-12-20T02:00:00Z") });
  const user = { name: "助理A" };
  assert.equal((await d.setReview(PAGE, { status: "刪除", user })).ok, false);
  assert.equal((await d.setReview("../x", { status: "已核對正確", user })).ok, false);
  assert.match((await d.setReview(PAGE, { status: "已修正", note: "  ", user })).error, /原值與新值/);
  assert.match((await d.setReview(CASE, { status: "已核對正確", user })).error, /不在案件行動總表/);
  assert.equal(notion.updates.length, 0);

  const r = await d.setReview(PAGE, { status: "有疑問請律師", note: "案號好像對錯案件", user });
  assert.equal(r.ok, true);
  const props = notion.updates[0].properties;
  assert.deepEqual(Object.keys(props).sort(), ["助理核對", "核對備註"].sort());
  assert.equal(props["助理核對"].status.name, "有疑問請律師");
  assert.equal(props["核對備註"].rich_text[0].text.content, "舊紀錄\n[2026-12-20 10:00 助理A] 有疑問請律師：案號好像對錯案件");
});

test("confirmHearing：只寫主案件、日期被改過就拒絕、只動已核對開庭日", async () => {
  const start = "2027-01-05T09:10:00.000+08:00";
  const notion = fakeNotion({
    [CASE]: { id: CASE, parent: { database_id: CASE_DB }, properties: { Name: { type: "title", title: [{ plain_text: "案" }] }, 下次開庭: { date: { start, end: null, time_zone: null } } } },
    [PAGE]: { id: PAGE, parent: { database_id: ACTION_DB }, properties: { 下次開庭: { date: { start } } } },
  });
  const d = createData({ notion, actionDb: ACTION_DB, caseDb: CASE_DB });
  assert.match((await d.confirmHearing(CASE, { expectedStart: "2027-01-04T09:10:00.000+08:00" })).error, /剛剛被改過/);
  assert.match((await d.confirmHearing(PAGE, { expectedStart: start })).error, /不在主案件/);
  assert.equal(notion.updates.length, 0);
  assert.equal((await d.confirmHearing(CASE, { expectedStart: start })).ok, true);
  assert.deepEqual(notion.updates[0].properties, { 已核對開庭日: { date: { start, end: null, time_zone: null } } });
});

test("getCaseDetail：不在主案件資料庫的頁面回 null", async () => {
  const notion = fakeNotion({ [PAGE]: { id: PAGE, parent: { database_id: ACTION_DB }, properties: {} } });
  const d = createData({ notion, actionDb: ACTION_DB, caseDb: CASE_DB });
  assert.equal(await d.getCaseDetail(PAGE), null);
  assert.equal(await d.getCaseDetail("nope"), null);
  assert.equal(await d.getCaseDetail(CASE), null);
});
