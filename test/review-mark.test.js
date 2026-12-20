// 助理核對標記：欄位／選項存在才加，讀不到 schema 不影響建頁
const test = require("node:test");
const assert = require("node:assert/strict");
const { reviewMarkFields, withReviewMark, _resetCache } = require("../assistant/review-mark");

const schema = {
  自動建立來源: { type: "select", select: { options: [{ name: "小幫手" }, { name: "建檔排程" }] } },
  助理核對: { type: "status", status: { options: [{ name: "待核對" }, { name: "已核對正確" }] } },
};

test("欄位與選項都在：兩個都加", () => {
  assert.deepEqual(reviewMarkFields(schema), {
    自動建立來源: { select: { name: "小幫手" } },
    助理核對: { status: { name: "待核對" } },
  });
});

test("資料庫還沒加欄位：什麼都不加", () => {
  assert.deepEqual(reviewMarkFields({ 名稱: { type: "title" } }), {});
  assert.deepEqual(reviewMarkFields(null), {});
});

test("選項被改名或型別不對：該欄略過", () => {
  const s = {
    自動建立來源: { type: "select", select: { options: [{ name: "機器人" }] } },
    助理核對: { type: "select", select: { options: [{ name: "待核對" }] } },
  };
  assert.deepEqual(reviewMarkFields(s), {});
});

test("withReviewMark 合併欄位、不改原物件、schema 有快取", async () => {
  _resetCache();
  let calls = 0;
  const notion = { databases: { retrieve: async () => { calls++; return { properties: schema }; } } };
  const base = { 名稱: { title: [] } };
  const out = await withReviewMark(notion, "db1", base);
  await withReviewMark(notion, "db1", base);
  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(out).sort(), ["助理核對", "名稱", "自動建立來源"].sort());
  assert.deepEqual(Object.keys(base), ["名稱"]);
});

test("讀 schema 失敗：原樣回傳，不丟錯", async () => {
  _resetCache();
  const notion = { databases: { retrieve: async () => { throw new Error("boom"); } } };
  const base = { 名稱: { title: [] } };
  const orig = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await withReviewMark(notion, "db1", base), base);
  } finally {
    console.warn = orig;
  }
});
