// 執行：node --test test/
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("../assistant/hearing");

test("parseCaseNo 各種寫法", () => {
  assert.equal(h.parseCaseNo("115訴4768 行股 言詞辯論 王○○"), "115訴4768");
  assert.equal(h.parseCaseNo("114年度重家繼訴字第39號 準備程序"), "114重家繼訴39");
  assert.equal(h.parseCaseNo("115 司家移調 5 知股 調解"), "115司家移調5");
  assert.equal(h.parseCaseNo("12月22日 115上72 民盈股"), "115上72");
  assert.equal(h.parseCaseNo("第2次開庭 115旗簡201"), "115旗簡201");
  assert.equal(h.parseCaseNo("與客戶面談 10點30分"), null);
  assert.equal(h.parseCaseNo("BNI 例會"), null);
});

test("toHearing 須同時有案號與庭別，取消跳過、全天跳過", () => {
  const ev = (summary, extra = {}) => ({
    id: "e1",
    summary,
    start: { dateTime: "2026-12-22T11:00:00+08:00" },
    end: { dateTime: "2026-12-22T11:30:00+08:00" },
    ...extra,
  });
  assert.ok(h.toHearing(ev("115訴4768 行股 言詞辯論")));
  assert.equal(h.toHearing(ev("115訴4768 行股")), null); // 無庭別
  assert.equal(h.toHearing(ev("言詞辯論 王小明")), null); // 無案號
  assert.equal(h.toHearing(ev("（取消）115訴4768 言詞辯論")), null);
  assert.equal(h.toHearing(ev("115訴4768 言詞辯論", { status: "cancelled" })), null);
  assert.equal(
    h.toHearing({ id: "x", summary: "115訴4768 言詞辯論", start: { date: "2026-12-22" }, end: { date: "2026-12-23" } }),
    null
  );
  assert.equal(h.toHearing(ev("114年度重家繼訴字第39號 準備程序")).type, "準備程序");
});

test("nameCandidates 去掉案號、股別、法院、庭別", () => {
  assert.deepEqual(h.nameCandidates("115訴4768 行股 臺北地院 言詞辯論 王小明"), ["王小明"]);
  assert.deepEqual(h.nameCandidates("115訴4768 言詞辯論 王○○"), []);
});

test("askTime：結束 1 小時後；20:00 後結束 → 隔天 08:30；22:00 後 → 隔天 08:30", () => {
  const T = (s) => new Date(s);
  assert.equal(h.askTime(T("2026-12-22T11:30:00+08:00")).toISOString(), T("2026-12-22T12:30:00+08:00").toISOString());
  assert.equal(h.askTime(T("2026-12-22T20:10:00+08:00")).toISOString(), T("2026-12-23T08:30:00+08:00").toISOString());
  assert.equal(h.askTime(T("2026-12-22T21:15:00+08:00")).toISOString(), T("2026-12-23T08:30:00+08:00").toISOString());
  assert.equal(h.askTime(T("2026-12-22T19:30:00+08:00")).toISOString(), T("2026-12-22T20:30:00+08:00").toISOString());
});

test("台北時間格式", () => {
  const d = new Date("2026-12-22T03:05:00Z");
  assert.equal(h.fmtTpe(d), "12/22 11:05");
  assert.equal(h.tpeISODate(d), "2026-12-22");
  assert.equal(h.tpeISODateTime(d), "2026-12-22T11:05:00+08:00");
});

test("nextPollTime：上班時間每小時 30 分，下班與週末跳到下個上班日 08:30", () => {
  const cfg = { hours: [8, 18], days: [1, 5] };
  const T = (s) => new Date(s);
  const at = (s) => h.nextPollTime(T(s), cfg).toISOString();
  // 2026-12-22 是週二
  assert.equal(at("2026-12-22T10:05:00+08:00"), T("2026-12-22T10:30:00+08:00").toISOString());
  assert.equal(at("2026-12-22T10:30:00+08:00"), T("2026-12-22T11:30:00+08:00").toISOString());
  assert.equal(at("2026-12-22T18:40:00+08:00"), T("2026-12-23T08:30:00+08:00").toISOString());
  assert.equal(at("2026-12-22T06:00:00+08:00"), T("2026-12-22T08:30:00+08:00").toISOString());
  // 2026-12-25 週五傍晚 → 2026-12-28 週一 08:30
  assert.equal(at("2026-12-25T18:45:00+08:00"), T("2026-12-28T08:30:00+08:00").toISOString());
  assert.equal(h.inPollWindow(T("2026-12-26T10:00:00+08:00"), cfg), false); // 週六
  assert.equal(h.inPollWindow(T("2026-12-22T10:00:00+08:00"), cfg), true);
});

test("debug：前面有日期也找得到案號；書狀期限不算庭期", () => {
  const ev = (s) => ({ id: "x", summary: s, start: { dateTime: "2026-12-22T10:00:00+08:00" }, end: { dateTime: "2026-12-22T11:00:00+08:00" } });
  assert.equal(h.parseCaseNo("12/22開庭 115訴4768"), "115訴4768");
  assert.equal(h.parseCaseNo("1月5日 準備程序 114重家繼訴39"), "114重家繼訴39");
  for (const t of ["115訴4768 準備書狀截止", "115訴4768 調查證據聲請", "115訴4768 和解書簽署", "115訴4768 陳報期限"]) {
    assert.equal(h.toHearing(ev(t)), null, t);
  }
  for (const t of ["115訴4768 準備程序", "115訴4768 和解庭", "115訴4768 調查庭", "115訴4768 宣判"]) {
    assert.ok(h.toHearing(ev(t)), t);
  }
});
