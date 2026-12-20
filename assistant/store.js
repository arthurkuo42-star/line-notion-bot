// 泓品小幫手：Notion 存取
//   NOTION_ASK_LOG_DB_ID  小幫手詢問紀錄（機器人的狀態都存這裡，Railway 重啟不會遺失）
//   NOTION_CASE_DB_ID     NEW-事務所案件追蹤
//   NOTION_ACTION_DB_ID   案件行動總表（開庭記錄寫這裡）
const { Client } = require("@notionhq/client");
const { withReviewMark } = require("./review-mark");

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
    dropboxPath: propText(p["Dropbox路徑"]),
    lawyers: (p["負責律師"]?.people || []).map((u) => ({ id: u.id, name: u.name || "" })),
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

// 案號欄是空的才補上（不覆蓋人工填的值）
async function fillCaseNoIfEmpty(caseId, caseNo) {
  const c = await getCase(caseId);
  if (c.caseNo || !caseNo) return;
  await notion.pages.update({
    page_id: caseId,
    properties: { 法院案號: { rich_text: rt(caseNo) } },
  });
}

// ── 開庭記錄（2026-12-19 分工規則）────────────────────
// 1. 先找「案件建檔週排程」建好的頁：同主案件、類型＝開庭記錄、紀錄日期＝開庭日
//    多頁時以正文「EventID: {id}」或名稱含庭別判斷；判斷不了就不寫，回傳 ambiguous
// 2. 找不到才用開庭記錄模板新建（名稱 YYYYMMDD-姓名或公司-事件類型、律師進度＝律師未開始、備註不填）
//    新建時正文最底加「EventID: {eventId} @ {YYYY-MM-DD}」
// 3. 律師口述插在頁面最上方；AI 整理的四段插進模板四個 callout 的分隔線下方（原本的空白段落不動）
// 4. 不寫主案件「下次開庭」（只由工作追蹤排程更新），律師說的庭期寫在口述區塊供暫填
const axios = require("axios");

// 新版 API（2025-09-03）才有「套用模板建頁」和「插到最上方（position: start）」
const NEW_API_VERSION = "2025-09-03";
async function notionRaw(method, path, data) {
  const res = await axios({
    method,
    url: `https://api.notion.com/v1/${path}`,
    data,
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      "Notion-Version": NEW_API_VERSION,
      "Content-Type": "application/json",
    },
    timeout: 30000,
  });
  return res.data;
}

const HEARING_CALLOUTS = [
  { key: "opponent_points", title: "對造攻擊的點", color: "orange_background" },
  { key: "judge_views", title: "法官想法", color: "pink_background" },
  { key: "our_response", title: "我方回覆", color: "green_background" },
  { key: "todos", title: "接下來要做的事", color: "purple_background", todo: true },
];

function todoLines(draft) {
  return (draft.todos || []).filter((t) => t && t.task).map((t) => (t.due_date ? `${t.task}（期限 ${t.due_date}）` : t.task));
}

function calloutItems(draft, spec) {
  const list = (spec.todo ? todoLines(draft) : draft[spec.key] || []).map((s) => String(s || "").trim()).filter(Boolean);
  return list.map((s) =>
    spec.todo
      ? { type: "to_do", to_do: { rich_text: rt(s), checked: false } }
      : { type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(s) } }
  );
}

function blockText(b) {
  const body = b[b.type] || {};
  return (body.rich_text || []).map((t) => t.plain_text || t.text?.content || "").join("");
}

function walk(blocks, fn) {
  for (const b of blocks || []) {
    fn(b);
    if (b.children) walk(b.children, fn);
  }
}

function findCallout(blocks, title) {
  let hit = null;
  walk(blocks, (b) => {
    if (!hit && b.type === "callout" && blockText(b).includes(title)) hit = b;
  });
  return hit;
}

function nextHearingLine(draft) {
  const nh = draft?.next_hearing;
  if (!nh?.date) return "下次開庭（律師口述）：未提及";
  const time = nh.time && /^([01]\d|2[0-3]):[0-5]\d$/.test(nh.time) ? ` ${nh.time}` : "";
  return `下次開庭（律師口述）：${nh.date}${time}${nh.type ? ` ${nh.type}` : ""}`;
}

function oralBlock({ draft, rawText }) {
  const children = [{ type: "paragraph", paragraph: { rich_text: rt(nextHearingLine(draft)) } }];
  if (draft?.other_notes) children.push({ type: "paragraph", paragraph: { rich_text: rt(`其他：${draft.other_notes}`) } });
  if (rawText) children.push({ type: "paragraph", paragraph: { rich_text: rt(`原話：${String(rawText).slice(0, 20000)}`) } });
  return {
    type: "callout",
    callout: {
      rich_text: rt("律師口述（泓品小幫手）"),
      icon: { type: "emoji", emoji: "🎙️" },
      color: "gray_background",
      children,
    },
  };
}

const eventIdLine = (eventId, dateISO) => `EventID: ${eventId} @ ${dateISO}`;

// 同主案件、開庭日的開庭記錄
async function findHearingPages(caseId, dateISO) {
  const res = await notion.databases.query({
    database_id: ACTION_DB(),
    filter: {
      and: [
        { property: "類型", select: { equals: "開庭記錄" } },
        { property: "案件", relation: { contains: caseId } },
        { property: "紀錄日期", date: { equals: dateISO } },
      ],
    },
    page_size: 20,
  });
  return res.results.map((p) => ({ id: p.id, url: p.url, title: plain(p.properties["名稱"]) }));
}

// 多頁時挑出唯一的那一頁：先比 EventID 行，再比名稱裡的庭別
async function pickHearingPage(pages, { eventId, type }) {
  if (pages.length === 0) return { status: "none" };
  if (pages.length === 1) return { status: "found", page: pages[0] };
  if (eventId) {
    const byEvent = [];
    for (const p of pages) {
      const blocks = await listBlocksDeep(p.id, 0, 0);
      let has = false;
      walk(blocks, (b) => {
        const t = blockText(b);
        if (t.includes("EventID") && t.includes(eventId)) has = true;
      });
      if (has) byEvent.push(p);
    }
    if (byEvent.length === 1) return { status: "found", page: byEvent[0] };
  }
  if (type) {
    const byType = pages.filter((p) => p.title.includes(type));
    if (byType.length === 1) return { status: "found", page: byType[0] };
  }
  return { status: "ambiguous", pages };
}

async function waitForTemplate(pageId, tries = 8) {
  for (let i = 0; i < tries; i++) {
    const res = await notion.blocks.children.list({ block_id: pageId, page_size: 10 });
    if (res.results.length) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

// 用開庭記錄模板新建；模板套用失敗就用簡易版面（四個 callout）
async function createHearingPage({ title, caseId, dateISO, ownerId }) {
  const properties = await withReviewMark(notion, ACTION_DB(), {
    名稱: { title: rt(title) },
    類型: { select: { name: "開庭記錄" } },
    紀錄日期: { date: { start: dateISO } },
    律師進度: { status: { name: "律師未開始" } },
  });
  if (caseId) properties["案件"] = { relation: [{ id: caseId }] };
  if (ownerId) properties["負責人"] = { people: [{ id: ownerId }] };

  const templateId = process.env.NOTION_HEARING_TEMPLATE_ID;
  const warnings = [];
  if (templateId) {
    try {
      const page = await notionRaw("post", "pages", {
        parent: { database_id: ACTION_DB() },
        properties,
        template: { type: "template_id", template_id: templateId },
      });
      if (!(await waitForTemplate(page.id))) warnings.push("模板內容還沒套用完成，四段內容改放在頁面下方");
      // 模板可能帶入自己的預設值：再設一次律師進度等欄位
      await notion.pages.update({ page_id: page.id, properties });
      return { page, warnings };
    } catch (err) {
      console.error("🤖 用開庭記錄模板建頁失敗，改用簡易版面：", err?.response?.data || err?.message);
      warnings.push("開庭記錄模板套用失敗，改用簡易版面");
    }
  } else {
    warnings.push("沒有設定 NOTION_HEARING_TEMPLATE_ID，用簡易版面");
  }
  const page = await notion.pages.create({
    parent: { database_id: ACTION_DB() },
    properties,
    children: HEARING_CALLOUTS.map((s) => ({
      type: "callout",
      callout: {
        rich_text: rt(s.title),
        icon: { type: "emoji", emoji: "💡" },
        color: s.color,
        children: [{ type: "divider", divider: {} }],
      },
    })),
  });
  return { page, warnings };
}

// 把口述與四段內容寫進頁面（既有頁或新建頁都一樣）
async function fillHearingPage(pageId, { draft, rawText, eventLine }) {
  const warnings = [];
  const blocks = await listBlocksDeep(pageId, 0, 3);

  // 四段：插在各 callout 的分隔線（錨點）後面；找不到 callout 的放頁面最下方
  const leftovers = [];
  for (const spec of HEARING_CALLOUTS) {
    const items = calloutItems(draft, spec);
    if (!items.length) continue;
    const target = findCallout(blocks, spec.title);
    if (!target) {
      leftovers.push({ type: "paragraph", paragraph: { rich_text: rt(spec.title) } }, ...items);
      continue;
    }
    const divider = (target.children || []).find((k) => k.type === "divider");
    await notion.blocks.children.append({ block_id: target.id, children: items, ...(divider ? { after: divider.id } : {}) });
  }
  if (leftovers.length) {
    await notion.blocks.children.append({ block_id: pageId, children: leftovers.slice(0, 100) });
    warnings.push("頁面上找不到部分段落（callout），那些內容放在頁面最下方");
  }

  // 律師口述：插到最上方；新版 API 不接受就放最下方並回報
  const oral = oralBlock({ draft, rawText });
  try {
    await notionRaw("patch", `blocks/${pageId}/children`, { children: [oral], position: { type: "start" } });
  } catch (err) {
    console.error("🤖 律師口述插到最上方失敗：", err?.response?.data || err?.message);
    await notion.blocks.children.append({ block_id: pageId, children: [oral] });
    warnings.push("律師口述沒辦法插到最上方，先放在頁面最下方");
  }

  if (eventLine) {
    await notion.blocks.children.append({ block_id: pageId, children: [{ type: "paragraph", paragraph: { rich_text: rt(eventLine) } }] });
  }
  return warnings;
}

// 主流程：回傳 { status: "written", page, created, warnings } 或 { status: "ambiguous", pages }
async function writeHearingRecord({ caseId, dateISO, eventId, type, title, ownerId, draft, rawText, targetPageId }) {
  let page = null;
  let created = false;
  let warnings = [];
  if (targetPageId) {
    const p = await notion.pages.retrieve({ page_id: targetPageId });
    page = { id: p.id, url: p.url };
  } else if (caseId) {
    const pick = await pickHearingPage(await findHearingPages(caseId, dateISO), { eventId, type });
    if (pick.status === "ambiguous") return pick;
    if (pick.status === "found") page = pick.page;
  }
  if (!page) {
    const r = await createHearingPage({ title, caseId, dateISO, ownerId });
    page = { id: r.page.id, url: r.page.url };
    created = true;
    warnings = r.warnings;
  }
  const eventLine = created && eventId ? eventIdLine(eventId, dateISO) : null;
  warnings.push(...(await fillHearingPage(page.id, { draft, rawText, eventLine })));
  return { status: "written", page, created, warnings };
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
    done: !!p["律師已完成"]?.checkbox,
    created: page.created_time?.slice(0, 10) || null,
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

// ── 法院函文 ─────────────────────────────────────────
// 欄位值不分型別取文字（Dropbox路徑 可能是文字或網址欄）
function propText(prop) {
  if (!prop) return "";
  if (prop.type === "url") return prop.url || "";
  if (prop.type === "formula") return prop.formula?.string || "";
  return plain(prop);
}

// 當事人關聯比對（選用：設 NOTION_CLIENT_DB_ID 才啟用）
const titlePropCache = new Map();
async function titlePropName(databaseId) {
  if (titlePropCache.has(databaseId)) return titlePropCache.get(databaseId);
  const db = await notion.databases.retrieve({ database_id: databaseId });
  const name = Object.entries(db.properties).find(([, p]) => p.type === "title")?.[0] || "Name";
  titlePropCache.set(databaseId, name);
  return name;
}

async function findCasesByClientNames(names) {
  const clientDb = process.env.NOTION_CLIENT_DB_ID;
  if (!clientDb) return [];
  const titleProp = await titlePropName(clientDb);
  const found = new Map();
  for (const name of names.slice(0, 5)) {
    const clients = await notion.databases.query({
      database_id: clientDb,
      filter: { property: titleProp, title: { contains: name } },
      page_size: 5,
    });
    for (const cl of clients.results) {
      const res = await notion.databases.query({
        database_id: CASE_DB(),
        filter: {
          and: [
            { property: "當事人", relation: { contains: cl.id } },
            { property: "狀態", status: { does_not_equal: "結案" } },
          ],
        },
        page_size: 10,
      });
      for (const c of res.results.map(readCase)) found.set(c.id, c);
    }
  }
  return [...found.values()];
}

// 行動頁查重候選（通用規則第 3 點）：同主案件、類型「行動」或「研究」
//   A＝觸發日（含）之後建立（含已完成）；B＝之前建立、尚未完成
async function listDedupeCandidates(caseId, triggerISO) {
  const pages = await queryAll(
    {
      database_id: ACTION_DB(),
      filter: {
        and: [
          { property: "案件", relation: { contains: caseId } },
          { or: [{ property: "類型", select: { equals: "行動" } }, { property: "類型", select: { equals: "研究" } }] },
        ],
      },
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    },
    200
  );
  const list = pages.map(readAction);
  const A = list.filter((a) => a.created && a.created >= triggerISO);
  const B = list.filter((a) => !(a.created && a.created >= triggerISO) && !a.done && !DONE_PROGRESS.includes(a.progress));
  return { A, B };
}

async function getAction(pageId) {
  return readAction(await notion.pages.retrieve({ page_id: pageId }));
}

async function updateActionDue(pageId, dueISO) {
  await notion.pages.update({ page_id: pageId, properties: { 截止日期: { date: { start: dueISO } } } });
}

// 既有行動：只在「行動重點」callout 既有內容後追加，其他欄位不動；寫完讀回驗證
async function appendToKeyPoints(pageId, lines) {
  const blocks = await listBlocksDeep(pageId, 0, 1);
  const target = blocks.find((b) => b.type === "callout" && blockText(b).includes("行動重點"));
  if (!target) return { status: "no-callout" };
  const items = lines.map((l) => ({ type: "numbered_list_item", numbered_list_item: { rich_text: rt(l) } }));
  await notion.blocks.children.append({ block_id: target.id, children: items });
  const after = await listBlocksDeep(target.id, 0, 0);
  const verified = after.some((b) => blockText(b) === lines[0]);
  return { status: "appended", verified };
}

// 同一主案件、在 sinceISO（含）之後建立的行動（含已完成）
async function listActionsSince(caseId, sinceISO) {
  const pages = await queryAll(
    {
      database_id: ACTION_DB(),
      filter: {
        and: [
          { property: "案件", relation: { contains: caseId } },
          { timestamp: "created_time", created_time: { on_or_after: sinceISO } },
          { property: "類型", select: { does_not_equal: "收文記錄" } },
        ],
      },
      sorts: [{ timestamp: "created_time", direction: "descending" }],
    },
    100
  );
  return pages.map((p) => ({ ...readAction(p), created: p.created_time?.slice(0, 10) || null }));
}

// ── 範本：讀 Notion 範本頁的預設屬性與版面，照著建頁 ──
// （Notion 公開 API 套用範本是非同步的，不能同時寫內容；改成讀範本、自己照抄，結果一樣且不會搶寫）
const COPY_TYPES = new Set(["select", "status", "people", "multi_select", "checkbox"]);
const templateCache = new Map(); // id → { at, props, blocks }
const TEMPLATE_TTL = 10 * 60 * 1000;

function copyProp(prop) {
  switch (prop.type) {
    case "select":
      return prop.select ? { select: { name: prop.select.name } } : null;
    case "status":
      return prop.status ? { status: { name: prop.status.name } } : null;
    case "multi_select":
      return prop.multi_select?.length ? { multi_select: prop.multi_select.map((o) => ({ name: o.name })) } : null;
    case "people":
      return prop.people?.length ? { people: prop.people.map((u) => ({ id: u.id })) } : null;
    case "checkbox":
      return prop.checkbox ? { checkbox: true } : null;
    default:
      return null;
  }
}

const BLOCK_TYPES = new Set([
  "paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item",
  "to_do", "callout", "divider", "toggle", "quote",
]);

// API 讀回來的 block → 可以拿去建立的 block（去掉唯讀欄位）
function toCreatable(block) {
  if (!BLOCK_TYPES.has(block.type)) return null;
  const src = block[block.type] || {};
  const body = {};
  if (src.rich_text) body.rich_text = src.rich_text.map((t) => ({ type: "text", text: { content: t.plain_text, link: t.href ? { url: t.href } : null }, annotations: t.annotations }));
  if (src.color) body.color = src.color;
  if (block.type === "to_do") body.checked = !!src.checked;
  if (block.type === "callout" && src.icon?.type === "emoji") body.icon = { type: "emoji", emoji: src.icon.emoji };
  const out = { type: block.type, [block.type]: block.type === "divider" ? {} : body };
  if (block.children?.length) {
    const kids = block.children.map(toCreatable).filter(Boolean);
    if (kids.length) out[block.type].children = kids;
  }
  return out;
}

async function listBlocksDeep(blockId, depth = 0, maxDepth = 2) {
  const out = [];
  let cursor;
  do {
    const res = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor, page_size: 100 });
    out.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  if (depth < maxDepth) {
    for (const b of out) if (b.has_children) b.children = await listBlocksDeep(b.id, depth + 1, maxDepth);
  }
  return out;
}

async function getTemplate(templateId) {
  if (!templateId) return null;
  const hit = templateCache.get(templateId);
  if (hit && Date.now() - hit.at < TEMPLATE_TTL) return hit;
  const page = await notion.pages.retrieve({ page_id: templateId });
  const props = {};
  for (const [name, prop] of Object.entries(page.properties)) {
    if (!COPY_TYPES.has(prop.type)) continue;
    const v = copyProp(prop);
    if (v) props[name] = v;
  }
  const blocks = (await listBlocksDeep(templateId)).map(toCreatable).filter(Boolean);
  const t = { at: Date.now(), props, blocks };
  templateCache.set(templateId, t);
  return t;
}

const calloutTitle = (b) => (b.callout?.rich_text || []).map((t) => t.text?.content || "").join("");

// 在範本的某個 callout 裡，把新項目插在「錨點」（分隔線）後面，原本的空白項目保留不動
function insertIntoCallout(blocks, titleIncludes, items) {
  const target = blocks.find((b) => b.type === "callout" && calloutTitle(b).includes(titleIncludes));
  if (!target || !items.length) return false;
  const kids = target.callout.children || [];
  const anchor = kids.findIndex((k) => k.type === "divider");
  kids.splice(anchor + 1, 0, ...items);
  target.callout.children = kids;
  return true;
}

const mentionPage = (id, label) => [
  { type: "text", text: { content: label } },
  { type: "mention", mention: { type: "page", page: { id } } },
];

function letterInfoBlocks(letter, { fileLine, receiptISO }) {
  const v = (x) => (x === null || x === undefined || x === "" ? "未辨識" : x);
  const bullet = (s) => ({ type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(s) } });
  const blocks = [
    { type: "heading_3", heading_3: { rich_text: rt("函文資訊（泓品小幫手自動擷取，請核對原檔）") } },
    bullet(`發文法院：${v(letter.court)}　股別：${v(letter.division)}　書記官：${v(letter.clerk)}`),
    bullet(`發文日期：${v(letter.issue_date)}　發文字號：${v(letter.document_no)}`),
    bullet(`案號：${v(letter.case_no)}　案由：${v(letter.case_reason)}`),
    bullet(`當事人：${(letter.parties || []).join("、") || "未辨識"}`),
    bullet(`函文類型：${v(letter.letter_type)}`),
    bullet(`LINE 收文日：${receiptISO}`),
  ];
  if (letter.hearing?.date) {
    const hh = letter.hearing;
    blocks.push(bullet(`庭期：${hh.date} ${hh.time || ""} ${hh.type || ""} ${hh.courtroom || ""}`.trim()));
  }
  blocks.push({ type: "heading_3", heading_3: { rich_text: rt("要求事項") } });
  const reqs = letter.requirements || [];
  if (!reqs.length) blocks.push(bullet("（無，純通知）"));
  for (const r of reqs) blocks.push(bullet(`${r.item}｜期限原文：${r.deadline_text || "（未載）"}`));
  if (letter.unrecognized?.length) blocks.push(bullet(`未辨識欄位：${letter.unrecognized.join("、")}`));
  blocks.push({ type: "heading_3", heading_3: { rich_text: rt("原檔") } });
  blocks.push({ type: "paragraph", paragraph: { rich_text: fileLine } });
  return blocks;
}

// 收文記錄（每份函文都建）
async function createReceiptRecord({ title, caseId, receiptISO, letter, fileLine, templateId }) {
  const tpl = await getTemplate(templateId).catch((err) => {
    console.warn("📨 讀收文記錄範本失敗，改用預設值：", err?.body || err?.message);
    return null;
  });
  const properties = await withReviewMark(notion, ACTION_DB(), {
    ...(tpl?.props || { 律師進度: { status: { name: "律師已結案" } } }),
    名稱: { title: rt(title) },
    類型: { select: { name: "收文記錄" } },
    紀錄日期: { date: { start: receiptISO } },
  });
  if (caseId) properties["案件"] = { relation: [{ id: caseId }] };
  const children = [...(tpl?.blocks || []), ...letterInfoBlocks(letter, { fileLine, receiptISO })];
  return notion.pages.create({ parent: { database_id: ACTION_DB() }, properties, children: children.slice(0, 100) });
}

// 行動頁（函文要求補正／陳報／提出書狀／繳費才建）
async function createLetterAction({ title, caseId, dueISO, progress, ownerIds, letter, items, receiptPageId, computed, templateId }) {
  const tpl = await getTemplate(templateId).catch((err) => {
    console.warn("📨 讀行動範本失敗，改用預設版面：", err?.body || err?.message);
    return null;
  });
  const properties = await withReviewMark(notion, ACTION_DB(), {
    ...(tpl?.props || {}),
    名稱: { title: rt(title) },
    類型: { select: { name: "行動" } },
    律師進度: { status: { name: progress } },
    重要性: { select: { name: "等待分類" } },
    優先級: { select: { name: "等待分類" } },
  });
  if (caseId) properties["案件"] = { relation: [{ id: caseId }] };
  if (dueISO) properties["截止日期"] = { date: { start: dueISO } };
  if (ownerIds?.length) properties["負責人"] = { people: ownerIds.map((id) => ({ id })) };

  const keyItems = items.map((r) => ({
    type: "numbered_list_item",
    numbered_list_item: { rich_text: rt(`${r.item}（原文期限：${r.deadline_text || "未載"}${r.deadline?.date ? `；截止 ${r.deadline.date}${r.deadline.basis === "computed" ? "，推算，請核對送達日" : ""}` : ""}）`) },
  }));
  const todoItems = items.map((r) => ({ type: "to_do", to_do: { rich_text: rt(r.item), checked: false } }));
  if (computed) todoItems.push({ type: "to_do", to_do: { rich_text: rt("核對實際送達日，必要時修正截止日"), checked: false } });

  let children = tpl?.blocks ? JSON.parse(JSON.stringify(tpl.blocks)) : [];
  const okKey = insertIntoCallout(children, "行動重點", keyItems);
  const okTodo = insertIntoCallout(children, "待辦", todoItems);
  if (!okKey) children.push(...keyItems);
  if (!okTodo) children.push(...todoItems);

  const v = (x) => x || "未辨識";
  children.push({ type: "paragraph", paragraph: { rich_text: rt(`發文：${v(letter.court)} ${letter.division || ""}　${v(letter.issue_date)}　${v(letter.document_no)}`) } });
  if (computed) children.push({ type: "paragraph", paragraph: { rich_text: rt("⚠️ 截止日期為推算，請核對送達日（以 LINE 收文日起算，始日不算入，再提前 2 天）。") } });
  if (receiptPageId) children.push({ type: "paragraph", paragraph: { rich_text: mentionPage(receiptPageId, "收文記錄：") } });

  const page = await notion.pages.create({ parent: { database_id: ACTION_DB() }, properties, children: children.slice(0, 100) });
  // 寫完讀回驗證
  let verified = false;
  try {
    const back = await notion.pages.retrieve({ page_id: page.id });
    verified = plain(back.properties["名稱"]) === title;
  } catch {
    verified = false;
  }
  return { ...page, verified };
}

async function updateActionProgress(pageId, progress) {
  await notion.pages.update({ page_id: pageId, properties: { 律師進度: { status: { name: progress } } } });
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
  fillCaseNoIfEmpty,
  writeHearingRecord,
  findHearingPages,
  pickHearingPage,
  nextHearingLine,
  eventIdLine,
  listDueActions,
  findLastHearingRecord,
  listCasesWithNextHearing,
  isConfigured,
  findCasesByClientNames,
  listActionsSince,
  listDedupeCandidates,
  getAction,
  updateActionDue,
  appendToKeyPoints,
  getTemplate,
  insertIntoCallout,
  toCreatable,
  createReceiptRecord,
  createLetterAction,
  updateActionProgress,
};
