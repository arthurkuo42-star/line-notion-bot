# 泓品小幫手：開庭回報 設定手冊

開庭結束 1 小時後，小幫手私訊負責律師，請律師用語音或文字回報四件事：

1. 對造攻擊的點
2. 法官的想法
3. 我方的回覆
4. 接下來要做的事

AI 把回報整理成草稿，律師按「寫入 Notion」後，才會寫進「案件行動總表」的開庭記錄。

和記帳 bot、泓品收發共用同一個 Railway 部署，但用**獨立的官方帳號**，路徑是 `/assistant/webhook`。
環境變數還沒設定之前，小幫手不會啟動。

---

## 運作規則

| 項目 | 規則 |
| :--- | :--- |
| 讀哪些行事曆 | `ASSISTANT_CALENDARS` 裡的行事曆，只讀不寫 |
| 多久讀一次 | 週一到週五 08:30～18:30，每小時的 30 分讀一次（下班和週末不讀） |
| 什麼算庭期 | 標題**同時**有法院案號（例：`115訴4768`）和庭別（例：言詞辯論、準備程序、調解）。全天事件不算 |
| 跳過 | 標題有「取消」「改期」「延期」，或事件已刪除 |
| 什麼時候問 | 開庭結束 1 小時後的下一次讀取時問。18:30 以後才到時間的，下一個上班日 08:30 問（週五傍晚的庭，週一早上問） |
| 對應案件 | 先用法院案號比對 Notion 案件，比不到再用姓名比對（只找沒結案的案件）。找到好幾件，就請律師選 |
| 寫入前確認 | 律師按「寫入 Notion」之前，任何內容都不會寫進案件行動總表 |
| 下次開庭 | 律師回報中提到下次庭期，確認寫入時會一起更新案件頁的「下次開庭」 |
| 防重複 | 每場庭都記在 Notion「小幫手詢問紀錄」，Railway 重啟也不會重問 |
| 誰能用 | 只有 `ASSISTANT_CALENDARS` 裡登記 `lineUserId` 的律師可以用。其他人傳訊息一律不回應 |

### 律師可用的指令

- `狀態`：列出最近 7 天的庭期和回報狀態
- `檢查`：馬上讀一次行事曆，不用等下一個整點半
- `晨報`：馬上產生一份今天的晨報

---

## 每日晨報（階段 2）

週一到週五 07:30 私訊，內容分四段：

| 段落 | 內容 |
| :--- | :--- |
| ⚖️ 今明庭期 | 所有列在 `ASSISTANT_CALENDARS` 的行事曆（含沒填 lineUserId 的），今天和明天的庭，附對應案件與上次開庭記錄連結 |
| 📌 待辦 | 案件行動總表中，截止日已過、今天到期、3 天內到期，且「律師進度」不是律師已結案／可出狀的項目。每組最多列 10 筆 |
| 📝 開庭回報未完成 | 小幫手問過、還沒寫入或略過的庭 |
| 🔍 資料不一致 | 未來 14 天內：行事曆有庭但 Notion「下次開庭」空白或時間不同；Notion 有「下次開庭」但行事曆找不到；標題像開庭卻沒有案號；案號在 Notion 找不到 |

晨報只提醒，不會自動改 Notion。

**預設不會自動發。** 要開啟時，在 `ASSISTANT_CALENDARS` 該律師的設定裡加上 `"briefing":true`，例如：

```json
{"name":"泓品-泓志","id":"...","lawyer":"郭律師","lineUserId":"U...","briefing":true}
```

部署 log 出現 `☀️ 下次晨報：…` 就代表已排程。沒開啟之前，律師也可以隨時傳「晨報」手動看。

可調整的時間（選填）：`ASSISTANT_BRIEFING_TIME`（預設 `07:30`）、`ASSISTANT_BRIEFING_DAYS`（預設 `1-5`）。

---

## 一、建立 LINE 官方帳號「泓品小幫手」（約 10 分鐘）

1. 到 [LINE Official Account Manager](https://manager.line.biz/) 建立新帳號，名稱填 `泓品小幫手`。選免費方案即可。
2. 進入「設定 → Messaging API」，按「啟用 Messaging API」。
3. 到 [LINE Developers](https://developers.line.biz/) 打開這個 channel：
   - Basic settings：記下 **Channel secret**
   - Messaging API：發行 **Channel access token（long-lived）** 並記下
   - Webhook URL 填 `https://<Railway網域>/assistant/webhook`，再打開 **Use webhook**
4. 回到 Official Account Manager 的「設定 → 回應設定」：
   - 回應模式選「聊天機器人」
   - 關掉「自動回應訊息」
5. 「帳號設定 → 功能切換」：**不允許**加入群組。小幫手只能私訊。

## 二、Google 行事曆唯讀授權（約 15 分鐘）

1. 到 [Google Cloud Console](https://console.cloud.google.com/) 建立專案，例如 `hongpin-assistant`。
2. 在「API 和服務 → 程式庫」啟用 **Google Calendar API**。
3. 設定「OAuth 同意畫面」：
   - 使用者類型選「外部」
   - 範圍只加 `.../auth/calendar.readonly`
   - **一定要按「發布應用程式」改成正式版**。留在「測試」狀態的話，token 7 天就會失效，小幫手會停擺
4. 到「憑證 → 建立憑證 → OAuth 用戶端 ID」，類型選「**電腦版應用程式**」，記下用戶端 ID 和密鑰。
5. 在電腦的 repo 資料夾執行下面這行，依提示操作：
   ```
   node scripts/get-google-refresh-token.js
   ```
   登入時要用**看得到三本事務所行事曆**的 Google 帳號。工具最後會印出三個環境變數，還有每本行事曆的 id。

## 三、在 Notion 分享資料庫給機器人

現有的 Notion integration（記帳 bot 用的那一個）需要能存取下面三個資料庫。
打開每個資料庫，按右上角「⋯ → 連線」，加入這個 integration：

- 小幫手詢問紀錄
- NEW-事務所案件追蹤
- 案件行動總表

## 四、取得律師的 LINE ID

1. 先在 Railway 填好第一節的兩個 channel 變數，**先不要填** `ASSISTANT_CALENDARS`。
2. 用手機加「泓品小幫手」好友，傳任意一句話。
3. 小幫手會回覆您的 LINE ID（U 開頭的一串字）。這段設定期間，任何人傳訊息都會收到自己的 ID，所以填好 `ASSISTANT_CALENDARS` 之前，不要把帳號給別人。

## 五、Railway 環境變數

| 變數 | 值 |
| :--- | :--- |
| `ASSISTANT_CHANNEL_SECRET` | 第一節的 Channel secret |
| `ASSISTANT_CHANNEL_ACCESS_TOKEN` | 第一節的 Channel access token |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REFRESH_TOKEN` | 第二節工具印出的值 |
| `NOTION_ASK_LOG_DB_ID` | 小幫手詢問紀錄的資料庫 ID |
| `NOTION_CASE_DB_ID` | NEW-事務所案件追蹤的資料庫 ID |
| `NOTION_ACTION_DB_ID` | 案件行動總表的資料庫 ID |
| `ASSISTANT_CALENDARS` | 見下方範例 |
| `ASSISTANT_SINCE` | （選填）只問這個時間點之後結束的庭，例如 `2026-12-20T00:00:00+08:00`。避免第一次上線時去問前一天的庭 |
| `ASSISTANT_POLL_HOURS` | （選填）讀行事曆的時段，預設 `8-18`（08:30～18:30） |
| `ASSISTANT_POLL_DAYS` | （選填）讀行事曆的星期，預設 `1-5`（週一到週五） |
| `OPENAI_API_KEY` | （選填）設了才能直接傳 LINE 語音。沒設的話，律師可以用手機鍵盤的語音輸入 |

`ASSISTANT_CALENDARS` 範例（寫成一行 JSON）。三本行事曆都可以先列上去，**只有填了 `lineUserId` 的才會被詢問**：

```json
[{"name":"泓品-泓志","id":"<行事曆id>","lawyer":"郭律師","lineUserId":"<您的LINE ID>","notionUserId":"<選填：Notion 使用者 ID，填了會自動填負責人>"},
 {"name":"泓品-婉瑜","id":"<行事曆id>","lawyer":"陳律師"},
 {"name":"濬煬","id":"<行事曆id>","lawyer":"吳律師"}]
```

`name` 只能填這三個值：`泓品-泓志`、`泓品-婉瑜`、`濬煬`。`lawyer` 只能填這三個值：`郭律師`、`陳律師`、`吳律師`。
要用別的名稱，得先在 Notion 詢問紀錄的選項裡加上去。

存檔後 Railway 會自動重新部署。部署 log 出現 `🤖 泓品小幫手已啟用` 就代表成功。
如果出現「排程未啟動：缺 …」，照 log 上寫的把缺的變數補上。

---

## 資料流向與保密

- 律師的回報內容會送到 Anthropic（Claude）整理。設了 `OPENAI_API_KEY` 的話，語音會送到 OpenAI 轉成文字。兩家的 API 依各自條款，預設不會拿來訓練模型。
- Google 只授權**唯讀**，小幫手不會改動行事曆。
- 小幫手不會進群組。案件名稱只會出現在律師本人的私訊裡。
- 律師的原話會完整保存在詢問紀錄裡，也會放在開庭記錄最下方的摺疊區塊，方便日後核對 AI 有沒有整理錯。
