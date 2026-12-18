// 泓品小幫手：Google 行事曆（唯讀）
// 認證：郭律師本人 Google 帳號的 OAuth refresh token，範圍只有 calendar.readonly。
// 取得方式見 scripts/get-google-refresh-token.js
const axios = require("axios");

let cachedToken = null; // { token, expiresAt }

async function getAccessToken() {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;

  const res = await axios.post(
    "https://oauth2.googleapis.com/token",
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
    })
  );

  cachedToken = {
    token: res.data.access_token,
    expiresAt: Date.now() + (res.data.expires_in - 300) * 1000,
  };
  return cachedToken.token;
}

// 列出某本行事曆在 [timeMin, timeMax] 之間的事件（重複事件會展開成單場）
async function listEvents(calendarId, timeMin, timeMax) {
  const token = await getAccessToken();
  const events = [];
  let pageToken;
  do {
    const res = await axios.get(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
      {
        headers: { Authorization: `Bearer ${token}` },
        params: {
          timeMin: timeMin.toISOString(),
          timeMax: timeMax.toISOString(),
          singleEvents: true,
          orderBy: "startTime",
          maxResults: 250,
          pageToken,
        },
      }
    );
    events.push(...(res.data.items || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return events;
}

function isConfigured() {
  return !!(
    process.env.GOOGLE_CLIENT_ID &&
    process.env.GOOGLE_CLIENT_SECRET &&
    process.env.GOOGLE_REFRESH_TOKEN
  );
}

module.exports = { listEvents, isConfigured };
