// 泓品小幫手：助理核對標記（2026-12-19 郭律師指示）
// 小幫手在案件行動總表新建的頁面，一律加上
//   自動建立來源＝小幫手、助理核對＝待核對
// 讓助理在 Notion「待核對」檢視與助理管理頁面看得到。
// 欄位或選項不存在（例如資料庫還沒加欄位）就略過，絕不讓建頁失敗。
const SOURCE_PROP = "自動建立來源";
const REVIEW_PROP = "助理核對";
const SOURCE_VALUE = "小幫手";
const REVIEW_VALUE = "待核對";

const SCHEMA_TTL = 10 * 60 * 1000;
let cache = { at: 0, dbId: null, props: null };

function optionNames(prop) {
  if (!prop) return [];
  return (prop[prop.type]?.options || []).map((o) => o.name);
}

// 純函式：依 schema 回傳要加的欄位（不改傳入的物件）
function reviewMarkFields(schemaProps, source = SOURCE_VALUE) {
  const out = {};
  if (!schemaProps) return out;
  const src = schemaProps[SOURCE_PROP];
  if (src?.type === "select" && optionNames(src).includes(source)) {
    out[SOURCE_PROP] = { select: { name: source } };
  }
  const rev = schemaProps[REVIEW_PROP];
  if (rev?.type === "status" && optionNames(rev).includes(REVIEW_VALUE)) {
    out[REVIEW_PROP] = { status: { name: REVIEW_VALUE } };
  }
  return out;
}

async function getSchema(notion, dbId) {
  if (cache.props && cache.dbId === dbId && Date.now() - cache.at < SCHEMA_TTL) return cache.props;
  const db = await notion.databases.retrieve({ database_id: dbId });
  cache = { at: Date.now(), dbId, props: db.properties };
  return db.properties;
}

// 回傳 { ...properties, 自動建立來源, 助理核對 }；讀 schema 失敗就原樣回傳
async function withReviewMark(notion, dbId, properties) {
  try {
    const schema = await getSchema(notion, dbId);
    return { ...properties, ...reviewMarkFields(schema) };
  } catch (err) {
    console.warn("🤖 讀案件行動總表欄位失敗，這頁不加助理核對標記：", err?.body || err?.message);
    return properties;
  }
}

function _resetCache() {
  cache = { at: 0, dbId: null, props: null };
}

module.exports = { reviewMarkFields, withReviewMark, SOURCE_PROP, REVIEW_PROP, _resetCache };
