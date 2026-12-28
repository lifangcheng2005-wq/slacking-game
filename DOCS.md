# 📘 期末專題技術文件與展示指南

**專題名稱**：《課堂摸魚生存戰》（CLASSROOM STEALTH）雲端同步版  
**架構技術**：HTML / CSS / Vanilla JS（SVG 動畫 + Web Audio API）+ Cloudflare Worker + Cloudflare D1

---

## 1. 系統資料流程圖（前端 ↔ Worker ↔ D1）

> 展示時也可直接用瀏覽器打開 [`docs/data-flow.html`](./docs/data-flow.html) 顯示大圖版流程圖。

```mermaid
flowchart LR
    subgraph Clients["瀏覽器前端（多台裝置 / 多分頁）"]
        C1["Client A<br/>(遊戲畫面 + 校時倒數)"]
        C2["Client B<br/>(中途進站 / 同步遊玩)"]
    end

    subgraph Worker["Cloudflare Worker (src/index.js)"]
        CLK["固定時間基準演算法<br/>90s = 15s 等待 + 60s 遊戲 + 15s 結算"]
        API_STATE["GET /api/state<br/>回傳局數、階段、serverTime、本局時間表"]
        API_SCORE["POST /api/score<br/>驗證暱稱、局數、分數後寫入"]
        API_LB["GET /api/leaderboard<br/>依 roundId 查詢前十名"]
        API_REC["GET /api/records<br/>檢視 D1 原始資料表"]
    end

    subgraph D1["Cloudflare D1 (SQLite)"]
        T_ROUNDS[("rounds 表<br/>保存每局主題與老闆巡邏表")]
        T_SCORES[("scores 表<br/>保存每局玩家成績紀錄")]
    end

    C1 & C2 -->|"1. 進站 / 每4秒 / 跨階段 / 切回分頁<br/>GET /api/state"| API_STATE
    API_STATE <--> CLK
    API_STATE <-->|"讀取或寫入本局安排"| T_ROUNDS
    API_STATE -->|"回傳 roundId, phase, phaseEndTime, schedule"| C1 & C2

    C1 & C2 -->|"2. 時間到或中途抓包<br/>POST /api/score"| API_SCORE
    API_SCORE -->|"INSERT / UPSERT 寫入成績"| T_SCORES

    C1 & C2 -->|"3. 結算階段查詢<br/>GET /api/leaderboard?roundId=N"| API_LB
    T_SCORES -->|"SELECT TOP 10 ORDER BY score DESC"| API_LB
    API_LB -->|"回傳本局前十名排行榜"| C1 & C2

    C1 -.->|"4. 展示檢視<br/>GET /api/records"| API_REC
    T_SCORES & T_ROUNDS -.-> API_REC
```

---

## 2. Cloudflare Worker API 規格（`src/index.js`）

| 方法與路徑 | 用途 | 輸入參數 | 回傳內容 |
|---|---|---|---|
| `GET /api/state` | 取得目前共同局數、階段與本局安排 | 無 | `roundId`, `phase` (`WAITING` / `PLAYING` / `RESULT`), `serverTime`, `phaseStartTime`, `phaseEndTime`, `remainingMs`, `modifier`, `schedule` (`events`, `bonuses`) |
| `POST /api/score` | 遊戲結束或中途抓包後上傳成績寫入 D1 | JSON: `{ roundId, playerId, nickname, score, maxCombo, perfectDodges, caught }` | `{ ok: true, saved: {...}, rank }` |
| `GET /api/leaderboard` | 查詢指定局數前十名排行榜 | Query: `roundId`（預設本局）, `limit`（預設 10） | `{ ok: true, roundId, totalPlayers, entries: [...] }` |
| `GET /api/records` | 展示用：讀取 D1 最新寫入的原始資料 | Query: `limit`（預設 25） | `{ ok: true, scores: [...], rounds: [...] }` |

### 時間同步原理（免背景計時器）
Worker 以固定起始時間 `EPOCH_MS = 2025-01-01T00:00:00Z` 與週期 `CYCLE_MS = 90,000 ms` 即時計算：
- `roundIndex = Math.floor((now - EPOCH_MS) / 90000)`
- `offset = (now - EPOCH_MS) % 90000`
  - `0 ~ 14,999 ms` → `WAITING`（15 秒）
  - `15,000 ~ 74,999 ms` → `PLAYING`（60 秒）
  - `75,000 ~ 89,999 ms` → `RESULT`（15 秒）
- 前端收到 `serverTime` 後以 RTT 折半計算 `clockOffset = serverTime - (t0 + rtt / 2)`，本機以 `requestAnimationFrame` 平滑倒數，並每 4 秒、跨階段交界及 `visibilitychange` 恢復分頁時向 Worker 重新校時。

---

## 3. Cloudflare D1 資料表與欄位說明（`schema.sql`）

### 資料表 1：`rounds`（每局遊戲安排表）
確保同一局所有玩家看到相同的老闆巡邏時間表、主題事件與彩蛋時間點。

| 欄位名稱 | 型別 | 限制 | 說明 |
|---|---|---|---|
| `round_id` | `INTEGER` | `PRIMARY KEY` | 局數編號（由固定時間基準算出） |
| `start_time` | `INTEGER` | `NOT NULL` | 本局開始時間（Unix 毫秒） |
| `end_time` | `INTEGER` | `NOT NULL` | 本局結束時間（Unix 毫秒） |
| `modifier_id` | `TEXT` | `NOT NULL` | 本局主題事件代碼（如 `boba_party`） |
| `modifier_name` | `TEXT` | `NOT NULL` | 本局主題中文名稱（如 `🧋 下午茶團購時間`） |
| `schedule_json` | `TEXT` | `NOT NULL` | 完整 JSON（老闆警告/轉身/假動作/回馬槍與彩蛋排程） |
| `created_at` | `TEXT` | `DEFAULT datetime('now')` | 寫入 D1 的 UTC 時間 |

### 資料表 2：`scores`（玩家單局成績表）
紀錄每局每位玩家的成績，供結算階段查詢 Top 10 排行榜。

| 欄位名稱 | 型別 | 限制 | 說明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 紀錄流水號 |
| `round_id` | `INTEGER` | `NOT NULL` | 所屬局數 |
| `player_id` | `TEXT` | `NOT NULL` | 客戶端分頁識別碼（與 `round_id` 組成 `UNIQUE` 防重複洗榜） |
| `nickname` | `TEXT` | `NOT NULL` | 玩家顯示暱稱（最多 16 字元） |
| `score` | `INTEGER` | `NOT NULL` | 本局最終得分 |
| `max_combo` | `INTEGER` | `NOT NULL DEFAULT 0` | 最高連擊倍率 × 10（例如 `35` 代表 `x3.5`） |
| `perfect_dodges` | `INTEGER` | `NOT NULL DEFAULT 0` | 完美閃避次數 |
| `caught` | `INTEGER` | `NOT NULL DEFAULT 0` | 是否被老闆抓包（`0`＝安全下莊、`1`＝中途被抓包） |
| `submitted_at` | `INTEGER` | `NOT NULL` | 成績寫入時間（Unix 毫秒） |

- **索引**：`idx_scores_round_rank (round_id, score DESC, caught ASC, submitted_at ASC)` 加速單局排行榜查詢。

---

## 4. 課堂 2 分鐘展示腳本與驗收核對清單

### 展示前準備（10 秒）
- 準備兩個並排瀏覽器視窗（或兩台裝置），並開啟 [`docs/data-flow.html`](./docs/data-flow.html) 作為架構講解頁。

### 現場 2 分鐘流程
1. **0:00 – 0:25｜架構與資料流說明**
   - 切到 `data-flow.html` 說明：「前端進站向 Worker 呼叫 `GET /api/state` 取得共同局數、伺服器時間與本局老闆巡邏表；遊戲結束或被抓包時用 `POST /api/score` 寫入 Cloudflare D1；結算 15 秒時用 `GET /api/leaderboard` 查出本局前十名。」
2. **0:25 – 0:45｜驗收 1：等待剩 6 秒開啟第二個分頁**
   - 分頁 A 已在 `WAITING` 畫面；等倒數剩約 **6 秒** 時開啟分頁 B。
   - 指出分頁 B 直接從約 6 秒接續倒數，且兩個分頁顯示相同的「本局同步變化」，歸零瞬間**同時開局**！
3. **0:45 – 1:15｜驗收 2 & 3：中途進站候場 + 中途失敗等待**
   - 在 `PLAYING` 進行中開啟第三個分頁 C → 確認分頁 C 停在等待畫面，顯示「第 #N 局進行中」與同步剩餘時間（並可看到同步老闆雷達）。
   - 回到分頁 A 正常操作（展示長按摸魚、完美閃避、搶同步彩蛋）；讓分頁 B 故意在老闆紅燈盯人時按住被抓包 → 確認分頁 B 立刻停止計分、顯示「當場抓包」失敗畫面並繼續顯示本局剩餘秒數，直到結算才切換。
4. **1:15 – 1:45｜驗收 4：結算期間開啟新分頁 + 同步進下一局**
   - 60 秒結束進入 `RESULT`（15 秒），分頁 A、B、C 全員同步顯示同一局 Top 10 排行榜。
   - 在結算剩約 8 秒時再開啟分頁 D → 確認分頁 D 立即顯示同一局排行榜與剩餘秒數，倒數歸零後全部視窗一起進入下一局 `WAITING`。
5. **1:45 – 2:00｜驗收 5：展示 D1 實際儲存資料**
   - 點擊遊戲右上角 **`🗄️ D1 紀錄`** 按鈕（或在終端機執行 `npm run db:inspect:remote`），現場秀出剛剛寫入 `scores` 與 `rounds` 資料表的真實紀錄與排行榜結果完全一致！
