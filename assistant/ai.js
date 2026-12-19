// 泓品小幫手：把律師的開庭回覆整理成四段（對造攻擊點／法官想法／我方回覆／後續待辦）
// 以及（選用）語音轉文字。
const Anthropic = require("@anthropic-ai/sdk");
const axios = require("axios");
const FormData = require("form-data");

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5";

const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const strList = (description) => ({ type: "array", items: { type: "string" }, description });

const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    opponent_points: strList("對造（或檢方、對方律師）在庭上攻擊或主張的重點"),
    judge_views: strList("法官的想法、心證、指示、詢問方向"),
    our_response: strList("我方在庭上的回覆、主張或處理"),
    todos: {
      type: "array",
      description: "庭後要做的事",
      items: {
        type: "object",
        properties: {
          task: { type: "string", description: "要做的事，一句話" },
          due_date: nullable({ type: "string", format: "date", description: "期限；律師沒說就 null" }),
        },
        required: ["task", "due_date"],
        additionalProperties: false,
      },
    },
    next_hearing: nullable({
      type: "object",
      description: "律師明確提到的下次庭期；沒提到就 null",
      properties: {
        date: { type: "string", format: "date" },
        time: nullable({ type: "string", description: "HH:MM（24 小時制）；沒說時間就 null" }),
        type: nullable({ type: "string", description: "庭別，例如言詞辯論、準備程序" }),
      },
      required: ["date", "time", "type"],
      additionalProperties: false,
    }),
    other_notes: nullable({ type: "string", description: "不屬於上面四類但律師有提到的事；沒有就 null" }),
  },
  required: ["opponent_points", "judge_views", "our_response", "todos", "next_hearing", "other_notes"],
  additionalProperties: false,
};

function todayInTaipei() {
  return new Date().toLocaleDateString("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
  });
}

// hearing：{ caseName, caseNo, type, when }；rawText：律師的回覆（可能多則串接）
async function summarizeHearing(hearing, rawText) {
  const prompt = `你是泓品法律事務所的助理，負責把律師開完庭後口述的內容，整理成開庭記錄。

今天是：${todayInTaipei()}
這場庭：${hearing.when} ${hearing.caseNo || ""} ${hearing.type || ""}${hearing.caseName ? `（${hearing.caseName}）` : ""}

整理規則：
- 只能根據律師說的內容整理，不可補充、推測或加上律師沒說的法律意見。
- 每一點用一句完整的話，保留律師講的人名、金額、日期、條號、證據名稱。
- 律師沒提到的類別給空陣列，不要寫「無」。
- 「下週二」「兩週內」這類相對日期，以今天推算成實際日期。
- 律師說的是語音轉文字，可能有錯字或口語贅字，請依法律語境修正明顯錯字，但不要改變意思。
- 稱呼：法官、對造、我方、當事人；不要寫出律師的口頭禪。

律師的回覆：
"""
${rawText}
"""`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    output_config: { effort: "medium", format: { type: "json_schema", schema: SUMMARY_SCHEMA } },
    messages: [{ role: "user", content: prompt }],
  });

  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
    throw new Error(`開庭摘要：模型未完成回應（${response.stop_reason}）`);
  }
  const text = response.content.find((b) => b.type === "text")?.text || "";
  return JSON.parse(text);
}

// ── 語音轉文字（選用）────────────────────────────────
// 設了 OPENAI_API_KEY 才啟用。注意：語音內容會送到 OpenAI 處理。
function canTranscribe() {
  return !!process.env.OPENAI_API_KEY;
}

async function transcribe(buffer, fileName = "voice.m4a") {
  const form = new FormData();
  form.append("file", buffer, { filename: fileName, contentType: "audio/m4a" });
  form.append("model", process.env.OPENAI_TRANSCRIBE_MODEL || "gpt-4o-transcribe");
  form.append("language", "zh");
  form.append("prompt", "以下是台灣律師開完庭後的口述，使用繁體中文與台灣法律用語，例如言詞辯論、準備程序、對造、證人、聲請調查證據。");

  const res = await axios.post("https://api.openai.com/v1/audio/transcriptions", form, {
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, ...form.getHeaders() },
    maxBodyLength: Infinity,
    timeout: 120000,
  });
  return (res.data.text || "").trim();
}

// ── 法院函文辨識 ─────────────────────────────────────
const LETTER_TYPES = ["補正通知", "命提出書狀", "命陳報", "繳費通知", "開庭通知", "其他"];

const LETTER_SCHEMA = {
  type: "object",
  properties: {
    is_court_letter: { type: "boolean", description: "這份文件是不是法院（或檢察署）寄給當事人／律師的函文、通知書、裁定" },
    court: nullable({ type: "string", description: "發文法院（或檢察署）全名" }),
    division: nullable({ type: "string", description: "股別，例如「行股」" }),
    clerk: nullable({ type: "string", description: "承辦書記官姓名" }),
    issue_date: nullable({ type: "string", format: "date", description: "發文日期（民國年換成西元）" }),
    document_no: nullable({ type: "string", description: "發文字號，照原文" }),
    case_no: nullable({ type: "string", description: "案號，照原文，例如「115年度訴字第123號」" }),
    case_reason: nullable({ type: "string", description: "案由" }),
    parties: { type: "array", items: { type: "string" }, description: "當事人姓名（原告、被告、聲請人、相對人、受文者中的當事人）" },
    letter_type: { type: "string", enum: LETTER_TYPES },
    requirements: {
      type: "array",
      description: "函文要我方做的事，逐項列出；純通知就給空陣列",
      items: {
        type: "object",
        properties: {
          item: { type: "string", description: "要做的事，一句話，保留原文用語" },
          category: { type: "string", enum: ["補正", "陳報", "提出書狀", "繳費", "其他"] },
          deadline_text: nullable({ type: "string", description: "期限照原文抄，例如「於收受本通知後7日內」；沒寫就 null" }),
          deadline_date: nullable({ type: "string", format: "date", description: "只有原文寫明確日期時才填（民國換西元）；否則 null" }),
          days_after_receipt: nullable({ type: "integer", description: "原文寫「收受後 N 日內」時填 N；否則 null" }),
        },
        required: ["item", "category", "deadline_text", "deadline_date", "days_after_receipt"],
        additionalProperties: false,
      },
    },
    action_subject: nullable({ type: "string", description: "要行動時的事項簡稱（10 字內），例如「委任狀」「裁判費」「答辯狀」；不需行動就 null" }),
    hearing: nullable({
      type: "object",
      description: "開庭通知的庭期；不是開庭通知就 null",
      properties: {
        date: { type: "string", format: "date" },
        time: nullable({ type: "string", description: "HH:MM（24 小時制）" }),
        type: nullable({ type: "string", description: "庭別，例如言詞辯論、準備程序" }),
        courtroom: nullable({ type: "string", description: "法庭，例如「第十五法庭」" }),
      },
      required: ["date", "time", "type", "courtroom"],
      additionalProperties: false,
    }),
    unrecognized: { type: "array", items: { type: "string" }, description: "看不清楚或文件上沒有、因此留空的欄位名稱（中文）" },
  },
  required: [
    "is_court_letter", "court", "division", "clerk", "issue_date", "document_no", "case_no", "case_reason",
    "parties", "letter_type", "requirements", "action_subject", "hearing", "unrecognized",
  ],
  additionalProperties: false,
};

// files：[{ buffer, mediaType }]（application/pdf 或 image/jpeg、image/png）
async function extractCourtLetter(files) {
  const content = files.map((f) =>
    f.mediaType === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.buffer.toString("base64") } }
      : { type: "image", source: { type: "base64", media_type: f.mediaType, data: f.buffer.toString("base64") } }
  );
  content.push({
    type: "text",
    text: `以上是同一份文件（可能多頁）。請判斷是不是台灣法院或檢察署的函文／通知書，並擷取欄位。

規則：
- 只能根據文件上看得到的內容填寫。看不清楚或文件上沒有的欄位一律填 null，並把欄位中文名稱放進 unrecognized。絕對不要猜。
- 民國年一律換成西元日期（例如 115年12月18日 → 2026-12-18）。
- 期限照原文抄在 deadline_text；只有寫明確日期才填 deadline_date；寫「收受後 N 日內」才填 days_after_receipt。
- 函文類型從選項中選最符合的一個；同時要求補正與繳費時，選主要的那一個。
- 不是法院函文（例如發票、合約、對造書狀、判決書全文）時，is_court_letter=false，其他欄位盡量填 null／空陣列。
- 今天是：${todayInTaipei()}`,
  });

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    output_config: { effort: "medium", format: { type: "json_schema", schema: LETTER_SCHEMA } },
    messages: [{ role: "user", content }],
  });
  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
    throw new Error(`函文辨識：模型未完成回應（${response.stop_reason}）`);
  }
  return JSON.parse(response.content.find((b) => b.type === "text")?.text || "{}");
}

// 去重：這份函文要求的事，主案件裡是不是已經有對應的行動
const DEDUPE_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["same", "none", "unsure"], description: "same=已有同一件；none=沒有；unsure=不確定" },
    action_id: nullable({ type: "string", description: "verdict 為 same 或 unsure 時，最接近的那筆行動 id" }),
    reason: { type: "string", description: "一句話理由" },
  },
  required: ["verdict", "action_id", "reason"],
  additionalProperties: false,
};

async function matchExistingAction(letter, actions) {
  const reqs = (letter.requirements || []).map((r) => `- [${r.category}] ${r.item}`).join("\n");
  const list = actions
    .map((a) => `- id=${a.id}｜${a.title}｜類型：${a.type || ""}｜律師進度：${a.progress || "（空）"}｜截止：${a.due || "（空）"}｜建立：${a.created || ""}`)
    .join("\n");
  const prompt = `法院函文要求我方做以下事項：
${reqs}
（發文日 ${letter.issue_date || "未辨識"}，函文類型：${letter.letter_type}）

同一個案件裡的行動／研究頁如下（發文日當天或之後建立的，含已完成；以及更早建立但還沒完成的）：
${list}

請判斷其中有沒有一筆就是「處理這份函文要求」的行動。
- 名稱或內容明顯是同一件事（例如函文要補正委任狀，行動叫「補正委任狀」）→ same
- 都無關 → none
- 有一筆可能相關但看不出是不是同一件（例如都跟陳報有關但事項不同）→ unsure
寧可 unsure，不要硬判 same。`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    output_config: { effort: "low", format: { type: "json_schema", schema: DEDUPE_SCHEMA } },
    messages: [{ role: "user", content: prompt }],
  });
  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
    return { verdict: "unsure", action_id: null, reason: "AI 未完成判斷" };
  }
  const r = JSON.parse(response.content.find((b) => b.type === "text")?.text || "{}");
  // AI 給的 id 必須在清單裡
  if (r.action_id && !actions.some((a) => a.id === r.action_id)) r.action_id = null;
  if (r.verdict === "same" && !r.action_id) r.verdict = "unsure";
  return r;
}

module.exports = {
  summarizeHearing,
  canTranscribe,
  transcribe,
  SUMMARY_SCHEMA,
  extractCourtLetter,
  matchExistingAction,
  LETTER_SCHEMA,
  LETTER_TYPES,
};
