// 泓品小幫手：Notion 存取
//   NOTION_ASK_LOG_DB_ID  小幫手詢問紀錄（機器人的狀態都存這裡，Railway 重啟不會遺失）
//   NOTION_CASE_DB_ID     NEW-事務所案件追蹤
//   NOTION_ACTION_DB_ID   案件行動總表（開庭記錄寫這裡）
const { Client } = require("@notionhq/client");

const notion = new Client({ auth: process.env.NOTION_TOKEN });

const LOG_DB = () => process.env.NOTION_ASK_LOG_DB_ID;
const CASE_DB = () => process.env.NOTION_CASE_DB_ID;
const ACTION_DB = () => process.env.NOTION_ACTION_DB_ID;

const OPEN_STATUSES = ["已詢問", "待選案件", "草稿待確認"];

// ── rich text 工具（Notion 每段上限 2000 字）──────────────
function rt(text) {
  const s = String(text || "");
  if (!s) return [];
  const out = [];
  for (let i = 0; i < s.length && out.length < 100; i += 2000) {
    out.push({ type: "text", text: { content: s.slice(i, i + 2000) } });
  }
  return out;
}

const plain = (prop) => (prop?.[prop.type] || []).map((t) => t.plain_text).join("");

// ── 詢問紀錄 ─────────────────────────────────────────
function readLog(page) {
  const p = page.properties;
  let draft = null;
  try {
    const raw = plain(p["AI草稿"]);
    draft = raw ? JSON.parse(raw) : null;
  } catch {
    draft = null;
  }
  return {
    id: page.id,
    url: page.url,
    title: plain(p["名稱"]),
    status: p["狀態"]?.select?.name || null,
    lawyer: p["律師"]?.select?.name || null,
    calendar: p["行事曆"]?.select?.name || null,
    caseNo: plain(p["法院案號"]),
    caseId: p["案件"]?.relation?.[0]?.id || null,
    eventKey: plain(p["事件鍵"]),
    start: p["開庭時間"]?.date?.start || null,
    end: p["開庭時間"]?.date?.end || null,
    askedAt: p["詢問時間"]?.date?.start || null,
    rawText: plain(p["律師原話"]),
    draft,
    recordUrl: p["開庭記錄"]?.url || null,
    note: plain(p["備註"]),
  };
}

function logProps(fields) {
  const props = {};
  if (fields.title !== undefined) props["名稱"] = { title: rt(fields.title) };
  if (fields.status !== undefined) props["狀態"] = { select: { name: fields.status } };
  if (fields.lawyer !== undefined) props["律師"] = { select: { name: fields.lawyer } };
  if (fields.calendar !== undefined) props["行事曆"] = { select: { name: fields.calendar } };
  if (fields.caseNo !== undefined) props["法院案號"] = { rich_text: rt(fields.caseNo) };
  if (fields.caseId !== undefined)
    props["案件"] = { relation: fields.caseId ? [{ id: fields.caseId }] : [] };
  if (fields.eventKey !== undefined) props["事件鍵"] = { rich_text: rt(fields.eventKey) };
  if (fields.start !== undefined)
    props["開庭時間"] = { date: { start: fields.start, end: fields.end || null } };
  if (fields.askedAt !== undefined) props["詢問時間"] = { date: { start: fields.askedAt } };
  if (fields.repliedAt !== undefined) props["回覆時間"] = { date: { start: fields.repliedAt } };
  if (fields.rawText !== undefined) props["律師原話"] = { rich_text: rt(fields.rawText) };
  if (fields.draft !== undefined)
    props["AI草稿"] = { rich_text: rt(fields.draft ? JSON.stringify(fields.draft) : "") };
  if (fields.recordUrl !== undefined) props["開庭記錄"] = { url: fields.recordUrl || null };
  if (fields.note !== undefined) props["備註"] = { rich_text: rt(fields.note) };
  return props;
}

async function findLogByKey(eventKey) {
  const res = await notion.databases.query({
    database_id: LOG_DB(),
    filter: { property: "事件鍵", rich_text: { equals: eventKey } },
    page_size: 1,
  });
  return res.results[0] ? readLog(res.results[0]) : null;
}

async function createLog(fields) {
  const page = await notion.pages.create({
    parent: { database_id: LOG_DB() },
    properties: logProps(fields),
  });
  return readLog(page);
}

async function updateLog(id, fields) {
  const page = await notion.pages.update({ page_id: id, properties: logProps(fields) });
  return readLog(page);
}

async function getLog(id) {
  return readLog(await notion.pages.retrieve({ page_id: id }));
}

// 某位律師還沒結束的詢問（最新詢問的排前面）
async function listOpenLogs(lawyer) {
  const res = await notion.databases.query({
    database_id: LOG_DB(),
    filter: {
      and: [
        { property: "律師", select: { equals: lawyer } },
        { or: OPEN_STATUSES.map((s) => ({ property: "狀態", select: { equals: s } })) },
      ],
    },
    sorts: [{ property: "詢問時間", direction: "descending" }],
    page_size: 20,
  });
  return res.results.map(readLog);
}

// 最近 N 天的詢問紀錄（「小幫手狀態」指令用）
async function listRecentLogs(lawyer, sinceISO) {
  const res = await notion.databases.query({
    database_id: LOG_DB(),
    filter: {
      and: [
        { property: "律師", select: { equals: lawyer } },
        { property: "開庭時間", date: { on_or_after: sinceISO } },
      ],
    },
    sorts: [{ property: "開庭時間", direction: "ascending" }],
    page_size: 50,
  });
  return res.results.map(readLog);
}

// ── 案件 ─────────────────────────────────────────────
function readCase(page) {
  const p = page.properties;
  return {
    id: page.id,
    url: page.url,
    name: plain(p["Name"]),
    caseNo: plain(p["法院案號"]),
    status: p["狀態"]?.status?.name || null,
    nextHearing: p["下次開庭"]?.date?.start || null,
  };
}

async function getCase(id) {
  return readCase(await notion.pages.retrieve({ page_id: id }));
}

// 案號「115訴4768」要完整比對：避免 115訴476 吃到 115訴4768
function caseNoMatches(stored, key) {
  if (!stored || !key) return false;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(stored.replace(/\s+/g, ""));
}

async function findCasesByCaseNo(key) {
  const res = await notion.databases.query({
    database_id: CASE_DB(),
    filter: { property: "法院案號", rich_text: { contains: key } },
    page_size: 20,
  });
  return res.results.map(readCase).filter((c) => caseNoMatches(c.caseNo, key));
}

// 依姓名找「未結案」的案件
async function findCasesByNames(names) {
  const found = new Map();
  for (const name of names.slice(0, 5)) {
    const res = await notion.databases.query({
      database_id: CASE_DB(),
      filter: {
        and: [
          { property: "Name", title: { contains: name } },
          { property: "狀態", status: { does_not_equal: "結案" } },
        ],
      },
      page_size: 10,
    });
    for (const c of res.results.map(readCase)) found.set(c.id, c);
  }
  return [...found.values()];
}

async function updateCaseNextHearing(caseId, startISO) {
  await notion.pages.update({
    page_id: caseId,
    properties: { 下次開庭: { date: { start: startISO } } },
  });
}

// 案號欄是空的才補上（不覆蓋人工填的值）
async function fillCaseNoIfEmpty(caseId, caseNo) {
  const c = await getCase(caseId);
  if (c.caseNo || !caseNo) return;
  await notion.pages.update({
    page_id: caseId,
    properties: { 法院案號: { rich_text: rt(caseNo) } },
  });
}

// ── 開庭記錄（寫進案件行動總表，版面比照「開庭記錄」模板）──
function callout(title, color, items, { todo = false } = {}) {
  const children = [{ type: "divider", divider: {} }];
  const clean = (items || []).map((s) => String(s || "").trim()).filter(Boolean);
  const list = clean.length ? clean : ["（律師未提及）"];
  for (const item of list) {
    if (todo && clean.length) {
      children.push({ type: "to_do", to_do: { rich_text: rt(item), checked: false } });
    } else {
      children.push({ type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(item) } });
    }
  }
  return {
    type: "callout",
    callout: {
      rich_text: rt(title),
      icon: { type: "emoji", emoji: "💡" },
      color,
      children,
    },
  };
}

async function createHearingRecord({ title, caseId, dateISO, notionUserId, draft, rawText, note }) {
  const todoLines = (draft.todos || []).filter((t) => t && t.task).map((t) => (t.due_date ? `${t.task}（期限 ${t.due_date}）` : t.task));

  const properties = {
    名稱: { title: rt(title) },
    類型: { select: { name: "開庭記錄" } },
    紀錄日期: { date: { start: dateISO } },
  };
  if (caseId) properties["案件"] = { relation: [{ id: caseId }] };
  if (notionUserId) properties["負責人"] = { people: [{ id: notionUserId }] };
  if (note) properties["備註"] = { rich_text: rt(note) };

  const children = [
    callout("對造攻擊的點", "orange_background", draft.opponent_points),
    callout("法官想法", "pink_background", draft.judge_views),
    callout("我方回覆", "green_background", draft.our_response),
    callout("接下來要做的事", "purple_background", todoLines, { todo: true }),
  ];
  if (draft.other_notes) {
    children.push({ type: "paragraph", paragraph: { rich_text: rt(`其他：${draft.other_notes}`) } });
  }
  if (rawText) {
    children.push({
      type: "toggle",
      toggle: {
        rich_text: rt("律師原話（由泓品小幫手記錄）"),
        children: [{ type: "paragraph", paragraph: { rich_text: rt(rawText.slice(0, 20000)) } }],
      },
    });
  }

  return notion.pages.create({
    parent: { database_id: ACTION_DB() },
    properties,
    children,
  });
}

// ── 晨報用 ───────────────────────────────────────────
// 律師進度屬於「完成」群組的選項（律師已結案、可出狀）不算待辦
const DONE_PROGRESS = ["律師已結案", "可出狀"];

function readAction(page) {
  const p = page.properties;
  return {
    id: page.id,
    url: page.url,
    title: plain(p["名稱"]),
    due: p["截止日期"]?.date?.start || null,
    progress: p["律師進度"]?.status?.name || null,
    type: p["類型"]?.select?.name || null,
    caseIds: (p["案件"]?.relation || []).map((r) => r.id),
    people: (p["負責人"]?.people || []).map((u) => u.name).filter(Boolean),
  };
}

async function queryAll(params, max = 300) {
  const out = [];
  let cursor;
  do {
    const res = await notion.databases.query({ ...params, start_cursor: cursor, page_size: 100 });
    out.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor && out.length < max);
  return out;
}

// 截止日期在 untilISO（含）以前、律師還沒做完的行動
async function listDueActions(untilISO) {
  const pages = await queryAll({
    database_id: ACTION_DB(),
    filter: {
      and: [
        { property: "截止日期", date: { on_or_before: untilISO } },
        ...DONE_PROGRESS.map((name) => ({ property: "律師進度", status: { does_not_equal: name } })),
      ],
    },
    sorts: [{ property: "截止日期", direction: "ascending" }],
  });
  return pages.map(readAction);
}

// 某案件最近一筆開庭記錄
async function findLastHearingRecord(caseId) {
  const res = await notion.databases.query({
    database_id: ACTION_DB(),
    filter: {
      and: [
        { property: "類型", select: { equals: "開庭記錄" } },
        { property: "案件", relation: { contains: caseId } },
      ],
    },
    sorts: [{ property: "紀錄日期", direction: "descending" }],
    page_size: 1,
  });
  return res.results[0] ? readAction(res.results[0]) : null;
}

// 進行中、「下次開庭」落在 [fromISO, toISO] 的案件
async function listCasesWithNextHearing(fromISO, toISO) {
  const pages = await queryAll({
    database_id: CASE_DB(),
    filter: {
      and: [
        { property: "狀態", status: { equals: "進行中" } },
        { property: "下次開庭", date: { on_or_after: fromISO } },
        { property: "下次開庭", date: { on_or_before: toISO } },
      ],
    },
  });
  return pages.map(readCase);
}

function isConfigured() {
  return !!(process.env.NOTION_TOKEN && LOG_DB() && CASE_DB() && ACTION_DB());
}

module.exports = {
  OPEN_STATUSES,
  findLogByKey,
  createLog,
  updateLog,
  getLog,
  listOpenLogs,
  listRecentLogs,
  getCase,
  caseNoMatches,
  findCasesByCaseNo,
  findCasesByNames,
  updateCaseNextHearing,
  fillCaseNoIfEmpty,
  createHearingRecord,
  listDueActions,
  findLastHearingRecord,
  listCasesWithNextHearing,
  isConfigured,
};
