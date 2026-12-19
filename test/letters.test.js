// 法院函文：期限推算、名稱規則、完整流程（假的 LINE、Notion、AI、Dropbox，不需要金鑰）
const test = require("node:test");
if (!process.env.TEST_VERBOSE) for (const k of ["log", "warn", "error"]) console[k] = () => {};
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const rules = require("../assistant/letter-rules");
const { createLetterFlow, COLLECT_MS } = require("../assistant/letters");
const { mergeToPdf, sniffMediaType } = require("../assistant/pdf");
const { PDFDocument } = require("pdf-lib");

// ── 期限推算 ───────────────────────────────────────
test("收受後 7 日：始日不算入，內部截止日提前 2 天", () => {
  // 2026-12-14（一）收到 → 法定末日約 12-21（一）→ 內部 12-19（六）→ 週末往前挪到 12-18（五）
  assert.deepEqual(rules.computeDeadline("2026-12-14", 7), { legal: "2026-12-21", internal: "2026-12-18" });
  // 2026-12-16（三）收到、10 日 → 12-26（六）→ 內部 12-24（四）
  assert.deepEqual(rules.computeDeadline("2026-12-16", 10), { legal: "2026-12-26", internal: "2026-12-24" });
});

test("期限很短時內部截止日不早於收文日", () => {
  assert.equal(rules.computeDeadline("2026-12-18", 1).internal, "2026-12-18");
});

test("推算只會往前、不會因假日往後延", () => {
  for (let d = 1; d <= 30; d++) {
    const r = rules.computeDeadline("2026-12-01", d);
    assert.ok(r.internal <= r.legal, `${d} 日`);
  }
});

test("不合法輸入回傳 null", () => {
  assert.equal(rules.computeDeadline("2026/12/01", 7), null);
  assert.equal(rules.computeDeadline("2026-12-01", 0), null);
  assert.equal(rules.computeDeadline("2026-12-01", 3.5), null);
});

test("每項要求：明確日期直接用、N 日推算、都沒有就留空", () => {
  assert.deepEqual(rules.resolveRequirementDeadline({ deadline_date: "2027-01-05" }, "2026-12-18"), { date: "2027-01-05", basis: "explicit" });
  const c = rules.resolveRequirementDeadline({ days_after_receipt: 5, deadline_text: "收受後5日內" }, "2026-12-14");
  assert.equal(c.basis, "computed");
  assert.equal(c.legal, "2026-12-19");
  assert.equal(rules.resolveRequirementDeadline({ deadline_text: "於下次庭期前" }, "2026-12-14").basis, "unresolved");
  assert.equal(rules.resolveRequirementDeadline({}, "2026-12-14").basis, "none");
});

test("ASSISTANT_LETTER_BUFFER_DAYS 可調、不合法用預設 2", () => {
  assert.equal(rules.bufferDays({ ASSISTANT_LETTER_BUFFER_DAYS: "3" }), 3);
  assert.equal(rules.bufferDays({ ASSISTANT_LETTER_BUFFER_DAYS: "abc" }), 2);
  assert.equal(rules.bufferDays({}), 2);
});

// ── 名稱 ─────────────────────────────────────────────
const sampleLetter = {
  is_court_letter: true,
  court: "臺灣臺北地方法院",
  division: "行股",
  clerk: null,
  issue_date: "2026-12-10",
  document_no: "北院○○115訴4768字第1號",
  case_no: "115年度訴字第4768號",
  case_reason: "給付價金",
  parties: ["王小明"],
  letter_type: "補正通知",
  requirements: [{ item: "補正委任狀正本", category: "補正", deadline_text: "於收受本通知後7日內", deadline_date: null, days_after_receipt: 7 }],
  action_subject: "委任狀",
  hearing: null,
  unrecognized: ["承辦書記官"],
};

test("收文記錄、行動、歸檔檔名", () => {
  assert.equal(rules.receiptTitle(sampleLetter, "115C001 王小明"), "20261210-115C001 王小明-補正通知");
  assert.equal(rules.actionTitle(sampleLetter), "要補正");
  assert.equal(rules.archiveFileName(sampleLetter), "115訴4768-20261210王小明法院函文.pdf");
  assert.equal(rules.receiptTitle({ ...sampleLetter, issue_date: null }, "X"), "日期未辨識-X-補正通知");
  assert.equal(rules.archiveFileName({ ...sampleLetter, case_no: null, parties: ["a/b"] }), "案號未辨識-20261210a_b法院函文.pdf");
});

test("行動名稱固定「要出狀／要補正／要陳報／要繳費」", () => {
  const l = { ...sampleLetter, requirements: [{ item: "陳報被告最新住址", category: "陳報" }], action_subject: "陳報住址" };
  assert.equal(rules.actionTitle(l), "要陳報");
  const f = { ...sampleLetter, requirements: [{ item: "繳納裁判費", category: "繳費" }], action_subject: "裁判費" };
  assert.equal(rules.actionTitle(f), "要繳費");
  assert.equal(rules.actionTitle({ requirements: [{ item: "提出答辯狀", category: "提出書狀" }] }), "要出狀");
});

test("只有補正／陳報／提出書狀／繳費才要行動", () => {
  assert.equal(rules.needsAction(sampleLetter), true);
  assert.equal(rules.needsAction({ requirements: [{ category: "其他", item: "準時到庭" }] }), false);
  assert.equal(rules.needsAction({ requirements: [] }), false);
});

test("律師進度依負責律師", () => {
  const cals = [{ lawyer: "郭律師", notionUserId: "u-kuo" }, { lawyer: "吳律師", notionUserId: "u-wu" }];
  assert.deepEqual(rules.progressFor([{ id: "u-kuo", name: "x" }], cals), { progress: "郭律處理中", certain: true });
  assert.deepEqual(rules.progressFor([{ id: "u-wu", name: "x" }], cals), { progress: "濬煬處理中", certain: true });
  assert.deepEqual(rules.progressFor([{ id: "z", name: "吳濬煬" }], []), { progress: "濬煬處理中", certain: true });
  assert.equal(rules.progressFor([{ id: "a" }, { id: "b" }], cals).progress, "律師未開始");
  assert.equal(rules.progressFor([], cals).certain, false);
  assert.equal(rules.progressFor([{ id: "z", name: "陳律師" }], cals).certain, false);
});

test("Dropbox 路徑正規化", () => {
  assert.equal(rules.normalizeDropboxFolder("/泓品/案件/A/"), "/泓品/案件/A");
  assert.equal(rules.normalizeDropboxFolder("01民事案件/115/115A001-甲-給付價金"), "/泓品法律事務所/01民事案件/115/115A001-甲-給付價金");
  assert.equal(rules.normalizeDropboxFolder("06小卷區/X", rules.caseDropboxRoot({ ASSISTANT_CASE_DROPBOX_ROOT: "/根/" })), "/根/06小卷區/X");
  assert.equal(rules.normalizeDropboxFolder("01民事案件/../x"), null);
  assert.equal(rules.normalizeDropboxFolder("https://www.dropbox.com/x"), null);
  assert.equal(rules.normalizeDropboxFolder(""), null);
});

// ── PDF ──────────────────────────────────────────────
// 1x1 PNG
const IMG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("照片＋PDF 合併成一份 PDF", async () => {
  assert.equal(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), "image/jpeg");
  const doc = await PDFDocument.create();
  doc.addPage();
  doc.addPage();
  const pdf = Buffer.from(await doc.save());
  assert.equal(sniffMediaType(pdf), "application/pdf");
  assert.equal(sniffMediaType(IMG), "image/png");
  assert.equal(sniffMediaType(Buffer.from("hello world")), null);
  const merged = await mergeToPdf([{ buffer: pdf, mediaType: "application/pdf" }, { buffer: IMG, mediaType: "image/png" }]);
  const out = await PDFDocument.load(merged);
  assert.equal(out.getPageCount(), 3);
});

// ── 完整流程 ─────────────────────────────────────────
function setup({ letter = sampleLetter, cases = [{ id: "case1", name: "115C001 王小明", caseNo: "", dropboxPath: "01民事案件/115/115C001-王小明", lawyers: [{ id: "u-kuo", name: "郭" }] }], cands = { A: [], B: [] }, dedupe = { verdict: "none" }, env = {}, today = "2026-12-14T12:00:00+08:00" } = {}) {
  const pushes = [];
  const replies = [];
  const calls = { receipts: [], actions: [], uploads: [], progress: [], nextHearing: [], caseNoFill: [], appends: [], dues: [] };
  const client = { pushMessage: async ({ to, messages }) => pushes.push({ to, messages }) };
  const blobClient = { getMessageContent: async () => Readable.from([IMG]) };
  const reply = async (event, messages) => replies.push([].concat(messages));
  const safePush = async (to, t) => pushes.push({ to, messages: [{ type: "text", text: t }] });
  const store = {
    findCasesByCaseNo: async (k) => (k === "115訴4768" ? cases : []),
    findCasesByNames: async () => [],
    findCasesByClientNames: async () => [],
    getCase: async (id) => cases.find((c) => c.id === id) || { id, name: "選的案件", lawyers: [] },
    fillCaseNoIfEmpty: async (id, no) => calls.caseNoFill.push([id, no]),
    listDedupeCandidates: async () => cands,
    appendToKeyPoints: async (id, lines) => (calls.appends.push({ id, lines }), { status: "appended", verified: true }),
    updateActionDue: async (id, d) => calls.dues.push([id, d]),
    createReceiptRecord: async (r) => (calls.receipts.push(r), { id: "rcpt1", url: "https://notion.so/rcpt1" }),
    createLetterAction: async (r) => (calls.actions.push(r), { id: "act1", url: "https://notion.so/act1", verified: true }),
    updateActionProgress: async (...a) => calls.progress.push(a),
    updateCaseNextHearing: async (...a) => calls.nextHearing.push(a),
  };
  const ai = { extractCourtLetter: async () => JSON.parse(JSON.stringify(letter)), matchExistingAction: async () => dedupe };
  const dropbox = { uploadFile: async (path, buf) => (calls.uploads.push({ path, size: buf.length }), { path_display: path }) };
  const calendars = [{ lawyer: "郭律師", notionUserId: "u-kuo", lineUserId: "Ukuo", letters: true }];
  const flow = createLetterFlow({
    client, blobClient, reply, safePush, calendars, store, ai, dropbox, now: () => new Date(today),
    env: { ASSISTANT_LETTER_DRYRUN: "0", DROPBOX_APP_KEY: "k", DROPBOX_APP_SECRET: "s", DROPBOX_REFRESH_TOKEN: "r", ...env },
  });
  return { flow, pushes, replies, calls };
}

const fileEvent = (userId = "Ukuo", id = "m1") => ({
  type: "message",
  replyToken: "rt",
  timestamp: Date.parse("2026-12-14T10:00:00+08:00"),
  source: { type: "user", userId },
  message: { type: "image", id },
});

async function flush(n = 30) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

async function sendAndProcess(t, ctx, events) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const e of events) await ctx.flow.receiveFile(e);
  t.mock.timers.tick(COLLECT_MS);
  await flush();
}

const allText = (pushes) => pushes.flatMap((p) => p.messages.map((m) => m.text || "")).join("\n");

test("補正函文：比對到一件 → 歸檔、收文記錄、新增行動", async (t) => {
  const ctx = setup();
  await sendAndProcess(t, ctx, [fileEvent("Ukuo", "m1"), fileEvent("Ukuo", "m2")]);
  assert.equal(ctx.replies.length, 1, "多頁只回一次「收到」");
  assert.equal(ctx.calls.uploads[0].path, "/泓品法律事務所/01民事案件/115/115C001-王小明/115訴4768-20261210王小明法院函文.pdf");
  assert.equal(ctx.calls.receipts[0].title, "20261210-115C001 王小明-補正通知");
  assert.equal(ctx.calls.receipts[0].receiptISO, "2026-12-14");
  const a = ctx.calls.actions[0];
  assert.equal(a.title, "要補正");
  assert.equal(a.dueISO, "2026-12-18"); // 12/14 + 7 = 12/21 → 提前 2 天 12/19（六）→ 12/18（五）
  assert.equal(a.progress, "郭律處理中");
  assert.equal(a.computed, true);
  assert.deepEqual(a.ownerIds, ["u-kuo"]);
  assert.deepEqual(ctx.calls.caseNoFill[0], ["case1", "115訴4768"]);
  const out = allText(ctx.pushes);
  assert.match(out, /新建「要補正」 https:\/\/notion.so\/act1/);
  assert.match(out, /以 LINE 收文日推算/);
  assert.match(out, /未辨識欄位：承辦書記官/);
});

test("測試模式：完全不寫入，只回覆預計內容", async (t) => {
  const ctx = setup({ env: { ASSISTANT_LETTER_DRYRUN: undefined } });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.uploads.length, 0);
  assert.equal(ctx.calls.receipts.length, 0);
  assert.equal(ctx.calls.actions.length, 0);
  assert.equal(ctx.calls.caseNoFill.length, 0);
  const out = allText(ctx.pushes);
  assert.match(out, /測試模式/);
  assert.match(out, /預計新建「要補正」/);
  assert.match(out, /截止日期：2026-12-18/);
});

test("已有對應行動 → 不新建，只在行動重點追加要求、依據、期限", async (t) => {
  const ctx = setup({ cands: { A: [{ id: "old1", title: "要補正", url: "https://notion.so/old1", due: "2026-12-30" }], B: [] }, dedupe: { verdict: "same", action_id: "old1", reason: "同一件" } });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.actions.length, 0);
  assert.equal(ctx.calls.receipts.length, 1);
  assert.equal(ctx.calls.appends[0].id, "old1");
  assert.match(ctx.calls.appends[0].lines[0], /^補正委任狀正本｜依據：北院.+ 2026-12-10｜期限：截止 2026-12-18（推算，請核對送達日）$/);
  const out = allText(ctx.pushes);
  assert.match(out, /追加到既有行動「要補正」/);
  // 新期限 12/18 比原截止日 12/30 早 → 欄位不改，問
  assert.match(out, /欄位沒有改，要改嗎/);
  assert.equal(ctx.calls.dues.length, 0);
  const btn = ctx.pushes.flatMap((p) => p.messages).find((m) => m.quickReply).quickReply.items[0].action;
  await ctx.flow.handlePostback({ source: { userId: "Ukuo" } }, new URLSearchParams(btn.data));
  assert.deepEqual(ctx.calls.dues[0], ["old1", "2026-12-18"]);
});

test("不確定是否同一件 → 不建、待確認；按「新建行動」才建", async (t) => {
  const ctx = setup({ cands: { A: [], B: [{ id: "old1", title: "要陳報", url: "u" }] }, dedupe: { verdict: "unsure", action_id: "old1", reason: "事項不同" } });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.actions.length, 0);
  assert.match(allText(ctx.pushes), /待確認：事項不同/);
  const msg = ctx.pushes.flatMap((p) => p.messages).find((m) => m.quickReply);
  const data = msg.quickReply.items.find((i) => i.action.label === "新建行動").action.data;
  await ctx.flow.handlePostback({ source: { userId: "Ukuo" } }, new URLSearchParams(data));
  assert.equal(ctx.calls.actions.length, 1);
  // 同一個按鈕再按一次 → 失效
  await ctx.flow.handlePostback({ source: { userId: "Ukuo" } }, new URLSearchParams(data));
  assert.equal(ctx.calls.actions.length, 1);
});

test("發文日後已有行動頁但 AI 說無關 → 規則視為已有，待確認不建", async (t) => {
  const ctx = setup({ cands: { A: [{ id: "x1", title: "要出狀", url: "u" }], B: [] }, dedupe: { verdict: "none", action_id: null, reason: "" } });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.actions.length, 0);
  assert.equal(ctx.calls.appends.length, 0);
  assert.match(allText(ctx.pushes), /待確認：發文日後已經有行動或研究頁/);
});

test("期限已過且沒有行動 → 不建，問", async (t) => {
  const ctx = setup({ today: "2026-12-20T09:00:00+08:00" });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.actions.length, 0);
  assert.match(allText(ctx.pushes), /期限 2026-12-18 已經過了/);
});

test("查重決策", () => {
  assert.equal(rules.decideDedupe({}).kind, "create");
  assert.equal(rules.decideDedupe({ B: [{ id: "b" }], dup: { verdict: "none" } }).kind, "create");
  assert.equal(rules.decideDedupe({ B: [{ id: "b" }], dup: { verdict: "same", action_id: "b" } }).kind, "append");
  assert.equal(rules.decideDedupe({ B: [{ id: "b" }], dup: { verdict: "same", action_id: "zzz" } }).kind, "create");
  assert.equal(rules.decideDedupe({ A: [{ id: "a" }], dup: { verdict: "none" } }).kind, "pending");
  assert.equal(rules.decideDedupe({ A: [{ id: "a" }], dup: { verdict: "unsure", action_id: "a" } }).hit.id, "a");
});

test("多件候選 → 不寫入，請傳送者選；選了才處理", async (t) => {
  const cases = [
    { id: "c1", name: "A案", dropboxPath: "/A", lawyers: [] },
    { id: "c2", name: "B案", dropboxPath: "/B", lawyers: [] },
  ];
  const ctx = setup({ cases });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.receipts.length, 0);
  const msg = ctx.pushes.flatMap((p) => p.messages).find((m) => m.quickReply);
  assert.equal(msg.quickReply.items.length, 3); // 兩件＋都不是
  await ctx.flow.handlePostback({ source: { userId: "Ukuo" } }, new URLSearchParams(msg.quickReply.items[1].action.data));
  await flush();
  assert.equal(ctx.calls.receipts[0].caseId, "c2");
  // 負責律師沒填 → 律師未開始，並問要交給誰
  assert.equal(ctx.calls.actions[0].progress, "律師未開始");
  assert.match(allText(ctx.pushes), /要交給誰/);
});

test("其他人不能按別人的候選按鈕", async (t) => {
  const ctx = setup({ cases: [{ id: "c1", name: "A" }, { id: "c2", name: "B" }] });
  await sendAndProcess(t, ctx, [fileEvent()]);
  const msg = ctx.pushes.flatMap((p) => p.messages).find((m) => m.quickReply);
  await ctx.flow.handlePostback({ source: { userId: "Uother" } }, new URLSearchParams(msg.quickReply.items[0].action.data));
  assert.equal(ctx.calls.receipts.length, 0);
});

test("找不到案件 → 等關鍵字；關鍵字找到一件就處理", async (t) => {
  const ctx = setup({ cases: [] });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.match(allText(ctx.pushes), /找不到對應的主案件/);
  assert.equal(await ctx.flow.handleText({ source: { userId: "Ukuo" } }, "王小明"), true);
  // 假 store 的 findCasesByNames 回傳空 → 還在等關鍵字
  assert.equal(ctx.calls.receipts.length, 0);
  // 沒在等關鍵字的人，文字不攔截
  assert.equal(await ctx.flow.handleText({ source: { userId: "Uother" } }, "隨便"), false);
});

test("純開庭通知：只建收文記錄，提醒確認行事曆，不改下次開庭", async (t) => {
  const hearingLetter = {
    ...sampleLetter,
    letter_type: "開庭通知",
    requirements: [{ item: "準時到庭", category: "其他", deadline_text: null, deadline_date: null, days_after_receipt: null }],
    action_subject: null,
    hearing: { date: "2027-01-12", time: "14:30", type: "言詞辯論", courtroom: "第五法庭" },
  };
  const ctx = setup({ letter: hearingLetter });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.receipts.length, 1);
  assert.equal(ctx.calls.actions.length, 0);
  const out = allText(ctx.pushes);
  assert.match(out, /行動：不需行動/);
  assert.match(out, /請確認行事曆/);
  assert.match(out, /由工作追蹤排程更新/);
  assert.equal(ctx.pushes.flatMap((p) => p.messages).some((m) => m.quickReply), false, "不再有更新下次開庭按鈕");
  assert.equal(ctx.calls.nextHearing.length, 0);
});

test("不是函文 → 不處理", async (t) => {
  const ctx = setup({ letter: { is_court_letter: false } });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.equal(ctx.calls.receipts.length, 0);
  assert.match(allText(ctx.pushes), /不是法院函文/);
});

test("助理傳的函文，律師另收一份", async (t) => {
  const ctx = setup();
  await sendAndProcess(t, ctx, [fileEvent("Ustaff")]);
  assert.ok(ctx.pushes.some((p) => p.to === "Ustaff"));
  assert.ok(ctx.pushes.some((p) => p.to === "Ukuo" && /助理傳來的函文/.test(p.messages[0].text)));
});

test("主案件沒填 Dropbox 路徑 → 放待歸檔資料夾並提醒", async (t) => {
  const ctx = setup({ cases: [{ id: "c1", name: "A", dropboxPath: "", lawyers: [] }] });
  await sendAndProcess(t, ctx, [fileEvent()]);
  assert.match(ctx.calls.uploads[0].path, /_法院函文待歸檔\//);
  assert.match(allText(ctx.pushes), /沒有填「Dropbox路徑」/);
});

test("只收 PDF／IMG／PNG 檔案", () => {
  const { flow } = setup();
  assert.equal(flow.accepts({ type: "image" }), true);
  assert.equal(flow.accepts({ type: "file", fileName: "通知.PDF" }), true);
  assert.equal(flow.accepts({ type: "file", fileName: "x.docx" }), false);
  assert.equal(flow.accepts({ type: "text" }), false);
});

// ── 範本版面：插在分隔線（錨點）後面、原本的空白項目保留 ──
test("照行動範本建頁：新項目插在錨點後，空白項目不動", () => {
  const store = require("../assistant/store");
  const rtx = (s) => [{ plain_text: s, href: null, annotations: { bold: false, color: "default" } }];
  // 模擬 Notion API 讀回來的「行動預設範本」
  const apiBlocks = [
    { type: "paragraph", paragraph: { rich_text: [], color: "default" } },
    {
      type: "callout",
      callout: { rich_text: rtx("行動重點"), icon: { type: "emoji", emoji: "💡" }, color: "green_background" },
      children: [
        { type: "divider", divider: {} },
        { type: "numbered_list_item", numbered_list_item: { rich_text: [], color: "default" } },
      ],
    },
    {
      type: "callout",
      callout: { rich_text: rtx("細節待辦事項"), icon: { type: "emoji", emoji: "💡" }, color: "purple_background" },
      children: [
        { type: "divider", divider: {} },
        { type: "to_do", to_do: { rich_text: [], checked: false, color: "default" } },
      ],
    },
    { type: "image", image: {} }, // 不支援的類型略過
  ];
  const blocks = apiBlocks.map(store.toCreatable).filter(Boolean);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[1].callout.icon.emoji, "💡");
  const item = { type: "numbered_list_item", numbered_list_item: { rich_text: [] } };
  const todo = { type: "to_do", to_do: { rich_text: [], checked: false } };
  assert.equal(store.insertIntoCallout(blocks, "行動重點", [item]), true);
  assert.equal(store.insertIntoCallout(blocks, "待辦", [todo, todo]), true);
  assert.equal(store.insertIntoCallout(blocks, "不存在", [item]), false);
  const key = blocks[1].callout.children.map((b) => b.type);
  assert.deepEqual(key, ["divider", "numbered_list_item", "numbered_list_item"]);
  assert.equal(blocks[1].callout.children[1], item, "新項目在分隔線正後方");
  assert.deepEqual(blocks[2].callout.children.map((b) => b.type), ["divider", "to_do", "to_do", "to_do"]);
  assert.equal(blocks[2].callout.children[3].to_do.rich_text.length, 0, "原本的空白待辦還在最後");
});
