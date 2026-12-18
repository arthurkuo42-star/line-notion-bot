// 一次性工具：取得 Google 行事曆「唯讀」refresh token（給泓品小幫手用）
// 用法：node scripts/get-google-refresh-token.js
// 會在本機開一個暫時的網頁接收授權結果，拿到 token 後自動關閉。
const http = require("node:http");
const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");

const PORT = 53682;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

async function main() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  console.log("=== Google 行事曆唯讀授權工具 ===\n");
  console.log("前置：Google Cloud Console 建好 OAuth 用戶端（類型選「電腦版應用程式」），");
  console.log("並把 OAuth 同意畫面發布為「正式版」，否則 token 7 天就會失效。\n");

  const clientId = (await rl.question("1️⃣ 貼上 用戶端 ID（Client ID）：")).trim();
  const clientSecret = (await rl.question("2️⃣ 貼上 用戶端密鑰（Client secret）：")).trim();
  rl.close();

  const authUrl =
    "https://accounts.google.com/o/oauth2/v2/auth?" +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: SCOPE,
      access_type: "offline",
      prompt: "consent",
    });

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const c = url.searchParams.get("code");
      const err = url.searchParams.get("error");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(c ? "<h2>✅ 授權成功，可以關掉這個分頁，回到終端機。</h2>" : `<h2>❌ 授權失敗：${err}</h2>`);
      server.close();
      c ? resolve(c) : reject(new Error(err || "沒有收到授權碼"));
    });
    server.listen(PORT, () => {
      console.log(`\n3️⃣ 用瀏覽器開這個網址，登入「看得到三本事務所行事曆」的 Google 帳號，按允許：\n\n${authUrl}\n`);
      console.log("（畫面若出現「Google 尚未驗證這個應用程式」，按「進階」→「前往」即可，這是您自己建的程式）\n");
    });
  });

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT_URI,
      grant_type: "authorization_code",
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.refresh_token) {
    console.error("\n❌ 失敗：", JSON.stringify(data, null, 2));
    process.exit(1);
  }

  // 順便列出看得到的行事曆，方便填 ASSISTANT_CALENDARS
  const list = await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList", {
    headers: { Authorization: `Bearer ${data.access_token}` },
  }).then((r) => r.json());

  console.log("\n✅ 成功！請把下面三個值填進 Railway 的環境變數（不要存進程式碼或傳給任何人）：\n");
  console.log(`GOOGLE_CLIENT_ID=${clientId}`);
  console.log(`GOOGLE_CLIENT_SECRET=${clientSecret}`);
  console.log(`GOOGLE_REFRESH_TOKEN=${data.refresh_token}`);
  console.log("\n這個帳號看得到的行事曆（ASSISTANT_CALENDARS 的 id 填右邊那串）：");
  for (const c of list.items || []) console.log(`  ${c.summary}　→　${c.id}`);
}

main().catch((err) => {
  console.error("❌ 執行錯誤：", err.message);
  process.exit(1);
});
