// 晨報內容模擬：假行事曆＋假 Notion，檢查四段內容
const test = require("node:test");
// 測試時把程式日誌靜音：子程序印大量 emoji 日誌，偶爾會干擾 node --test 的結果傳遞（Node 本身的問題）
if (!process.env.TEST_VERBOSE) for (const k of ["log", "warn", "error"]) console[k] = () => {};
const assert = require("node:assert/strict");
const h = require("../assistant/hearing");
const { buildBriefing, packMessages } = require("../assistant/briefing");

const now = new Date("2026-12-22T07:30:00+08:00"); // 週二
const ev = (id, summary, start, end, extra = {}) => ({
  id,
  summary,
  start: { dateTime: start },
  end: { dateTime: end },
  ...extra,
});

const calendars = [
  { name: "泓品-泓志", id: "c1", lawyer: "郭律師", lineUserId: "U1" },
  { name: "泓品-婉瑜", id: "c2", lawyer: "陳律師" },
];

const eventsByCal = {
  c1: [
    ev("a", "115訴4768 行股 言詞辯論", "2026-12-22T11:00:00+08:00", "2026-12-22T11:30:00+08:00", { location: "臺北地院 第12法庭" }),
    ev("b", "115上72 民盈股 準備程序", "2026-12-30T10:10:00+08:00", "2026-12-30T10:40:00+08:00"),
    ev("c", "言詞辯論 黃靖哲", "2027-01-04T14:00:00+08:00", "2027-01-04T15:00:00+08:00"),
    ev("d", "準備書狀 勤益", "2026-12-23T09:00:00+08:00", "2026-12-23T10:00:00+08:00"), // 不是庭
  ],
  c2: [ev("e", "115家調2325 圓股 調解", "2026-12-23T14:00:00+08:00", "2026-12-23T15:00:00+08:00")],
};

const cases = {
  "115訴4768": [{ id: "k1", name: "114A052-勤益螺絲-返還報酬", nextHearing: "2026-12-22T11:00:00.000+08:00" }],
  "115上72": [{ id: "k2", name: "115A011-林清娟-履行契約", nextHearing: "2026-12-30T10:00:00.000+08:00" }], // 時間差 10 分鐘
  "115家調2325": [{ id: "k3", name: "114A056-吳彥榮-遺產分割", nextHearing: null }], // Notion 空白
};

const deps = {
  calendar: { listEvents: async (id) => eventsByCal[id] || [] },
  store: {
    findCasesByCaseNo: async (k) => cases[k] || [],
    findLastHearingRecord: async (id) => (id === "k1" ? { url: "https://notion.so/rec-k1" } : null),
    getCase: async (id) => ({ id, name: id === "k1" ? "114A052-勤益螺絲-返還報酬" : "某案" }),
    listDueActions: async () => [
      { title: "陳報損害計算", due: "2026-12-18", progress: "郭律處理中", people: ["郭泓志"], caseIds: ["k1"] },
      { title: "閱卷", due: "2026-12-22", progress: null, people: [], caseIds: [] },
      { title: "準備書狀", due: "2026-12-24", progress: "律師未開始", people: [], caseIds: ["k1"] },
    ],
    listOpenLogs: async (lawyer) =>
      lawyer === "郭律師" ? [{ title: "12/19 115訴867 準備程序", status: "已詢問", askedAt: "2026-12-19T15:30:00+08:00" }] : [],
    listCasesWithNextHearing: async () => [
      { id: "k1", name: "114A052-勤益螺絲-返還報酬", nextHearing: "2026-12-22T11:00:00.000+08:00" },
      { id: "k9", name: "115B013-黃靖哲-過失傷害", nextHearing: "2027-01-04" },
    ],
  },
};

test("晨報四段內容", async () => {
  const sections = await buildBriefing({ now, calendars, lawyers: ["郭律師", "陳律師"], deps });
  const all = sections.join("\n\n");
  if (process.env.TEST_VERBOSE) process.stdout.write("\n" + all + "\n");

  assert.match(sections[0], /泓品晨報 12\/22（二）/);

  // 1. 今明庭期：今天勤益（附上次記錄）、明天吳彥榮；「準備書狀」不算庭；12/30 不在今明
  assert.match(sections[1], /今明庭期（2）/);
  assert.match(sections[1], /11:00–11:30 郭律師｜言詞辯論/);
  assert.match(sections[1], /rec-k1/);
  assert.match(sections[1], /14:00–15:00 陳律師｜調解/);
  assert.doesNotMatch(sections[1], /準備書狀|115上72/);

  // 2. 待辦分組
  assert.match(sections[2], /逾期 1／今天 1／3 天內 1/);
  assert.match(sections[2], /\[12\/18\] 陳報損害計算｜114A052-勤益螺絲-返還報酬｜郭律處理中／郭泓志/);

  // 3. 開庭回報未完成
  assert.match(sections[3], /開庭回報未完成（1）/);

  // 4. 不一致：林清娟時間差、吳彥榮空白、黃靖哲標題沒案號＋Notion 有但行事曆找不到；勤益一致不列
  assert.match(sections[4], /林清娟.*行事曆 12\/30 10:10，Notion 寫 12\/30 10:00/);
  assert.match(sections[4], /吳彥榮.*「下次開庭」空白/);
  assert.match(sections[4], /黃靖哲.*行事曆找不到/);
  assert.match(sections[4], /「言詞辯論 黃靖哲」.*標題沒有案號/);
  assert.doesNotMatch(sections[4], /勤益/);
});

test("packMessages 合併成最少則數、單則不超過上限", () => {
  const msgs = packMessages(["a".repeat(3000), "b".repeat(3000), "c".repeat(100)], 4800);
  assert.equal(msgs.length, 2);
  assert.ok(msgs.every((m) => m.length <= 4800));
});

test("nextBriefingTime：週一到週五 07:30，週五之後跳到週一", () => {
  const cfg = { time: { h: 7, mi: 30 }, days: [1, 5] };
  const T = (s) => new Date(s);
  assert.equal(h.nextBriefingTime(T("2026-12-22T06:00:00+08:00"), cfg).toISOString(), T("2026-12-22T07:30:00+08:00").toISOString());
  assert.equal(h.nextBriefingTime(T("2026-12-22T07:30:00+08:00"), cfg).toISOString(), T("2026-12-23T07:30:00+08:00").toISOString());
  assert.equal(h.nextBriefingTime(T("2026-12-25T09:00:00+08:00"), cfg).toISOString(), T("2026-12-28T07:30:00+08:00").toISOString());
});

test("debug：同一場庭在兩本行事曆只列一次", async () => {
  const same = ev("z", "115訴4768 行股 言詞辯論", "2026-12-22T11:00:00+08:00", "2026-12-22T11:30:00+08:00");
  const d2 = { ...deps, calendar: { listEvents: async () => [same] } };
  const sections = await buildBriefing({ now, calendars, lawyers: ["郭律師"], deps: d2 });
  assert.match(sections[1], /今明庭期（1）/);
  assert.match(sections[1], /郭律師、陳律師｜言詞辯論/);
});
