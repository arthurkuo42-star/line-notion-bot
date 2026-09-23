// 離線測試：不連網、不需要任何 token。
// 用假的 fetch 模擬 Notion 記帳庫 schema 與 Anthropic 回應，檢查實際送出的請求內容。
// 用法：node scripts/dry-run.js
process.env.NOTION_TOKEN = "dry";
process.env.NOTION_EXPENSE_DATABASE_ID = "dry";
process.env.ANTHROPIC_API_KEY = "dry";

const assert = require("assert");
const path = require("path");
const root = path.join(__dirname, "..");

// ── 假 Notion：記帳庫 schema（2026-09-24 實際欄位）──────────
const opts = (names) => ({ options: names.map((name) => ({ name })) });
const schema = {
  名稱: { type: "title" },
  金額: { type: "number" },
  類型: { type: "select", select: opts(["支出", "收入", "轉帳", "投資", "刷卡紀錄-支出", "現金記錄-支出"]) },
  分類: { type: "select", select: opts(["生活", "保險", "交通", "稅費", "BNI", "精品", "旅遊", "懷孕/母嬰", "事務所"]) },
  "帳戶/負債": { type: "select", select: opts(["信用卡-玉山", "現金/活存"]) },
  付款日: { type: "date" },
  請款狀態: { type: "status", status: opts(["未請款", "不需請款", "已請款"]) },
  備註: { type: "rich_text" },
  固定每月: { type: "checkbox" },
};

// Notion 回傳頁面時把寫入的 properties 轉成讀取格式，供 readExpenseProps 使用
function echoPage(props) {
  const out = {};
  for (const [k, v] of Object.entries(props)) {
    if (v.title) out[k] = { type: "title", title: v.title.map((t) => ({ plain_text: t.text.content })) };
    else if (v.rich_text) out[k] = { type: "rich_text", rich_text: v.rich_text.map((t) => ({ plain_text: t.text.content })) };
    else if (v.select) out[k] = { type: "select", select: v.select };
    else if (v.status) out[k] = { type: "status", status: v.status };
    else if (v.date) out[k] = { type: "date", date: v.date };
    else if ("number" in v) out[k] = { type: "number", number: v.number };
  }
  return { id: "dry-page", url: "dry-url", properties: out };
}

const created = [];
const json = (obj) =>
  new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });

const notionFetch = async (url, init) => {
  const method = init.method.toLowerCase();
  if (method === "get" && url.includes("/databases/")) return json({ properties: schema });
  if (method === "post" && /\/pages$/.test(url)) {
    const props = JSON.parse(init.body).properties;
    created.push(props);
    return json(echoPage(props));
  }
  throw new Error(`unexpected Notion ${init.method} ${url}`);
};

// 套件的 exports.Client 是唯讀 getter，改用換掉 require cache 的方式注入假 fetch
const notionPath = require.resolve("@notionhq/client", { paths: [root] });
const nc = require(notionPath);
const OrigNotion = nc.Client;
require.cache[notionPath].exports = {
  ...nc,
  Client: class extends OrigNotion {
    constructor(o) {
      super({ ...o, fetch: notionFetch });
    }
  },
};

// ── 假 Anthropic：記錄請求，回傳預先準備的 JSON ────────────
const anthropicRequests = [];
let nextReply = {};
const anthropicPath = require.resolve("@anthropic-ai/sdk", { paths: [root] });
const Anthropic = require(anthropicPath);
const OrigAnthropic = Anthropic.default || Anthropic;
class FakeAnthropic extends OrigAnthropic {
  constructor(o) {
    super({
      ...o,
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        anthropicRequests.push(body);
        return json({
          id: "msg_dry",
          type: "message",
          role: "assistant",
          model: body.model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(nextReply) }],
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
  }
}
require.cache[anthropicPath].exports = Object.assign(FakeAnthropic, { default: FakeAnthropic });

const n = require(path.join(root, "notion.js"));
const c = require(path.join(root, "claude.js"));

(async () => {
  // 1. 選項從 schema 讀出
  const options = await n.getExpenseOptions();
  assert.deepStrictEqual(options.accounts, ["信用卡-玉山", "現金/活存"]);

  // 2. 寫入時略過不存在的欄位/選項，日期併入付款日
  const page = await n.createExpensePage({
    title: "玉山帳單", amount: 101924, type: "亂填", category: "信用卡帳單",
    account: "信用卡-玉山", date: "2026-09-13", dueDate: "2026-09-29", note: "t",
  });
  const props = created.at(-1);
  assert.ok(!("日期" in props) && !("是否已入帳" in props), "不應寫入已刪除的欄位");
  assert.ok(!("分類" in props), "無效分類應略過");
  assert.strictEqual(props["類型"].select.name, "支出", "無效類型應退回支出");
  assert.strictEqual(props["付款日"].date.start, "2026-09-29", "帳單以繳款截止日為付款日");

  // 3. 卡片讀回的是實際寫入值
  const shown = n.readExpenseProps(page);
  assert.strictEqual(shown.category, null);
  assert.strictEqual(shown.payDate, "2026-09-29");
  assert.strictEqual(shown.account, "信用卡-玉山");

  // 4. structured outputs 請求形狀
  nextReply = { title: "婉瑜香腸", amount: 5010, type: "支出", category: "生活", account: null, date: "2026-09-24", note: null };
  const parsed = await c.parseExpenseFromText("婉瑜香腸5010元", options);
  assert.strictEqual(parsed.amount, 5010);
  const req = anthropicRequests.at(-1);
  assert.strictEqual(req.output_config.format.type, "json_schema");
  const s = req.output_config.format.schema;
  assert.strictEqual(s.additionalProperties, false);
  assert.deepStrictEqual(s.required.sort(), Object.keys(s.properties).sort(), "所有欄位都必須列入 required");
  assert.deepStrictEqual(s.properties.category.anyOf[0].enum, options.categories, "分類 enum 來自 schema");

  // 5. 讀不到選項時退回自由字串（不能送出空 enum）
  await c.parseExpenseFromText("午餐 150", {});
  assert.ok(!("enum" in anthropicRequests.at(-1).output_config.format.schema.properties.type.anyOf[0]));

  // 6. 圖片辨識與待辦判斷也走 structured outputs
  nextReply = { is_expense: false, title: "", amount: null, type: null, category: null, account: null, date: null, due_date: null, note: null };
  await c.parseInvoiceFromFile(Buffer.from("x"), "image/jpeg", options);
  assert.strictEqual(anthropicRequests.at(-1).messages[0].content[0].type, "image");
  nextReply = { is_task: true, title: "開庭", due_date: "2026-10-01" };
  assert.strictEqual((await c.parseTaskFromMessage("10/1 開庭")).title, "開庭");

  console.log("✅ dry-run 全部通過，模型：", req.model);
})().catch((e) => {
  console.error("❌", e);
  process.exit(1);
});
