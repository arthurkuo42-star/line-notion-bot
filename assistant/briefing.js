// 泓品小幫手：每日晨報（階段 2）
//
// 四段內容：
//   1. 今明兩天的庭期（讀所有列在 ASSISTANT_CALENDARS 的行事曆），附上次開庭記錄
//   2. 到期與逾期待辦（案件行動總表：截止日在 3 天內或已逾期、律師進度未完成）
//   3. 開庭回報未完成（小幫手問過、還沒寫入的庭）
//   4. 資料不一致（未來 14 天：行事曆與 Notion「下次開庭」對不上、標題缺案號、找不到案件）
//
// 晨報只「提醒」，不會自動改 Notion。
const h = require("./hearing");

const DAY = 24 * 60 * 60 * 1000;

// "2027-01-04" → "1/4"
const md = (isoDate) => {
  const [, m, d] = isoDate.slice(0, 10).split("-");
  return `${Number(m)}/${Number(d)}`;
};
const DUE_AHEAD_DAYS = 3;
const MISMATCH_DAYS = 14;
const MAX_PER_GROUP = 10;

// deps = { calendar, store }，測試時換成假的
async function buildBriefing({ now = new Date(), calendars, lawyers, deps }) {
  const { calendar, store } = deps;
  const today0 = h.tpeStartOfDay(now);
  const tomorrow0 = new Date(today0.getTime() + DAY);
  const todayISO = h.tpeISODate(now);

  // ── 讀行事曆（未來 14 天，一次讀完給第 1、4 段用）────────
  const horizon = new Date(today0.getTime() + MISMATCH_DAYS * DAY);
  const hearings = []; // { ...hearing, cal }
  const noCaseNo = []; // { title, start, cal }
  const calErrors = [];
  for (const cal of calendars) {
    try {
      const events = await calendar.listEvents(cal.id, today0, horizon);
      for (const ev of events) {
        const hearing = h.toHearing(ev);
        if (hearing) hearings.push({ ...hearing, cal });
        else if (h.looksLikeHearingWithoutCaseNo(ev)) {
          noCaseNo.push({ title: ev.summary.trim(), start: new Date(ev.start.dateTime), cal });
        }
      }
    } catch (err) {
      console.error(`☀️ 晨報讀行事曆失敗（${cal.name}）：`, err?.response?.data || err?.message);
      calErrors.push(cal.name);
    }
  }
  hearings.sort((a, b) => a.start - b.start);
  // 同一場庭同時在兩本行事曆（例如兩位律師一起出庭）：只列一次，律師名合併
  for (let i = hearings.length - 1; i > 0; i--) {
    const dup = hearings.findIndex((x, j) => j < i && x.caseNo === hearings[i].caseNo && +x.start === +hearings[i].start);
    if (dup >= 0) {
      const lawyers = new Set([hearings[dup].cal.lawyer, hearings[i].cal.lawyer]);
      hearings[dup] = { ...hearings[dup], cal: { ...hearings[dup].cal, lawyer: [...lawyers].join("、") } };
      hearings.splice(i, 1);
    }
  }

  // 案號 → 案件（同一次晨報內快取）
  const caseCache = new Map();
  async function casesFor(caseNo) {
    if (!caseCache.has(caseNo)) caseCache.set(caseNo, await store.findCasesByCaseNo(caseNo));
    return caseCache.get(caseNo);
  }

  const sections = [];
  sections.push(`☀️ 泓品晨報 ${h.fmtDay(now)}`);

  // ── 1. 今明庭期 ─────────────────────────────────────
  {
    const soon = hearings.filter((x) => x.start < new Date(tomorrow0.getTime() + DAY));
    const lines = [`⚖️ 今明庭期（${soon.length}）`];
    for (const [label, from, to] of [
      ["今天", today0, tomorrow0],
      ["明天", tomorrow0, new Date(tomorrow0.getTime() + DAY)],
    ]) {
      const list = soon.filter((x) => x.start >= from && x.start < to);
      lines.push(`【${label} ${h.fmtDay(from)}】`);
      if (list.length === 0) lines.push("・沒有庭");
      for (const x of list) {
        const cases = await casesFor(x.caseNo);
        const caseName = cases.length === 1 ? cases[0].name : cases.length > 1 ? `（Notion 有 ${cases.length} 件同案號）` : "（Notion 找不到案件）";
        lines.push(
          `・${h.fmtTpe(x.start, { withDate: false })}–${h.fmtTpe(x.end, { withDate: false })} ${x.cal.lawyer}｜${x.type}`,
          `　${x.caseNo} ${caseName}`
        );
        if (x.location) lines.push(`　📍${x.location}`);
        if (cases.length === 1) {
          const last = await store.findLastHearingRecord(cases[0].id).catch(() => null);
          lines.push(last ? `　上次記錄：${last.url}` : "　上次記錄：無");
        }
      }
    }
    sections.push(lines.join("\n"));
  }

  // ── 2. 到期與逾期待辦 ───────────────────────────────
  {
    const until = h.tpeISODate(new Date(today0.getTime() + DUE_AHEAD_DAYS * DAY));
    const actions = (await store.listDueActions(until)).filter((a) => a.due);
    const overdue = actions.filter((a) => a.due.slice(0, 10) < todayISO);
    const dueToday = actions.filter((a) => a.due.slice(0, 10) === todayISO);
    const upcoming = actions.filter((a) => a.due.slice(0, 10) > todayISO);

    const caseNames = new Map();
    async function caseLabel(a) {
      const id = a.caseIds[0];
      if (!id) return "";
      if (!caseNames.has(id)) {
        const c = await store.getCase(id).catch(() => null);
        caseNames.set(id, c?.name || "");
      }
      return caseNames.get(id);
    }
    async function render(list, { newestFirst = false } = {}) {
      const sorted = newestFirst ? [...list].reverse() : list;
      const out = [];
      // 2026-12-19：逾期提醒由晨報負責，全部列出（不設筆數上限），每筆都寫所屬案件
      for (const a of sorted) {
        const c = await caseLabel(a);
        const who = [a.progress, a.people.join("、")].filter(Boolean).join("／");
        out.push(`・[${md(a.due)}] ${a.title}｜${c || "（未關聯案件）"}${who ? `｜${who}` : ""}`);
      }
      return out;
    }

    const lines = [`📌 待辦（逾期 ${overdue.length}／今天 ${dueToday.length}／${DUE_AHEAD_DAYS} 天內 ${upcoming.length}）`];
    if (actions.length === 0) lines.push("・沒有到期的待辦");
    if (overdue.length) lines.push("【逾期】", ...(await render(overdue, { newestFirst: true })));
    if (dueToday.length) lines.push("【今天】", ...(await render(dueToday)));
    if (upcoming.length) lines.push(`【${DUE_AHEAD_DAYS} 天內】`, ...(await render(upcoming)));
    sections.push(lines.join("\n"));
  }

  // ── 3. 開庭回報未完成 ───────────────────────────────
  {
    const open = [];
    for (const lawyer of lawyers) open.push(...(await store.listOpenLogs(lawyer)));
    const lines = [`📝 開庭回報未完成（${open.length}）`];
    if (open.length === 0) lines.push("・都回報完了");
    for (const l of open.slice(0, MAX_PER_GROUP)) {
      const asked = l.askedAt ? `，${h.fmtTpe(new Date(l.askedAt))} 問的` : "";
      lines.push(`・${l.title}（${l.status}${asked}）`);
    }
    sections.push(lines.join("\n"));
  }

  // ── 4. 資料不一致 ───────────────────────────────────
  {
    const issues = [];
    const sameMinute = (a, b) => Math.abs(new Date(a) - new Date(b)) < 60 * 1000;
    const calCaseIds = new Set();

    // 每件案件取行事曆上最早的一場，跟 Notion「下次開庭」比
    const firstByCase = new Map();
    for (const x of hearings) {
      const cases = await casesFor(x.caseNo);
      if (cases.length === 0) {
        issues.push(`・行事曆 ${h.fmtTpe(x.start)} ${x.caseNo} ${x.type}：Notion 找不到這個案號`);
        continue;
      }
      if (cases.length > 1) {
        issues.push(`・${x.caseNo}：Notion 有 ${cases.length} 件案件填了同一個案號`);
        continue;
      }
      const c = cases[0];
      calCaseIds.add(c.id);
      if (!firstByCase.has(c.id)) firstByCase.set(c.id, { c, x });
    }
    for (const { c, x } of firstByCase.values()) {
      if (!c.nextHearing) {
        issues.push(`・${c.name}：行事曆 ${h.fmtTpe(x.start)} 有庭，Notion「下次開庭」空白`);
      } else if (c.nextHearing.length <= 10) {
        // Notion 只填日期：比日期就好
        if (c.nextHearing !== h.tpeISODate(x.start)) {
          issues.push(`・${c.name}：行事曆 ${h.fmtTpe(x.start)}，Notion 寫 ${md(c.nextHearing)}`);
        }
      } else if (!sameMinute(c.nextHearing, x.start)) {
        issues.push(`・${c.name}：行事曆 ${h.fmtTpe(x.start)}，Notion 寫 ${h.fmtTpe(new Date(c.nextHearing))}`);
      }
    }

    // 反過來：Notion 有下次開庭，但行事曆 14 天內沒有對應的庭
    if (calErrors.length === 0) {
      const notionCases = await store.listCasesWithNextHearing(todayISO, h.tpeISODate(new Date(horizon.getTime() - 1)));
      for (const c of notionCases) {
        if (calCaseIds.has(c.id)) continue;
        const when = c.nextHearing.length <= 10 ? md(c.nextHearing) : h.fmtTpe(new Date(c.nextHearing));
        issues.push(`・${c.name}：Notion「下次開庭」${when}，行事曆找不到（可能標題沒寫案號，或案號不同）`);
      }
    }

    for (const n of noCaseNo) {
      issues.push(`・行事曆「${n.title}」${h.fmtTpe(n.start)}：標題沒有案號，小幫手不會詢問`);
    }

    const lines = [`🔍 資料不一致（${issues.length}，未來 ${MISMATCH_DAYS} 天）`];
    if (issues.length === 0) lines.push("・行事曆和 Notion 一致");
    lines.push(...issues.slice(0, 15));
    if (issues.length > 15) lines.push(`　…還有 ${issues.length - 15} 筆`);
    if (calErrors.length) lines.push(`⚠️ 讀不到行事曆：${calErrors.join("、")}，以上可能不完整`);
    sections.push(lines.join("\n"));
  }

  return sections;
}

// LINE 每則文字上限 5000 字、一次最多 5 則：把各段落裝進最少的訊息
// LINE 每則上限 5000 字、一次最多 5 則。太長的段落按行拆開，不截掉逾期清單
function packMessages(sections, limit = 4800, maxMessages = 5) {
  const pieces = [];
  for (const sec of sections) {
    if (sec.length <= limit) {
      pieces.push(sec);
      continue;
    }
    let chunk = "";
    for (const line of sec.split("\n")) {
      const l = line.length > limit ? line.slice(0, limit) : line;
      if (chunk && chunk.length + l.length + 1 > limit) {
        pieces.push(chunk);
        chunk = l;
      } else {
        chunk = chunk ? `${chunk}\n${l}` : l;
      }
    }
    if (chunk) pieces.push(chunk);
  }
  const msgs = [];
  let cur = "";
  for (const piece of pieces) {
    if (cur && cur.length + piece.length + 2 > limit) {
      msgs.push(cur);
      cur = piece;
    } else {
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  if (cur) msgs.push(cur);
  if (msgs.length > maxMessages) {
    const kept = msgs.slice(0, maxMessages);
    kept[maxMessages - 1] = `${kept[maxMessages - 1].slice(0, limit - 40)}\n…（超過 LINE 一次 5 則的上限，其餘請看 Notion）`;
    return kept;
  }
  return msgs;
}

module.exports = { buildBriefing, packMessages };
