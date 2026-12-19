// 小幫手完整流程模擬：假的行事曆、Notion、AI、LINE，不需要任何金鑰
const test = require("node:test");
// 測試時把程式日誌靜音：子程序印大量 emoji 日誌，偶爾會干擾 node --test 的結果傳遞（Node 本身的問題）
if (!process.env.TEST_VERBOSE) for (const k of ["log", "warn", "error"]) console[k] = () => {};
const assert = require("node:assert/strict");
const path = require("node:path");

function mock(rel, exports) {
  const file = require.resolve(path.join(__dirname, "..", "assistant", rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

// ── 假資料 ──────────────────────────────────────────
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const events = [
  // 2 小時前結束 → 該問
  { id: "ev1", summary: "115訴4768 行股 言詞辯論 王小明", start: { dateTime: iso(now - 3 * 3600e3) }, end: { dateTime: iso(now - 2 * 3600e3) } },
  // 剛結束 30 分鐘 → 還不到時間
  { id: "ev2", summary: "115上72 民盈股 準備程序", start: { dateTime: iso(now - 3600e3) }, end: { dateTime: iso(now - 0.5 * 3600e3) } },
  // 取消 → 不問
  { id: "ev3", summary: "（取消）113重訴76 言詞辯論", start: { dateTime: iso(now - 5 * 3600e3) }, end: { dateTime: iso(now - 4 * 3600e3) } },
  // 不是庭期
  { id: "ev4", summary: "BNI 例會", start: { dateTime: iso(now - 5 * 3600e3) }, end: { dateTime: iso(now - 4 * 3600e3) } },
];

const logs = new Map();
let seq = 0;
const created = [];
const caseUpdates = [];
let ambiguousOnce = false;

mock("calendar.js", { isConfigured: () => true, listEvents: async () => events });
mock("store.js", {
  OPEN_STATUSES: ["已詢問", "待選案件", "草稿待確認"],
  isConfigured: () => true,
  findLogByKey: async (k) => [...logs.values()].find((l) => l.eventKey === k) || null,
  createLog: async (f) => {
    const l = { id: `log${++seq}`, rawText: "", draft: null, ...f };
    logs.set(l.id, l);
    return { ...l };
  },
  updateLog: async (id, f) => {
    const l = Object.assign(logs.get(id), f);
    return { ...l };
  },
  getLog: async (id) => ({ ...logs.get(id) }),
  listOpenLogs: async (lawyer) =>
    [...logs.values()].filter((l) => l.lawyer === lawyer && ["已詢問", "待選案件", "草稿待確認"].includes(l.status)),
  listRecentLogs: async () => [...logs.values()],
  findCasesByCaseNo: async (k) => (k === "115訴4768" ? [{ id: "case1", name: "115C001 王小明 給付價金", caseNo: "115訴4768 行股" }] : []),
  findCasesByNames: async () => [],
  getCase: async (id) => ({ id, name: "115C001 王小明 給付價金" }),
  fillCaseNoIfEmpty: async () => {},
  updateCaseNextHearing: async (id, when) => caseUpdates.push({ id, when }),
  writeHearingRecord: async (r) => {
    if (ambiguousOnce && !r.targetPageId) {
      ambiguousOnce = false;
      return { status: "ambiguous", pages: [{ id: "pA", title: "20261222-王小明-準備", url: "https://notion.so/pA" }, { id: "pB", title: "20261222-王小明-言辯", url: "https://notion.so/pB" }] };
    }
    created.push(r);
    return { status: "written", page: { id: "rec1", url: "https://notion.so/record1" }, created: !r.targetPageId, warnings: [] };
  },
});
mock("ai.js", {
  canTranscribe: () => false,
  transcribe: async () => "",
  summarizeHearing: async (hearing, raw) => ({
    opponent_points: ["對造主張已給付部分價金"],
    judge_views: ["法官要求我方說明損害計算"],
    our_response: ["我方否認收到款項"],
    todos: [{ task: "提出損害計算書狀", due_date: "2027-01-10" }],
    next_hearing: { date: "2027-01-20", time: "14:30", type: "言詞辯論" },
    other_notes: raw.includes("補充") ? "有補充" : null,
  }),
});

const { createBot } = require("../assistant");

const pushed = [];
const replied = [];
const client = {
  pushMessage: async (m) => pushed.push(m),
  replyMessage: async (m) => replied.push(m),
};
const cal = { name: "泓品-泓志", id: "cal1", lawyer: "郭律師", lineUserId: "Ukuo", notionUserId: "n1" };
const bot = createBot({ client, blobClient: {}, askable: [cal], byUser: new Map([["Ukuo", cal]]) });

const msgEvent = (text, userId = "Ukuo") => ({
  type: "message",
  replyToken: "rt",
  source: { type: "user", userId },
  message: { type: "text", text },
});
const postback = (data) => ({ type: "postback", replyToken: "rt", source: { type: "user", userId: "Ukuo" }, postback: { data } });

test("排程只問該問的那一場", async () => {
  const r = await bot.poll();
  assert.equal(r.asked, 1);
  assert.equal(logs.size, 1);
  const log = [...logs.values()][0];
  assert.equal(log.caseId, "case1");
  assert.equal(log.status, "已詢問");
  assert.equal(pushed.length, 1);
  assert.match(pushed[0].messages[0].text, /言詞辯論/);
  assert.match(pushed[0].messages[0].text, /王小明/);

  // 再跑一次不會重問
  const r2 = await bot.poll();
  assert.equal(r2.asked, 0);
  assert.equal(pushed.length, 1);
});

test("陌生人傳訊息不理會", async () => {
  const before = replied.length;
  await bot.handleEvent(msgEvent("你好", "Ustranger"));
  assert.equal(replied.length, before);
});

test("律師回覆 → 等 20 秒整理 → 草稿卡片 → 寫入 Notion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await bot.handleEvent(msgEvent("對造說已經付了一部分，法官要我們算損害"));
  await bot.handleEvent(msgEvent("補充：下次 1/20 下午兩點半言詞辯論"));
  assert.match(replied.at(-1).messages[0].text, /整理中/);

  t.mock.timers.tick(20 * 1000);
  // 讓 processReply 的非同步步驟跑完
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));

  const log = [...logs.values()][0];
  assert.equal(log.status, "草稿待確認");
  assert.match(log.rawText, /補充/);
  const card = pushed.at(-1).messages[0];
  assert.equal(card.type, "flex");
  assert.match(JSON.stringify(card), /寫入 Notion/);

  await bot.handleEvent(postback(`a=confirm&r=${log.id}`));
  assert.equal(created.length, 1);
  assert.equal(created[0].caseId, "case1");
  assert.equal(created[0].ownerId, "n1");
  assert.equal(created[0].eventId, "ev1");
  assert.match(created[0].title, /^\d{8}-王小明-言詞辯論$/);
  assert.deepEqual(caseUpdates, [], "不再更新主案件「下次開庭」");
  assert.match(replied.at(-1).messages[0].text, /下次庭期已寫在頁面最上方/);
  assert.equal(logs.get(log.id).status, "已寫入");
  assert.match(replied.at(-1).messages[0].text, /寫入/);

  // 連按第二次不會重複寫
  await bot.handleEvent(postback(`a=confirm&r=${log.id}`));
  assert.equal(created.length, 1);
});

test("同一天有好幾頁開庭記錄 → 不寫，請律師選；選了才寫入那一頁", async () => {
  const log = await require("../assistant/store").createLog({
    title: "12/22 115訴4768 準備", status: "草稿待確認", lawyer: "郭律師", caseId: "case1", eventKey: "cal|evAmb",
    draft: { opponent_points: [], judge_views: [], our_response: ["x"], todos: [], next_hearing: null, other_notes: null },
  });
  ambiguousOnce = true;
  const before = created.length;
  await bot.handleEvent(postback(`a=confirm&r=${log.id}`));
  assert.equal(created.length, before);
  assert.equal(logs.get(log.id).status, "草稿待確認");
  const msg = replied.at(-1).messages[0];
  assert.match(msg.text, /判斷不出是哪一頁/);
  const btn = msg.quickReply.items[1].action;
  await bot.handleEvent(postback(btn.data));
  assert.equal(created.length, before + 1);
  assert.equal(created.at(-1).targetPageId, "pB");
  assert.equal(logs.get(log.id).status, "已寫入");
  assert.match(replied.at(-1).messages[0].text, /既有的開庭記錄/);
});

test("沒有待回報的庭期時，訊息不會被亂記", async () => {
  await bot.handleEvent(msgEvent("今天天氣很好"));
  assert.match(replied.at(-1).messages[0].text, /沒有等待回報/);
});

test("邊界：連傳兩則都存到、整理期間按略過不會被改回、已結束的庭按鈕無效", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 造一場新的庭
  const log = await require("../assistant/store").createLog({
    title: "12/23 115上72 準備程序", status: "已詢問", lawyer: "郭律師", caseId: "case1", eventKey: "k-edge",
  });
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

  await bot.handleEvent(postback(`a=focus&r=${log.id}`));
  await bot.handleEvent(msgEvent("第一則"));
  await bot.handleEvent(msgEvent("第二則"));
  await flush();
  // 原話立刻存進紀錄（不用等 20 秒）
  assert.equal(logs.get(log.id).rawText, "第一則\n第二則");

  // 整理前律師按「這場不用記」→ 20 秒後的整理不會把狀態改回草稿
  await bot.handleEvent(postback(`a=skip&r=${log.id}`));
  t.mock.timers.tick(20 * 1000);
  await flush();
  assert.equal(logs.get(log.id).status, "略過");

  // 已略過的庭：選案件、寫入都不能用
  await bot.handleEvent(postback(`a=pick&r=${log.id}&c=case1`));
  assert.match(replied.at(-1).messages[0].text, /不能再更改/);
  const before = created.length;
  await bot.handleEvent(postback(`a=confirm&r=${log.id}`));
  assert.equal(created.length, before);
  assert.equal(logs.get(log.id).status, "略過");
});

test("debug：被拉進群組會離開；LINE 重送的事件不重複處理", async () => {
  const left = [];
  client.leaveGroup = async (id) => left.push(id);
  await bot.handleEvent({ type: "join", replyToken: "rt", source: { type: "group", groupId: "G1" } });
  assert.deepEqual(left, ["G1"]);

  const before = replied.length;
  const ev = { ...msgEvent("狀態"), webhookEventId: "dup-1" };
  await bot.handleEvent(ev);
  await bot.handleEvent(ev);
  assert.equal(replied.length, before + 1);
});

test("debug：reply 失敗時改用推播", async () => {
  const orig = client.replyMessage;
  client.replyMessage = async () => { throw new Error("Invalid reply token"); };
  const before = pushed.length;
  await bot.handleEvent(msgEvent("狀態"));
  client.replyMessage = orig;
  assert.equal(pushed.length, before + 1);
});

test("debug：草稿卡片過濾空字串（LINE 不接受空的 text）", () => {
  const card = bot.buildDraftFlex(
    { id: "x", title: "t", draft: { opponent_points: ["", "  "], judge_views: ["法官看法"], our_response: [], todos: [{ task: "" }], other_notes: " " } },
    null
  );
  const texts = [];
  const walk = (o) => { if (o && typeof o === "object") { if (o.type === "text") texts.push(o.text); Object.values(o).forEach(walk); } };
  walk(card.contents);
  assert.ok(texts.every((t) => typeof t === "string" && t.trim().length > 0));
  assert.ok(texts.includes("・法官看法"));
});

test("debug：律師正在回報 A 時，新的詢問 B 不會搶走後續訊息", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  const s = require("../assistant/store");
  const A = await s.createLog({ title: "12/24 115訴1 準備程序", status: "已詢問", lawyer: "郭律師", eventKey: "kA" });
  await bot.handleEvent(postback(`a=focus&r=${A.id}`));
  await bot.handleEvent(msgEvent("A 的第一段"));
  await flush();

  // 這時排程問了 B
  events.push({ id: "evB", summary: "115訴2 言詞辯論", start: { dateTime: new Date(Date.now() - 3 * 3600e3).toISOString() }, end: { dateTime: new Date(Date.now() - 2 * 3600e3).toISOString() } });
  await bot.poll();
  const askB = pushed.at(-1).messages[0];
  assert.match(askB.text, /上一場還沒寫入/);
  assert.match(JSON.stringify(askB.quickReply), /回報這場/);

  await bot.handleEvent(msgEvent("A 的第二段"));
  await flush();
  assert.equal(logs.get(A.id).rawText, "A 的第一段\nA 的第二段");
});
