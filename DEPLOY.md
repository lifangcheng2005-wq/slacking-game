# ☁️ Cloudflare Worker + D1 雲端部署步驟

本專案已完整打包為 **單一 Cloudflare Worker（同時託管前端靜態網頁 `public/` + 後端 API `src/index.js` + D1 資料庫 `DB`）**，部署完成後會取得一個公開網址（例如 `https://boss-is-coming-sync.你的帳號.workers.dev`），所有同學與手機都能直接連上遊玩與同步！

---

## 🚀 只要 5 個步驟完成雲端部署（Windows PowerShell）

打開 PowerShell 進入專案資料夾：
```powershell
cd C:\Users\student\Desktop\slacking-game
```

> ⚠️ Windows 教室電腦常會擋 `npm` / `npx`，以下指令已全部改用 **`npm.cmd`**，直接複製貼上即可！

### 步驟 1：登入 Cloudflare 帳號
```powershell
npm.cmd run login
```
瀏覽器會自動跳出 Cloudflare 授權畫面，點 **Allow** 完成登入。

### 步驟 2：在 Cloudflare 建立雲端 D1 資料庫
```powershell
npm.cmd run db:create
```
終端機會印出類似下方內容，複製 **`database_id`** 的那串英數編號：
```toml
[[d1_databases]]
binding = "DB"
database_name = "boss-game-db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

### 步驟 3：把 `database_id` 貼進 `wrangler.toml`
打開專案裡的 `wrangler.toml`，將最後一行的 `YOUR_D1_DATABASE_ID` 換成剛剛複製的編號並存檔：
```toml
[[d1_databases]]
binding = "DB"
database_name = "boss-game-db"
database_id = "這裡貼上剛剛的編號"
```

### 步驟 4：在雲端 D1 建立資料表（`rounds` 與 `scores`）
```powershell
npm.cmd run db:init:remote
```
（程式本身也有自動建表保護，跑這步可確保部署前資料表與索引已就緒。）

### 步驟 5：正式部署到 Cloudflare Worker！
```powershell
npm.cmd run deploy
```
部署成功後，終端機會顯示你的正式公開網址，例如：
- 遊戲首頁：`https://boss-is-coming-sync.<你的子網域>.workers.dev/`
- 直接開雲端同步模式：`https://boss-is-coming-sync.<你的子網域>.workers.dev/?mode=cloud-sync`
- 線上資料流程圖：`https://boss-is-coming-sync.<你的子網域>.workers.dev/data-flow.html`

---

## 🔍 課堂展示時如何驗證雲端 D1 寫入

1. 在網頁右上角確認亮起綠燈 **`☁️ Worker + D1`**。
2. 點擊網頁右上角 **`🗄️ D1 紀錄`**，即可直接秀出雲端 D1 的 `scores` 與 `rounds` 資料表。
3. 或在 PowerShell 執行以下指令，直接從終端機印出雲端 D1 真實紀錄：
   ```powershell
   npm.cmd run db:inspect:remote
   ```
