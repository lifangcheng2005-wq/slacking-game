# 🕵️ 課堂摸魚生存戰（CLASSROOM STEALTH 雲端同步版）

期末專題：以 **Cloudflare Worker + Cloudflare D1** 實作全域共同局數、統一時間軸、每局變化與即時 Top 10 排行榜的雲端同步瀏覽器遊戲。

---

## 📁 專案結構

```text
boss-is-coming-sync/
├── wrangler.toml        # Cloudflare Worker + D1 + 靜態資源設定
├── package.json         # Wrangler 啟動、部署與 D1 查詢腳本
├── schema.sql           # D1 資料表定義（rounds 與 scores）
├── src/
│   └── index.js         # Cloudflare Worker 後端（時間軸計算、本局排程、D1 讀寫 API）
├── public/
│   ├── index.html       # 遊戲前端畫面（等待 / 進行 / 結算 / D1 檢視器）
│   ├── style.css        # 遊戲介面、SVG 辦公室動畫與 RWD 樣式
│   └── game.js          # 校時同步引擎、老闆巡邏播放、手感操作與 Web Audio 音效
├── docs/
│   └── data-flow.html   # 可直接開啟展示的彩色資料流程圖（前端 ↔ Worker ↔ D1）
├── DOCS.md              # 完整規格說明、D1 欄位表、資料流程圖與 2 分鐘展示腳本
└── README.md            # 本快速啟動指南
```

---

## 🚀 快速開始

### 方式 A：直接本機開兩個分頁試玩（免安裝任何工具）
1. 直接用瀏覽器開啟 `public/index.html`（同時開兩個分頁）。
2. 會自動啟用 **💻 本機同步模擬模式**（與 Worker 使用同一套 90 秒固定基準時間演算法，並以 `BroadcastChannel` + `localStorage` 模擬多分頁同步與資料庫）。
3. 可直接驗證 5 項課堂展示情境（剩 6 秒進站、遊戲中途進站、中途抓包、結算進站、檢視紀錄）。

### 方式 B：使用 Cloudflare Worker + D1（本機開發 / 正式部署）
> 需先安裝 [Node.js](https://nodejs.org/)（建議 LTS 版）。

```bash
# 1. 安裝 Wrangler
npm install

# 2. 本機初始化 D1 資料表並啟動本機 Worker（含本機 D1 SQLite）
npm run db:init:local
npm run dev
# 開啟 http://localhost:8787 即可用真實 Worker + 本機 D1 測試！
```

#### 部署到 Cloudflare 雲端
```bash
# 1. 登入 Cloudflare
npx wrangler login

# 2. 建立雲端 D1 資料庫（記下輸出的 database_id）
npx wrangler d1 create boss-game-db

# 3. 將 database_id 貼入 wrangler.toml 中的 database_id 欄位

# 4. 在遠端 D1 建立資料表
npm run db:init:remote

# 5. 部署 Worker 與靜態前端到雲端
npm run deploy

# 6. 課堂展示時查詢雲端 D1 實際資料
npm run db:inspect:remote
```

---

## 🎮 玩法特色

- **90 秒全域同步循環**：`WAITING (15s)` → `PLAYING (60s)` → `RESULT (15s)`，所有裝置依伺服器時間基準同步進行。
- **極致操作手感**：支援 **長按空白鍵 / 滑鼠左鍵 / 手機長按畫面** 摸魚刷分，放開瞬間切換假 Excel 報表偽裝工作。
- **完美閃避（Perfect Dodge）**：在老闆 `WARNING` 最後 0.58 秒內壓線收起手機，觸發「⚡ 完美閃避」額外加分並保住連擊！
- **每局同步變化**：每局由局數決定專屬 **辦公室主題事件**（如 Wi-Fi 滿格、免費咖啡日、老闆換新眼鏡、下午茶團購、週五提早 FEVER）、**老闆巡邏 / 假動作 / 回馬槍時間表** 與 **限時摸魚彩蛋**，同局所有玩家完全一致。
- **內建 D1 即時檢視器**：點擊右上角 `🗄️ D1 紀錄` 即可直接檢視 `scores` 與 `rounds` 資料表，搭配 CLI 查詢更清楚。

更多架構細節、資料流程圖與 2 分鐘展示講稿，請見 [DOCS.md](./DOCS.md)。
