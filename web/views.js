// 助理管理頁面：HTML（伺服器端渲染，不用前端 JS）
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const WEEK = "日一二三四五六";

// Notion 日期 → 台北時間顯示
function fmtDate(d) {
  if (!d?.start) return "";
  const one = (s) => {
    if (!s.includes("T")) {
      const [y, m, dd] = s.split("-");
      const w = new Date(Date.UTC(+y, +m - 1, +dd)).getUTCDay();
      return `${y}/${m}/${dd}（${WEEK[w]}）`;
    }
    const t = new Date(new Date(s).getTime() + 8 * 3600 * 1000);
    const iso = t.toISOString();
    return `${iso.slice(0, 10).replace(/-/g, "/")}（${WEEK[t.getUTCDay()]}）${iso.slice(11, 16)}`;
  };
  return d.end ? `${one(d.start)} → ${one(d.end)}` : one(d.start);
}

const ROLE = { lawyer: "律師", staff: "助理" };

function layout({ title, user, csrf, body, flash }) {
  const head = user
    ? `<header class="top"><a class="brand" href="/staff">泓品法律事務所｜助理管理</a>
  <div class="who">${esc(user.name)}（${ROLE[user.role] || ""}）
  <form method="post" action="/staff/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="link">登出</button></form></div></header>`
    : `<header class="top"><span class="brand">泓品法律事務所｜助理管理</span></header>`;
  const fl = flash ? `<div class="flash ${flash.ok ? "ok" : "err"}" role="status">${esc(flash.msg)}</div>` : "";
  return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}｜泓品助理管理</title>
<link rel="stylesheet" href="/staff/app.css">
</head><body>${head}<main>${fl}${body}</main>
<footer class="foot">本頁內容為當事人個資與案件資料，僅供所內人員執行職務使用，請勿截圖外傳。</footer>
</body></html>`;
}

function loginPage({ error } = {}) {
  return layout({
    title: "登入",
    body: `<section class="card login">
  <h1>助理管理頁面</h1>
  <p>請用所內登記的 LINE 帳號登入。</p>
  ${error ? `<p class="err">${esc(error)}</p>` : ""}
  <a class="btn line" href="/staff/login">用 LINE 登入</a>
</section>`,
  });
}

function messagePage({ title, msg, user, csrf }) {
  return layout({ title, user, csrf, body: `<section class="card"><h1>${esc(title)}</h1><p>${esc(msg)}</p><p><a href="/staff">回首頁</a></p></section>` });
}

const notionLink = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
const caseLinks = (cases = []) =>
  cases.length ? cases.map((c) => `<a href="/staff/case/${esc(c.id.replace(/-/g, ""))}">${esc(c.name)}</a>`).join("、") : `<span class="muted">（未關聯案件）</span>`;

function pill(text, cls = "") {
  return text ? `<span class="pill ${cls}">${esc(text)}</span>` : "";
}

const REVIEW_CLS = { 待核對: "gray", 有疑問請律師: "red", 已核對正確: "green", 已修正: "green" };

function reviewForm(item, { csrf, back }) {
  return `<form class="review" method="post" action="/staff/review/${esc(item.id.replace(/-/g, ""))}">
  <input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="back" value="${esc(back)}">
  <label class="sr" for="n-${esc(item.id)}">核對備註</label>
  <input id="n-${esc(item.id)}" name="note" maxlength="500" placeholder="備註：錯在哪、原值→新值、疑點（已修正／請律師看必填）">
  <div class="btns">
    <button name="status" value="已核對正確" class="btn ok">正確</button>
    <button name="status" value="已修正" class="btn">已修正</button>
    <button name="status" value="有疑問請律師" class="btn warn">請律師看</button>
  </div>
</form>`;
}

function itemRow(item, { csrf, back, showType = false }) {
  const date = item.type === "行動" ? (item.due ? `截止 ${fmtDate(item.due)}` : "截止日未填") : fmtDate(item.recordDate);
  return `<li class="item">
  <div class="line1">${notionLink(item.url, item.title)} ${showType ? pill(item.type) : ""} ${pill(item.source, "blue")} ${pill(item.review, REVIEW_CLS[item.review])}</div>
  <div class="line2"><span>${esc(date)}</span>${item.cases ? `<span>案件：${caseLinks(item.cases)}</span>` : ""}${item.lawyerProgress ? `<span>律師進度：${esc(item.lawyerProgress)}</span>` : ""}${item.owners?.length ? `<span>負責：${esc(item.owners.join("、"))}</span>` : ""}</div>
  ${item.note ? `<pre class="note">${esc(item.note)}</pre>` : ""}
  ${reviewForm(item, { csrf, back })}
</li>`;
}

function hearingRow(c, { csrf, back }) {
  return `<li class="item">
  <div class="line1"><a href="/staff/case/${esc(c.id.replace(/-/g, ""))}">${esc(c.name)}</a> ${c.caseNo ? pill(c.caseNo) : ""} ${notionLink(c.url, "Notion")}</div>
  <div class="line2"><span>下次開庭：<strong>${esc(fmtDate(c.nextHearing))}</strong></span><span>上次核對：${esc(fmtDate(c.confirmedHearing) || "（未核對）")}</span>${c.lawyers.length ? `<span>負責：${esc(c.lawyers.join("、"))}</span>` : ""}</div>
  <form class="review" method="post" action="/staff/hearing/${esc(c.id.replace(/-/g, ""))}">
    <input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="back" value="${esc(back)}">
    <input type="hidden" name="expected" value="${esc(c.nextHearing?.start || "")}">
    <div class="btns"><button class="btn ok">日期正確</button>
    <span class="muted">日期不對：請到 Notion 改「下次開庭」或回報律師，改完會再出現在這裡。</span></div>
  </form>
</li>`;
}

const TABS = [
  ["letters", "📨 函文"],
  ["actions", "📌 行動"],
  ["hearings", "⚖️ 開庭記錄"],
  ["dates", "📅 開庭日期"],
  ["ask", "🙋 請律師看"],
];

function dashboard({ user, csrf, tab, counts, items, flash }) {
  const back = `/staff?tab=${tab}`;
  const nav = TABS.map(
    ([k, label]) => `<a class="tab ${k === tab ? "on" : ""}" href="/staff?tab=${k}">${label}${counts[k] !== undefined ? ` <b>${counts[k]}</b>` : ""}</a>`
  ).join("");
  let list;
  if (!items.length) list = `<p class="empty">這裡目前沒有待處理的項目 👍</p>`;
  else if (tab === "dates") list = `<ul class="list">${items.map((c) => hearingRow(c, { csrf, back })).join("")}</ul>`;
  else list = `<ul class="list">${items.map((i) => itemRow(i, { csrf, back, showType: tab === "ask" })).join("")}</ul>`;
  const hint = {
    letters: "核對收文記錄：案號、發文字號、發文日期、要求事項、Dropbox 原檔是否正確。",
    actions: "核對行動頁：截止日期（推算的要對送達日）、負責律師、行動重點。",
    hearings: "核對開庭記錄頁：案件、日期、庭別、負責人。",
    dates: "核對主案件「下次開庭」是否與開庭通知、行事曆一致。",
    ask: "助理有疑問、需要律師判斷的項目。",
  }[tab];
  return layout({ title: "待核對", user, csrf, flash, body: `<nav class="tabs">${nav}</nav><p class="hint">${esc(hint)}</p>${list}` });
}

function caseDetail({ user, csrf, data, flash }) {
  const c = data.case;
  const back = `/staff/case/${c.id.replace(/-/g, "")}`;
  const rows = [
    ["法院案號", c.caseNo],
    ["狀態", c.status],
    ["案件類型", c.caseType],
    ["負責律師", c.lawyers.join("、")],
    ["下次開庭", fmtDate(c.nextHearing)],
    ["已核對開庭日", fmtDate(c.confirmedHearing)],
    ["立案日", fmtDate(c.startDate)],
    ["預計結案", fmtDate(c.expectedEnd)],
    ["來源", c.source],
    ["Dropbox 路徑", c.dropboxPath],
    ["備註", c.remark],
  ];
  if (user.role === "lawyer" && c.fee !== undefined) rows.push(["委任費", c.fee === null ? "" : `NT$ ${Number(c.fee).toLocaleString("en-US")}`]);
  const dl = rows.filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  const links = [notionLink(c.url, "在 Notion 開啟"), c.dropboxUrl ? notionLink(c.dropboxUrl, "Dropbox 資料夾（需登入事務所帳號）") : ""].filter(Boolean).join("　");
  const hearingBox = c.hearingPending ? `<ul class="list">${hearingRow(c, { csrf, back })}</ul>` : "";
  const timeline = data.items.length
    ? `<ul class="list">${data.items
        .map((i) =>
          i.source && i.review !== "已核對正確" && i.review !== "已修正"
            ? itemRow({ ...i, cases: null }, { csrf, back, showType: true })
            : `<li class="item"><div class="line1">${notionLink(i.url, i.title)} ${pill(i.type)} ${pill(i.source, "blue")} ${i.source ? pill(i.review, REVIEW_CLS[i.review]) : ""}</div>
  <div class="line2"><span>${esc(i.type === "行動" ? (i.due ? `截止 ${fmtDate(i.due)}` : "") : fmtDate(i.recordDate))}</span>${i.lawyerProgress ? `<span>律師進度：${esc(i.lawyerProgress)}</span>` : ""}</div>${i.note ? `<pre class="note">${esc(i.note)}</pre>` : ""}</li>`
        )
        .join("")}</ul>`
    : `<p class="empty">這件案子在案件行動總表還沒有任何頁面。</p>`;
  return layout({
    title: c.name,
    user,
    csrf,
    flash,
    body: `<p><a href="/staff">← 回待核對清單</a></p>
<section class="card"><h1>${esc(c.name)}</h1><p>${links}</p><dl class="props">${dl}</dl></section>
${hearingBox}
<h2>行動／開庭記錄／收文記錄（${data.items.length}）</h2>${timeline}`,
  });
}

const CSS = `:root{--red:#8b1d1d;--gold:#b08d3c;--ink:#222;--muted:#6b6b6b;--bg:#faf8f4;--line:#e6e0d4}
*{box-sizing:border-box}body{margin:0;font:16px/1.6 -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif;color:var(--ink);background:var(--bg)}
a{color:var(--red)}main{max-width:960px;margin:0 auto;padding:16px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 16px;background:var(--red);color:#fff;border-bottom:3px solid var(--gold)}
.top a,.top .brand{color:#fff;text-decoration:none;font-weight:700}.who{display:flex;gap:10px;align-items:center;font-size:14px}
.who form{margin:0}button.link{background:none;border:0;color:#fff;text-decoration:underline;cursor:pointer;font:inherit;padding:0}
.card{background:#fff;border:1px solid var(--line);border-radius:8px;padding:16px 20px;margin-bottom:16px}
.login{max-width:420px;margin:48px auto;text-align:center}
.btn{display:inline-block;border:1px solid var(--line);background:#fff;border-radius:6px;padding:6px 14px;font:inherit;font-size:14px;cursor:pointer;color:var(--ink);text-decoration:none}
.btn:hover{border-color:var(--gold)}.btn.ok{background:#1f7a3f;border-color:#1f7a3f;color:#fff}.btn.warn{background:#fff4f4;border-color:#d9a3a3;color:var(--red)}
.btn.line{background:#06c755;border-color:#06c755;color:#fff;font-size:16px;padding:10px 24px}
.tabs{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}.tab{padding:6px 12px;border-radius:999px;border:1px solid var(--line);background:#fff;text-decoration:none;color:var(--ink);font-size:15px}
.tab.on{background:var(--red);border-color:var(--red);color:#fff}.tab b{font-weight:700;color:var(--gold)}.tab.on b{color:#ffe3a3}
.hint{color:var(--muted);font-size:14px;margin:4px 0 12px}.list{list-style:none;padding:0;margin:0}
.item{background:#fff;border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin-bottom:10px}
.line1{font-weight:600;display:flex;flex-wrap:wrap;gap:6px;align-items:center}.line2{display:flex;flex-wrap:wrap;gap:4px 16px;color:var(--muted);font-size:14px;margin-top:2px}
.pill{font-size:12px;font-weight:500;border-radius:4px;padding:1px 6px;background:#f1ede4;color:#5a4a26}.pill.blue{background:#e8f0fb;color:#24508f}.pill.red{background:#fbe9e9;color:var(--red)}.pill.green{background:#e6f4ea;color:#1f6b38}.pill.gray{background:#eee;color:#555}
.note{white-space:pre-wrap;background:#fbfaf6;border-left:3px solid var(--gold);padding:6px 10px;margin:8px 0 0;font-family:inherit;font-size:13px;line-height:1.5;color:#444}
.review{margin-top:8px}.review input[name=note]{width:100%;padding:6px 8px;border:1px solid var(--line);border-radius:6px;font:inherit;font-size:14px}
.btns{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px}.muted{color:var(--muted);font-size:13px}
.flash{padding:10px 14px;border-radius:6px;margin-bottom:12px}.flash.ok{background:#e6f4ea;color:#1f6b38}.flash.err,.err{background:#fbe9e9;color:var(--red)}
.empty{color:var(--muted);text-align:center;padding:32px 0}.props{display:grid;grid-template-columns:8em 1fr;gap:4px 12px;margin:8px 0 0}.props dt{color:var(--muted)}.props dd{margin:0;white-space:pre-wrap}
h1{font-size:22px;margin:0 0 6px}h2{font-size:18px;margin:20px 0 10px}.sr{position:absolute;left:-9999px}
.foot{max-width:960px;margin:24px auto;padding:0 16px 24px;color:var(--muted);font-size:12px;text-align:center}
@media (max-width:600px){.props{grid-template-columns:6em 1fr}.top{flex-direction:column;align-items:flex-start}}`;

module.exports = { esc, fmtDate, loginPage, messagePage, dashboard, caseDetail, CSS, TABS };
