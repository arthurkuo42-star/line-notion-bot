require("dotenv").config();
const express = require("express");
const line = require("@line/bot-sdk");
const {
  parseTaskFromMessage,
  parseInvoiceFromFile,
  parseExpenseFromText,
} = require("./claude");
const { registerArchiveBot } = require("./archive");
const { registerAssistantBot } = require("./assistant");
const { registerStaffWeb } = require("./web");
const {
  createTaskPage,
  createExpensePage,
  updateClaimStatus,
  getExpenseOptions,
  readExpenseProps,
  convertExpenseToNote,
  appendFileToPage,
} = require("./notion");

const app = express();

const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const lineClient = new line.messagingApi.MessagingApiClient({
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
});

const blobClient = new line.messagingApi.MessagingApiBlobClient({
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
});

// ── 狀態管理 ──────────────────────────────────────
const messageBuffer = new Map();
const pendingDecision = new Map();

const BUFFER_WINDOW = 7000;

// ── 使用者白名單 ──────────────────────────────────
// 這個 bot 會寫入律師個人的 Notion（待辦、記帳、附件），不能讓任何加好友的人都能用。
// ALLOWED_USER_IDS 以逗號分隔；未設定時全部放行，但會在 log 印出 userId 方便設定。
const ALLOWED_USER_IDS = new Set(
  (process.env.ALLOWED_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

if (ALLOWED_USER_IDS.size === 0) {
  console.warn("⚠️ 主帳號未設定 ALLOWED_USER_IDS：目前任何加好友的人都能寫入 Notion。要開放的人傳「我的ID」取得 userId 後，填進 Railway（逗號分隔）。");
} else {
  console.log(`🔒 主帳號白名單：${ALLOWED_USER_IDS.size} 人`);
}

// 傳「我的ID」回覆自己的 userId（白名單外的人也能查，方便設定；不會處理任何其他內容）
function isWhoAmI(event) {
  return event?.type === "message" && event.message?.type === "text" && /^我的\s*ID$/i.test(event.message.text.trim());
}

function isAllowed(userId) {
  if (ALLOWED_USER_IDS.size === 0) {
    console.warn(`⚠️ 未設定 ALLOWED_USER_IDS，放行 userId=${userId}`);
    return true;
  }
  if (ALLOWED_USER_IDS.has(userId)) return true;
  console.warn(`⛔ 拒絕非白名單使用者 userId=${userId}`);
  return false;
}

// ── LINE 重送去重 ────────────────────────────────
// LINE 重送同一事件時 webhookEventId 不變，記住最近處理過的避免重複建頁
const seenEventIds = new Set();
function isDuplicate(event) {
  const id = event.webhookEventId;
  if (!id) return false;
  if (seenEventIds.has(id)) return true;
  seenEventIds.add(id);
  if (seenEventIds.size > 500) seenEventIds.delete(seenEventIds.values().next().value);
  return false;
}

// 不讓錯誤靜默：至少回報使用者一則失敗訊息
async function notifyError(userId, err, context) {
  console.error(`${context}：`, err?.body || err);
  if (!userId) return;
  try {
    await lineClient.pushMessage({
      to: userId,
      messages: [
        {
          type: "text",
          text: "⚠️ 剛才那筆處理時發生錯誤，沒有存進去。可以再傳一次，或改用文字「支出 品項 金額」。",
        },
      ],
    });
  } catch (notifyErr) {
    console.error("錯誤通知也失敗：", notifyErr?.body || notifyErr);
  }
}

// ── Webhook ────────────────────────────────────────
app.post("/webhook", line.middleware(lineConfig), async (req, res) => {
  res.sendStatus(200);
  const events = req.body.events;
  for (const event of events) {
    const uid = event?.source?.userId;
    if (isWhoAmI(event) && event.replyToken && uid) {
      await lineClient
        .replyMessage({ replyToken: event.replyToken, messages: [{ type: "text", text: `您的 LINE userId：\n${uid}` }] })
        .catch((e) => console.error("回覆 userId 失敗：", e?.body || e?.message));
      continue;
    }
    if (!isAllowed(uid) || isDuplicate(event)) continue;
    try {
      if (event.type === "postback") {
        await handlePostback(event);
      } else if (event.type === "message") {
        await handleEvent(event);
      }
    } catch (err) {
      await notifyError(uid, err, "處理事件錯誤");
    }
  }
});

async function handleEvent(event) {
  const userId = event.source.userId;
  const message = event.message;

  // ── 使用者回覆「合併」或「分開」──────────────────
  if (message.type === "text") {
    const text = message.text.trim();

    if (text === "合併" || text === "1" || text === "分開" || text === "2") {
      if (!pendingDecision.has(userId)) {
        await lineClient.replyMessage({
          replyToken: event.replyToken,
          messages: [
            {
              type: "text",
              text: "⚠️ 操作已逾時或伺服器重啟，請重新傳送內容後再選擇合併或分開。",
            },
          ],
        });
        return;
      }

      const messages = pendingDecision.get(userId);
      pendingDecision.delete(userId);
      if (text === "合併" || text === "1") {
        await processMerged(userId, messages);
      } else {
        await processSeparate(userId, messages);
      }
      return;
    }

    // 手動記帳指令：「記帳 午餐 150」「支出 午餐 150」「收入 顧問費 30000」
    const expenseMatch = text.match(/^(記帳|支出|收入)[:：\s]*/);
    if (expenseMatch) {
      const prefix = expenseMatch[1] === "收入" ? "收入 " : "";
      await handleTextExpense(userId, prefix + text.slice(expenseMatch[0].length));
      return;
    }

    if (pendingDecision.has(userId)) {
      pendingDecision.delete(userId);
    }
  }

  // ── 下載並存入緩衝區 ──────────────────────────────
  const bufferedMessage = await downloadMessage(message);
  if (!bufferedMessage) return;

  addToBuffer(userId, bufferedMessage);
}

async function downloadMessage(message) {
  if (message.type === "text") {
    return { type: "text", content: message.text };
  }

  if (message.type === "image") {
    const buffer = await collectStream(await blobClient.getMessageContent(message.id));
    return {
      type: "image",
      buffer,
      mimeType: "image/jpeg",
      fileName: `image_${Date.now()}.jpg`,
    };
  }

  if (message.type === "file") {
    const buffer = await collectStream(await blobClient.getMessageContent(message.id));
    const fileName = message.fileName || `檔案_${Date.now()}`;
    return {
      type: "file",
      buffer,
      mimeType: getMimeType(fileName),
      fileName,
    };
  }

  return null;
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function addToBuffer(userId, message) {
  if (!messageBuffer.has(userId)) {
    messageBuffer.set(userId, { messages: [], timer: null });
  }

  const buffer = messageBuffer.get(userId);
  buffer.messages.push(message);

  if (buffer.timer) clearTimeout(buffer.timer);
  // setTimeout 裡的錯誤不會被 webhook 的 try/catch 接到；沒接住會變成
  // unhandled rejection，Node 直接讓整個服務崩潰重啟、使用者收不到任何回覆
  buffer.timer = setTimeout(() => {
    flushBuffer(userId).catch((err) => notifyError(userId, err, "合併處理錯誤"));
  }, BUFFER_WINDOW);
}

async function flushBuffer(userId) {
  if (!messageBuffer.has(userId)) return;

  const { messages } = messageBuffer.get(userId);
  messageBuffer.delete(userId);

  if (messages.length === 0) return;

  if (messages.length === 1) {
    await processSeparate(userId, messages);
    return;
  }

  pendingDecision.set(userId, messages);

  await lineClient.pushMessage({
    to: userId,
    messages: [
      {
        type: "text",
        text: `📨 偵測到 ${messages.length} 則內容，請問要如何處理？\n\n1️⃣ 合併 → 存成同一個 Notion 頁面\n2️⃣ 分開 → 各自建立不同頁面\n\n請回覆「合併」或「分開」`,
      },
    ],
  });
}

// 合併 → 一律存進 note database（使用者明確要求彙整成一頁筆記）
async function processMerged(userId, messages) {
  const today = getTodayISO();
  const todayDisplay = getTodayDisplay();

  let title = `合併內容 ${todayDisplay}`;
  let textContent = "";

  for (const msg of messages) {
    if (msg.type === "text") {
      if (!textContent) title = msg.content.slice(0, 30);
      textContent += (textContent ? "\n\n" : "") + msg.content;
    }
  }

  const page = await createTaskPage(title, today, textContent || null);

  for (const msg of messages) {
    if (msg.type === "image" || msg.type === "file") {
      await appendFileToPage(page.id, msg.buffer, msg.mimeType, msg.fileName);
    }
  }

  await lineClient.pushMessage({
    to: userId,
    messages: [
      {
        type: "text",
        text: `✅ 已合併儲存至 Notion！\n\n📝 ${title}\n📅 截止：${today}\n\n🔗 ${page.url}`,
      },
    ],
  });
}

async function processSeparate(userId, messages) {
  const today = getTodayISO();
  const todayDisplay = getTodayDisplay();
  const results = [];

  for (const msg of messages) {
    if (msg.type === "text") {
      const result = await parseTaskFromMessage(msg.content);

      if (result.is_task) {
        result.title = result.title || msg.content.slice(0, 50);
        const page = await createTaskPage(result.title, result.due_date);
        const dueDateStr = result.due_date
          ? `📅 截止：${result.due_date}`
          : "📅 截止日期：未設定";
        results.push(`✅ ${result.title}\n${dueDateStr}\n🔗 ${page.url}`);
      } else {
        const title = `備忘 ${todayDisplay}`;
        const page = await createTaskPage(title, today, msg.content);
        results.push(`📓 ${title}\n🔗 ${page.url}`);
      }
    }

    // 圖片/檔案 → 先辨識是否為發票/繳款單
    if (msg.type === "image" || msg.type === "file") {
      const outcome = await tryHandleAsExpense(userId, msg);
      if (outcome.handled) continue; // 已送出記帳卡片，不再列入 note 結果

      // 非消費憑證（或記帳流程失敗）→ 存進 note database，並附上退回原因供診斷
      const isImage = msg.type === "image";
      const title = isImage
        ? `圖片附件 ${todayDisplay}`
        : `${msg.fileName} ${todayDisplay}`;
      const page = await createTaskPage(title, today);
      await appendFileToPage(page.id, msg.buffer, msg.mimeType, msg.fileName);
      const reasonLine = outcome.reason ? `\nℹ️ ${outcome.reason}` : "";
      results.push(`${isImage ? "🖼️" : "📎"} ${title}${reasonLine}\n🔗 ${page.url}`);
    }
  }

  if (results.length === 0) return;

  await lineClient.pushMessage({
    to: userId,
    messages: [
      {
        type: "text",
        text: `✅ 已分開儲存至 Notion！\n\n${results.join("\n\n")}`,
      },
    ],
  });
}

// 嘗試把圖片/PDF 當成發票/繳款單處理。
// 回傳 { handled: true } = 已送出記帳卡片；
//     { handled: false, reason } = 未當成記帳（reason 供診斷用）。
async function tryHandleAsExpense(userId, msg) {
  let parsed;
  try {
    parsed = await parseInvoiceFromFile(msg.buffer, msg.mimeType, await loadExpenseOptions());
  } catch (err) {
    console.error("發票辨識失敗，改存 note：", err);
    return { handled: false, reason: `辨識出錯（${err.message || err}）` };
  }

  if (!parsed || !parsed.is_expense) {
    return { handled: false, reason: "AI 判斷這不是消費憑證" };
  }

  const data = {
    title: parsed.title || "未命名支出",
    amount: parsed.amount != null ? Number(parsed.amount) : null,
    type: parsed.type || "支出",
    category: parsed.category || null,
    account: parsed.account || null,
    date: parsed.date || getTodayISO(),
    dueDate: parsed.due_date || null,
    note: parsed.note || null,
  };

  // 建立記帳頁面。失敗（例如選項驗證）就退回 note 流程，讓使用者至少存到檔案 + 有回覆。
  let page;
  try {
    page = await createExpensePage(data);
  } catch (err) {
    console.error("建立記帳頁面失敗，改存 note：", err?.body || err);
    const detail = err?.body || err?.message || String(err);
    return { handled: false, reason: `寫入記帳庫失敗（${String(detail).slice(0, 120)}）` };
  }

  // 附上原始照片/PDF。附檔失敗不影響已建立的記帳頁，僅記錄。
  try {
    await appendFileToPage(page.id, msg.buffer, msg.mimeType, msg.fileName);
  } catch (err) {
    console.error("記帳頁附檔失敗（頁面已建立）：", err?.body || err);
  }

  await lineClient.pushMessage({
    to: userId,
    messages: [buildExpenseFlex(page)],
  });
  return { handled: true };
}

// 文字記帳指令
async function handleTextExpense(userId, body) {
  if (!body.trim()) {
    await lineClient.pushMessage({
      to: userId,
      messages: [{ type: "text", text: "請在「記帳／支出／收入」後面接內容，例如：支出 午餐 150" }],
    });
    return;
  }

  let parsed;
  try {
    parsed = await parseExpenseFromText(body, await loadExpenseOptions());
  } catch (err) {
    console.error("文字記帳解析失敗：", err);
    await lineClient.pushMessage({
      to: userId,
      messages: [{ type: "text", text: "⚠️ 記帳解析失敗，請再試一次。" }],
    });
    return;
  }

  const data = {
    title: parsed.title || body.slice(0, 20),
    amount: parsed.amount != null ? Number(parsed.amount) : null,
    type: parsed.type || "支出",
    category: parsed.category || null,
    account: parsed.account || null,
    date: parsed.date || getTodayISO(),
    dueDate: null,
    note: parsed.note || null,
  };

  let page;
  try {
    page = await createExpensePage(data);
  } catch (err) {
    console.error("文字記帳寫入失敗：", err?.body || err);
    const detail = err?.body || err?.message || String(err);
    await lineClient.pushMessage({
      to: userId,
      messages: [{ type: "text", text: `⚠️ 寫入記帳庫失敗（${String(detail).slice(0, 120)}）` }],
    });
    return;
  }

  await lineClient.pushMessage({
    to: userId,
    messages: [buildExpenseFlex(page)],
  });
}

// 讀不到 schema 時給空清單，AI 照樣萃取，寫入時再由 createExpensePage 過濾
async function loadExpenseOptions() {
  try {
    return await getExpenseOptions();
  } catch (err) {
    console.error("讀取記帳庫選項失敗：", err?.body || err);
    return {};
  }
}

// ── Postback：按鈕改狀態 ─────────────────────────────
async function handlePostback(event) {
  const params = new URLSearchParams(event.postback.data);
  const action = params.get("action");
  const pageId = params.get("page");
  if (!action || !pageId) return;

  let replyText = "";
  try {
    // 「paid」是舊卡片的「已繳費／已入帳」按鈕，資料庫已無該欄，併入已請款
    if (action === "claim_done" || action === "paid") {
      await updateClaimStatus(pageId, "已請款");
      replyText = "✅ 已標記為「已請款」";
    } else if (action === "claim_none") {
      await updateClaimStatus(pageId, "不需請款");
      replyText = "✅ 已標記為「不需請款」";
    } else if (action === "not_expense") {
      await convertExpenseToNote(pageId, "改存備忘");
      replyText = "↩️ 已從記帳移除，改存為備忘筆記。";
    } else {
      return;
    }
  } catch (err) {
    console.error("更新狀態失敗：", err);
    replyText = "⚠️ 更新失敗，請稍後再試或直接到 Notion 修改。";
  }

  await lineClient.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: "text", text: replyText }],
  });
}

// ── Flex 記帳確認卡片 ────────────────────────────────
// 卡片內容以 Notion 實際寫入的值為準（不是 AI 原始輸出），兩邊顯示才會一致
function buildExpenseFlex(page) {
  const data = readExpenseProps(page);
  const amountStr =
    data.amount != null ? `NT$ ${data.amount.toLocaleString("en-US")}` : "金額未辨識";

  const rows = [];
  const addRow = (label, value) => {
    if (!value) return;
    rows.push({
      type: "box",
      layout: "baseline",
      spacing: "sm",
      contents: [
        { type: "text", text: label, color: "#999999", size: "sm", flex: 2 },
        { type: "text", text: String(value), size: "sm", flex: 5, wrap: true },
      ],
    });
  };
  addRow("類型", data.type);
  addRow("分類", data.category);
  addRow("帳戶", data.account);
  addRow("日期", data.date);
  addRow("付款日", data.payDate);
  addRow("備註", data.note);

  const data0 = `page=${page.id}`;

  return {
    type: "flex",
    altText: `已記帳：${data.title} ${amountStr}`,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: "📥 已記帳", weight: "bold", color: "#1DB446", size: "sm" },
          { type: "text", text: data.title, weight: "bold", size: "lg", wrap: true },
          { type: "text", text: amountStr, weight: "bold", size: "xl", color: "#333333" },
          { type: "separator", margin: "md" },
          { type: "box", layout: "vertical", margin: "md", spacing: "sm", contents: rows },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: [
              flexButton("不需請款", `action=claim_none&${data0}`, "secondary"),
              flexButton("已請款／已繳費", `action=claim_done&${data0}`, "primary"),
            ],
          },
          flexButton("❌ 這不是記帳", `action=not_expense&${data0}`, "link"),
        ],
      },
    },
  };
}

function flexButton(label, data, style) {
  return {
    type: "button",
    style,
    height: "sm",
    action: { type: "postback", label, data, displayText: label },
  };
}

// ── 工具 ─────────────────────────────────────────────
function getTodayISO() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });
}

function getTodayDisplay() {
  return new Date().toLocaleDateString("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function getMimeType(fileName) {
  const ext = fileName.split(".").pop().toLowerCase();
  const mimeMap = {
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
  };
  return mimeMap[ext] || "application/octet-stream";
}

// 泓品收發：LINE 檔案自動歸檔（第二個 channel，環境變數未設定時不啟動）
registerArchiveBot(app);

// 泓品小幫手：開庭回報（第三個 channel，環境變數未設定時不啟動）
registerAssistantBot(app);

// 泓品助理管理頁面（/staff，LINE 登入；環境變數未設定時不啟動）
registerStaffWeb(app);

app.get("/", (req, res) => res.send("LINE Notion Bot 運作中 ✅"));

// 最後防線：漏網的非同步錯誤只記 log，不讓整個服務崩潰（記憶體中的合併狀態會全部遺失）
process.on("unhandledRejection", (err) => {
  console.error("未處理的非同步錯誤：", err?.body || err);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
