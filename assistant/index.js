// 泓品小幫手（第三個 LINE channel）：開庭回報
//
// 流程：
//   1. 上班時間每小時讀一次 Google 行事曆（唯讀），找出「標題含庭別＋法院案號」的庭期
//   2. 用法院案號比對 Notion 案件；比不到改比姓名；多件就請律師選
//   3. 開庭結束 1 小時後私訊負責律師四個問題（20:00 後結束的庭，隔天 08:30 再問）
//   4. 律師用文字或語音回覆 → AI 整理成四段 → 律師按「寫入 Notion」才寫進案件行動總表
//      先找案件建檔週排程建好的開庭記錄頁（同案件、同開庭日）寫進去，找不到才用模板新建；
//      律師口述放頁面最上方；不改主案件「下次開庭」（2026-12-19 分工：只由工作追蹤排程更新）
//   5. 每場庭的狀態都記在 Notion「小幫手詢問紀錄」，重啟不會重複問
//   6. （階段 2）每日晨報：ASSISTANT_CALENDARS 裡設 "briefing": true 的律師，週一到週五 07:30 收到；
//      沒設的話不會自動發，但律師傳「晨報」可以隨時手動看
//   7. （階段 3）法院函文：律師或助理（ASSISTANT_STAFF）傳函文 PDF／照片 → 收文記錄＋行動＋Dropbox 歸檔
//      預設是測試模式（只回覆預計寫入的內容），ASSISTANT_LETTER_DRYRUN=0 才正式寫入。詳見 letters.js
//
// 環境變數（缺任一必要項目則模組不啟動，不影響其他 bot）：見 SETUP-ASSISTANT.md
const line = require("@line/bot-sdk");
const calendar = require("./calendar");
const store = require("./store");
const ai = require("./ai");
const h = require("./hearing");
const { buildBriefing, packMessages } = require("./briefing");
const { createLetterFlow } = require("./letters");
const { createRoutineTrigger } = require("./routine");
const dropbox = require("../dropbox");

// 往回看 4 天：週五傍晚的庭要到週一早上才問，中間隔了週末
const LOOKBACK_MS = 4 * 24 * 60 * 60 * 1000;
const REPLY_DEBOUNCE_MS = 20 * 1000; // 律師連續傳好幾則，等 20 秒沒新訊息再整理
const CANDIDATE_PREFIX = "候選案件："; // 多件候選時，案件 ID 暫存在詢問紀錄的「備註」

// ── 設定 ─────────────────────────────────────────────
// ASSISTANT_CALENDARS（JSON 陣列）：
//   [{"name":"泓品-泓志","id":"xxx@group.calendar.google.com","lawyer":"郭律師",
//     "lineUserId":"U...","notionUserId":"..."}]
// 沒填 lineUserId 的行事曆不會問（階段 1 只填郭律師）。
function loadCalendars() {
  try {
    const list = JSON.parse(process.env.ASSISTANT_CALENDARS || "[]");
    return Array.isArray(list) ? list.filter((c) => c && c.id && c.name && c.lawyer) : [];
  } catch (err) {
    console.error("⚠️ ASSISTANT_CALENDARS 不是合法 JSON：", err.message);
    return [];
  }
}

// ASSISTANT_STAFF（JSON 陣列，選填）：可以傳法院函文的助理
//   [{"name":"助理A","lineUserId":"U..."}]；助理只能用函文功能，不會收到開庭回報
function loadStaff() {
  try {
    const list = JSON.parse(process.env.ASSISTANT_STAFF || "[]");
    return Array.isArray(list) ? list.filter((s) => s && s.lineUserId) : [];
  } catch (err) {
    console.error("⚠️ ASSISTANT_STAFF 不是合法 JSON：", err.message);
    return [];
  }
}

function registerAssistantBot(app) {
  const channelSecret = process.env.ASSISTANT_CHANNEL_SECRET;
  const channelAccessToken = process.env.ASSISTANT_CHANNEL_ACCESS_TOKEN;
  if (!channelSecret || !channelAccessToken) {
    console.log("ℹ️ 泓品小幫手未啟用（尚未設定 ASSISTANT_CHANNEL_SECRET / ASSISTANT_CHANNEL_ACCESS_TOKEN）");
    return;
  }

  const client = new line.messagingApi.MessagingApiClient({ channelAccessToken });
  const blobClient = new line.messagingApi.MessagingApiBlobClient({ channelAccessToken });
  const routine = createRoutineTrigger();
  const calendars = loadCalendars();
  const askable = calendars.filter((c) => c.lineUserId);
  const byUser = new Map(askable.map((c) => [c.lineUserId, c]));

  const staff = loadStaff();
  const bot = createBot({ client, blobClient, calendars, askable, byUser, staff });
  console.log(`📨 法院函文：${bot.letters.isDryRun() ? "測試模式（不寫入）" : "正式寫入"}，可傳送者：律師 ${askable.length} 位、助理 ${staff.length} 位`);

  app.post(
    "/assistant/webhook",
    line.middleware({ channelSecret, channelAccessToken }),
    async (req, res) => {
      res.sendStatus(200);
      for (const event of req.body.events || []) {
        try {
          await bot.handleEvent(event);
        } catch (err) {
          console.error("🤖 小幫手事件錯誤：", err?.body || err?.response?.data || err);
          if (byUser.has(event?.source?.userId) || staff.some((s) => s.lineUserId === event?.source?.userId)) {
            await bot.safePush(event.source.userId, "⚠️ 小幫手處理時發生錯誤，請稍後再試一次。");
          }
        }
      }
    }
  );

  const missing = [];
  if (!calendar.isConfigured()) missing.push("Google 行事曆金鑰");
  if (!store.isConfigured()) missing.push("Notion 資料庫 ID");
  if (askable.length === 0) missing.push("ASSISTANT_CALENDARS（至少一位律師的 lineUserId）");
  if (missing.length) {
    console.log(`🤖 泓品小幫手已接上 LINE，但排程未啟動：缺 ${missing.join("、")}`);
    return;
  }

  if (process.env.ASSISTANT_SINCE && Number.isNaN(new Date(process.env.ASSISTANT_SINCE).getTime())) {
    console.error(`⚠️ ASSISTANT_SINCE 格式錯誤（${process.env.ASSISTANT_SINCE}），已忽略。範例：2026-12-21T00:00:00+08:00`);
  }

  // 上班時間每小時讀一次；部署時剛好在上班時段內就先讀一次
  const cfg = h.pollConfig();
  const scheduleNext = () => {
    const at = h.nextPollTime(new Date(), cfg);
    setTimeout(() => {
      bot.poll().catch(() => {}).finally(scheduleNext);
    }, at.getTime() - Date.now());
    console.log(`🤖 小幫手下次讀行事曆：${h.fmtTpe(at)}`);
  };
  if (h.inPollWindow(new Date(), cfg)) setTimeout(() => bot.poll().catch(() => {}), 30 * 1000);
  scheduleNext();
  // 晨報：有律師設 "briefing": true 才排程
  const briefingTo = askable.filter((c) => c.briefing === true);
  if (briefingTo.length) {
    const bcfg = h.briefingConfig();
    const scheduleBriefing = () => {
      const at = h.nextBriefingTime(new Date(), bcfg);
      setTimeout(() => {
        bot.sendBriefing(briefingTo).catch(() => {}).finally(scheduleBriefing);
      }, at.getTime() - Date.now());
      console.log(`☀️ 下次晨報：${h.fmtTpe(at)}`);
    };
    scheduleBriefing();
  } else {
    console.log("☀️ 晨報未排程（沒有律師設 \"briefing\": true），可傳「晨報」手動查看");
  }

  console.log(
    `🤖 泓品小幫手已啟用：週${cfg.days[0]}～週${cfg.days[1]} ${cfg.hours[0]}:30～${cfg.hours[1]}:30 每小時檢查 ${askable.map((c) => c.name).join("、")}`
  );
}

function createBot({ client, blobClient, calendars = [], askable, byUser, staff = [] }) {
  const staffById = new Map(staff.map((s) => [s.lineUserId, s]));
  const knownKeys = new Set(); // 已建立詢問紀錄的事件鍵（省 Notion 查詢）
  const focus = new Map(); // userId → 律師正在回覆的詢問紀錄 id
  const pendingText = new Map(); // userId → 等律師選場次時暫存的文字
  const replyBuffers = new Map(); // logId → { timer }
  const appendChains = new Map(); // logId → 寫入原話的 Promise（依序）
  const confirming = new Set(); // 防止「寫入 Notion」連按兩次
  const answered = new Set(); // 律師已開始回報（有原話）的詢問紀錄 id
  const seenEvents = new Set(); // LINE 重送同一事件時 webhookEventId 不變
  let polling = false;
  let pollFailures = 0;

  // ── LINE 工具 ──────────────────────────────────────
  async function safePush(to, text, extra = {}) {
    if (!to) return;
    try {
      await client.pushMessage({ to, messages: [{ type: "text", text, ...extra }] });
    } catch (err) {
      console.error("🤖 推播失敗：", err?.body || err?.message);
    }
  }

  // 優先用 reply（不計入官方帳號每月訊息額度）；reply token 過期或失效時改用推播
  async function reply(event, messages) {
    const list = Array.isArray(messages) ? messages : [messages];
    if (event.replyToken) {
      try {
        return await client.replyMessage({ replyToken: event.replyToken, messages: list });
      } catch (err) {
        console.warn("🤖 reply 失敗，改用推播：", err?.body || err?.message);
      }
    }
    const to = event?.source?.userId;
    if (to) return client.pushMessage({ to, messages: list });
  }

  function isDuplicate(event) {
    const id = event.webhookEventId;
    if (!id) return false;
    if (seenEvents.has(id)) return true;
    seenEvents.add(id);
    if (seenEvents.size > 500) seenEvents.delete(seenEvents.values().next().value);
    return false;
  }

  const text = (t, extra = {}) => ({ type: "text", text: t.slice(0, 5000), ...extra });

  function quickReply(items) {
    return {
      quickReply: {
        items: items.slice(0, 13).map(({ label, data, displayText }) => ({
          type: "action",
          action: {
            type: "postback",
            label: label.slice(0, 20),
            data,
            displayText: (displayText || label).slice(0, 300),
          },
        })),
      },
    };
  }

  const letters = createLetterFlow({ client, blobClient, reply, safePush, calendars, store, ai, dropbox });
  const lettersReady = () => store.isConfigured() && !!process.env.ANTHROPIC_API_KEY;

  // ── 排程：讀行事曆 → 該問的就問 ────────────────────
  async function poll() {
    if (polling) return { asked: 0, skipped: true };
    polling = true;
    let asked = 0;
    try {
      const now = new Date();
      const sinceRaw = process.env.ASSISTANT_SINCE ? new Date(process.env.ASSISTANT_SINCE) : null;
      const since = sinceRaw && !Number.isNaN(sinceRaw.getTime()) ? sinceRaw : null;
      for (const cal of askable) {
        const events = await calendar.listEvents(cal.id, new Date(now - LOOKBACK_MS), now);
        for (const ev of events) {
          const hearing = h.toHearing(ev);
          if (!hearing) continue;
          if (since && hearing.end < since) continue;
          if (h.askTime(hearing.end) > now) continue;

          const key = `${cal.id}|${hearing.eventId}`;
          if (knownKeys.has(key)) continue;
          if (await store.findLogByKey(key)) {
            knownKeys.add(key);
            continue;
          }
          await startAsk(cal, hearing, key);
          knownKeys.add(key);
          asked++;
        }
      }
      pollFailures = 0;
      return { asked };
    } catch (err) {
      pollFailures++;
      console.error(`🤖 行事曆檢查失敗（連續 ${pollFailures} 次）：`, err?.response?.data || err?.body || err);
      if (pollFailures === 3) {
        for (const cal of askable) {
          await safePush(cal.lineUserId, "⚠️ 小幫手連續 3 次讀不到行事曆或 Notion，開庭回報暫停中。請看 Railway log，或把這則訊息轉給負責設定的人。");
        }
      }
      throw err;
    } finally {
      polling = false;
    }
  }

  async function startAsk(cal, hearing, key) {
    let cases = await store.findCasesByCaseNo(hearing.caseNo);
    let matchedBy = "案號";
    if (cases.length === 0) {
      cases = await store.findCasesByNames(h.nameCandidates(hearing.title));
      matchedBy = "姓名";
    }

    const single = cases.length === 1 ? cases[0] : null;
    const status = cases.length > 1 ? "待選案件" : "已詢問";
    const note =
      cases.length === 0
        ? "行事曆案號與姓名都比不到 Notion 案件"
        : cases.length > 1
          ? `${CANDIDATE_PREFIX}${cases.slice(0, 11).map((c) => c.id).join(",")}`
          : matchedBy === "姓名"
            ? "以姓名比對到案件（案號未登錄於 Notion）"
            : "";

    const log = await store.createLog({
      title: `${h.fmtTpe(hearing.start, { withDate: true }).split(" ")[0]} ${hearing.caseNo} ${hearing.type}`,
      status,
      lawyer: cal.lawyer,
      calendar: cal.name,
      caseNo: hearing.caseNo,
      caseId: single?.id || null,
      eventKey: key,
      start: h.tpeISODateTime(hearing.start),
      end: h.tpeISODateTime(hearing.end),
      askedAt: h.tpeISODateTime(new Date()),
      note,
    });

    const when = `${h.fmtTpe(hearing.start)}–${h.fmtTpe(hearing.end, { withDate: false })}`;
    const caseLine = single
      ? `${hearing.caseNo}　${single.name}`
      : cases.length > 1
        ? `${hearing.caseNo}（Notion 有 ${cases.length} 件可能的案件，請先選一件）`
        : `${hearing.caseNo}（Notion 找不到對應案件，寫入時不會連結案件）`;

    const body = [
      "⚖️ 開庭回報",
      `${when}　${hearing.type}`,
      caseLine,
      "",
      "辛苦了！方便時用語音或文字回覆，我整理後先給您確認，再寫進 Notion：",
      "1️⃣ 對造攻擊的點",
      "2️⃣ 法官的想法",
      "3️⃣ 我方的回覆",
      "4️⃣ 接下來要做的事（有期限請一起說）",
      "",
      "不用照順序，想到什麼說什麼。",
    ].join("\n");

    const items =
      cases.length > 1
        ? [
            ...cases.slice(0, 11).map((c) => ({
              label: c.name || c.caseNo || "（無名稱）",
              data: `a=pick&r=${log.id}&c=${c.id}`,
              displayText: `案件是：${c.name}`,
            })),
            { label: "都不是", data: `a=nocase&r=${log.id}`, displayText: "都不是，先不連結案件" },
          ]
        : [{ label: "這場不用記", data: `a=skip&r=${log.id}`, displayText: "這場不用記" }];

    // 律師正在回報另一場（已有原話、還沒寫入）時，不要把後續訊息改記到這場
    const current = focus.get(cal.lineUserId);
    const busy = current && answered.has(current);
    const finalBody = busy
      ? `${body}\n\n（您正在回報的上一場還沒寫入，接下來的訊息仍會記在上一場。要改回報這場，請按下方「回報這場」。）`
      : body;
    const finalItems = busy
      ? [{ label: "回報這場", data: `a=focus&r=${log.id}`, displayText: `回報：${log.title}` }, ...items]
      : items;

    try {
      await client.pushMessage({ to: cal.lineUserId, messages: [text(finalBody, quickReply(finalItems))] });
      if (!busy) focus.set(cal.lineUserId, log.id);
      console.log(`🤖 已詢問 ${cal.lawyer}：${log.title}`);
    } catch (err) {
      console.error("🤖 詢問推播失敗：", err?.body || err);
      await store.updateLog(log.id, { status: "失敗", note: `推播失敗：${String(err?.body || err?.message).slice(0, 200)}` });
    }
  }

  // ── 收到律師訊息 ──────────────────────────────────
  async function handleEvent(event) {
    const userId = event?.source?.userId;
    if (isDuplicate(event)) return;

    // 小幫手只跟律師 1 對 1：被拉進群組就說明後離開，避免在群組裡收到案件訊息
    if (event.type === "join") {
      if (event.replyToken) await reply(event, text("泓品小幫手只提供所內律師私訊使用，不在群組運作，即將離開。")).catch(() => {});
      try {
        if (event.source?.type === "group") await client.leaveGroup(event.source.groupId);
        else if (event.source?.type === "room") await client.leaveRoom(event.source.roomId);
      } catch (err) {
        console.error("🤖 離開群組失敗：", err?.body || err?.message);
      }
      return;
    }
    if (event.source?.type !== "user") return;

    const cal = byUser.get(userId);
    const staffMember = staffById.get(userId);
    if (!cal && staffMember) return handleStaffEvent(event);
    if (!cal) {
      console.warn(`⛔ 小幫手收到非設定名單的訊息，userId=${userId}`);
      // 設定階段（還沒有任何律師登記）：回覆 userId，方便填進 ASSISTANT_CALENDARS
      if (askable.length === 0 && event.replyToken && (event.type === "message" || event.type === "follow")) {
        await reply(event, text(`小幫手設定中。您的 LINE ID：\n${userId}\n\n請把這串填進 Railway 的 ASSISTANT_CALENDARS（lineUserId）。`));
      }
      return;
    }

    if (event.type === "postback") {
      if (await letters.handlePostback(event, new URLSearchParams(event.postback.data))) return;
      return handlePostback(event, cal);
    }
    if (event.type !== "message") return;

    const msg = event.message;
    if (letters.accepts(msg)) {
      if (!lettersReady()) return reply(event, text("法院函文辨識需要先設定好 Notion 資料庫與 AI 金鑰。"));
      return letters.receiveFile(event);
    }
    if (msg.type === "text") {
      const t = msg.text.trim();
      if (await letters.handleText(event, t)) return;
      if (/^(小幫手)?狀態$/.test(t)) return replyStatus(event, cal);
      if (/^進行$/.test(t)) return reply(event, text(await routine.fire(cal)));
      if (/^晨報$/.test(t)) {
        if (!calendar.isConfigured() || !store.isConfigured()) {
          return reply(event, text("晨報需要先設定好 Google 行事曆與 Notion 資料庫。"));
        }
        const msgs = packMessages(await makeBriefing());
        return reply(event, msgs.map((m) => text(m)));
      }
      if (/^檢查(行事曆)?$/.test(t)) {
        const r = await poll().catch(() => null);
        return reply(event, text(r ? (r.skipped ? "正在檢查中，稍後再試。" : `檢查完畢，新增 ${r.asked} 場詢問。`) : "⚠️ 檢查失敗，請看 Railway log。"));
      }
      return receiveReply(event, cal, t);
    }

    if (msg.type === "audio") {
      if (!ai.canTranscribe()) {
        return reply(event, text("目前還沒開語音辨識。可以按鍵盤上的麥克風（語音輸入）直接說，會轉成文字傳給我。"));
      }
      // reply token 只有短時間有效，語音辨識可能很久：先回覆，結果用推播
      await reply(event, text("🎙 收到語音，辨識中…"));
      const buffer = await collectStream(await blobClient.getMessageContent(msg.id));
      const transcript = await ai.transcribe(buffer, `voice_${msg.id}.m4a`);
      if (!transcript) return safePush(userId, "這段語音聽不出內容，請再錄一次或改打字。");
      return receiveReply({ ...event, replyToken: null }, cal, transcript, { fromVoice: true });
    }

    return reply(event, text("開庭回報請用文字或語音。圖片、檔案請放案件的 Dropbox 資料夾。"));
  }

  // 助理：只能用法院函文功能
  async function handleStaffEvent(event) {
    if (event.type === "postback") {
      await letters.handlePostback(event, new URLSearchParams(event.postback.data));
      return;
    }
    if (event.type !== "message") return;
    const msg = event.message;
    if (letters.accepts(msg)) {
      if (!lettersReady()) return reply(event, text("法院函文辨識還沒設定好，請通知律師。"));
      return letters.receiveFile(event);
    }
    if (msg.type === "text" && (await letters.handleText(event, msg.text))) return;
    return reply(event, text("泓品小幫手目前只處理法院函文：請直接傳函文的 PDF 或照片（多頁接著傳）。"));
  }

  // 找出律師這則回覆要算在哪一場
  async function resolveTarget(userId, cal) {
    const open = await store.listOpenLogs(cal.lawyer);
    const focused = focus.get(userId);
    if (focused) {
      const hit = open.find((l) => l.id === focused);
      if (hit) return { log: hit };
      focus.delete(userId);
    }
    if (open.length === 1) return { log: open[0] };
    return { open };
  }

  async function receiveReply(event, cal, content, { fromVoice = false } = {}) {
    const userId = event.source.userId;
    const respond = (messages) =>
      event.replyToken ? reply(event, messages) : client.pushMessage({ to: userId, messages: [].concat(messages) });
    const { log, open } = await resolveTarget(userId, cal);

    if (!log) {
      if (!open || open.length === 0) {
        return respond(text("目前沒有等待回報的庭期。輸入「狀態」可以看最近的庭期。"));
      }
      const prevPending = pendingText.get(userId);
      pendingText.set(userId, prevPending ? `${prevPending}\n${content}` : content);
      return respond(
        text(
          `您有 ${open.length} 場庭還沒回報，這段是哪一場的？`,
          quickReply(
            open.map((l) => ({ label: l.title, data: `a=focus&r=${l.id}`, displayText: `回報：${l.title}` }))
          )
        )
      );
    }

    focus.set(userId, log.id);
    await recordReply(userId, log.id, content);
    await respond(text(fromVoice ? `🎙 收到語音：「${content.slice(0, 200)}${content.length > 200 ? "…" : ""}」\n整理中，稍等一下。` : "收到，整理中，稍等一下（還要補充可以直接繼續傳）。"));
  }

  // 原話一收到就存進 Notion：Railway 剛好重啟也不會掉資料。同一場依序寫入，避免連傳兩則互相覆蓋
  function recordReply(userId, logId, content) {
    const prev = appendChains.get(logId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const log = await store.getLog(logId);
        const rawText = log.rawText ? `${log.rawText}\n${content}` : content;
        await store.updateLog(logId, { rawText, repliedAt: h.tpeISODateTime(new Date()) });
      });
    appendChains.set(logId, next);
    answered.add(logId);
    next
      .finally(() => {
        if (appendChains.get(logId) === next) appendChains.delete(logId);
      })
      .catch(() => {});
    scheduleSummary(userId, logId);
    return next;
  }

  function scheduleSummary(userId, logId) {
    const buf = replyBuffers.get(logId) || { timer: null };
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = setTimeout(() => {
      replyBuffers.delete(logId);
      Promise.resolve(appendChains.get(logId))
        .then(() => processReply(userId, logId))
        .catch(async (err) => {
        console.error("🤖 整理開庭回報失敗：", err?.body || err);
        await safePush(userId, "⚠️ 整理時發生錯誤，內容已保留。請再傳一句「補充」或稍後重試。");
      });
    }, REPLY_DEBOUNCE_MS);
    replyBuffers.set(logId, buf);
  }

  async function processReply(userId, logId) {
    const log = await store.getLog(logId);
    // 整理期間律師可能已按「這場不用記」或已寫入：不要把狀態改回去
    if (!store.OPEN_STATUSES.includes(log.status)) return;
    const rawText = log.rawText;
    if (!rawText) return;

    const caseInfo = log.caseId ? await store.getCase(log.caseId).catch(() => null) : null;
    const draft = await ai.summarizeHearing(
      {
        caseName: caseInfo?.name,
        caseNo: log.caseNo,
        type: log.title.split(" ").slice(-1)[0],
        when: log.start ? h.fmtTpe(new Date(log.start)) : "",
      },
      rawText
    );

    const nextStatus = log.status === "待選案件" ? "待選案件" : "草稿待確認";
    const updated = await store.updateLog(logId, { draft, status: nextStatus });
    await client.pushMessage({ to: userId, messages: [buildDraftFlex(updated, caseInfo)] });
  }

  // ── 按鈕 ──────────────────────────────────────────
  async function handlePostback(event, cal) {
    const userId = event.source.userId;
    const params = new URLSearchParams(event.postback.data);
    const action = params.get("a");
    const logId = params.get("r");
    if (!action || !logId) return;

    const log = await store.getLog(logId);
    if (log.lawyer !== cal.lawyer) return; // 只能操作自己的庭

    // 已寫入、略過、失敗的庭不能再改（重按「寫入 Notion」由 confirmWrite 回覆已寫入過）
    const closed = !store.OPEN_STATUSES.includes(log.status);
    if (closed && !(action === "confirm" && log.status === "已寫入")) {
      return reply(event, text(`「${log.title}」已經是「${log.status}」，不能再更改。`));
    }

    if (action === "focus") {
      focus.set(userId, logId);
      const pending = pendingText.get(userId);
      pendingText.delete(userId);
      if (pending) {
        await recordReply(userId, logId, pending);
        return reply(event, text(`好，記在「${log.title}」，整理中。`));
      }
      return reply(event, text(`好，接下來的回覆會記在「${log.title}」。`));
    }

    if (action === "skip") {
      await store.updateLog(logId, { status: "略過", draft: null });
      if (focus.get(userId) === logId) focus.delete(userId);
      answered.delete(logId);
      return reply(event, text(`已略過「${log.title}」，不會寫進 Notion。`));
    }

    if (action === "pick" || action === "nocase") {
      const caseId = action === "pick" ? params.get("c") : null;
      const status = log.draft ? "草稿待確認" : "已詢問";
      const updated = await store.updateLog(logId, {
        caseId,
        status,
        note: action === "nocase" ? "律師表示不是候選案件，未連結" : "律師已選定案件",
      });
      focus.set(userId, logId);
      const caseInfo = caseId ? await store.getCase(caseId) : null;
      if (updated.draft) return reply(event, buildDraftFlex(updated, caseInfo));
      return reply(event, text(caseInfo ? `好，連結到「${caseInfo.name}」。請開始回報這場庭。` : "好，先不連結案件。請開始回報這場庭。"));
    }

    if (action === "confirm") return confirmWrite(event, log, cal);
    if (action === "wpage") return confirmWrite(event, log, cal, params.get("p"));
  }

  async function confirmWrite(event, log, cal, targetPageId = null) {
    if (log.status === "已寫入") {
      return reply(event, text(`這場已經寫入過了：\n${log.recordUrl || ""}`));
    }
    if (log.status === "待選案件") {
      return reply(event, await buildPickMessage(log, "寫入前請先選這場庭是哪一件案件："));
    }
    if (!log.draft) return reply(event, text("還沒有整理好的內容，請先回報這場庭。"));
    if (confirming.has(log.id)) return;
    confirming.add(log.id);

    try {
      const start = log.start ? new Date(log.start) : new Date();
      const dateISO = h.tpeISODate(start);
      const type = log.title.split(" ").slice(-1)[0];
      const caseInfo = log.caseId ? await store.getCase(log.caseId).catch(() => null) : null;
      const result = await store.writeHearingRecord({
        caseId: log.caseId,
        dateISO,
        eventId: (log.eventKey || "").split("|")[1] || null,
        type,
        title: h.hearingRecordTitle(dateISO, caseInfo?.name, type),
        ownerId: cal.notionUserId,
        draft: log.draft,
        rawText: log.rawText,
        targetPageId,
      });

      // 同一天有好幾頁開庭記錄、判斷不出是哪一頁：不寫，請律師選
      if (result.status === "ambiguous") {
        await store.updateLog(log.id, { note: `開庭記錄有 ${result.pages.length} 頁，待確認寫入哪一頁` });
        return reply(
          event,
          text(
            [`「${log.title}」在 Notion 同一天有 ${result.pages.length} 頁開庭記錄，我判斷不出是哪一頁，還沒寫入。請選一頁：`, ...result.pages.map((p) => `・${p.title}\n${p.url}`)].join("\n"),
            quickReply(result.pages.slice(0, 13).map((p) => ({ label: p.title || "（無名稱）", data: `a=wpage&r=${log.id}&p=${p.id}`, displayText: `寫入：${p.title}` })))
          )
        );
      }

      // 一寫好就標「已寫入」：後面的步驟就算失敗，重按也不會重複寫
      await store.updateLog(log.id, { status: "已寫入", recordUrl: result.page.url });
      if (focus.get(event.source.userId) === log.id) focus.delete(event.source.userId);
      answered.delete(log.id);

      if (log.caseId) {
        await store.fillCaseNoIfEmpty(log.caseId, log.caseNo).catch((e) => console.error("補案號失敗：", e?.body || e));
      }
      const lines = [result.created ? "✅ 已新建開庭記錄並寫入" : "✅ 已寫入既有的開庭記錄（建檔排程建的那頁）"];
      if (log.draft.next_hearing?.date) lines.push(`📅 律師說的下次庭期已寫在頁面最上方（主案件「下次開庭」由工作追蹤排程更新）`);
      for (const w of result.warnings || []) lines.push(`⚠️ ${w}`);
      lines.push(result.page.url);
      await reply(event, text(lines.join("\n")));
    } finally {
      confirming.delete(log.id);
    }
  }

  // 律師傳過訊息後，原本的快速選項會消失，需要時重新列出候選案件
  async function buildPickMessage(log, prompt) {
    const ids = (log.note || "").startsWith(CANDIDATE_PREFIX)
      ? log.note.slice(CANDIDATE_PREFIX.length).split(",").filter(Boolean)
      : [];
    const cases = [];
    for (const id of ids) {
      const c = await store.getCase(id).catch(() => null);
      if (c) cases.push(c);
    }
    return text(
      prompt,
      quickReply([
        ...cases.map((c) => ({ label: c.name || c.caseNo || "（無名稱）", data: `a=pick&r=${log.id}&c=${c.id}`, displayText: `案件是：${c.name}` })),
        { label: "都不是", data: `a=nocase&r=${log.id}`, displayText: "都不是，先不連結案件" },
      ])
    );
  }

  // ── 晨報 ──────────────────────────────────────────
  function makeBriefing() {
    const lawyers = [...new Set(calendars.map((c) => c.lawyer))];
    return buildBriefing({ now: new Date(), calendars, lawyers, deps: { calendar, store } });
  }

  async function sendBriefing(recipients) {
    let msgs;
    try {
      msgs = packMessages(await makeBriefing());
    } catch (err) {
      console.error("☀️ 晨報產生失敗：", err?.body || err?.response?.data || err);
      for (const r of recipients) await safePush(r.lineUserId, "⚠️ 今天的晨報產生失敗，請看 Railway log。可以稍後傳「晨報」再試一次。");
      throw err;
    }
    for (const r of recipients) {
      try {
        await client.pushMessage({ to: r.lineUserId, messages: msgs.map((m) => text(m)) });
      } catch (err) {
        console.error(`☀️ 晨報推播失敗（${r.lawyer}）：`, err?.body || err?.message);
      }
    }
    console.log(`☀️ 已發送晨報給 ${recipients.map((r) => r.lawyer).join("、")}`);
  }

  // ── 狀態 ──────────────────────────────────────────
  async function replyStatus(event, cal) {
    const since = h.tpeISODate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
    const logs = await store.listRecentLogs(cal.lawyer, since);
    if (logs.length === 0) return reply(event, text("最近 7 天沒有小幫手詢問過的庭期。"));
    const icon = { 已詢問: "⏳", 待選案件: "❓", 草稿待確認: "📝", 已寫入: "✅", 略過: "⏭", 失敗: "⚠️", 待詢問: "🕒" };
    const lines = logs.map((l) => `${icon[l.status] || "•"} ${l.title}（${l.status}）`);
    return reply(event, text(`最近 7 天的庭期：\n${lines.join("\n")}`));
  }

  // ── 草稿卡片 ──────────────────────────────────────
  function buildDraftFlex(log, caseInfo) {
    const d = log.draft || {};
    const section = (title, items) => {
      // LINE Flex 的 text 不能是空字串，AI 偶爾會回空項目
      const clean = (items || []).map((s) => String(s || "").trim()).filter(Boolean);
      const list = clean.length ? clean : ["（未提及）"];
      return [
        { type: "text", text: title, weight: "bold", size: "sm", color: "#795935", margin: "md" },
        ...list.slice(0, 10).map((s) => ({ type: "text", text: `・${s.slice(0, 500)}`, size: "sm", wrap: true })),
      ];
    };
    const todos = (d.todos || []).filter((t) => t && t.task).map((t) => (t.due_date ? `${t.task}（${t.due_date}）` : t.task));
    const contents = [
      { type: "text", text: "📝 開庭記錄草稿", weight: "bold", color: "#1DB446", size: "sm" },
      { type: "text", text: log.title, weight: "bold", size: "md", wrap: true },
      {
        type: "text",
        text: caseInfo ? `案件：${caseInfo.name}` : "案件：未連結",
        size: "xs",
        color: "#999999",
        wrap: true,
      },
      { type: "separator", margin: "md" },
      ...section("對造攻擊的點", d.opponent_points),
      ...section("法官想法", d.judge_views),
      ...section("我方回覆", d.our_response),
      ...section("接下來要做的事", todos),
    ];
    if (d.next_hearing?.date) {
      contents.push({
        type: "text",
        text: `📅 下次開庭：${d.next_hearing.date}${d.next_hearing.time ? ` ${d.next_hearing.time}` : ""}${d.next_hearing.type ? ` ${d.next_hearing.type}` : ""}（寫在開庭記錄最上方，不改主案件「下次開庭」）`,
        size: "sm",
        wrap: true,
        margin: "md",
      });
    }
    if (d.other_notes && String(d.other_notes).trim()) {
      contents.push({ type: "text", text: `其他：${String(d.other_notes).slice(0, 500)}`, size: "sm", wrap: true, margin: "md" });
    }
    contents.push({
      type: "text",
      text: "內容不對或要補充，直接再傳訊息，我會重新整理。",
      size: "xs",
      color: "#999999",
      wrap: true,
      margin: "md",
    });

    const btn = (label, data, style) => ({
      type: "button",
      style,
      height: "sm",
      action: { type: "postback", label, data, displayText: label },
    });

    return {
      type: "flex",
      altText: `開庭記錄草稿：${log.title}`,
      contents: {
        type: "bubble",
        size: "giga",
        body: { type: "box", layout: "vertical", spacing: "sm", contents },
        footer: {
          type: "box",
          layout: "horizontal",
          spacing: "sm",
          contents: [
            btn("這場不用記", `a=skip&r=${log.id}`, "secondary"),
            btn("寫入 Notion", `a=confirm&r=${log.id}`, "primary"),
          ],
        },
      },
    };
  }

  return { handleEvent, poll, safePush, buildDraftFlex, sendBriefing, letters };
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

module.exports = { registerAssistantBot, createBot, loadCalendars };
