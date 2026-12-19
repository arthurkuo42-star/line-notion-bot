// LINE「進行」：觸發 claude.ai 的案件建檔排程（API 觸發）
//
// 環境變數（都在 Railway 設定，不要寫進程式或貼到對話）：
//   ROUTINE_FIRE_URL    排程頁面「API 觸發」給的網址
//   ROUTINE_FIRE_TOKEN  排程頁面給的權杖（金鑰），以 Authorization: Bearer 送出
//   ROUTINE_FIRE_HEADERS（選填）JSON 物件，排程頁面要求的其他標頭，例如 {"anthropic-beta":"..."}
//   ROUTINE_ALLOWED_LAWYERS（選填）可以下「進行」的律師，逗號分隔，預設「郭律師」
//
// 只接受 ASSISTANT_CALENDARS 裡 lawyer 為允許名單的人；10 分鐘冷卻，避免重複觸發（每次觸發都會跑一輪排程）。
const axios = require("axios");

const COOLDOWN_MS = 10 * 60 * 1000;

function isConfigured() {
  return Boolean(process.env.ROUTINE_FIRE_URL && process.env.ROUTINE_FIRE_TOKEN);
}

function allowedLawyers() {
  return (process.env.ROUTINE_ALLOWED_LAWYERS || "郭律師")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function extraHeaders() {
  try {
    const h = JSON.parse(process.env.ROUTINE_FIRE_HEADERS || "{}");
    return h && typeof h === "object" && !Array.isArray(h) ? h : {};
  } catch {
    console.error("⚠️ ROUTINE_FIRE_HEADERS 不是合法 JSON，已忽略");
    return {};
  }
}

function createRoutineTrigger({ now = () => Date.now(), post = axios.post } = {}) {
  let lastFired = 0;
  let running = false;

  // 回傳要回覆給律師的文字
  async function fire(cal) {
    if (!allowedLawyers().includes(cal?.lawyer)) return "「進行」只限郭律師使用。";
    if (!isConfigured()) return "「進行」還沒設定好：請在 Railway 填 ROUTINE_FIRE_URL 與 ROUTINE_FIRE_TOKEN。";
    const t = now();
    if (running) return "建檔排程正在啟動中，請稍候。";
    if (lastFired && t - lastFired < COOLDOWN_MS) {
      const mins = Math.ceil((COOLDOWN_MS - (t - lastFired)) / 60000);
      return `建檔排程剛啟動過，${mins} 分鐘後才能再按一次。`;
    }
    running = true;
    try {
      await post(
        process.env.ROUTINE_FIRE_URL,
        { text: `由泓品小幫手「進行」指令觸發（${cal.lawyer}）` },
        {
          headers: {
            Authorization: `Bearer ${process.env.ROUTINE_FIRE_TOKEN}`,
            "Content-Type": "application/json",
            ...extraHeaders(),
          },
          timeout: 20000,
        }
      );
      lastFired = t;
      return "已啟動案件建檔排程，跑完會依排程原本的方式回報。";
    } catch (err) {
      const status = err?.response?.status;
      console.error("🤖 觸發建檔排程失敗：", status, String(err?.response?.data ? JSON.stringify(err.response.data) : err?.message).slice(0, 300));
      if (status === 401 || status === 403) return "⚠️ 建檔排程啟動失敗：權杖無效或沒有權限，請到排程頁面重新產生後更新 Railway 的 ROUTINE_FIRE_TOKEN。";
      if (status === 429) return "⚠️ 建檔排程啟動失敗：觸發太頻繁或額度已滿，請稍後再試。";
      return `⚠️ 建檔排程啟動失敗${status ? `（HTTP ${status}）` : ""}，請看 Railway log。`;
    } finally {
      running = false;
    }
  }

  return { fire };
}

module.exports = { createRoutineTrigger, isConfigured, COOLDOWN_MS };
