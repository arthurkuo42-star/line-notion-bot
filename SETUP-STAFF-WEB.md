# 泓品助理管理頁面（/staff）設定手冊

給助理與主持律師用的網頁：看待核對清單、看完整案件資訊、把核對結果寫回 Notion。
跑在現有的 Railway 服務裡，路徑 `https://<Railway網域>/staff`。**環境變數沒設齊之前不會啟動**，不影響記帳 bot、泓品收發、小幫手。

---

## 功能

| 頁面 | 內容 |
| :--- | :--- |
| 📨 函文 | 小幫手建的收文記錄，助理核對＝待核對 |
| 📌 行動 | 自動化建的行動頁（要出狀／補正／陳報／繳費），依截止日排序 |
| ⚖️ 開庭記錄 | 自動化建的開庭記錄頁 |
| 📅 開庭日期 | 主案件「下次開庭」跟「已核對開庭日」不同的案件 |
| 🙋 請律師看 | 助理標「有疑問請律師」的項目 |
| 案件詳情 | 主案件欄位＋底下所有行動、開庭記錄、收文記錄；委任費只有律師看得到 |

每筆可以按「正確／已修正／請律師看」，加一句備註。開庭日期按「日期正確」。

**網頁只會寫三個欄位**：案件行動總表的「助理核對」「核對備註」、主案件的「已核對開庭日」。截止日、案號等內容要改，還是回 Notion 改。

每次按下按鈕，「核對備註」最後會自動加一行 `[2026-12-20 10:12 助理A] 已修正：原值→新值`，誰在什麼時候核對了什麼都留紀錄。Railway log 也會記一行 `🗂️ 助理管理頁面｜…`。

---

## 一、建立 LINE Login channel（約 10 分鐘）

1. 到 [LINE Developers](https://developers.line.biz/) → 進入**「泓品小幫手」所在的同一個 provider** → Create a new channel → **LINE Login**。
   > ⚠️ 一定要同一個 provider。LINE 的使用者 ID 是依 provider 分開的，provider 不同，登入拿到的 ID 就跟 `ASSISTANT_CALENDARS`／`ASSISTANT_STAFF` 對不起來，所有人都會被擋在外面。
2. App types 勾 **Web app**。
3. Basic settings：記下 **Channel ID** 和 **Channel secret**。
4. LINE Login 分頁 → Callback URL 填 `https://<Railway網域>/staff/callback`。
5. 頻道狀態從 Developing 改成 **Published**（Developing 狀態只有加為測試者的人能登入）。
6. OpenID Connect 的 Email 權限**不用申請**，只用到 `openid profile`。

## 二、Railway 環境變數

| 變數 | 值 |
| :--- | :--- |
| `STAFF_WEB_ENABLED` | `1`（要關掉就改成 `0` 或刪掉） |
| `STAFF_WEB_BASE_URL` | `https://<Railway網域>`，結尾不要加 `/` |
| `LINE_LOGIN_CHANNEL_ID` | 第一節的 Channel ID |
| `LINE_LOGIN_CHANNEL_SECRET` | 第一節的 Channel secret |
| `STAFF_SESSION_SECRET` | 至少 32 字元的隨機字串（產生方式見下方）。換掉這個值＝所有人立刻登出 |
| `STAFF_WEB_USERS` | （選填）另外指定名單，見第三節 |

`NOTION_TOKEN`、`NOTION_ACTION_DB_ID`、`NOTION_CASE_DB_ID` 小幫手已經設過，不用再設。

產生 `STAFF_SESSION_SECRET`（在電腦終端機執行，結果直接貼進 Railway，不要貼到聊天或寫進程式）：

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

存檔後 Railway 會重新部署。log 出現 `🗂️ 助理管理頁面已啟用：…（白名單 N 人）` 就成功了；出現 `ℹ️ 助理管理頁面未啟用（缺 …）` 就照訊息補。

## 三、誰可以登入

- 預設：`ASSISTANT_CALENDARS` 裡有填 `lineUserId` 的律師（角色：律師）＋ `ASSISTANT_STAFF` 的助理（角色：助理）。跟小幫手同一份名單，不用另外維護。
- 想另外指定（例如有助理不用小幫手、但要用網頁），設 `STAFF_WEB_USERS`，**設了就只看這份**：

```json
[{"name":"郭律師","lineUserId":"U…","role":"lawyer"},{"name":"助理A","lineUserId":"U…","role":"staff"}]
```

- 白名單外的人登入會看到「沒有權限」，Railway log 會印出他的 LINE ID，要加人可以從那裡複製。
- **離職或調職的人，從名單移除並重新部署，他的登入立即失效**（每次開頁都會重新比對名單）。建議寫進交接 SOP。

## 四、安全設計（給郭律師參考）

| 項目 | 做法 |
| :--- | :--- |
| 登入 | LINE Login（OpenID Connect），檢查 state、nonce，由 LINE 官方 verify API 驗 ID token |
| Session | 簽章 cookie（HttpOnly、Secure、SameSite=Lax、只限 /staff），登入 8 小時後一定要重登，閒置 2 小時登出 |
| 寫入 | 每個按鈕都有 CSRF token；寫入前確認頁面確實屬於案件行動總表／主案件資料庫；開庭日期若在助理看完後被改過，拒絕寫入並請他重新整理 |
| 防外流 | 不讓搜尋引擎收錄、不讓瀏覽器快取、不能被嵌進別的網站、不帶 Referer；Notion token 只在伺服器，瀏覽器拿不到 |
| 速率限制 | 登入每 10 分鐘 30 次、寫入每分鐘 60 次（依 IP） |

法律面提醒：頁面內容是當事人個資與案件資料，受個資法與律師法第 36 條保密義務拘束。網址不要貼到群組或外部，頁尾也提醒同仁不要截圖外傳。

## 五、本機預覽（不連 Notion、不連 LINE）

```
node scripts/preview-staff-web.js          # 律師視角
node scripts/preview-staff-web.js staff    # 助理視角
```

打開印出的 `http://localhost:3999/preview-login`。資料是虛構的，按鈕不會真的寫入。
