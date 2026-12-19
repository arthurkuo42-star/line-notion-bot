// 開庭記錄寫入：先找既有頁、多頁判斷、模板兩欄版面的插入位置、律師口述插到最上方
// 用假的 Notion SDK 與 axios，不需要金鑰
const test = require("node:test");
if (!process.env.TEST_VERBOSE) for (const k of ["log", "warn", "error"]) console[k] = () => {};
const assert = require("node:assert/strict");

process.env.NOTION_ACTION_DB_ID = "actiondb";
process.env.NOTION_HEARING_TEMPLATE_ID = "tpl";

// ── 假 Notion ───────────────────────────────────────
const fake = { pages: [], children: new Map(), appends: [], raw: [], created: [], updated: [], rawFail: false };
const blk = (id, type, text, extra = {}) => ({ id, type, has_children: false, [type]: { rich_text: text ? [{ plain_text: text }] : [], ...extra } });
function setChildren(id, list) {
  fake.children.set(id, list);
}
// 模板版面：兩欄（對造／法官）＋我方回覆＋接下來要做的事
function templatePage(pid) {
  setChildren(pid, [
    { id: `${pid}-cols`, type: "column_list", has_children: true, column_list: {} },
    { ...blk(`${pid}-green`, "callout", "我方回覆"), has_children: true },
    { ...blk(`${pid}-purple`, "callout", "接下來要做的事"), has_children: true },
  ]);
  setChildren(`${pid}-cols`, [
    { id: `${pid}-c1`, type: "column", has_children: true, column: {} },
    { id: `${pid}-c2`, type: "column", has_children: true, column: {} },
  ]);
  setChildren(`${pid}-c1`, [{ ...blk(`${pid}-orange`, "callout", "對造攻擊的點"), has_children: true }]);
  setChildren(`${pid}-c2`, [{ ...blk(`${pid}-pink`, "callout", "法官想法"), has_children: true }]);
  for (const c of ["orange", "pink", "green", "purple"]) {
    setChildren(`${pid}-${c}`, [blk(`${pid}-${c}-div`, "divider"), blk(`${pid}-${c}-p`, "paragraph", "")]);
  }
}

class Client {
  constructor() {
    this.databases = {
      query: async ({ filter }) => {
        const date = filter.and?.find((f) => f.property === "紀錄日期")?.date?.equals;
        const caseId = filter.and?.find((f) => f.property === "案件")?.relation?.contains;
        return { results: fake.pages.filter((p) => p.date === date && p.caseId === caseId).map((p) => ({ id: p.id, url: `https://notion.so/${p.id}`, properties: { 名稱: { type: "title", title: [{ plain_text: p.title }] } } })) };
      },
    };
    this.blocks = {
      children: {
        list: async ({ block_id }) => ({ results: fake.children.get(block_id) || [], has_more: false }),
        append: async (args) => {
          fake.appends.push(args);
          return {};
        },
      },
    };
    this.pages = {
      create: async (args) => {
        fake.created.push(args);
        return { id: "fallback1", url: "https://notion.so/fallback1" };
      },
      update: async (args) => fake.updated.push(args),
      retrieve: async ({ page_id }) => ({ id: page_id, url: `https://notion.so/${page_id}`, properties: {} }),
    };
  }
}
const path = require("node:path");
function mockModule(name, exports) {
  const file = require.resolve(name, { paths: [path.join(__dirname, "..")] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
mockModule("@notionhq/client", { Client });
const axiosMock = async (cfg) => {
  fake.raw.push(cfg);
  if (cfg.method === "patch" && fake.rawFail) throw Object.assign(new Error("bad"), { response: { data: { message: "position not supported" } } });
  if (cfg.method === "post" && cfg.url.endsWith("/pages")) {
    templatePage("new1");
    return { data: { id: "new1", url: "https://notion.so/new1" } };
  }
  return { data: {} };
};
mockModule("axios", Object.assign(axiosMock, { post: axiosMock, default: axiosMock }));

const store = require("../assistant/store");

const draft = {
  opponent_points: ["對造主張已清償"],
  judge_views: ["法官要求補匯款紀錄"],
  our_response: ["我方否認"],
  todos: [{ task: "陳報匯款紀錄", due_date: "2027-01-05" }],
  next_hearing: { date: "2027-01-20", time: "14:30", type: "言詞辯論" },
  other_notes: null,
};

function reset() {
  Object.assign(fake, { pages: [], children: new Map(), appends: [], raw: [], created: [], updated: [], rawFail: false });
}

test("既有頁（建檔排程建的）：寫進那一頁，四段插在分隔線後，口述插到最上方，不加 EventID", async () => {
  reset();
  fake.pages.push({ id: "p1", title: "20261222-王小明-準備", date: "2026-12-22", caseId: "case1" });
  templatePage("p1");
  const r = await store.writeHearingRecord({ caseId: "case1", dateISO: "2026-12-22", eventId: "ev1", type: "準備", title: "x", ownerId: "u", draft, rawText: "原話內容" });
  assert.equal(r.status, "written");
  assert.equal(r.created, false);
  assert.equal(r.page.id, "p1");
  assert.deepEqual(r.warnings, []);
  // 兩欄裡的 callout 也找得到，插在分隔線後面
  const byTarget = Object.fromEntries(fake.appends.map((a) => [a.block_id, a]));
  assert.equal(byTarget["p1-orange"].after, "p1-orange-div");
  assert.equal(byTarget["p1-pink"].after, "p1-pink-div");
  assert.equal(byTarget["p1-green"].after, "p1-green-div");
  assert.equal(byTarget["p1-purple"].children[0].type, "to_do");
  // 口述：新版 API、position start
  const prepend = fake.raw.find((c) => c.method === "patch");
  assert.equal(prepend.url, "https://api.notion.com/v1/blocks/p1/children");
  assert.deepEqual(prepend.data.position, { type: "start" });
  assert.equal(prepend.headers["Notion-Version"], "2025-09-03");
  const oral = prepend.data.children[0];
  assert.equal(oral.callout.rich_text[0].text.content, "律師口述（泓品小幫手）");
  assert.equal(oral.callout.children[0].paragraph.rich_text[0].text.content, "下次開庭（律師口述）：2027-01-20 14:30 言詞辯論");
  // 既有頁不加 EventID、不新建
  assert.equal(fake.appends.some((a) => a.block_id === "p1"), false);
  assert.equal(fake.raw.some((c) => c.method === "post"), false);
});

test("同一天多頁：用 EventID 行判斷", async () => {
  reset();
  fake.pages.push({ id: "pA", title: "20261222-王小明-準備", date: "2026-12-22", caseId: "case1" });
  fake.pages.push({ id: "pB", title: "20261222-王小明-準備", date: "2026-12-22", caseId: "case1" });
  setChildren("pA", [blk("a1", "paragraph", "EventID: other @ 2026-12-22")]);
  setChildren("pB", [blk("b1", "paragraph", "EventID: ev9 @ 2026-12-22")]);
  const pick = await store.pickHearingPage(await store.findHearingPages("case1", "2026-12-22"), { eventId: "ev9", type: "準備" });
  assert.equal(pick.page.id, "pB");
});

test("同一天多頁：EventID 判斷不了就看庭別；都判斷不了 → 不寫", async () => {
  reset();
  fake.pages.push({ id: "pA", title: "20261222-王小明-準備", date: "2026-12-22", caseId: "case1" });
  fake.pages.push({ id: "pB", title: "20261222-王小明-調解", date: "2026-12-22", caseId: "case1" });
  const pick = await store.pickHearingPage(await store.findHearingPages("case1", "2026-12-22"), { eventId: "evX", type: "調解" });
  assert.equal(pick.page.id, "pB");

  fake.pages[1].title = "20261222-王小明-準備";
  const r = await store.writeHearingRecord({ caseId: "case1", dateISO: "2026-12-22", eventId: "evX", type: "準備", title: "x", draft, rawText: "" });
  assert.equal(r.status, "ambiguous");
  assert.equal(r.pages.length, 2);
  assert.equal(fake.appends.length, 0, "沒有寫入任何東西");
});

test("找不到既有頁：用模板新建（新版 API），補設律師進度，最底加 EventID", async () => {
  reset();
  const r = await store.writeHearingRecord({ caseId: "case1", dateISO: "2026-12-22", eventId: "ev1", type: "準備", title: "20261222-王小明-準備", ownerId: "u-kuo", draft, rawText: "x" });
  assert.equal(r.created, true);
  assert.equal(r.page.id, "new1");
  const post = fake.raw.find((c) => c.method === "post");
  assert.deepEqual(post.data.template, { type: "template_id", template_id: "tpl" });
  assert.equal(post.data.properties["名稱"].title[0].text.content, "20261222-王小明-準備");
  assert.equal(post.data.properties["律師進度"].status.name, "律師未開始");
  assert.deepEqual(post.data.properties["負責人"], { people: [{ id: "u-kuo" }] });
  assert.equal(post.data.properties["備註"], undefined, "備註不填");
  assert.equal(fake.updated[0].properties["律師進度"].status.name, "律師未開始");
  const last = fake.appends.at(-1);
  assert.equal(last.block_id, "new1");
  assert.equal(last.children[0].paragraph.rich_text[0].text.content, "EventID: ev1 @ 2026-12-22");
});

test("新版 API 不接受插到最上方 → 放最下方並回報", async () => {
  reset();
  fake.rawFail = true;
  fake.pages.push({ id: "p1", title: "t", date: "2026-12-22", caseId: "case1" });
  templatePage("p1");
  const r = await store.writeHearingRecord({ caseId: "case1", dateISO: "2026-12-22", eventId: "ev1", type: "準備", title: "x", draft, rawText: "" });
  assert.match(r.warnings.join(), /沒辦法插到最上方/);
  assert.ok(fake.appends.some((a) => a.block_id === "p1" && a.children[0].type === "callout"));
});

test("律師沒提下次庭期 → 寫「未提及」", () => {
  assert.equal(store.nextHearingLine({ next_hearing: null }), "下次開庭（律師口述）：未提及");
  assert.equal(store.nextHearingLine({ next_hearing: { date: "2027-01-20", time: null, type: null } }), "下次開庭（律師口述）：2027-01-20");
});
