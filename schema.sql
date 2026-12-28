-- ============================================================
-- 《老闆來了！摸魚偽裝大作戰》Cloudflare D1 資料表定義
-- 執行初始化（本機）：npx wrangler d1 execute boss-game-db --local --file=./schema.sql
-- 執行初始化（遠端）：npx wrangler d1 execute boss-game-db --remote --file=./schema.sql
-- ============================================================

-- 1. 每局遊戲安排表（確保同一局所有玩家使用同一份老闆巡邏時間表）
CREATE TABLE IF NOT EXISTS rounds (
  round_id       INTEGER PRIMARY KEY,
  start_time     INTEGER NOT NULL,
  end_time       INTEGER NOT NULL,
  modifier_id    TEXT    NOT NULL,
  modifier_name  TEXT    NOT NULL,
  schedule_json  TEXT    NOT NULL,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 2. 玩家單局成績表（儲存每局玩家暱稱、分數與遊玩數據）
CREATE TABLE IF NOT EXISTS scores (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id        INTEGER NOT NULL,
  player_id       TEXT    NOT NULL,
  nickname        TEXT    NOT NULL,
  score           INTEGER NOT NULL,
  max_combo       INTEGER NOT NULL DEFAULT 0,
  perfect_dodges  INTEGER NOT NULL DEFAULT 0,
  caught          INTEGER NOT NULL DEFAULT 0,
  submitted_at    INTEGER NOT NULL,
  UNIQUE(round_id, player_id)
);

-- 排行榜查詢加速索引（依局數篩選、分數由高到低、未抓包優先、提交時間早優先）
CREATE INDEX IF NOT EXISTS idx_scores_round_rank
  ON scores (round_id, score DESC, caught ASC, submitted_at ASC);
