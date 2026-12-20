// 本機預覽助理管理頁面（虛構資料，不連 Notion、不連 LINE）
//   node scripts/preview-staff-web.js
// 會印出一個已登入的網址（cookie 用隨機金鑰現場簽出，只在這次執行有效）。
const crypto = require("crypto");
const express = require("express");
const { registerStaffWeb } = require("../web");
const S = require("../web/session");

const PORT = Number(process.env.PORT || 3999);
const SECRET = crypto.randomBytes(32).toString("hex");
const UID = "U" + "0".repeat(32);
const role = process.argv[2] === "staff" ? "staff" : "lawyer";

const id = (n) => String(n).padStart(32, "0");
const caseA = { id: id(101), name: "115A901-王小明-給付工程款" };
const caseB = { id: id(102), name: "115A902-甲乙公司-確認債權" };
const mk = (o) => ({ url: "https://www.notion.so/", owners: [], note: "", lawyerProgress: "", recordDate: null, due: null, ...o, caseIds: o.cases.map((c) => c.id) });

const items = {
  letters: [
    mk({ id: id(1), title: "115A901-20261218王小明法院函文", type: "收文記錄", source: "小幫手", review: "待核對", recordDate: { start: "2026-12-18" }, cases: [caseA], lawyerProgress: "律師已結案" }),
  ],
  actions: [
    mk({ id: id(2), title: "要補正", type: "行動", source: "小幫手", review: "待核對", due: { start: "2026-12-23" }, cases: [caseA], lawyerProgress: "郭律處理中", owners: ["郭泓志"] }),
    mk({ id: id(3), title: "要出狀", type: "行動", source: "工作追蹤", review: "待核對", due: { start: "2027-01-08" }, cases: [caseB], lawyerProgress: "律師未開始" }),
  ],
  hearings: [mk({ id: id(4), title: "20261222-甲乙-準備", type: "開庭記錄", source: "建檔排程", review: "待核對", recordDate: { start: "2026-12-22" }, cases: [caseB], owners: ["吳濬煬"] })],
  ask: [
    mk({ id: id(5), title: "要陳報", type: "行動", source: "小幫手", review: "有疑問請律師", due: { start: "2026-12-28" }, cases: [caseA], note: "[2026-12-20 10:12 助理A] 有疑問請律師：函文寫收受後 10 日，但送達證書日期看不清楚" }),
  ],
};
const caseRow = (c, extra) => ({
  ...c, url: "https://www.notion.so/", caseNo: "115年度訴字第0000號", status: "進行中", caseType: "民事", lawyers: ["郭泓志"],
  nextHearing: { start: "2027-01-05T01:10:00.000Z" }, confirmedHearing: null, hearingPending: true, startDate: { start: "2026-10-01" },
  expectedEnd: { start: "2027-10-01" }, dropboxUrl: "https://www.dropbox.com/", dropboxPath: "01民事案件/115A901-王小明", remark: "", source: "轉介紹", fee: 120000, ...extra,
});
const dates = [caseRow(caseA), caseRow(caseB, { nextHearing: { start: "2026-12-22T03:00:00.000Z" }, confirmedHearing: { start: "2026-12-15T03:00:00.000Z" } })];

const data = {
  listPending: async (k) => items[k],
  listAskLawyer: async () => items.ask,
  listHearingDates: async () => dates,
  getCaseDetail: async (cid) =>
    cid === caseA.id ? { case: caseRow(caseA), items: [...items.letters, ...items.actions.slice(0, 1), ...items.ask].map((i) => ({ ...i, cases: [] })) } : null,
  setReview: async (pid, { status }) => ({ ok: true, page: { id: pid, title: "（預覽）" , status } }),
  confirmHearing: async (cid, { expectedStart }) => ({ ok: true, page: { id: cid, title: "（預覽）", start: expectedStart } }),
};

const env = {
  STAFF_WEB_ENABLED: "1",
  STAFF_WEB_BASE_URL: `http://localhost:${PORT}`,
  LINE_LOGIN_CHANNEL_ID: "preview",
  LINE_LOGIN_CHANNEL_SECRET: "preview",
  STAFF_SESSION_SECRET: SECRET,
  NOTION_ACTION_DB_ID: id(9001),
  NOTION_CASE_DB_ID: id(9002),
  STAFF_WEB_USERS: JSON.stringify([{ name: role === "lawyer" ? "郭律師" : "助理A", lineUserId: UID, role }]),
};

const app = express();
registerStaffWeb(app, { env, data });
const sess = S.newSession({ lineUserId: UID, role, name: role === "lawyer" ? "郭律師" : "助理A" });
const cookie = S.sign(SECRET, sess);
app.get("/preview-login", (req, res) => {
  res.append("Set-Cookie", S.cookieString("hp_staff", cookie, { maxAgeSec: 28800, secure: false }));
  res.redirect("/staff");
});
app.listen(PORT, () => console.log(`預覽：http://localhost:${PORT}/preview-login（角色：${role}）`));
