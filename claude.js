const Anthropic = require("@anthropic-ai/sdk");

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// 需支援 structured outputs 的模型（Sonnet 5 / Opus 5 / Haiku 4.5 等）；Sonnet 4.6 不支援
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5";

// 記帳選項由 notion.getExpenseOptions() 即時帶入（types / categories / accounts），
// 並寫進 JSON schema 的 enum，AI 只能從資料庫現有選項挑。以下是各欄位的判斷提示。
const EXPENSE_HINTS = `判斷提示：
- 類型：信用卡「月帳單」、貸款繳款單、一般消費→支出；單筆「刷卡簽單/刷卡消費明細」→刷卡紀錄-支出；現金收據→現金記錄-支出；收款/薪資/退款→收入。
- 分類：水電瓦斯電信/餐飲/一般消費→生活；停車加油過路→交通；各類保費→保險；所得稅牌照稅房屋稅→稅費；BNI相關費用→BNI；名牌精品→精品；機票住宿行程→旅遊；產檢/母嬰用品→懷孕/母嬰；事務所房租/文具/營運費用→事務所。信用卡月帳單通常沒有單一分類，填 null。
- 帳戶/負債：信用卡帳單或刷卡簽單看發卡銀行（例：玉山→信用卡-玉山）；房貸/青創/車貸繳款單對應貸款項目；看不出來填 null。`;

function todayInTaipei() {
  return new Date().toLocaleDateString("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
  });
}

// ── JSON schema 小工具 ────────────────────────────────
const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const nullableDate = (description) =>
  nullable({ type: "string", format: "date", description });
// 選項清單有值就限定 enum；讀不到 schema（空清單）就退回自由字串，寫入時再由 notion.js 過濾
const optionField = (list, description) =>
  nullable(list && list.length ? { type: "string", enum: list, description } : { type: "string", description });

function objectSchema(properties) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function expenseFields(options = {}) {
  return {
    title: { type: "string", description: "店家或項目名稱，20字以內" },
    amount: nullable({ type: "number", description: "總金額，只填數字" }),
    type: optionField(options.types, "類型"),
    category: optionField(options.categories, "分類"),
    account: optionField(options.accounts, "帳戶/負債"),
  };
}

// structured outputs：回應保證符合 schema，不必再用正則硬抓 JSON
async function callStructured(content, schema, label) {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    // 抽欄位屬簡單任務，低 effort 省時省錢
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    messages: [{ role: "user", content }],
  });

  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
    throw new Error(`${label}：模型未完成回應（${response.stop_reason}）`);
  }
  const text = response.content.find((b) => b.type === "text")?.text || "";
  console.log(`${label}回應：`, text.slice(0, 500));
  return JSON.parse(text);
}

// ── 文字訊息：判斷待辦/備忘（原有功能）─────────────────
const TASK_SCHEMA = objectSchema({
  is_task: { type: "boolean", description: "是否為待辦事項" },
  title: nullable({ type: "string", description: "待辦名稱，50字以內；備忘填 null" }),
  due_date: nullableDate("截止日期；沒提到填 null"),
});

async function parseTaskFromMessage(message) {
  return callStructured(
    `你是一個法律事務所助理，負責判斷訊息類型並萃取資訊。

今天是：${todayInTaipei()}

請判斷以下訊息是否為「待辦事項」：
- 待辦事項：包含需要完成的任務、行動、提醒、截止日期等
- 備忘筆記：單純的記錄、想法、資訊、沒有明確任務的文字

若是待辦事項，萃取簡潔的任務名稱；有提到日期請推算成截止日期。

訊息內容：${message}`,
    TASK_SCHEMA,
    "待辦判斷"
  );
}

// ── 圖片/PDF：辨識是否為發票/繳款單並抽取欄位 ───────────
// buffer: 檔案內容；mimeType: image/* 或 application/pdf
async function parseInvoiceFromFile(buffer, mimeType, options) {
  const base64 = buffer.toString("base64");
  const isPdf = mimeType === "application/pdf";

  const fileBlock = isPdf
    ? {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: base64 },
      }
    : {
        type: "image",
        source: { type: "base64", media_type: mimeType, data: base64 },
      };

  const schema = objectSchema({
    is_expense: { type: "boolean", description: "是否為發票、收據、繳款單、帳單或消費憑證" },
    ...expenseFields(options),
    date: nullableDate("消費/開立日期"),
    due_date: nullableDate("繳款截止日（帳單/繳款單才有）"),
    note: nullable({ type: "string", description: "發票號碼、期別、卡號末四碼等補充" }),
  });

  const instruction = `你是記帳助理。請判斷這份文件是否為「發票、收據、繳款單、帳單或消費憑證」，是的話萃取各欄位；抓不到的欄位填 null。
一般照片、文件、合約、筆記等不是消費憑證，is_expense 填 false，其餘欄位隨意（會被忽略）。

今天是：${todayInTaipei()}

${EXPENSE_HINTS}`;

  return callStructured([fileBlock, { type: "text", text: instruction }], schema, "發票辨識");
}

// ── 文字指令記帳：「記帳 午餐 150」之類 ────────────────
async function parseExpenseFromText(message, options) {
  const schema = objectSchema({
    ...expenseFields(options),
    date: { type: "string", format: "date", description: "日期，沒提到就用今天" },
    note: nullable({ type: "string", description: "補充備註" }),
  });

  return callStructured(
    `你是記帳助理。使用者用文字記一筆帳，請萃取欄位。
訊息以「收入」開頭就是收入，否則通常是支出；有提到付款方式（刷哪張卡、現金）才填帳戶。

今天是：${todayInTaipei()}

${EXPENSE_HINTS}

訊息內容：${message}`,
    schema,
    "文字記帳"
  );
}

module.exports = {
  parseTaskFromMessage,
  parseInvoiceFromFile,
  parseExpenseFromText,
};
