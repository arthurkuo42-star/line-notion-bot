// 助理管理頁面：Notion 讀寫
// 讀：主案件、案件行動總表（待核對清單、案件詳情）
// 寫：只寫三個欄位 —— 行動總表的「助理核對」「核對備註」、主案件的「已核對開庭日」
//     寫入前一律確認頁面屬於這兩個資料庫，避免寫到 integration 看得到的其他頁面。
const REVIEW_STATUSES = ["待核對", "有疑問請律師", "已核對正確", "已修正"];
const NOTE_MAX = 500;

const normId = (id) => String(id || "").replace(/-/g, "").toLowerCase();
const isPageId = (id) => /^[0-9a-f]{32}$/.test(normId(id));

const plain = (prop) => (prop?.[prop.type] || []).map((t) => t.plain_text).join("");
const selectName = (prop) => prop?.select?.name || prop?.status?.name || "";
const people = (prop) => (prop?.people || []).map((u) => u.name || "（未知）");
const dateOf = (prop) => (prop?.date ? { start: prop.date.start, end: prop.date.end, tz: prop.date.time_zone } : null);
const relIds = (prop) => (prop?.relation || []).map((r) => r.id);
const formulaStr = (prop) => (prop?.formula?.type === "string" ? prop.formula.string || "" : "");

function rt(text) {
  const s = String(text || "");
  const out = [];
  for (let i = 0; i < s.length && out.length < 100; i += 2000) out.push({ type: "text", text: { content: s.slice(i, i + 2000) } });
  return out;
}

function readAction(page) {
  const p = page.properties || {};
  return {
    id: page.id,
    url: page.url,
    title: plain(p["名稱"]) || "（無標題）",
    type: selectName(p["類型"]),
    recordDate: dateOf(p["紀錄日期"]),
    due: dateOf(p["截止日期"]),
    lawyerProgress: selectName(p["律師進度"]),
    review: selectName(p["助理核對"]),
    source: selectName(p["自動建立來源"]),
    note: plain(p["核對備註"]),
    owners: people(p["負責人"]),
    caseIds: relIds(p["案件"]),
    createdTime: page.created_time,
    lastEdited: page.last_edited_time,
  };
}

function readCase(page, { includeFee = false } = {}) {
  const p = page.properties || {};
  const c = {
    id: page.id,
    url: page.url,
    name: plain(p["Name"]) || "（無標題）",
    caseNo: plain(p["法院案號"]),
    status: selectName(p["狀態"]),
    caseType: selectName(p["案件類型"]),
    lawyers: people(p["負責律師"]),
    nextHearing: dateOf(p["下次開庭"]),
    confirmedHearing: dateOf(p["已核對開庭日"]),
    hearingPending: formulaStr(p["開庭日待核對"]) === "待核對",
    startDate: dateOf(p["開始日期（立案）"]),
    expectedEnd: dateOf(p["預計結案"]),
    dropboxUrl: p["Dropbox連結"]?.url || "",
    dropboxPath: plain(p["Dropbox路徑"]),
    remark: plain(p["備註"]),
    source: selectName(p["來源"]),
  };
  if (includeFee) c.fee = p["委任費"]?.number ?? null;
  return c;
}

function createData({ notion, actionDb, caseDb, now = () => new Date() }) {
  const caseCache = new Map(); // id → { at, page }
  const CASE_TTL = 5 * 60 * 1000;

  async function queryAll(database_id, body, max = 300) {
    const out = [];
    let cursor;
    do {
      const res = await notion.databases.query({ database_id, ...body, start_cursor: cursor, page_size: 100 });
      out.push(...res.results);
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor && out.length < max);
    return out;
  }

  async function getCasePage(id) {
    const hit = caseCache.get(id);
    if (hit && Date.now() - hit.at < CASE_TTL) return hit.page;
    const page = await notion.pages.retrieve({ page_id: id });
    caseCache.set(id, { at: Date.now(), page });
    return page;
  }

  const inDb = (page, db) => normId(page?.parent?.database_id) === normId(db);

  // 補上每筆行動的案件名稱（失敗就顯示「（讀不到）」，不擋整頁）
  async function attachCaseNames(items) {
    const ids = [...new Set(items.flatMap((i) => i.caseIds))];
    const names = new Map();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const page = await getCasePage(id);
          names.set(id, { id, name: plain(page.properties?.["Name"]) || "（無標題）" });
        } catch {
          names.set(id, { id, name: "（讀不到）" });
        }
      })
    );
    for (const i of items) i.cases = i.caseIds.map((id) => names.get(id)).filter(Boolean);
    return items;
  }

  const LISTS = {
    letters: { label: "函文", type: "收文記錄", sort: [{ property: "紀錄日期", direction: "descending" }] },
    actions: { label: "行動", type: "行動", sort: [{ property: "截止日期", direction: "ascending" }] },
    hearings: { label: "開庭記錄", type: "開庭記錄", sort: [{ property: "紀錄日期", direction: "descending" }] },
  };

  async function listPending(kind) {
    const spec = LISTS[kind];
    if (!spec) throw new Error(`unknown list ${kind}`);
    const pages = await queryAll(actionDb, {
      filter: {
        and: [
          { property: "類型", select: { equals: spec.type } },
          { property: "自動建立來源", select: { is_not_empty: true } },
          { property: "助理核對", status: { equals: "待核對" } },
        ],
      },
      sorts: [...spec.sort, { timestamp: "created_time", direction: "descending" }],
    });
    return attachCaseNames(pages.map(readAction));
  }

  async function listAskLawyer() {
    const pages = await queryAll(actionDb, {
      filter: { property: "助理核對", status: { equals: "有疑問請律師" } },
      sorts: [{ property: "截止日期", direction: "ascending" }],
    });
    return attachCaseNames(pages.map(readAction));
  }

  async function listHearingDates() {
    const pages = await queryAll(caseDb, {
      filter: {
        and: [
          { property: "開庭日待核對", formula: { string: { equals: "待核對" } } },
          { property: "狀態", status: { does_not_equal: "結案" } },
        ],
      },
      sorts: [{ property: "下次開庭", direction: "ascending" }],
    });
    return pages.map((p) => readCase(p));
  }

  async function getCaseDetail(caseId, { includeFee = false } = {}) {
    if (!isPageId(caseId)) return null;
    let page;
    try {
      page = await notion.pages.retrieve({ page_id: caseId });
    } catch (err) {
      if (err?.status === 404 || err?.code === "object_not_found") return null;
      throw err;
    }
    if (!inDb(page, caseDb) || page.archived || page.in_trash) return null;
    caseCache.set(page.id, { at: Date.now(), page });
    const items = await queryAll(actionDb, {
      filter: { property: "案件", relation: { contains: page.id } },
      sorts: [
        { property: "紀錄日期", direction: "descending" },
        { timestamp: "created_time", direction: "descending" },
      ],
    });
    return { case: readCase(page, { includeFee }), items: items.map(readAction) };
  }

  function stamp(user) {
    const d = new Date(now().getTime() + 8 * 3600 * 1000); // Asia/Taipei
    return `[${d.toISOString().slice(0, 16).replace("T", " ")} ${user.name}]`;
  }

  // 改「助理核對」，並在「核對備註」最後追加一行稽核紀錄
  async function setReview(pageId, { status, note, user }) {
    if (!isPageId(pageId)) return { ok: false, error: "頁面 ID 不正確" };
    if (!REVIEW_STATUSES.includes(status)) return { ok: false, error: "核對狀態不正確" };
    const cleanNote = String(note || "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, NOTE_MAX);
    if ((status === "有疑問請律師" || status === "已修正") && !cleanNote) {
      return { ok: false, error: status === "已修正" ? "請在備註寫原值與新值" : "請在備註寫疑點" };
    }
    const page = await notion.pages.retrieve({ page_id: pageId });
    if (!inDb(page, actionDb) || page.archived || page.in_trash) return { ok: false, error: "這一頁不在案件行動總表" };
    const prev = plain(page.properties?.["核對備註"]);
    const line = `${stamp(user)} ${status}${cleanNote ? `：${cleanNote}` : ""}`;
    const merged = prev ? `${prev}\n${line}` : line;
    await notion.pages.update({
      page_id: page.id,
      properties: {
        助理核對: { status: { name: status } },
        核對備註: { rich_text: rt(merged) },
      },
    });
    return { ok: true, page: { id: page.id, title: plain(page.properties?.["名稱"]) } };
  }

  // 把目前的「下次開庭」抄到「已核對開庭日」；助理看到的值（expectedStart）跟現在不同就拒絕
  async function confirmHearing(caseId, { expectedStart }) {
    if (!isPageId(caseId)) return { ok: false, error: "案件 ID 不正確" };
    const page = await notion.pages.retrieve({ page_id: caseId });
    if (!inDb(page, caseDb) || page.archived || page.in_trash) return { ok: false, error: "這一頁不在主案件資料庫" };
    const cur = page.properties?.["下次開庭"]?.date;
    if (!cur?.start) return { ok: false, error: "這件案子目前沒有「下次開庭」" };
    if (cur.start !== expectedStart) return { ok: false, error: "「下次開庭」剛剛被改過，請重新整理後再核對" };
    await notion.pages.update({
      page_id: page.id,
      properties: { 已核對開庭日: { date: { start: cur.start, end: cur.end || null, time_zone: cur.time_zone || null } } },
    });
    caseCache.delete(page.id);
    return { ok: true, page: { id: page.id, title: plain(page.properties?.["Name"]), start: cur.start } };
  }

  return { listPending, listAskLawyer, listHearingDates, getCaseDetail, setReview, confirmHearing, LISTS };
}

module.exports = { createData, readAction, readCase, isPageId, normId, REVIEW_STATUSES };
