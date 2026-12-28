/**
 * 《老闆來了！摸魚偽裝大作戰》Classroom Arcade — Cloudflare Worker + D1 後端
 *
 * 功能：
 * 1. 以固定時間基準計算全域同步局數與階段（WAITING 15s -> PLAYING 60s -> RESULT 15s，共 90s）
 * 2. 依局數產生一致的老師轉身時間表、每局課堂事件與限時彩蛋，並保存於 D1 `rounds` 表
 * 3. 接收玩家成績 POST /api/score 並寫入 D1 `scores` 表
 * 4. 提供 GET /api/leaderboard 查詢當局前十名排行榜
 * 5. 提供 GET /api/records 檢視 D1 實際保存的原始紀錄（方便課堂展示）
 */

const EPOCH_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const WAITING_MS = 15_000;
const PLAYING_MS = 60_000;
const RESULT_MS = 15_000;
const CYCLE_MS = WAITING_MS + PLAYING_MS + RESULT_MS; // 90_000 ms

const ROUND_MODIFIERS = [
  {
    id: 'wifi_boost',
    name: '📶 教室 Wi-Fi 滿格',
    desc: '訊號超順！每次點擊摸魚得分 +20%',
    scoreMult: 1.2,
    warnScale: 1.0,
    dodgeBonus: 30,
    bonusMult: 1.0,
    feverStartMs: 45_000,
    extraBonuses: 0,
  },
  {
    id: 'chalk_focus',
    name: '🖍️ 老師狂寫滿黑板',
    desc: '老師專心寫算式！連點摸魚更容易觸發高倍率 Combo',
    scoreMult: 1.1,
    warnScale: 1.05,
    dodgeBonus: 30,
    bonusMult: 1.0,
    feverStartMs: 45_000,
    extraBonuses: 0,
  },
  {
    id: 'teacher_glasses',
    name: '👓 老師換新眼鏡',
    desc: '轉身警告縮短 12%，但壓線收手機「完美閃避」直接 +60 分！',
    scoreMult: 1.05,
    warnScale: 0.88,
    dodgeBonus: 60,
    bonusMult: 1.0,
    feverStartMs: 45_000,
    extraBonuses: 0,
  },
  {
    id: 'snack_time',
    name: '🧋 福利社團購偷渡',
    desc: '課堂限時彩蛋更頻繁出現，搶到分數 +30%！',
    scoreMult: 1.0,
    warnScale: 1.0,
    dodgeBonus: 30,
    bonusMult: 1.3,
    feverStartMs: 45_000,
    extraBonuses: 2,
  },
  {
    id: 'last_class',
    name: '🔔 最後一節課心飛揚',
    desc: '最後 20 秒提早進入下課衝刺 FEVER（摸魚 1.5 倍分）！',
    scoreMult: 1.05,
    warnScale: 0.96,
    dodgeBonus: 40,
    bonusMult: 1.1,
    feverStartMs: 40_000,
    extraBonuses: 1,
  },
];

const TEACHER_QUOTES = [
  '「後面那排不要偷滑手機！」',
  '「這題期末必考，抬頭看黑板！」',
  '「我剛剛好像聽到手機震動？」',
  '「大家筆記都有抄好吧…」',
  '「手藏在抽屜裡幹嘛？」',
  '「點個名確認大家都在！」',
  '「快下課了，不要分心！」',
  '「嗯？誰在偷笑？」',
];

const BONUS_TEMPLATES = [
  { icon: '🧋', label: '偷喝一口珍奶', points: 50 },
  { icon: '🎮', label: '每日簽到領寶石', points: 60 },
  { icon: '🐱', label: '偷看貓咪梗圖', points: 45 },
  { icon: '💬', label: '傳紙條聊八卦', points: 50 },
  { icon: '🍜', label: '搶先訂午餐便當', points: 55 },
  { icon: '🎟️', label: '秒領免運神券', points: 65 },
];

function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randRange(rng, min, max) {
  return min + rng() * (max - min);
}

function randInt(rng, min, max) {
  return Math.floor(randRange(rng, min, max + 1));
}

function computeClockState(nowMs) {
  const elapsed = nowMs - EPOCH_MS;
  const roundIndex = Math.floor(elapsed / CYCLE_MS);
  const roundId = roundIndex + 1;
  const roundStartTime = EPOCH_MS + roundIndex * CYCLE_MS;
  const roundEndTime = roundStartTime + CYCLE_MS;
  const offset = nowMs - roundStartTime;

  let phase;
  let phaseStartTime;
  let phaseEndTime;

  if (offset < WAITING_MS) {
    phase = 'WAITING';
    phaseStartTime = roundStartTime;
    phaseEndTime = roundStartTime + WAITING_MS;
  } else if (offset < WAITING_MS + PLAYING_MS) {
    phase = 'PLAYING';
    phaseStartTime = roundStartTime + WAITING_MS;
    phaseEndTime = roundStartTime + WAITING_MS + PLAYING_MS;
  } else {
    phase = 'RESULT';
    phaseStartTime = roundStartTime + WAITING_MS + PLAYING_MS;
    phaseEndTime = roundEndTime;
  }

  return {
    roundId,
    phase,
    serverTime: nowMs,
    roundStartTime,
    roundEndTime,
    playingStartTime: roundStartTime + WAITING_MS,
    playingEndTime: roundStartTime + WAITING_MS + PLAYING_MS,
    phaseStartTime,
    phaseEndTime,
    remainingMs: Math.max(0, phaseEndTime - nowMs),
    durations: {
      waitingMs: WAITING_MS,
      playingMs: PLAYING_MS,
      resultMs: RESULT_MS,
      cycleMs: CYCLE_MS,
    },
  };
}

function generateRoundPlan(roundId) {
  const rng = createRng((roundId * 2654435761) ^ 0x9e3779b9);
  const modifier = ROUND_MODIFIERS[Math.abs(roundId) % ROUND_MODIFIERS.length];

  const events = [];
  const safeWindows = [];
  let cursor = 2600;
  let eventId = 1;

  while (cursor < PLAYING_MS - 3600) {
    const progress = cursor / PLAYING_MS;
    const isFever = cursor >= modifier.feverStartMs;

    let safeGap, warnDur, watchDur, fakeoutChance, doubleChance, intensity;

    if (progress < 0.34) {
      safeGap = randInt(rng, 2800, 4400);
      warnDur = randInt(rng, 1150, 1450);
      watchDur = randInt(rng, 1900, 2600);
      fakeoutChance = 0.16;
      doubleChance = 0.0;
      intensity = 'normal';
    } else if (!isFever) {
      safeGap = randInt(rng, 2100, 3600);
      warnDur = randInt(rng, 900, 1150);
      watchDur = randInt(rng, 1800, 2550);
      fakeoutChance = 0.18;
      doubleChance = 0.22;
      intensity = 'fast';
    } else {
      safeGap = randInt(rng, 1550, 2650);
      warnDur = randInt(rng, 750, 960);
      watchDur = randInt(rng, 1450, 2100);
      fakeoutChance = 0.14;
      doubleChance = 0.26;
      intensity = 'fever';
    }

    warnDur = Math.max(640, Math.round(warnDur * modifier.warnScale));

    const safeStart = cursor;
    const warnAt = cursor + safeGap;
    if (warnAt > PLAYING_MS - 2600) break;

    safeWindows.push({ start: safeStart, end: warnAt });

    const roll = rng();
    const quote = TEACHER_QUOTES[Math.floor(rng() * TEACHER_QUOTES.length)];

    if (roll < fakeoutChance) {
      const fakeEnd = Math.min(PLAYING_MS - 800, warnAt + warnDur);
      events.push({
        id: eventId++,
        type: 'fakeout',
        warnAt,
        watchAt: null,
        endAt: fakeEnd,
        intensity,
        quote: '「嗯…繼續寫黑板。」',
      });
      cursor = fakeEnd + 350;
    } else {
      const watchAt = warnAt + warnDur;
      const endAt = Math.min(PLAYING_MS - 600, watchAt + watchDur);
      if (watchAt >= endAt - 400) break;

      events.push({
        id: eventId++,
        type: 'patrol',
        warnAt,
        watchAt,
        endAt,
        intensity,
        quote,
      });
      cursor = endAt;

      if (rng() < doubleChance && cursor + 3400 < PLAYING_MS - 600) {
        const quickGap = randInt(rng, 880, 1280);
        const quickWarn = Math.max(640, Math.round(randInt(rng, 750, 920) * modifier.warnScale));
        const quickWatch = randInt(rng, 1300, 1850);
        const w2 = cursor + quickGap;
        const watch2 = w2 + quickWarn;
        const end2 = Math.min(PLAYING_MS - 500, watch2 + quickWatch);

        events.push({
          id: eventId++,
          type: 'double',
          warnAt: w2,
          watchAt: watch2,
          endAt: end2,
          intensity: 'fever',
          quote: '「抓到了吧！老師殺個回馬槍！」',
        });
        cursor = end2;
      }
    }
  }

  const bonuses = [];
  const targetBonusCount = 4 + modifier.extraBonuses;
  const candidateWindows = safeWindows.filter((w) => w.end - w.start >= 2100);
  let bonusId = 1;

  for (let i = 0; i < candidateWindows.length && bonuses.length < targetBonusCount; i++) {
    const win = candidateWindows[i];
    if (i > 0 && rng() > 0.72 && candidateWindows.length - i > targetBonusCount - bonuses.length) {
      continue;
    }
    const tpl = BONUS_TEMPLATES[Math.floor(rng() * BONUS_TEMPLATES.length)];
    const at = Math.round(win.start + randRange(rng, 250, Math.max(300, win.end - win.start - 1800)));
    const duration = Math.min(3100, Math.max(1750, win.end - at + 200));
    bonuses.push({
      id: bonusId++,
      at,
      duration,
      icon: tpl.icon,
      label: tpl.label,
      points: Math.round(tpl.points * modifier.bonusMult),
      xPct: randInt(rng, 20, 80),
      yPct: randInt(rng, 26, 62),
    });
  }

  return {
    roundId,
    modifier,
    events,
    bonuses,
  };
}

let schemaReady = false;

async function ensureSchema(db) {
  if (!db || schemaReady) return;
  try {
    await db.batch([
      db.prepare(`
        CREATE TABLE IF NOT EXISTS rounds (
          round_id       INTEGER PRIMARY KEY,
          start_time     INTEGER NOT NULL,
          end_time       INTEGER NOT NULL,
          modifier_id    TEXT    NOT NULL,
          modifier_name  TEXT    NOT NULL,
          schedule_json  TEXT    NOT NULL,
          created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
        )
      `),
      db.prepare(`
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
        )
      `),
      db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_scores_round_rank
          ON scores (round_id, score DESC, caught ASC, submitted_at ASC)
      `),
    ]);
    schemaReady = true;
  } catch (err) {
    console.error('ensureSchema error:', err);
  }
}

async function getOrPersistRoundPlan(db, clock) {
  const { roundId, roundStartTime, roundEndTime } = clock;

  if (db) {
    try {
      const existing = await db
        .prepare('SELECT schedule_json FROM rounds WHERE round_id = ?')
        .bind(roundId)
        .first();
      if (existing && existing.schedule_json) {
        return JSON.parse(existing.schedule_json);
      }
    } catch (err) {
      console.error('read round plan error:', err);
    }
  }

  const plan = generateRoundPlan(roundId);

  if (db) {
    try {
      await db
        .prepare(
          `INSERT OR IGNORE INTO rounds (round_id, start_time, end_time, modifier_id, modifier_name, schedule_json)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(
          roundId,
          roundStartTime,
          roundEndTime,
          plan.modifier.id,
          plan.modifier.name,
          JSON.stringify(plan)
        )
        .run();
    } catch (err) {
      console.error('persist round plan error:', err);
    }
  }

  return plan;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function sanitizeNickname(raw) {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t<>]/g, '')
    .trim()
    .slice(0, 16);
  return cleaned || '摸魚同學';
}

function sanitizePlayerId(raw) {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 48);
  return cleaned || `anon_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname.startsWith('/api/')) {
      const db = env.DB;
      if (db) {
        await ensureSchema(db);
      }

      if (url.pathname === '/api/state' && request.method === 'GET') {
        const nowMs = Date.now();
        const clock = computeClockState(nowMs);
        const plan = await getOrPersistRoundPlan(db, clock);

        let submittedCount = 0;
        if (db) {
          try {
            const row = await db
              .prepare('SELECT COUNT(*) AS cnt FROM scores WHERE round_id = ?')
              .bind(clock.roundId)
              .first();
            submittedCount = row ? Number(row.cnt) : 0;
          } catch (_) {}
        }

        return jsonResponse({
          ok: true,
          mode: db ? 'cloudflare-d1' : 'worker-no-db',
          ...clock,
          modifier: plan.modifier,
          schedule: {
            events: plan.events,
            bonuses: plan.bonuses,
          },
          submittedCount,
        });
      }

      if (url.pathname === '/api/score' && request.method === 'POST') {
        if (!db) {
          return jsonResponse({ ok: false, error: 'D1 database binding (DB) is not configured.' }, 500);
        }

        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid JSON payload.' }, 400);
        }

        const nowMs = Date.now();
        const clock = computeClockState(nowMs);
        const roundId = Number.parseInt(body.roundId, 10);

        if (!Number.isFinite(roundId) || roundId < 1) {
          return jsonResponse({ ok: false, error: 'Invalid roundId.' }, 400);
        }
        if (Math.abs(clock.roundId - roundId) > 1) {
          return jsonResponse(
            { ok: false, error: `Round ${roundId} is closed (current round is ${clock.roundId}).` },
            409
          );
        }

        const playerId = sanitizePlayerId(body.playerId);
        const nickname = sanitizeNickname(body.nickname);
        const score = Math.max(0, Math.min(999_999, Math.round(Number(body.score) || 0)));
        const maxCombo = Math.max(0, Math.min(999, Math.round(Number(body.maxCombo) || 0)));
        const perfectDodges = Math.max(0, Math.min(99, Math.round(Number(body.perfectDodges) || 0)));
        const caught = body.caught ? 1 : 0;

        try {
          await db
            .prepare(
              `INSERT INTO scores (round_id, player_id, nickname, score, max_combo, perfect_dodges, caught, submitted_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(round_id, player_id) DO UPDATE SET
                 nickname = excluded.nickname,
                 score = MAX(scores.score, excluded.score),
                 max_combo = MAX(scores.max_combo, excluded.max_combo),
                 perfect_dodges = MAX(scores.perfect_dodges, excluded.perfect_dodges),
                 caught = excluded.caught,
                 submitted_at = excluded.submitted_at`
            )
            .bind(roundId, playerId, nickname, score, maxCombo, perfectDodges, caught, nowMs)
            .run();

          const rankRow = await db
            .prepare(
              `SELECT COUNT(*) + 1 AS rank
               FROM scores
               WHERE round_id = ?
                 AND (score > ? OR (score = ? AND caught < ?))`
            )
            .bind(roundId, score, score, caught)
            .first();

          return jsonResponse({
            ok: true,
            saved: {
              roundId,
              playerId,
              nickname,
              score,
              maxCombo,
              perfectDodges,
              caught: Boolean(caught),
              submittedAt: nowMs,
            },
            rank: rankRow ? Number(rankRow.rank) : 1,
          });
        } catch (err) {
          console.error('POST /api/score error:', err);
          return jsonResponse({ ok: false, error: 'Failed to save score to D1.' }, 500);
        }
      }

      if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
        if (!db) {
          return jsonResponse({ ok: false, error: 'D1 database binding (DB) is not configured.' }, 500);
        }

        const nowMs = Date.now();
        const clock = computeClockState(nowMs);
        const scope = url.searchParams.get('scope') || 'round';
        const requestedRound = Number.parseInt(url.searchParams.get('roundId') || '', 10);
        const roundId = Number.isFinite(requestedRound) && requestedRound > 0 ? requestedRound : clock.roundId;
        const limit = Math.max(1, Math.min(20, Number.parseInt(url.searchParams.get('limit') || '10', 10) || 10));

        try {
          let results;
          let totalRow;

          if (scope === 'all') {
            const q = await db
              .prepare(
                `SELECT id, round_id, player_id, nickname, score, max_combo, perfect_dodges, caught, submitted_at
                 FROM scores
                 ORDER BY score DESC, caught ASC, submitted_at DESC
                 LIMIT ?`
              )
              .bind(limit)
              .all();
            results = q.results;
            totalRow = await db.prepare('SELECT COUNT(*) AS cnt FROM scores').first();
          } else {
            const q = await db
              .prepare(
                `SELECT id, round_id, player_id, nickname, score, max_combo, perfect_dodges, caught, submitted_at
                 FROM scores
                 WHERE round_id = ?
                 ORDER BY score DESC, caught ASC, submitted_at ASC
                 LIMIT ?`
              )
              .bind(roundId, limit)
              .all();
            results = q.results;
            totalRow = await db
              .prepare('SELECT COUNT(*) AS cnt FROM scores WHERE round_id = ?')
              .bind(roundId)
              .first();
          }

          return jsonResponse({
            ok: true,
            scope,
            roundId,
            serverTime: nowMs,
            totalPlayers: totalRow ? Number(totalRow.cnt) : 0,
            entries: (results || []).map((row, idx) => ({
              rank: idx + 1,
              id: row.id,
              roundId: row.round_id,
              playerId: row.player_id,
              nickname: row.nickname,
              score: row.score,
              maxCombo: row.max_combo,
              perfectDodges: row.perfect_dodges,
              caught: Boolean(row.caught),
              submittedAt: row.submitted_at,
            })),
          });
        } catch (err) {
          console.error('GET /api/leaderboard error:', err);
          return jsonResponse({ ok: false, error: 'Failed to query leaderboard from D1.' }, 500);
        }
      }

      if (url.pathname === '/api/records' && request.method === 'GET') {
        if (!db) {
          return jsonResponse({ ok: false, error: 'D1 database binding (DB) is not configured.' }, 500);
        }

        const limit = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get('limit') || '25', 10) || 25));

        try {
          const scoresRes = await db
            .prepare(
              `SELECT id, round_id, player_id, nickname, score, max_combo, perfect_dodges, caught, submitted_at
               FROM scores
               ORDER BY id DESC
               LIMIT ?`
            )
            .bind(limit)
            .all();

          const roundsRes = await db
            .prepare(
              `SELECT round_id, start_time, end_time, modifier_id, modifier_name, created_at
               FROM rounds
               ORDER BY round_id DESC
               LIMIT 10`
            )
            .all();

          return jsonResponse({
            ok: true,
            scores: scoresRes.results || [],
            rounds: roundsRes.results || [],
          });
        } catch (err) {
          console.error('GET /api/records error:', err);
          return jsonResponse({ ok: false, error: 'Failed to read D1 records.' }, 500);
        }
      }

      if (url.pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse({ ok: true, time: Date.now(), hasDB: Boolean(db) });
      }

      return jsonResponse({ ok: false, error: 'API endpoint not found.' }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Classroom Arcade Worker API is running.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
