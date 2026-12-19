// 一次性實測：Notion API 能不能把「律師口述」插到開庭記錄模板最上方（兩欄區塊之前）
// 用法（需要 Railway 上同一組 NOTION_TOKEN、NOTION_ACTION_DB_ID、NOTION_HEARING_TEMPLATE_ID）：
//   node scripts/test-notion-prepend.js
// 會在案件行動總表建一頁「【測試】小幫手插入位置」，測完自動移到垃圾桶，不會留下資料。
require("dotenv").config();
const axios = require("axios");

const VERSION = "2025-09-03";
const api = (method, path, data) =>
  axios({
    method,
    url: `https://api.notion.com/v1/${path}`,
    data,
    headers: { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
  }).then((r) => r.data);

async function main() {
  const { NOTION_TOKEN, NOTION_ACTION_DB_ID, NOTION_HEARING_TEMPLATE_ID } = process.env;
  if (!NOTION_TOKEN || !NOTION_ACTION_DB_ID || !NOTION_HEARING_TEMPLATE_ID) {
    console.error("缺 NOTION_TOKEN／NOTION_ACTION_DB_ID／NOTION_HEARING_TEMPLATE_ID");
    process.exit(1);
  }
  let pageId;
  try {
    console.log("1. 用開庭記錄模板建測試頁…");
    const page = await api("post", "pages", {
      parent: { database_id: NOTION_ACTION_DB_ID },
      properties: { 名稱: { title: [{ text: { content: "【測試】小幫手插入位置（會自動刪除）" } }] } },
      template: { type: "template_id", template_id: NOTION_HEARING_TEMPLATE_ID },
    });
    pageId = page.id;
    let first = [];
    for (let i = 0; i < 10 && !first.length; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      first = (await api("get", `blocks/${pageId}/children?page_size=5`)).results;
    }
    console.log(`   模板套用後第一個區塊：${first[0]?.type || "（還是空的）"}`);

    console.log("2. 用 position: start 插入測試段落…");
    await api("patch", `blocks/${pageId}/children`, {
      children: [{ type: "paragraph", paragraph: { rich_text: [{ text: { content: "律師口述（測試）" } }] } }],
      position: { type: "start" },
    });
    const after = (await api("get", `blocks/${pageId}/children?page_size=5`)).results;
    const top = after[0];
    const ok = top?.type === "paragraph" && (top.paragraph.rich_text[0]?.plain_text || "").includes("律師口述");
    console.log(ok ? "✅ 成功：律師口述在最上方（兩欄區塊之前）" : `❌ 失敗：最上方是 ${top?.type}`);
    console.log(`   順序：${after.map((b) => b.type).join(" → ")}`);
  } catch (err) {
    console.error("❌ 錯誤：", err.response?.data || err.message);
  } finally {
    if (pageId) {
      await api("patch", `pages/${pageId}`, { in_trash: true }).catch(() => api("patch", `pages/${pageId}`, { archived: true }));
      console.log("3. 測試頁已移到垃圾桶");
    }
  }
}

main();
