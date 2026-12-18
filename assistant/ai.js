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

module.exports = { summarizeHearing, canTranscribe, transcribe, SUMMARY_SCHEMA };
