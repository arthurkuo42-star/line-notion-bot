// 泓品小幫手：法院函文的純邏輯（不碰網路，方便測試）
//   - 期限推算（保守版：只會往前提，不會往後延）
//   - 行動分類、頁面名稱、歸檔檔名
const { parseCaseNo } = require("./hearing");

// 需要新增「行動」的要求類型；其他（純通知、開庭通知）只建收文記錄
const ACTION_CATEGORIES = ["補正", "陳報", "提出書狀", "繳費"];
// 行動頁通用規則（2026-12-19）：名稱固定「要出狀／要補正／要陳報／要繳費」
const ACTION_NAME = { 提出書狀: "要出狀", 補正: "要補正", 陳報: "要陳報", 繳費: "要繳費" };

// 內部截止日比推算出的法定末日提前幾天（預設 2 天，可用 ASSISTANT_LETTER_BUFFER_DAYS 調）
function bufferDays(env = process.env) {
  const n = Number(env.ASSISTANT_LETTER_BUFFER_DAYS);
  return Number.isInteger(n) && n >= 0 && n <= 10 ? n : 2;
}

// ── 日期工具（純日期字串 YYYY-MM-DD，用 UTC 計算避免時區飄移）──
function parseISODate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}
const fmtISO = (d) => d.toISOString().slice(0, 10);
function addDays(iso, n) {
  const d = parseISODate(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return fmtISO(d);
}
const weekday = (iso) => parseISODate(iso).getUTCDay(); // 0=日
const isWeekend = (iso) => [0, 6].includes(weekday(iso));

// 「收受後 N 日內」的期限推算
//   法定末日（粗估）：始日不算入（民訴§161 準用民法§120Ⅱ）→ 收受日 + N
//     ※ 未計入：末日遇假日順延（民法§122）、在途期間（民訴§162）、寄存送達 10 日後生效（民訴§138Ⅱ）
//       這些都只會讓真正的末日「更晚」，所以不計入 = 偏保守
//   內部截止日：法定末日再提前 bufferDays 天；落在週末就再往前挪到週五
//   注意：收受日以「LINE 收到函文的日期」代替，函文晚轉傳時真正的末日會更早 → 要請人核對送達日
function computeDeadline(receiptISO, days, { buffer = bufferDays() } = {}) {
  if (!parseISODate(receiptISO) || !Number.isInteger(days) || days <= 0 || days > 365) return null;
  const legal = addDays(receiptISO, days);
  let internal = addDays(legal, -buffer);
  while (isWeekend(internal)) internal = addDays(internal, -1);
  if (internal < receiptISO) internal = receiptISO;
  return { legal, internal };
}

// 每一項要求的截止日：函文寫明確日期 → 直接用；寫「收受後 N 日」→ 推算；都沒有 → null
function resolveRequirementDeadline(req, receiptISO, opts) {
  if (req.deadline_date && parseISODate(req.deadline_date)) {
    return { date: req.deadline_date, basis: "explicit" };
  }
  if (Number.isInteger(req.days_after_receipt)) {
    const r = computeDeadline(receiptISO, req.days_after_receipt, opts);
    if (r) return { date: r.internal, legal: r.legal, basis: "computed" };
  }
  return { date: null, basis: req.deadline_text ? "unresolved" : "none" };
}

// 整份函文的行動截止日：取所有「要行動」項目裡最早的一天
function earliestDeadline(items) {
  const dates = items.map((i) => i.deadline?.date).filter(Boolean).sort();
  return dates[0] || null;
}

function actionItems(letter) {
  return (letter.requirements || []).filter((r) => ACTION_CATEGORIES.includes(r.category));
}

function needsAction(letter) {
  return actionItems(letter).length > 0;
}

// ── 名稱 ─────────────────────────────────────────────
const compactDate = (iso) => (iso ? iso.replace(/-/g, "") : "日期未辨識");

// 收文記錄：{YYYYMMDD 發文日}-{案件簡稱}-{函文類型}
function receiptTitle(letter, caseShortName) {
  return `${compactDate(letter.issue_date)}-${caseShortName || "未連結案件"}-${letter.letter_type || "其他"}`;
}

// 行動名稱：以第一項要行動的類型為準（通用規則第 6 點）
function actionTitle(letter) {
  const items = actionItems(letter);
  return ACTION_NAME[items[0]?.category] || "要出狀";
}

// 追加到既有行動「行動重點」的文字：要求、依據（函文字號與日期）、期限
function appendLines(letter, items) {
  const basis = [letter.document_no || "法院函文", letter.issue_date].filter(Boolean).join(" ");
  return items.map((r) => {
    const due = r.deadline?.date ? `截止 ${r.deadline.date}${r.deadline.basis === "computed" ? "（推算，請核對送達日）" : ""}` : r.deadline_text || "未載期限";
    return `${r.item}｜依據：${basis}｜期限：${due}`;
  });
}

// 查重決策（通用規則第 3、4 點）
//   A：觸發日（發文日）當天或之後建立的行動／研究（含已完成）
//   B：之前建立、尚未完成的行動／研究
//   AI 判定 same 且對得到 → 追加；unsure → 待確認；none 但 A 有頁 → 待確認（規則視為已有，但看不出是哪一件）；都沒有 → 新建
function decideDedupe({ A = [], B = [], dup = { verdict: "none" } }) {
  const all = [...A, ...B];
  const hit = all.find((x) => x.id === dup.action_id) || null;
  if (dup.verdict === "same" && hit) return { kind: "append", hit };
  if (dup.verdict === "unsure") return { kind: "pending", hit, reason: dup.reason || "看不出是不是同一件事" };
  if (A.length) return { kind: "pending", hit: A[0], reason: "發文日後已經有行動或研究頁，但看不出是不是同一件事" };
  return { kind: "create" };
}

const isPast = (dueISO, todayISO) => !!dueISO && dueISO < todayISO;

// 歸檔檔名：{案號}-{發文日YYYYMMDD}{當事人}法院函文.pdf
function archiveFileName(letter) {
  const caseNo = parseCaseNo(letter.case_no || "") || "案號未辨識";
  const party = (letter.parties || []).filter(Boolean).slice(0, 2).join("、");
  const name = `${caseNo}-${compactDate(letter.issue_date)}${party}法院函文.pdf`;
  return name.replace(/[\\/:*?"<>|\r\n]/g, "_");
}

// 主案件的 Dropbox 路徑
//   Notion 裡大多填相對路徑（例：01民事案件/115/115A001-○○-給付價金），
//   相對於事務所根目錄 ASSISTANT_CASE_DROPBOX_ROOT（預設 /泓品法律事務所）
//   / 開頭的視為完整路徑；網址或空白 → null（改放待歸檔資料夾）
function caseDropboxRoot(env = process.env) {
  return String(env.ASSISTANT_CASE_DROPBOX_ROOT || "/泓品法律事務所").trim().replace(/\/+$/, "");
}

function normalizeDropboxFolder(p, root = caseDropboxRoot()) {
  const s = String(p || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!s || /^https?:/i.test(s) || s.includes("..")) return null;
  if (s.startsWith("/")) return s;
  return `${root}/${s}`;
}

// ── 律師進度 ─────────────────────────────────────────
// 依主案件「負責律師」決定；看不出或多位 → 律師未開始（並在 LINE 問）
//   lawyers：[{ id, name }]（Notion 使用者）
//   calendars：ASSISTANT_CALENDARS（用 notionUserId 對應律師）
const PROGRESS_BY_LAWYER = { 郭律師: "郭律處理中", 吳律師: "濬煬處理中" };

function progressFor(lawyers, calendars = []) {
  if (!lawyers || lawyers.length !== 1) return { progress: "律師未開始", certain: false };
  const [u] = lawyers;
  const cal = calendars.find((c) => c.notionUserId && c.notionUserId === u.id);
  let progress = cal ? PROGRESS_BY_LAWYER[cal.lawyer] : null;
  if (!progress && u.name) {
    if (u.name.includes("濬煬")) progress = "濬煬處理中";
    else if (u.name.includes("泓志") || u.name.startsWith("郭")) progress = "郭律處理中";
  }
  return progress ? { progress, certain: true } : { progress: "律師未開始", certain: false };
}

// ── LINE 回覆文字 ────────────────────────────────────
const UNREC = "未辨識";
const v = (x) => (x === null || x === undefined || x === "" ? UNREC : x);

function deadlineLine(req) {
  const d = req.deadline || {};
  const original = req.deadline_text || "（原文未載期限）";
  if (d.basis === "explicit") return `${original} → 截止 ${d.date}`;
  if (d.basis === "computed") return `${original} → 截止 ${d.date}（以 LINE 收文日推算，法定末日約 ${d.legal}，請核對送達日）`;
  if (d.basis === "unresolved") return `${original} → ⚠️ 無法推算，請自行填截止日`;
  return original;
}

function summaryText({ letter, caseInfo, receipt, action, dryRun }) {
  const lines = [];
  if (dryRun) lines.push("🧪 測試模式：以下是「預計」寫入的內容，還沒寫進 Notion／Dropbox", "");
  lines.push("📨 法院函文");
  lines.push(`案件：${v(parseCaseNo(letter.case_no || "") || letter.case_no)} ${(letter.parties || []).join("、") || UNREC}`);
  if (caseInfo) lines.push(`主案件：${caseInfo.name}`);
  lines.push(`來文：${v(letter.court)} ${letter.division || ""}　${v(letter.issue_date)}　${v(letter.document_no)}`);
  lines.push(`類型：${v(letter.letter_type)}`);
  const reqs = letter.requirements || [];
  lines.push("函文要求：");
  if (reqs.length === 0) lines.push("・（無要求事項，純通知）");
  for (const r of reqs) lines.push(`・${r.item}`);
  const withDeadline = reqs.filter((r) => r.deadline_text || r.deadline?.date);
  if (withDeadline.length) {
    lines.push("期限：");
    for (const r of withDeadline) lines.push(`・${deadlineLine(r)}`);
  }
  if (letter.hearing?.date) {
    lines.push(`庭期：${letter.hearing.date} ${letter.hearing.time || ""} ${letter.hearing.type || ""}`.trim());
  }
  lines.push("");
  lines.push(`結果：收文記錄${receipt?.url ? ` ${receipt.url}` : dryRun ? "（預計新增）" : ""}`);
  if (action) lines.push(`行動：${action}`);
  if (letter.unrecognized?.length) lines.push(`⚠️ 未辨識欄位：${letter.unrecognized.join("、")}`);
  return lines.join("\n");
}

module.exports = {
  ACTION_CATEGORIES,
  bufferDays,
  addDays,
  isWeekend,
  computeDeadline,
  resolveRequirementDeadline,
  earliestDeadline,
  actionItems,
  needsAction,
  receiptTitle,
  actionTitle,
  appendLines,
  decideDedupe,
  isPast,
  archiveFileName,
  normalizeDropboxFolder,
  caseDropboxRoot,
  progressFor,
  deadlineLine,
  summaryText,
};
