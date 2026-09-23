const { Client } = require("@notionhq/client");
const axios = require("axios");
const FormData = require("form-data");

const notion = new Client({ auth: process.env.NOTION_TOKEN });

const NOTE_DATABASE_ID = process.env.NOTION_DATABASE_ID;
const EXPENSE_DATABASE_ID = process.env.NOTION_EXPENSE_DATABASE_ID;

// 記帳資料庫的欄位與選項一律以 Notion 實際 schema 為準（快取 5 分鐘）。
// 在 Notion 增刪欄位或選項不必改程式；不存在的欄位/選項直接略過，
// 避免「xxx is not a property that exists」讓整筆寫入失敗（2026-09 踩坑）。
const SCHEMA_TTL = 5 * 60 * 1000;
let expenseSchemaCache = { at: 0, props: null };

async function getExpenseSchema() {
  if (expenseSchemaCache.props && Date.now() - expenseSchemaCache.at < SCHEMA_TTL) {
    return expenseSchemaCache.props;
  }
  const db = await notion.databases.retrieve({ database_id: EXPENSE_DATABASE_ID });
  expenseSchemaCache = { at: Date.now(), props: db.properties };
  return db.properties;
}

function optionNames(prop) {
  if (!prop) return [];
  return (prop[prop.type]?.options || []).map((o) => o.name);
}

// 給 AI 的選項清單，讓它只能從資料庫現有選項挑
async function getExpenseOptions() {
  const props = await getExpenseSchema();
  return {
    types: optionNames(props["類型"]),
    categories: optionNames(props["分類"]),
    accounts: optionNames(props["帳戶/負債"]),
  };
}

// ── note database（原有待辦/備忘）────────────────────
async function createTaskPage(title, dueDate, content = null) {
  const properties = {
    Task: {
      title: [{ text: { content: title } }],
    },
  };

  if (dueDate) {
    properties["Due Date"] = {
      date: { start: dueDate },
    };
  }

  const createParams = {
    parent: { database_id: NOTE_DATABASE_ID },
    properties,
  };

  if (process.env.NOTION_TEMPLATE_ID) {
    createParams.template = { id: process.env.NOTION_TEMPLATE_ID };
  }

  if (content) {
    createParams.children = buildParagraphBlocks(content);
  }

  const page = await notion.pages.create(createParams);
  return page;
}

// ── 記帳資料庫（泓志記帳｜收支與負債）─────────────────
// 預期欄位：名稱(title)、金額(number)、類型(select)、分類(select)、
//   帳戶/負債(select)、付款日(date)、請款狀態(status)、備註(text)
// 實際寫入前會比對 schema，資料庫沒有的欄位或選項一律略過。
async function createExpensePage(data) {
  const {
    title,
    amount,
    type = "支出",
    category,
    account,
    date,
    dueDate,
    note,
  } = data;

  const props = await getExpenseSchema();
  const has = (name, propType) => props[name]?.type === propType;
  const hasOption = (name, value) => !!value && optionNames(props[name]).includes(value);
  const titleKey = Object.keys(props).find((k) => props[k].type === "title");

  const properties = {
    [titleKey]: {
      title: [{ text: { content: title || "未命名支出" } }],
    },
  };

  const safeType = hasOption("類型", type) ? type : "支出";
  if (hasOption("類型", safeType)) {
    properties["類型"] = { select: { name: safeType } };
  }
  if (hasOption("請款狀態", "未請款")) {
    properties["請款狀態"] = { status: { name: "未請款" } };
  }
  if (has("金額", "number") && typeof amount === "number" && !Number.isNaN(amount)) {
    properties["金額"] = { number: amount };
  }
  if (hasOption("分類", category)) {
    properties["分類"] = { select: { name: category } };
  }
  if (hasOption("帳戶/負債", account)) {
    properties["帳戶/負債"] = { select: { name: account } };
  }
  // 有「日期」欄就分開寫；沒有就併進「付款日」（帳單以繳款截止日優先，否則用消費日）
  if (has("日期", "date") && date) {
    properties["日期"] = { date: { start: date } };
    if (dueDate && has("付款日", "date")) {
      properties["付款日"] = { date: { start: dueDate } };
    }
  } else if (has("付款日", "date") && (dueDate || date)) {
    properties["付款日"] = { date: { start: dueDate || date } };
  }
  if (has("備註", "rich_text") && note) {
    properties["備註"] = { rich_text: [{ text: { content: note.slice(0, 2000) } }] };
  }

  const page = await notion.pages.create({
    parent: { database_id: EXPENSE_DATABASE_ID },
    properties,
  });
  return page;
}

// 從 Notion 回傳的頁面讀出實際寫入的值，讓 LINE 卡片與 Notion 一致
// （被過濾掉的選項、日期併入付款日等都會如實反映）
function readExpenseProps(page) {
  const p = page.properties || {};
  const text = (prop) => (prop?.[prop.type] || []).map((t) => t.plain_text).join("");
  const titleProp = Object.values(p).find((prop) => prop.type === "title");
  return {
    title: text(titleProp),
    amount: p["金額"]?.number ?? null,
    type: p["類型"]?.select?.name || null,
    category: p["分類"]?.select?.name || null,
    account: p["帳戶/負債"]?.select?.name || null,
    date: p["日期"]?.date?.start || null,
    payDate: p["付款日"]?.date?.start || null,
    note: p["備註"] ? text(p["備註"]) : null,
  };
}

// 更新記帳頁面的「請款狀態」（未請款/不需請款/已請款）
async function updateClaimStatus(pageId, statusName) {
  await notion.pages.update({
    page_id: pageId,
    properties: {
      請款狀態: { status: { name: statusName } },
    },
  });
}

// 誤判補救：把已建的記帳頁面搬到 note database 不方便（跨庫無法直接 move），
// 改為在 note database 另建一頁，把原頁附的照片/PDF 複製過去，再封存原記帳頁。
// 附件先複製成功才封存，避免檔案隨封存頁一起消失。
async function convertExpenseToNote(expensePageId, title, content = null) {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });
  const note = await createTaskPage(title || "改存備忘", today, content);
  await copyFileBlocks(expensePageId, note.id);
  await notion.pages.update({ page_id: expensePageId, archived: true });
  return note;
}

// 下載來源頁面上 Notion 託管的 image/pdf/file 區塊，重新上傳到目標頁面
async function copyFileBlocks(fromPageId, toPageId) {
  const { results } = await notion.blocks.children.list({ block_id: fromPageId, page_size: 100 });
  for (const block of results) {
    const inner = block[block.type];
    if (!["image", "pdf", "file"].includes(block.type) || inner?.type !== "file") continue;

    const res = await axios.get(inner.file.url, { responseType: "arraybuffer" });
    const mimeType = res.headers["content-type"] || "application/octet-stream";
    const fileName =
      inner.name || decodeURIComponent(new URL(inner.file.url).pathname.split("/").pop());
    await appendFileToPage(toPageId, Buffer.from(res.data), mimeType, fileName);
  }
}

// ── 共用：上傳檔案並附到指定頁面 ─────────────────────
async function appendFileToPage(pageId, fileBuffer, mimeType, fileName) {
  const headers = {
    Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };

  // Step 1：建立 file upload 物件
  const createResponse = await axios.post(
    "https://api.notion.com/v1/file_uploads",
    {},
    { headers }
  );

  const { id: fileUploadId, upload_url } = createResponse.data;

  // Step 2：用 multipart/form-data 上傳檔案內容
  const form = new FormData();
  form.append("file", fileBuffer, {
    filename: fileName,
    contentType: mimeType,
  });

  await axios.post(upload_url, form, {
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      "Notion-Version": "2022-06-28",
      ...form.getHeaders(),
    },
  });

  // Step 3：依照 mimeType 決定 block 類型
  const isImage = mimeType.startsWith("image/");
  const isPDF = mimeType === "application/pdf";

  const blockType = isImage ? "image" : isPDF ? "pdf" : "file";

  await notion.blocks.children.append({
    block_id: pageId,
    children: [
      {
        type: blockType,
        [blockType]: {
          type: "file_upload",
          file_upload: { id: fileUploadId },
        },
      },
    ],
  });
}

function buildParagraphBlocks(content) {
  const CHUNK_SIZE = 2000;
  const chunks = [];
  for (let i = 0; i < content.length; i += CHUNK_SIZE) {
    chunks.push(content.slice(i, i + CHUNK_SIZE));
  }
  return chunks.map((chunk) => ({
    type: "paragraph",
    paragraph: {
      rich_text: [{ type: "text", text: { content: chunk } }],
    },
  }));
}

module.exports = {
  createTaskPage,
  createExpensePage,
  updateClaimStatus,
  getExpenseOptions,
  readExpenseProps,
  convertExpenseToNote,
  appendFileToPage,
};
