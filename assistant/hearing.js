// 泓品小幫手：庭期判斷與時間計算（純函式，無外部呼叫，方便測試）
//
// 行事曆標題須「同時」含庭別與法院案號才算庭期，例：
//   「115訴4768 行股 言詞辯論 王○○」「114年度重家繼訴字第39號 準備程序」
// 標題含「取消」「改期」「延期」一律跳過。

// 庭別關鍵字（找到第一個就當庭別）。順序：長字在前，避免「調解」吃掉「移付調解」
const HEARING_TYPES = [
  "言詞辯論",
  "準備程序",
  "移付調解",
  "家事調解",
  "調解程序",
  "審理程序",
  "審判程序",
  "調查程序",
  "訊問程序",
  "宣示判決",
  "準備庭",
  "審理庭",
  "調查庭",
  "偵查庭",
  "和解庭",
  "勘驗庭",
  "言辯",
  "調解",
  "移調",
  "審理",
  "訊問",
  "偵訊",
  "宣判",
  "開庭",
];
// 「準備」「調查」「審判」「和解」「勘驗」單獨出現太容易誤判（準備書狀、調查證據、和解書），不列入

// 標題有這些字，代表是期限或待辦，不是開庭
const NOT_HEARING_WORDS = ["書狀", "截止", "期限", "陳報", "繳費", "繳納", "閱卷", "寄出", "送件", "簽署", "提出"];

const SKIP_WORDS = ["取消", "改期", "延期", "撤銷庭期", ...NOT_HEARING_WORDS];

// 法院案號：年度 + 字別 + 號數，容許「年度」「字第」「號」可有可無
//   115訴4768、115 訴 4768、114年度重家繼訴字第39號、115司家移調5
const CASE_NO_RE =
  /(?<!\d)(\d{2,3})\s*(?:年度?)?\s*([\u4e00-\u9fff]{1,8}?)\s*(?:字)?\s*(?:第)?\s*(\d{1,6})\s*(?:號)?/g;

// 找出標題中第一個合理的案號；回傳 { key: "115訴4768", raw: 原文片段 } 或 null
function findCaseNo(text) {
  if (!text) return null;
  const str = String(text);
  const re = new RegExp(CASE_NO_RE.source, "g");
  let m;
  while ((m = re.exec(str))) {
    const [raw, year, word, num] = m;
    // 被拒絕時從下一個字重新找，避免「12/22開庭 115訴4768」的 115 被前一段吃掉
    re.lastIndex = m.index + 1;
    // 年度合理範圍（民國 90～150 年），避免把「12月22日」「10點30分」之類誤判
    const y = Number(year);
    if (y < 90 || y > 150) continue;
    if (/^(年|月|日|點|時|分|次|人|元|萬)$/.test(word)) continue;
    return { key: `${y}${word}${Number(num)}`, raw };
  }
  return null;
}

// 回傳正規化案號「115訴4768」；找不到回傳 null
function parseCaseNo(text) {
  return findCaseNo(text)?.key || null;
}

function parseHearingType(text) {
  if (!text) return null;
  return HEARING_TYPES.find((t) => text.includes(t)) || null;
}

function shouldSkipTitle(text) {
  return !text || SKIP_WORDS.some((w) => text.includes(w));
}

// 從 Google Calendar 事件判斷是否為庭期；是 → 回傳整理過的物件，否 → null
function toHearing(event) {
  const title = (event.summary || "").trim();
  if (event.status === "cancelled" || shouldSkipTitle(title)) return null;
  // 全天事件沒有時間，不是開庭
  if (!event.start?.dateTime || !event.end?.dateTime) return null;

  const caseNo = parseCaseNo(title);
  const type = parseHearingType(title);
  if (!caseNo || !type) return null;

  return {
    eventId: event.id,
    title,
    caseNo,
    type,
    location: event.location || "",
    start: new Date(event.start.dateTime),
    end: new Date(event.end.dateTime),
  };
}

// 從標題取出可能的當事人姓名（案號比不到時用）：去掉案號、庭別、股別、法院、標點後剩下的 2～4 字詞
function nameCandidates(title) {
  if (!title) return [];
  let rest = String(title);
  const found = findCaseNo(rest);
  if (found) rest = rest.replace(found.raw, " ");
  for (const t of HEARING_TYPES) rest = rest.split(t).join(" ");
  rest = rest
    .replace(/[\u4e00-\u9fff]{1,2}股/g, " ") // 股別
    .replace(/[\u4e00-\u9fff]{0,4}(地院|地方法院|高院|高等法院|最高法院|法院|地檢|地檢署|檢察署|家事法庭|少家)/g, " ")
    .replace(/(視訊|遠距|線上|開庭|出庭|第[一二三四五六七八九十\d]+次|法庭|民事|刑事|家事|行政|庭)/g, " ")
    .replace(/[○〇◯Ｏ●]/g, "○")
    .replace(/[^\u4e00-\u9fff○]+/g, " ");
  const words = rest
    .split(/\s+/)
    .filter((w) => w.length >= 2 && w.length <= 4 && !w.includes("○"));
  return [...new Set(words)];
}

// ── 時間（台北時間 UTC+8，無日光節約）────────────────────
// 從主案件名稱抓「姓名或公司」（開庭記錄命名用）
//   113A027-鉑林科技-解除契約等 → 鉑林科技；115C001 王小明 給付價金 → 王小明
//   20261209_01_新案面談_賴可芯 → 賴可芯；1140101-1161231易肯納國際企業有限公司 → 易肯納國際企業有限公司
function partyFromCaseName(name) {
  const tokens = String(name || "")
    .split(/[-_\s－]+/)
    .map((t) => t.replace(/^[0-9A-Za-z]+/, "").trim())
    .filter((t) => t && !/^(新案面談|舊案面談)$/.test(t));
  return tokens[0] || "";
}

// 開庭記錄名稱：YYYYMMDD-姓名或公司-事件類型（和案件建檔週排程同格式）
function hearingRecordTitle(dateISO, caseName, type) {
  const party = partyFromCaseName(caseName) || "未連結案件";
  return `${String(dateISO).replace(/-/g, "")}-${party}-${type || "開庭"}`;
}

const TPE_OFFSET = 8 * 60 * 60 * 1000;

function tpeParts(date) {
  const d = new Date(date.getTime() + TPE_OFFSET);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
  };
}

// 台北時間某日某時刻 → Date
function tpeDate(y, mo, d, h, mi) {
  return new Date(Date.UTC(y, mo - 1, d, h, mi) - TPE_OFFSET);
}

const ASK_DELAY_MS = 60 * 60 * 1000; // 開庭結束 1 小時後問
const LATE_HOUR = 20; // 20:00 後結束的庭，隔天 08:30 再問
const QUIET_START = 22; // 22:00～08:30 不打擾
const MORNING = { h: 8, mi: 30 };

function nextMorning(date) {
  const p = tpeParts(date);
  // 先取當天 08:30，若已過就加一天
  let m = tpeDate(p.y, p.mo, p.d, MORNING.h, MORNING.mi);
  if (m.getTime() <= date.getTime()) m = new Date(m.getTime() + 24 * 60 * 60 * 1000);
  return m;
}

// 這場庭什麼時候該問
function askTime(end) {
  const endP = tpeParts(end);
  if (endP.h >= LATE_HOUR) return nextMorning(end);

  const at = new Date(end.getTime() + ASK_DELAY_MS);
  const p = tpeParts(at);
  const minutes = p.h * 60 + p.mi;
  if (p.h >= QUIET_START || minutes < MORNING.h * 60 + MORNING.mi) return nextMorning(at);
  return at;
}

function fmtTpe(date, { withDate = true } = {}) {
  const p = tpeParts(date);
  const hm = `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
  return withDate ? `${p.mo}/${p.d} ${hm}` : hm;
}

function tpeISODate(date) {
  const p = tpeParts(date);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

// Notion 日期時間要帶時區，給 +08:00 的字串
function tpeISODateTime(date) {
  const p = tpeParts(date);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:00+08:00`;
}

// ── 讀行事曆的排程：上班時間每小時一次 ──────────────────
// 預設週一到週五 08:30、09:30 … 18:30（台北時間），可用環境變數調整：
//   ASSISTANT_POLL_HOURS="8-18"（每小時的第 30 分讀一次，8 點到 18 點）
//   ASSISTANT_POLL_DAYS="1-5"（1=週一 … 7=週日）
const POLL_MINUTE = 30;

function parseRange(str, fallback) {
  const m = String(str || "").match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/);
  if (!m) return fallback;
  return [Number(m[1]), Number(m[2])];
}

function pollConfig(env = process.env) {
  return {
    hours: parseRange(env.ASSISTANT_POLL_HOURS, [8, 18]),
    days: parseRange(env.ASSISTANT_POLL_DAYS, [1, 5]),
  };
}

// 台北時間的星期（1=週一 … 7=週日）
function tpeWeekday(date) {
  const d = new Date(date.getTime() + TPE_OFFSET).getUTCDay();
  return d === 0 ? 7 : d;
}

function isPollSlot(date, cfg) {
  const p = tpeParts(date);
  const wd = tpeWeekday(date);
  return wd >= cfg.days[0] && wd <= cfg.days[1] && p.h >= cfg.hours[0] && p.h <= cfg.hours[1];
}

// 下一次該讀行事曆的時間（嚴格晚於 now）
function nextPollTime(now, cfg = pollConfig()) {
  const p = tpeParts(now);
  let t = tpeDate(p.y, p.mo, p.d, p.h, POLL_MINUTE);
  if (t.getTime() <= now.getTime()) t = new Date(t.getTime() + 60 * 60 * 1000);
  for (let i = 0; i < 24 * 8; i++) {
    if (isPollSlot(t, cfg)) return t;
    t = new Date(t.getTime() + 60 * 60 * 1000);
  }
  return t;
}

// 現在是不是在讀行事曆的時段內（開機時決定要不要先讀一次）
function inPollWindow(now, cfg = pollConfig()) {
  return isPollSlot(now, cfg);
}

// ── 晨報排程：預設週一到週五 07:30 ──────────────────────
function parseHM(str, fallback = { h: 7, mi: 30 }) {
  const m = String(str || "").match(/^\s*(\d{1,2}):(\d{2})\s*$/);
  return m ? { h: Number(m[1]), mi: Number(m[2]) } : fallback;
}

function briefingConfig(env = process.env) {
  return {
    time: parseHM(env.ASSISTANT_BRIEFING_TIME),
    days: parseRange(env.ASSISTANT_BRIEFING_DAYS, [1, 5]),
  };
}

// 下一次發晨報的時間（嚴格晚於 now）
function nextBriefingTime(now, cfg = briefingConfig()) {
  const p = tpeParts(now);
  let t = tpeDate(p.y, p.mo, p.d, cfg.time.h, cfg.time.mi);
  if (t.getTime() <= now.getTime()) t = new Date(t.getTime() + 24 * 60 * 60 * 1000);
  for (let i = 0; i < 8; i++) {
    const wd = tpeWeekday(t);
    if (wd >= cfg.days[0] && wd <= cfg.days[1]) return t;
    t = new Date(t.getTime() + 24 * 60 * 60 * 1000);
  }
  return t;
}

// 台北時間當天 00:00
function tpeStartOfDay(date) {
  const p = tpeParts(date);
  return tpeDate(p.y, p.mo, p.d, 0, 0);
}

const WEEKDAY_ZH = ["", "一", "二", "三", "四", "五", "六", "日"];
function fmtDay(date) {
  const p = tpeParts(date);
  return `${p.mo}/${p.d}（${WEEKDAY_ZH[tpeWeekday(date)]}）`;
}

// 明確是開庭、但標題沒有案號的事件（晨報提醒補案號用）。用比較嚴格的字，避免「準備書狀」被當成庭
const STRONG_TYPES = ["言詞辯論", "準備程序", "開庭", "調解", "移調", "審理", "宣判", "訊問", "偵查庭", "調查庭", "準備庭"];
function looksLikeHearingWithoutCaseNo(event) {
  const title = (event.summary || "").trim();
  if (event.status === "cancelled" || shouldSkipTitle(title)) return false;
  if (!event.start?.dateTime) return false;
  return !parseCaseNo(title) && STRONG_TYPES.some((w) => title.includes(w));
}

module.exports = {
  partyFromCaseName,
  hearingRecordTitle,
  nextBriefingTime,
  briefingConfig,
  tpeStartOfDay,
  tpeWeekday,
  fmtDay,
  looksLikeHearingWithoutCaseNo,
  nextPollTime,
  inPollWindow,
  pollConfig,
  parseCaseNo,
  parseHearingType,
  shouldSkipTitle,
  toHearing,
  nameCandidates,
  askTime,
  tpeParts,
  tpeDate,
  fmtTpe,
  tpeISODate,
  tpeISODateTime,
};
