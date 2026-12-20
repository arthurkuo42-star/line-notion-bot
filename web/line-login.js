// 助理管理頁面：LINE Login（OAuth 2.0 + OpenID Connect）
// 流程：/staff/login → LINE 授權頁 → /staff/callback?code&state → 換 token → 用 LINE 官方 verify API 驗 ID token（含 nonce）
const axios = require("axios");

const AUTHORIZE_URL = "https://access.line.me/oauth2/v2.1/authorize";
const TOKEN_URL = "https://api.line.me/oauth2/v2.1/token";
const VERIFY_URL = "https://api.line.me/oauth2/v2.1/verify";

function authorizeUrl({ channelId, callbackUrl, state, nonce }) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: channelId,
    redirect_uri: callbackUrl,
    state,
    scope: "openid profile",
    nonce,
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

const form = (obj) => new URLSearchParams(obj).toString();
const FORM_HEADERS = { "Content-Type": "application/x-www-form-urlencoded" };

// 回傳 { userId, name }；任何一步失敗就丟錯
async function exchangeAndVerify({ code, nonce, channelId, channelSecret, callbackUrl, http = axios }) {
  const tok = await http.post(
    TOKEN_URL,
    form({ grant_type: "authorization_code", code, redirect_uri: callbackUrl, client_id: channelId, client_secret: channelSecret }),
    { headers: FORM_HEADERS, timeout: 10000 }
  );
  const idToken = tok.data?.id_token;
  if (!idToken) throw new Error("LINE 沒有回傳 id_token（channel 要勾 openid scope）");
  const ver = await http.post(VERIFY_URL, form({ id_token: idToken, client_id: channelId, nonce }), {
    headers: FORM_HEADERS,
    timeout: 10000,
  });
  const c = ver.data || {};
  // LINE verify API 已檢查簽章、aud、exp、nonce；這裡再自己確認一次
  if (c.aud !== channelId) throw new Error("ID token 的 aud 不符");
  if (c.nonce !== nonce) throw new Error("ID token 的 nonce 不符");
  if (c.iss !== "https://access.line.me") throw new Error("ID token 的 iss 不符");
  if (!c.sub) throw new Error("ID token 沒有 sub");
  return { userId: c.sub, name: c.name || "" };
}

module.exports = { authorizeUrl, exchangeAndVerify, AUTHORIZE_URL, TOKEN_URL, VERIFY_URL };
