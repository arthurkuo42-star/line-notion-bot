// 泓品小幫手：法院函文 → 收文記錄＋行動待辦＋Dropbox 歸檔
//
// 流程：
//   1. 律師或助理私訊傳函文（PDF、照片，可多頁）→ 等 30 秒收齊同一份
//   2. AI 擷取欄位（看不清楚的留空並標「未辨識」，不猜）；不是函文 → 維持原本回覆
//   3. 用法院案號比對主案件，比不到再比姓名；只有一筆才自動關聯，否則請傳送者選
//   4. 歸檔到主案件的 Dropbox 資料夾 → 建收文記錄 → 需要時建行動（先去重）
//   5. LINE 回覆結果；ASSISTANT_CALENDARS 裡設 "letters": true 的律師另收一份
//
// 測試模式（ASSISTANT_LETTER_DRYRUN 未設或不是 0）：只讀不寫，回覆「預計寫入」的內容
const crypto = require("crypto");
const rules = require("./letter-rules");
const h = require("./hearing");
const { mergeToPdf, sniffMediaType } = require("./pdf");

const COLLECT_MS = 30 * 1000; // 多頁照片會分成好幾則訊息，等 30 秒沒新檔案再處理
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_FILES = 20;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const FILE_EXT = /\.(pdf|jpe?g|png)$/i;

function isDryRun(env = process.env) {
  return !["0", "false", "off", "no"].includes(String(env.ASSISTANT_LETTER_DRYRUN ?? "").toLowerCase());
}

function dropboxConfigured(env = process.env) {
  return !!(env.DROPBOX_APP_KEY && env.DROPBOX_APP_SECRET && env.DROPBOX_REFRESH_TOKEN);
}

const unsortedFolder = (env = process.env) =>
  `${(env.ARCHIVE_ROOT || "/泓品法律事務所/00_LINE收發室").replace(/\/+$/, "")}/_法院函文待歸檔`;

// Dropbox 網頁連結（要登入事務所帳號才看得到；刻意不建公開分享連結）
const dropboxWebLink = (path) => `https://www.dropbox.com/home${encodeURI(path)}`;

function createLetterFlow({ client, blobClient, reply, safePush, calendars = [], store, ai, dropbox, env = process.env, now = () => new Date() }) {
  const buffers = new Map(); // userId → { files, bytes, timer, receiptISO }
  const pending = new Map(); // token → { kind, userId, ctx, at }
  const awaitingKeyword = new Map(); // userId → token
  const notifyTo = calendars.filter((c) => c.letters === true && c.lineUserId).map((c) => c.lineUserId);

  const text = (t, extra = {}) => ({ type: "text", text: String(t).slice(0, 5000), ...extra });
  const push = (to, messages) => client.pushMessage({ to, messages: [].concat(messages) });
  const qr = (items) => ({
    quickReply: {
      items: items.slice(0, 13).map(({ label, data, displayText }) => ({
        type: "action",
        action: { type: "postback", label: label.slice(0, 20), data, displayText: (displayText || label).slice(0, 300) },
      })),
    },
  });

  function newToken(entry) {
    const now = Date.now();
    for (const [k, p] of pending) if (now - p.at > PENDING_TTL_MS) pending.delete(k);
    while (pending.size >= 30) pending.delete(pending.keys().next().value);
    const token = crypto.randomBytes(4).toString("hex");
    pending.set(token, { ...entry, at: now });
    return token;
  }

  // ── 1. 收檔 ────────────────────────────────────────
  function accepts(msg) {
    if (msg?.type === "image") return true;
    return msg?.type === "file" && FILE_EXT.test(msg.fileName || "");
  }

  async function receiveFile(event) {
    const userId = event.source.userId;
    const msg = event.message;
    if (msg.type === "file" && msg.fileSize > MAX_FILE_BYTES) {
      return reply(event, text("檔案超過 20MB，小幫手沒辦法辨識，請手動歸檔。"));
    }
    const stream = await blobClient.getMessageContent(msg.id);
    const buffer = await collectStream(stream);
    const mediaType = sniffMediaType(buffer);
    if (!mediaType) return reply(event, text("看不懂這個檔案格式，函文請傳 PDF 或照片。"));

    let buf = buffers.get(userId);
    const first = !buf;
    if (!buf) {
      buf = { files: [], bytes: 0, timer: null, receiptISO: h.tpeISODate(new Date(event.timestamp || Date.now())) };
      buffers.set(userId, buf);
    }
    if (buf.files.length >= MAX_FILES || buf.bytes + buffer.length > MAX_TOTAL_BYTES) {
      return reply(event, text(`一次最多 ${MAX_FILES} 頁、總共 25MB，超過的部分沒收到。請分開傳。`));
    }
    buf.files.push({ buffer, mediaType });
    buf.bytes += buffer.length;
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = setTimeout(() => {
      buffers.delete(userId);
      processFiles(userId, buf).catch(async (err) => {
        console.error("📨 函文處理失敗：", err?.body || err?.response?.data || err);
        await safePush(userId, "⚠️ 函文處理失敗。可能已經建了一部分（收文記錄或 Dropbox 檔案），請先到 Notion 確認再重傳，避免重複。");
      });
    }, COLLECT_MS);
    if (first) await reply(event, text("📨 收到，30 秒內沒有新檔案就開始辨識（多頁請接著傳）。"));
  }

  // ── 2. 辨識 ────────────────────────────────────────
  async function processFiles(userId, buf) {
    const letter = await ai.extractCourtLetter(buf.files);
    if (!letter.is_court_letter) {
      return safePush(userId, "這份看起來不是法院函文，小幫手沒有處理。一般圖片、檔案請放案件的 Dropbox 資料夾。");
    }
    for (const r of letter.requirements || []) r.deadline = rules.resolveRequirementDeadline(r, buf.receiptISO);
    const ctx = { userId, letter, files: buf.files, receiptISO: buf.receiptISO };
    return matchCase(ctx);
  }

  // ── 3. 對應主案件 ──────────────────────────────────
  async function matchCase(ctx) {
    const { letter } = ctx;
    const caseNo = h.parseCaseNo(letter.case_no || "");
    let cases = caseNo ? await store.findCasesByCaseNo(caseNo) : [];
    if (cases.length === 0 && letter.parties?.length) {
      const byName = await store.findCasesByNames(letter.parties);
      const byClient = await store.findCasesByClientNames(letter.parties).catch(() => []);
      const map = new Map([...byName, ...byClient].map((c) => [c.id, c]));
      cases = [...map.values()];
    }
    if (cases.length === 1) return processWithCase(ctx, cases[0]);
    return askCase(ctx, cases);
  }

  async function askCase(ctx, cases, { prefix } = {}) {
    const token = newToken({ kind: "case", userId: ctx.userId, ctx });
    const head = prefix || `📨 ${ctx.letter.case_no || "（案號未辨識）"} ${(ctx.letter.parties || []).join("、")}`;
    if (cases.length === 0) {
      awaitingKeyword.set(ctx.userId, token);
      return push(
        ctx.userId,
        text(`${head}\nNotion 找不到對應的主案件，還沒寫入任何東西。\n請直接回覆案件名稱或當事人姓名的關鍵字，我再找一次。`, qr([{ label: "放棄", data: `a=lcancel&t=${token}`, displayText: "放棄這份函文" }]))
      );
    }
    awaitingKeyword.delete(ctx.userId);
    const items = cases.slice(0, 11).map((c) => ({
      label: c.name || c.caseNo || "（無名稱）",
      data: `a=lpick&t=${token}&c=${c.id}`,
      displayText: `函文案件是：${c.name}`,
    }));
    items.push({ label: "都不是", data: `a=lkw&t=${token}`, displayText: "都不是，我輸入關鍵字" });
    return push(ctx.userId, text(`${head}\nNotion 有 ${cases.length} 件可能的主案件，請選一件（還沒寫入任何東西）：`, qr(items)));
  }

  // 傳送者回覆關鍵字（只有在等關鍵字時才攔截文字）
  async function handleText(event, content) {
    const userId = event.source.userId;
    const token = awaitingKeyword.get(userId);
    if (!token) return false;
    const p = pending.get(token);
    if (!p) {
      awaitingKeyword.delete(userId);
      return false;
    }
    const kw = content.trim().slice(0, 20);
    const cases = await store.findCasesByNames([kw]);
    if (cases.length === 1) {
      awaitingKeyword.delete(userId);
      pending.delete(token);
      await reply(event, text(`找到：${cases[0].name}，處理中…`));
      await processWithCase(p.ctx, cases[0]);
      return true;
    }
    if (cases.length === 0) {
      await reply(event, text(`「${kw}」找不到未結案的案件，換個關鍵字再試，或按「放棄」。`, qr([{ label: "放棄", data: `a=lcancel&t=${token}` }])));
      return true;
    }
    pending.delete(token);
    await askCase(p.ctx, cases, { prefix: `「${kw}」找到多件：` });
    return true;
  }

  // ── 4. 寫入 ────────────────────────────────────────
  async function processWithCase(ctx, caseInfo) {
    const dryRun = isDryRun(env);
    const { letter, receiptISO } = ctx;
    const caseShort = caseInfo.name;
    const caseNo = h.parseCaseNo(letter.case_no || "");
    const notes = [];

    // 4-1 歸檔
    const fileName = rules.archiveFileName(letter);
    const caseFolder = rules.normalizeDropboxFolder(caseInfo.dropboxPath, rules.caseDropboxRoot(env));
    const folder = caseFolder || unsortedFolder(env);
    if (!caseFolder) notes.push("主案件沒有填「Dropbox路徑」，原檔先放「_法院函文待歸檔」");
    let fileLine;
    let archivedPath = `${folder}/${fileName}`;
    if (!dropboxConfigured(env)) {
      fileLine = [{ type: "text", text: { content: "⚠️ 未設定 Dropbox，原檔沒有歸檔，請到 LINE 對話另存。" } }];
      notes.push("未設定 Dropbox，原檔沒有歸檔");
    } else if (dryRun) {
      fileLine = [{ type: "text", text: { content: archivedPath } }];
    } else {
      const pdf = await mergeToPdf(ctx.files);
      const res = await dropbox.uploadFile(archivedPath, pdf);
      archivedPath = res.path_display || archivedPath;
      fileLine = [
        { type: "text", text: { content: `${archivedPath}\n` } },
        { type: "text", text: { content: "在 Dropbox 開啟", link: { url: dropboxWebLink(archivedPath) } } },
      ];
    }

    // 4-2 收文記錄
    const receiptTitle = rules.receiptTitle(letter, caseShort);
    let receipt = null;
    if (!dryRun) {
      if (caseNo) await store.fillCaseNoIfEmpty(caseInfo.id, caseNo).catch(() => {});
      receipt = await store.createReceiptRecord({
        title: receiptTitle,
        caseId: caseInfo.id,
        receiptISO,
        letter,
        fileLine,
        templateId: env.NOTION_RECEIPT_TEMPLATE_ID,
      });
    }

    // 4-3 行動
    const plan = { caseInfo, receiptTitle, archivedPath, notes, receipt };
    const extraMsgs = [];
    let actionLine = "不需行動";
    if (rules.needsAction(letter)) {
      const r = await decideAction({ ...ctx, caseInfo, receipt }, dryRun);
      actionLine = r.line;
      extraMsgs.push(...r.msgs);
    }

    // 4-4 開庭通知：提醒確認行事曆與下次開庭
    if (letter.letter_type === "開庭通知" || letter.hearing?.date) {
      const hh = letter.hearing;
      const lines = [
        "⚖️ 開庭通知：請確認行事曆已登記這場庭。",
        hh?.date ? `函文庭期：${hh.date} ${hh.time || ""} ${hh.type || ""} ${hh.courtroom || ""}`.trim() : "函文庭期：未辨識",
        `主案件「下次開庭」目前：${caseInfo.nextHearing ? caseInfo.nextHearing.slice(0, 16).replace("T", " ") : "（空）"}`,
      ];
      lines.push("（主案件「下次開庭」由工作追蹤排程更新，小幫手不改。）");
      extraMsgs.push(text(lines.join("\n")));
    }

    // 4-5 回覆
    let summary = rules.summaryText({ letter, caseInfo, receipt, action: actionLine, dryRun });
    if (dryRun) summary += `\n\n${dryRunDetail(plan, letter)}`;
    if (notes.length) summary += `\n\n⚠️ ${notes.join("\n⚠️ ")}`;
    const unresolved = (letter.requirements || []).filter((r) => r.deadline?.basis === "unresolved");
    if (unresolved.length) summary += "\n⚠️ 有期限無法推算，截止日期已留空，請手動填。";

    await push(ctx.userId, [text(summary), ...extraMsgs].slice(0, 5));
    for (const to of notifyTo) {
      if (to !== ctx.userId) await safePush(to, `（助理傳來的函文）\n${summary}`);
    }
  }

  function dryRunDetail(plan, letter) {
    const lines = ["── 預計寫入 ──", `收文記錄：${plan.receiptTitle}（類型＝收文記錄，紀錄日期＝LINE 收文日，關聯主案件）`, `歸檔：${plan.archivedPath}`];
    if (rules.needsAction(letter)) {
      const items = rules.actionItems(letter);
      const { progress, certain } = rules.progressFor(plan.caseInfo.lawyers, calendars);
      lines.push(
        `行動（若新建）：${rules.actionTitle(letter)}`,
        `　截止日期：${rules.earliestDeadline(items) || "（留空）"}`,
        `　律師進度：${progress}${certain ? "" : "（判斷不出主責律師，會問你）"}`,
        `　負責人：${(plan.caseInfo.lawyers || []).map((u) => u.name).join("、") || "（主案件沒填）"}`
      );
    }
    lines.push("", "確認沒問題後，把 Railway 的 ASSISTANT_LETTER_DRYRUN 設成 0 就會正式寫入。");
    return lines.join("\n");
  }

  // 行動頁通用規則（2026-12-19，小幫手／工作追蹤／建檔排程共用）
  //   查重 → 已有：只在「行動重點」追加；拿不準：不建、待確認；期限已過且沒有行動：不建、待確認；否則新建
  async function decideAction(ctx, dryRun) {
    const { letter, caseInfo, receiptISO } = ctx;
    const trigger = letter.issue_date || receiptISO;
    const { A, B } = await store.listDedupeCandidates(caseInfo.id, trigger);
    const all = [...A, ...B];
    const dup = all.length ? await ai.matchExistingAction(letter, all) : { verdict: "none" };
    const decision = rules.decideDedupe({ A, B, dup });

    if (decision.kind === "append") return appendExisting(ctx, decision.hit, dryRun);

    if (decision.kind === "pending") {
      const hit = decision.hit;
      const line = `待確認：${decision.reason}${hit ? `（可能是「${hit.title}」 ${hit.url}）` : ""}，沒有新建`;
      if (dryRun) return { line, msgs: [] };
      const token = newToken({ kind: "dedupe", userId: ctx.userId, ctx });
      return {
        line,
        msgs: [
          text(`這份函文要不要新建行動？${hit ? `\n可能已有：「${hit.title}」\n${hit.url}` : ""}`, qr([
            { label: "新建行動", data: `a=lnew&t=${token}` },
            { label: "不用新建", data: `a=lskip&t=${token}` },
          ])),
        ],
      };
    }

    // 期限已過且沒有行動：不建，問（通用規則第 5 點）
    const due = rules.earliestDeadline(rules.actionItems(letter));
    const today = h.tpeISODate(now());
    if (rules.isPast(due, today)) {
      const line = `待確認：期限 ${due} 已經過了，而且沒有對應的行動，沒有新建`;
      if (dryRun) return { line, msgs: [] };
      const token = newToken({ kind: "overdue", userId: ctx.userId, ctx });
      return {
        line,
        msgs: [text(`⚠️ 這份函文的期限 ${due} 已經過了，案件裡也沒有對應的行動。要新建嗎？`, qr([
          { label: "仍要新建", data: `a=lnew&t=${token}` },
          { label: "不用新建", data: `a=lskip&t=${token}` },
        ]))],
      };
    }
    return createAction(ctx, dryRun);
  }

  async function appendExisting(ctx, hit, dryRun) {
    const { letter } = ctx;
    const items = rules.actionItems(letter);
    const lines = rules.appendLines(letter, items);
    const due = rules.earliestDeadline(items);
    const earlier = due && hit.due && due < hit.due.slice(0, 10);
    if (dryRun) {
      return { line: `預計追加到既有行動「${hit.title}」的行動重點${earlier ? `（新期限 ${due} 比原截止日 ${hit.due.slice(0, 10)} 早，會問你要不要改）` : ""}`, msgs: [] };
    }
    const r = await store.appendToKeyPoints(hit.id, lines);
    if (r.status === "no-callout") {
      return { line: `待確認：既有行動「${hit.title}」沒有「行動重點」區塊，沒有追加 ${hit.url}`, msgs: [] };
    }
    const msgs = [];
    if (earlier) {
      msgs.push(text(`「${hit.title}」原截止日 ${hit.due.slice(0, 10)}，這份函文的期限 ${due} 比較早。欄位沒有改，要改嗎？`, qr([
        { label: `改成 ${due}`, data: `a=ldue&p=${hit.id}&d=${due}` },
        { label: "不用改", data: "a=lnoop" },
      ])));
    }
    return { line: `追加到既有行動「${hit.title}」${r.verified ? "" : "（未能確認寫入，請到 Notion 看一下）"} ${hit.url}`, msgs };
  }

  async function createAction(ctx, dryRun) {
    const { letter, caseInfo, receipt } = ctx;
    const items = rules.actionItems(letter);
    const title = rules.actionTitle(letter);
    const due = rules.earliestDeadline(items);
    const computed = items.some((r) => r.deadline?.basis === "computed");
    const { progress, certain } = rules.progressFor(caseInfo.lawyers, calendars);
    if (dryRun) return { line: `預計新建「${title}」`, msgs: [] };

    const page = await store.createLetterAction({
      title,
      caseId: caseInfo.id,
      dueISO: due,
      progress,
      ownerIds: (caseInfo.lawyers || []).map((u) => u.id),
      letter,
      items,
      receiptPageId: receipt?.id,
      computed,
      templateId: env.NOTION_ACTION_TEMPLATE_ID,
    });
    const msgs = [];
    if (!certain) {
      msgs.push(
        text(
          `「${title}」的主責律師判斷不出來（主案件負責律師：${(caseInfo.lawyers || []).map((u) => u.name).join("、") || "沒填"}），律師進度先設「律師未開始」。要交給誰？`,
          qr([
            { label: "郭律處理中", data: `a=lprog&p=${page.id}&v=g` },
            { label: "濬煬處理中", data: `a=lprog&p=${page.id}&v=w` },
          ])
        )
      );
    }
    return { line: `新建「${title}」${page.verified === false ? "（未能確認寫入，請到 Notion 看一下）" : ""} ${page.url}`, msgs };
  }

  // ── 5. 按鈕 ────────────────────────────────────────
  const PROGRESS = { g: "郭律處理中", w: "濬煬處理中" };

  async function handlePostback(event, params) {
    const a = params.get("a");
    if (!a || !a.startsWith("l")) return false;
    const userId = event.source.userId;

    if (a === "lprog") {
      const v = PROGRESS[params.get("v")];
      if (!v || !params.get("p")) return true;
      await store.updateActionProgress(params.get("p"), v);
      await reply(event, text(`已把律師進度改成「${v}」。`));
      return true;
    }

    if (a === "ldue") {
      const d = params.get("d");
      if (!params.get("p") || !/^\d{4}-\d{2}-\d{2}$/.test(d || "")) return true;
      await store.updateActionDue(params.get("p"), d);
      await reply(event, text(`已把截止日期改成 ${d}。`));
      return true;
    }
    if (a === "lnoop") {
      await reply(event, text("好，不改。"));
      return true;
    }

    const token = params.get("t");
    const p = pending.get(token);
    if (!p || p.userId !== userId) {
      await reply(event, text("這個按鈕已經失效（處理過了，或小幫手重新啟動過）。需要的話請重傳函文。"));
      return true;
    }
    pending.delete(token);
    if (awaitingKeyword.get(userId) === token) awaitingKeyword.delete(userId);

    if (a === "lcancel") {
      await reply(event, text("好，這份函文不處理，什麼都沒寫入。"));
    } else if (a === "lkw") {
      const t2 = newToken({ kind: "case", userId, ctx: p.ctx });
      awaitingKeyword.set(userId, t2);
      await reply(event, text("請回覆案件名稱或當事人姓名的關鍵字。", qr([{ label: "放棄", data: `a=lcancel&t=${t2}` }])));
    } else if (a === "lpick") {
      const c = await store.getCase(params.get("c"));
      await reply(event, text(`好，案件是「${c.name}」，處理中…`));
      await processWithCase(p.ctx, c);
    } else if (a === "lnew") {
      const made = await createAction(p.ctx, isDryRun(env));
      await reply(event, [text(`行動：${made.line}`), ...made.msgs]);
    } else if (a === "lskip") {
      await reply(event, text("好，不新建行動（收文記錄已建）。"));
    }
    return true;
  }

  return { accepts, receiveFile, handleText, handlePostback, isDryRun: () => isDryRun(env), _state: { buffers, pending, awaitingKeyword } };
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

module.exports = { createLetterFlow, isDryRun, COLLECT_MS };
