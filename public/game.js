(() => {
  'use strict';

  // =========================================================================
  // 1. 全域常數與確定性排程（與 Cloudflare Worker src/index.js 完全一致）
  // =========================================================================
  const EPOCH_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
  const WAITING_MS = 15_000;
  const PLAYING_MS = 60_000;
  const RESULT_MS = 15_000;
  const CYCLE_MS = WAITING_MS + PLAYING_MS + RESULT_MS;
  const GRACE_MS = 160; // 老師轉頭當下的人類反應寬限（毫秒）
  const MAX_LIVES = 3;
  const SYNC_INTERVAL_MS = 4000;

  const RANDOM_NAMES = [
    '摸魚同學',
    '後排戰神',
    '抽屜滑手機',
    '課本偽裝師',
    '珍奶守護者',
    '點名幽靈',
    '準時下課俠',
    '秒切課本王',
    '午休超人',
    '教室影武者',
    '福利社特務',
    '學分守門員',
  ];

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

  // =========================================================================
  // 2. 本機模擬後端（離線 file:// 或未啟動 Worker 時的備援，支援多分頁同步）
  // =========================================================================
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

  function localComputeClock(nowMs) {
    const elapsed = nowMs - EPOCH_MS;
    const roundIndex = Math.floor(elapsed / CYCLE_MS);
    const roundId = roundIndex + 1;
    const roundStartTime = EPOCH_MS + roundIndex * CYCLE_MS;
    const roundEndTime = roundStartTime + CYCLE_MS;
    const offset = nowMs - roundStartTime;

    let phase, phaseStartTime, phaseEndTime;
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
      durations: { waitingMs: WAITING_MS, playingMs: PLAYING_MS, resultMs: RESULT_MS, cycleMs: CYCLE_MS },
    };
  }

  function localGeneratePlan(roundId) {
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
        events.push({ id: eventId++, type: 'patrol', warnAt, watchAt, endAt, intensity, quote });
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

    return { roundId, modifier, events, bonuses };
  }

  const SIM_DB_KEY = 'classroom_sync_sim_d1_v2';
  const simChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('classroom_sync_sim_ch') : null;

  function readSimDB() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SIM_DB_KEY) || '{}');
      return {
        nextId: parsed.nextId || 1,
        scores: Array.isArray(parsed.scores) ? parsed.scores : [],
        rounds: Array.isArray(parsed.rounds) ? parsed.rounds : [],
      };
    } catch {
      return { nextId: 1, scores: [], rounds: [] };
    }
  }

  function writeSimDB(db) {
    try {
      localStorage.setItem(SIM_DB_KEY, JSON.stringify(db));
    } catch (_) {}
  }

  function simGetState() {
    const nowMs = Date.now();
    const clock = localComputeClock(nowMs);
    const plan = localGeneratePlan(clock.roundId);
    const db = readSimDB();
    if (!db.rounds.some((r) => r.round_id === clock.roundId)) {
      db.rounds.unshift({
        round_id: clock.roundId,
        start_time: clock.roundStartTime,
        end_time: clock.roundEndTime,
        modifier_id: plan.modifier.id,
        modifier_name: plan.modifier.name,
        created_at: new Date(nowMs).toISOString(),
      });
      db.rounds = db.rounds.slice(0, 20);
      writeSimDB(db);
    }
    return {
      ok: true,
      mode: 'local-sim',
      ...clock,
      modifier: plan.modifier,
      schedule: { events: plan.events, bonuses: plan.bonuses },
      submittedCount: db.scores.filter((s) => s.round_id === clock.roundId).length,
    };
  }

  function simPostScore(payload) {
    const db = readSimDB();
    const nowMs = Date.now();
    const existingIdx = db.scores.findIndex(
      (s) => s.round_id === payload.roundId && s.player_id === payload.playerId
    );
    const row = {
      id: existingIdx >= 0 ? db.scores[existingIdx].id : db.nextId++,
      round_id: payload.roundId,
      player_id: payload.playerId,
      nickname: payload.nickname,
      score: Math.max(0, Math.round(payload.score)),
      max_combo: Math.max(0, Math.round(payload.maxCombo || 10)),
      perfect_dodges: Math.max(0, Math.round(payload.perfectDodges || 0)),
      caught: payload.caught ? 1 : 0,
      submitted_at: nowMs,
    };
    if (existingIdx >= 0) {
      row.score = Math.max(db.scores[existingIdx].score, row.score);
      db.scores[existingIdx] = row;
    } else {
      db.scores.push(row);
    }
    if (db.scores.length > 200) db.scores = db.scores.slice(-200);
    writeSimDB(db);
    if (simChannel) simChannel.postMessage({ type: 'score_saved', roundId: payload.roundId });
    return { ok: true, saved: row };
  }

  function simGetLeaderboard(roundId, limit = 10, scope = 'round') {
    const db = readSimDB();
    const rows = (scope === 'all' ? db.scores : db.scores.filter((s) => s.round_id === roundId))
      .slice()
      .sort((a, b) => b.score - a.score || a.caught - b.caught || a.submitted_at - b.submitted_at);
    return {
      ok: true,
      scope,
      roundId,
      totalPlayers: rows.length,
      entries: rows.slice(0, limit).map((row, idx) => ({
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
    };
  }

  function simGetRecords(limit = 25) {
    const db = readSimDB();
    return {
      ok: true,
      scores: [...db.scores].sort((a, b) => b.id - a.id).slice(0, limit),
      rounds: [...db.rounds].sort((a, b) => b.round_id - a.round_id).slice(0, 10),
    };
  }

  // =========================================================================
  // 3. Web Audio 合成音效引擎
  // =========================================================================
  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.enabled = true;
    }

    ensureContext() {
      if (!this.enabled) return null;
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    tone(freq, dur, type = 'sine', gainVal = 0.08, delay = 0) {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    }

    playSlackTap(mult) {
      const base = 540 + Math.min(440, (mult - 1) * 180);
      this.tone(base, 0.07, 'triangle', 0.075);
    }

    playHidePhone() {
      this.tone(280, 0.06, 'sine', 0.05);
    }

    playWarning() {
      this.tone(680, 0.09, 'sawtooth', 0.065, 0);
      this.tone(900, 0.11, 'sawtooth', 0.065, 0.11);
    }

    playWatching() {
      this.tone(190, 0.22, 'sawtooth', 0.08, 0);
      this.tone(142, 0.25, 'triangle', 0.08, 0.04);
    }

    playFakeout() {
      this.tone(440, 0.07, 'sine', 0.05, 0);
      this.tone(360, 0.09, 'sine', 0.045, 0.07);
    }

    playPerfectDodge() {
      this.tone(587.3, 0.08, 'triangle', 0.09, 0);
      this.tone(880, 0.1, 'triangle', 0.09, 0.06);
      this.tone(1174.6, 0.17, 'sine', 0.1, 0.12);
    }

    playBonus() {
      this.tone(523.2, 0.07, 'triangle', 0.09, 0);
      this.tone(659.2, 0.07, 'triangle', 0.09, 0.05);
      this.tone(1046.5, 0.18, 'sine', 0.1, 0.11);
    }

    playLoseHeart() {
      this.tone(260, 0.14, 'sawtooth', 0.11, 0);
      this.tone(180, 0.22, 'sawtooth', 0.12, 0.11);
    }

    playFailed() {
      this.tone(310, 0.16, 'sawtooth', 0.12, 0);
      this.tone(240, 0.18, 'sawtooth', 0.12, 0.15);
      this.tone(150, 0.42, 'sawtooth', 0.13, 0.31);
    }

    playRoundStart() {
      this.tone(440, 0.08, 'triangle', 0.07, 0);
      this.tone(554.3, 0.08, 'triangle', 0.07, 0.08);
      this.tone(659.2, 0.15, 'triangle', 0.08, 0.16);
    }

    playResultFanfare() {
      this.tone(523.2, 0.1, 'triangle', 0.08, 0);
      this.tone(659.2, 0.1, 'triangle', 0.08, 0.09);
      this.tone(783.9, 0.1, 'triangle', 0.08, 0.18);
      this.tone(1046.5, 0.28, 'triangle', 0.09, 0.27);
    }
  }

  const sfx = new SoundEngine();

  // =========================================================================
  // 4. DOM 參照與分頁身分初始化
  // =========================================================================
  const $ = (id) => document.getElementById(id);

  const dom = {
    btnD1Inspector: $('btn-d1-inspector'),
    btnSound: $('btn-sound'),

    hudPhasePill: $('hud-phase-pill'),
    hudPhaseDot: $('hud-phase-dot'),
    hudPhaseText: $('hud-phase-text'),
    hudModifierPill: $('hud-modifier-pill'),
    hudRound: $('hud-round'),

    classroomStage: $('classroom-stage'),
    teacherPill: $('teacher-pill'),
    feverTag: $('fever-tag'),
    clockBox: $('clock-box'),
    clockLabel: $('clock-label'),
    clockTime: $('clock-time'),
    teacherSpeechText: $('teacher-speech-text'),
    bonusLayer: $('bonus-layer'),
    fxLayer: $('fx-layer'),

    centerOverlay: $('center-overlay'),
    overlayCard: $('overlay-card'),
    overlayEyebrow: $('overlay-eyebrow'),
    overlayTitle: $('overlay-title'),
    overlayDesc: $('overlay-desc'),
    overlayExtra: $('overlay-extra'),
    btnOverlayRestart: $('btn-overlay-restart'),

    statScore: $('stat-score'),
    statLives: $('stat-lives'),
    statCombo: $('stat-combo'),
    statSlackCount: $('stat-slack-count'),

    btnSlack: $('btn-slack'),
    btnSlackLabel: $('btn-slack-label'),
    btnStudy: $('btn-study'),
    btnStudyLabel: $('btn-study-label'),

    nicknameInput: $('nickname-input'),
    btnRandomName: $('btn-random-name'),
    modeSelect: $('mode-select'),
    sideModifierName: $('side-modifier-name'),
    sideModifierDesc: $('side-modifier-desc'),
    btnReadyState: $('btn-ready-state'),

    leaderboardCard: $('leaderboard-card'),
    lbSourceBadge: $('lb-source-badge'),
    lbRoundTitle: $('lb-round-title'),
    btnRefreshLb: $('btn-refresh-lb'),
    leaderboardList: $('leaderboard-list'),
    footerSyncMeta: $('footer-sync-meta'),

    d1Modal: $('d1-modal'),
    btnCloseD1: $('btn-close-d1'),
    btnReloadD1: $('btn-reload-d1'),
    d1SourceTip: $('d1-source-tip'),
    d1ScoresBody: $('d1-scores-body'),
    d1RoundsBody: $('d1-rounds-body'),
  };

  function generateRandomNickname() {
    const base = RANDOM_NAMES[Math.floor(Math.random() * RANDOM_NAMES.length)];
    const num = String(Math.floor(10 + Math.random() * 89));
    return `${base}${num}`;
  }

  function initTabIdentity() {
    // 每次刷新或開新分頁都給予全新獨立的 playerId，讓每局都能獨立遊玩與記分
    const playerId = 'p_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
    let nickname = sessionStorage.getItem('classroom_tab_nickname');
    if (!nickname) {
      nickname = generateRandomNickname();
      sessionStorage.setItem('classroom_tab_nickname', nickname);
    }
    return { playerId, nickname };
  }

  const identity = initTabIdentity();

  const urlParams = new URLSearchParams(window.location.search);
  const queryApi = urlParams.get('api');
  if (queryApi !== null) {
    localStorage.setItem('boss_api_base', queryApi.trim().replace(/\/+$/, ''));
    localStorage.removeItem('boss_force_local_sim');
  }
  const queryMode = urlParams.get('mode');
  if (queryMode === 'cloud-sync' || queryMode === 'independent') {
    localStorage.setItem('classroom_game_mode', queryMode);
  }

  const initialForceLocal = localStorage.getItem('boss_force_local_sim') === '1' || window.location.protocol === 'file:';

  const app = {
    apiBase: (localStorage.getItem('boss_api_base') || '').trim().replace(/\/+$/, ''),
    forceLocalSim: initialForceLocal,
    usingLocalSim: initialForceLocal,

    // 遊玩模式：預設 independent（每次刷新／開分頁直接獨立開玩），可隨時切回 cloud-sync
    gameMode: localStorage.getItem('classroom_game_mode') === 'cloud-sync' ? 'cloud-sync' : 'independent',
    soloSessionNo: 0,
    soloState: null,

    serverState: null,
    clockOffset: 0,
    lastRtt: 0,
    syncInFlight: false,
    lastSyncAt: 0,
    lastBoundarySyncAt: 0,

    renderedPhaseKey: '',
    enrolledRoundId: Number.parseInt(sessionStorage.getItem('classroom_enrolled_round') || '0', 10) || null,
    submittedRoundId: null,

    // 遊玩狀態（3 顆心 + 摸魚/認真上課切換）
    playRoundId: null,
    score: 0,
    lives: MAX_LIVES,
    slackCount: 0,
    streak: 0, // 連點摸魚累積連擊
    maxComboMult: 1.0,
    perfectDodges: 0,
    phoneOut: false,
    failed: false,
    invulnUntil: 0,
    lastTapAt: 0,
    phoneTapTimer: null,

    lastTeacherState: 'safe',
    lastEventId: 0,
    dodgedEventIds: new Set(),
    fakeoutNotifiedIds: new Set(),
    claimedBonusIds: new Set(),

    leaderboardTimer: null,
    lastLbRound: null,
    lbRequestSeq: 0,
    lastFrameMs: performance.now(),
  };

  function getServerNow() {
    return Date.now() + app.clockOffset;
  }

  function getNickname() {
    const raw = (dom.nicknameInput.value || '').trim().slice(0, 16);
    return raw || identity.nickname;
  }

  function formatMMSS(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  // =========================================================================
  // 5. Worker API 與本機備援封裝
  // =========================================================================
  async function apiGetState() {
    if (!app.forceLocalSim) {
      const t0 = Date.now();
      try {
        const res = await fetch(`${app.apiBase}/api/state`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const t1 = Date.now();
        app.usingLocalSim = false;
        app.lastRtt = t1 - t0;
        app.clockOffset = data.serverTime - (t0 + app.lastRtt / 2);
        return data;
      } catch (err) {
        console.warn('Worker /api/state unreachable, using local sync simulator:', err);
      }
    }
    app.usingLocalSim = true;
    app.lastRtt = 0;
    app.clockOffset = 0;
    return simGetState();
  }

  async function apiPostScore(payload) {
    if (!app.usingLocalSim) {
      const res = await fetch(`${app.apiBase}/api/score`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    return simPostScore(payload);
  }

  function getActiveState() {
    return app.gameMode === 'independent' ? app.soloState : app.serverState;
  }

  function getActiveNow() {
    return app.gameMode === 'independent' ? Date.now() : getServerNow();
  }

  function prepareIndependentRound(autoStartCountdown = false) {
    app.soloSessionNo += 1;
    // 每次獨立開局都換一個新的提交 playerId，確保每局各自寫入 D1
    identity.playerId = 'p_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
    const nowMs = Date.now();
    const seed = Math.floor(Math.random() * 1_000_000_000) + app.soloSessionNo;
    const plan = localGeneratePlan(seed);

    app.soloState = {
      roundId: app.soloSessionNo,
      phase: autoStartCountdown ? 'WAITING' : 'IDLE',
      roundStartTime: nowMs,
      playingStartTime: nowMs + WAITING_MS,
      playingEndTime: nowMs + WAITING_MS + PLAYING_MS,
      phaseStartTime: nowMs,
      phaseEndTime: nowMs + WAITING_MS,
      modifier: plan.modifier,
      schedule: { events: plan.events, bonuses: plan.bonuses },
    };

    app.enrolledRoundId = app.soloSessionNo;
    app.submittedRoundId = null;
    resetRoundPlayState(app.soloSessionNo);
    app.renderedPhaseKey = '';
    handlePhaseState();
    loadLeaderboard(0, '全站 TOP 10 排行', 'all');
  }

  function startIndependentCountdown() {
    if (!app.soloState) {
      prepareIndependentRound(true);
      return;
    }
    const nowMs = Date.now();
    app.soloState.phase = 'WAITING';
    app.soloState.roundStartTime = nowMs;
    app.soloState.phaseStartTime = nowMs;
    app.soloState.phaseEndTime = nowMs + WAITING_MS;
    app.soloState.playingStartTime = nowMs + WAITING_MS;
    app.soloState.playingEndTime = nowMs + WAITING_MS + PLAYING_MS;
    app.renderedPhaseKey = '';
    sfx.ensureContext();
    sfx.playHidePhone();
    handlePhaseState();
  }

  function beginIndependentPlayingNow() {
    if (!app.soloState || app.soloState.phase !== 'WAITING') return;
    const nowMs = Date.now();
    app.soloState.phase = 'PLAYING';
    app.soloState.playingStartTime = nowMs;
    app.soloState.playingEndTime = nowMs + PLAYING_MS;
    app.soloState.phaseStartTime = nowMs;
    app.soloState.phaseEndTime = nowMs + PLAYING_MS;
    app.renderedPhaseKey = '';
    sfx.playRoundStart();
    handlePhaseState();
  }

  function finishIndependentRound(isCaughtOut) {
    if (!app.soloState || app.soloState.phase === 'RESULT') return;
    const nowMs = Date.now();
    setPhoneOut(false);
    setControlsEnabled(false);
    app.soloState.phase = 'RESULT';
    app.soloState.phaseStartTime = nowMs;
    app.soloState.phaseEndTime = nowMs + RESULT_MS;
    submitCurrentRoundScore(isCaughtOut);
    app.renderedPhaseKey = '';
    handlePhaseState();
  }

  async function apiGetLeaderboard(roundId, scope = 'round') {
    if (!app.usingLocalSim) {
      const q = scope === 'all' ? 'scope=all&limit=10' : `roundId=${encodeURIComponent(roundId)}&limit=10`;
      const res = await fetch(`${app.apiBase}/api/leaderboard?${q}`, {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    return simGetLeaderboard(roundId, 10, scope);
  }

  async function apiGetRecords() {
    if (!app.usingLocalSim) {
      const res = await fetch(`${app.apiBase}/api/records?limit=25`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    return simGetRecords(25);
  }

  // =========================================================================
  // 6. 同步引擎與三階段反應
  // =========================================================================
  async function syncWithServer(reason = 'poll') {
    if (app.syncInFlight) return;
    app.syncInFlight = true;
    try {
      const data = await apiGetState();
      app.serverState = data;
      app.lastSyncAt = Date.now();
      updateSyncBadge();
      handlePhaseState(reason);
      if (
        reason === 'init' ||
        reason === 'mode_switch' ||
        reason === 'manual_api_save' ||
        reason === 'manual_local_sim'
      ) {
        refreshLeaderboardForCurrentMode();
      }
    } catch (err) {
      console.error('syncWithServer failed:', err);
    } finally {
      app.syncInFlight = false;
    }
  }

  function updateSyncBadge() {
    if (app.usingLocalSim) {
      dom.lbSourceBadge.textContent = app.gameMode === 'independent' ? '獨立 TOP 10' : '本機同步 TOP 10';
    } else {
      dom.lbSourceBadge.textContent = app.gameMode === 'independent' ? '獨立全站 TOP 10' : '雲端本局 TOP 10';
    }

    const roundId = app.serverState ? app.serverState.roundId : '---';
    const sign = app.clockOffset >= 0 ? '+' : '';
    dom.footerSyncMeta.textContent = `校時偏移：${sign}${Math.round(app.clockOffset)} ms｜局數：#${roundId}｜玩家 ID：${identity.playerId.slice(0, 10)}`;
  }

  function handlePhaseState() {
    const st = getActiveState();
    if (!st) return;

    const isIndependent = app.gameMode === 'independent';

    if (!isIndependent) {
      // 依專題規定：唯有在 WAITING 階段進站準備好的玩家可參加本局；
      // 若進站時已為 PLAYING（本局進行中），尚未參加者須停在等待畫面等下一局。
      if (st.phase === 'WAITING') {
        if (app.enrolledRoundId !== st.roundId) {
          app.enrolledRoundId = st.roundId;
          sessionStorage.setItem('classroom_enrolled_round', String(st.roundId));
        }
      }

      if (st.phase === 'RESULT' && app.playRoundId === st.roundId && app.submittedRoundId !== st.roundId) {
        setPhoneOut(false);
        submitCurrentRoundScore(false);
      }
    }

    const isEnrolled = isIndependent || app.enrolledRoundId === st.roundId;
    const mod = st.modifier || { name: '標準課堂', desc: '老師隨機轉身查勤' };

    // 遊戲開始後（PLAYING 階段參賽中）鎖定暱稱欄位與隨機按鈕，避免中途竄改暱稱
    const lockNickname = st.phase === 'PLAYING' && isEnrolled;
    setNicknameLocked(lockNickname);

    dom.hudRound.textContent = isIndependent
      ? `第 ${String(st.roundId).padStart(2, '0')} 局`
      : `第 #${st.roundId} 局`;
    dom.hudModifierPill.textContent = mod.name;
    dom.sideModifierName.textContent = mod.name;
    dom.sideModifierDesc.textContent = mod.desc;

    const phaseKey = `${app.gameMode}:${st.roundId}:${st.phase}:${isEnrolled ? 'in' : 'out'}:${app.failed ? 'fail' : 'ok'}`;
    if (phaseKey === app.renderedPhaseKey) return;
    app.renderedPhaseKey = phaseKey;

    if (st.phase === 'IDLE') {
      enterIdleUI(st);
    } else if (st.phase === 'WAITING') {
      enterWaitingUI(st);
    } else if (st.phase === 'PLAYING') {
      if (isEnrolled) {
        enterPlayingUI(st);
      } else {
        enterLateStandbyUI(st);
      }
    } else if (st.phase === 'RESULT') {
      enterResultUI(st);
    }
  }

  function resetRoundPlayState(roundId) {
    app.playRoundId = roundId;
    app.score = 0;
    app.lives = MAX_LIVES;
    app.slackCount = 0;
    app.streak = 0;
    app.maxComboMult = 1.0;
    app.perfectDodges = 0;
    app.phoneOut = false;
    app.failed = false;
    app.invulnUntil = 0;
    app.lastTeacherState = 'safe';
    app.lastEventId = 0;
    app.dodgedEventIds.clear();
    app.fakeoutNotifiedIds.clear();
    app.claimedBonusIds.clear();
    dom.bonusLayer.innerHTML = '';
    dom.fxLayer.innerHTML = '';
    dom.classroomStage.classList.remove('phone-out', 'phone-tap', 'shake');
    updateStatsUI();
  }

  function setControlsEnabled(enabled) {
    dom.btnSlack.disabled = !enabled;
    dom.btnStudy.disabled = !enabled;
  }

  function setNicknameLocked(locked) {
    dom.nicknameInput.disabled = locked;
    dom.btnRandomName.disabled = locked;
    if (locked) {
      dom.nicknameInput.blur();
    }
  }

  function enterIdleUI(st) {
    setPhoneOut(false);
    setControlsEnabled(false);
    dom.leaderboardCard.classList.remove('highlight');
    dom.feverTag.hidden = true;
    applyTeacherVisualState('safe', null);

    dom.hudPhasePill.className = 'phase-pill phase-waiting';
    dom.hudPhaseText.textContent = '準備開始';
    dom.clockLabel.textContent = '準備時間';
    dom.clockTime.textContent = formatMMSS(WAITING_MS);
    dom.clockTime.className = 'clock-time';

    dom.overlayCard.className = 'overlay-card';
    dom.overlayEyebrow.textContent = 'READY';
    dom.overlayTitle.textContent = '準備上課！';
    dom.overlayDesc.textContent = '請先在右側輸入暱稱，準備好後點擊「開始遊戲」啟動開局倒數！';
    dom.overlayExtra.textContent = `✨ 本局主題：${st.modifier ? st.modifier.name : '標準課堂'}`;
    dom.btnOverlayRestart.textContent = '▶ 開始遊戲（啟動倒數）';
    dom.btnOverlayRestart.hidden = false;
    dom.centerOverlay.hidden = false;

    dom.btnReadyState.className = 'sync-action-btn';
    dom.btnReadyState.textContent = '▶ 開始遊戲循環';
  }

  function enterWaitingUI(st) {
    const isIndependent = app.gameMode === 'independent';
    setPhoneOut(false);
    setControlsEnabled(false);
    dom.leaderboardCard.classList.remove('highlight');
    dom.feverTag.hidden = true;
    applyTeacherVisualState('safe', null);

    dom.hudPhasePill.className = 'phase-pill phase-waiting';
    dom.hudPhaseText.textContent = '開局倒數中';
    dom.clockLabel.textContent = '開局倒數';

    dom.overlayCard.className = 'overlay-card';
    dom.overlayEyebrow.textContent = isIndependent ? 'COUNTDOWN' : 'READY';
    dom.overlayTitle.textContent = isIndependent ? '即將上課！' : '準備上課！';
    dom.overlayDesc.textContent = '確認右側暱稱，倒數結束後趁老師背對時點擊摸魚！';
    dom.overlayExtra.textContent = `✨ 本局主題：${st.modifier ? st.modifier.name : '標準課堂'}`;
    if (isIndependent) {
      dom.btnOverlayRestart.textContent = '⏩ 跳過倒數直接上課';
      dom.btnOverlayRestart.hidden = false;
    } else {
      dom.btnOverlayRestart.hidden = true;
    }
    dom.centerOverlay.hidden = false;

    dom.btnReadyState.className = 'sync-action-btn';
    dom.btnReadyState.textContent = isIndependent
      ? '⏩ 跳過倒數直接上課'
      : `✅ 已加入第 #${st.roundId} 局（倒數開賽）`;

    if (isIndependent) {
      loadLeaderboard(0, '全站 TOP 10 排行', 'all');
    } else {
      const lbRound = st.roundId > 1 ? st.roundId - 1 : st.roundId;
      if (app.lastLbRound !== lbRound) {
        loadLeaderboard(lbRound, `上一局 (#${lbRound}) 排行`, 'round');
      }
    }
  }

  function enterLateStandbyUI(st) {
    setPhoneOut(false);
    setControlsEnabled(false);
    dom.leaderboardCard.classList.remove('highlight');

    dom.hudPhasePill.className = 'phase-pill phase-waiting';
    dom.hudPhaseText.textContent = '進行中（候場）';
    dom.clockLabel.textContent = '本局剩餘';

    dom.overlayCard.className = 'overlay-card';
    dom.overlayEyebrow.textContent = 'IN PROGRESS';
    dom.overlayTitle.textContent = `第 #${st.roundId} 局上課中`;
    dom.overlayDesc.textContent = '您在中途進站，目前停在等待畫面，本局結算後將自動一起參加下一局！';
    dom.overlayExtra.textContent = `⏳ 等待本局結束倒數，並可先設定右側暱稱預約第 #${st.roundId + 1} 局`;
    dom.btnOverlayRestart.hidden = true;
    dom.centerOverlay.hidden = false;

    dom.btnReadyState.className = 'sync-action-btn standby';
    dom.btnReadyState.textContent = `⏳ 預約第 #${st.roundId + 1} 局（候場中）`;

    if (app.lastLbRound !== st.roundId) {
      loadLeaderboard(st.roundId, `第 #${st.roundId} 局即時排行`);
    }
  }

  function enterPlayingUI(st) {
    if (app.playRoundId !== st.roundId) {
      resetRoundPlayState(st.roundId);
      sfx.playRoundStart();
    }

    dom.leaderboardCard.classList.remove('highlight');
    dom.clockLabel.textContent = '剩餘時間';

    if (app.failed) {
      showFailedOverlay(st);
      return;
    }

    dom.hudPhasePill.className = 'phase-pill phase-playing';
    dom.hudPhaseText.textContent = '上課中（進行）';
    dom.btnOverlayRestart.hidden = true;
    dom.centerOverlay.hidden = true;
    setControlsEnabled(true);
    updateButtonHighlights();

    dom.btnReadyState.className = 'sync-action-btn playing';
    dom.btnReadyState.textContent =
      app.gameMode === 'independent' ? '🔄 重新開始新一局' : `🎮 第 #${st.roundId} 局激戰中！`;

    if (app.gameMode === 'cloud-sync' && app.lastLbRound !== st.roundId) {
      loadLeaderboard(st.roundId, `第 #${st.roundId} 局即時排行`, 'round');
    }
  }

  function showFailedOverlay(st) {
    setPhoneOut(false);
    setControlsEnabled(false);
    dom.hudPhasePill.className = 'phase-pill phase-failed';
    dom.hudPhaseText.textContent = '本局失敗（等待結算）';

    dom.overlayCard.className = 'overlay-card state-failed';
    dom.overlayEyebrow.textContent = 'CAUGHT・OUT';
    dom.overlayTitle.textContent = '生命用完！手機被沒收';
    dom.overlayDesc.textContent = `本局最終鎖定 ${Math.round(app.score)} 分（成功摸魚 ${app.slackCount} 次・完美閃避 ${app.perfectDodges} 次）。成績已送出並寫入 D1！`;
    const isIndependent = app.gameMode === 'independent';
    dom.overlayExtra.textContent = isIndependent
      ? '成績已寫入排行榜！點下方按鈕即可馬上再玩一局。'
      : '⏳ 停止操作與計分，請繼續等待本局倒數結束同步看排行榜…';
    dom.btnOverlayRestart.textContent = '▶ 立即再玩一局';
    dom.btnOverlayRestart.hidden = !isIndependent;
    dom.centerOverlay.hidden = false;

    dom.btnReadyState.className = 'sync-action-btn standby';
    dom.btnReadyState.textContent = isIndependent
      ? '▶ 立即再玩一局'
      : `☠️ 本局已淘汰（等待第 #${st.roundId} 局結算）`;
  }

  function enterResultUI(st) {
    setPhoneOut(false);
    setControlsEnabled(false);
    dom.feverTag.hidden = true;
    dom.bonusLayer.innerHTML = '';
    dom.leaderboardCard.classList.add('highlight');

    const isIndependent = app.gameMode === 'independent';
    dom.hudPhasePill.className = 'phase-pill phase-result';
    dom.hudPhaseText.textContent = '排行榜結算';
    dom.clockLabel.textContent = '下局倒數';

    dom.overlayCard.className = 'overlay-card state-result';
    dom.overlayEyebrow.textContent = "TIME'S UP・RESULT";
    dom.overlayTitle.textContent = isIndependent ? '本局下課結算！' : `第 #${st.roundId} 局下課結算！`;

    if (app.playRoundId === st.roundId) {
      const myScore = Math.round(app.score);
      if (app.failed) {
        dom.overlayDesc.textContent = `你本局中途被抓包 3 次淘汰，最終分數 ${myScore} 分（已寫入 D1）。`;
      } else {
        dom.overlayDesc.textContent = `🎉 安全下課！本局獲得 ${myScore} 分（摸魚 ${app.slackCount} 次・閃避 ${app.perfectDodges} 次），已寫入 D1！`;
        sfx.playResultFanfare();
      }
    } else {
      dom.overlayDesc.textContent = '正在同步展示本局前十名排行榜！倒數結束將與所有人一起進入新局等待。';
    }
    dom.overlayExtra.textContent = isIndependent
      ? '👉 右側已更新「🏆 排行榜 TOP 10」，倒數結束將自動開下一局！'
      : '👉 請查看右側「🏆 排行榜 TOP 10」，或點擊上方「🗄️ D1 紀錄」檢視資料庫！';
    dom.btnOverlayRestart.textContent = '▶ 立即再玩一局';
    dom.btnOverlayRestart.hidden = !isIndependent;
    dom.centerOverlay.hidden = false;

    dom.btnReadyState.className = 'sync-action-btn';
    dom.btnReadyState.textContent = isIndependent
      ? '▶ 立即再玩一局'
      : `🏆 結算中，準備進入第 #${st.roundId + 1} 局`;

    const lbScope = isIndependent ? 'all' : 'round';
    const lbTitle = isIndependent ? '全站 TOP 10 排行' : `第 #${st.roundId} 局結算排行`;
    loadLeaderboard(st.roundId, lbTitle, lbScope);
    if (app.leaderboardTimer) clearTimeout(app.leaderboardTimer);
    app.leaderboardTimer = setTimeout(() => {
      const cur = getActiveState();
      if (cur && cur.phase === 'RESULT') {
        loadLeaderboard(cur.roundId, lbTitle, lbScope);
      }
    }, 1100);
  }

  async function submitCurrentRoundScore(isCaughtOut) {
    const st = getActiveState();
    if (!st) return;
    const isIndependent = app.gameMode === 'independent';
    const localRoundKey = app.playRoundId || st.roundId;
    if (app.submittedRoundId === localRoundKey) return;
    app.submittedRoundId = localRoundKey;

    // 獨立遊玩時仍掛載到目前伺服器 roundId 以通過 Worker 驗證並真實寫入 D1
    const serverRoundId = app.serverState ? app.serverState.roundId : localComputeClock(Date.now()).roundId;
    const payload = {
      roundId: isIndependent ? serverRoundId : localRoundKey,
      playerId: identity.playerId,
      nickname: getNickname(),
      score: Math.round(app.score),
      maxCombo: Math.round(app.maxComboMult * 10),
      perfectDodges: app.perfectDodges,
      caught: Boolean(isCaughtOut),
    };

    try {
      await apiPostScore(payload);
      if (isIndependent) {
        loadLeaderboard(serverRoundId, '全站 TOP 10 排行', 'all');
      } else if (app.serverState && app.serverState.phase === 'RESULT') {
        loadLeaderboard(localRoundKey, `第 #${localRoundKey} 局結算排行`, 'round');
      }
    } catch (err) {
      console.error('submit score failed:', err);
      app.submittedRoundId = null;
    }
  }

  function refreshLeaderboardForCurrentMode() {
    updateSyncBadge();
    if (app.gameMode === 'independent') {
      loadLeaderboard(0, '全站 TOP 10 排行', 'all');
      return;
    }
    const st = app.serverState || localComputeClock(Date.now());
    const targetRound = st.phase === 'WAITING' && st.roundId > 1 ? st.roundId - 1 : st.roundId;
    const title =
      st.phase === 'RESULT'
        ? `第 #${targetRound} 局結算排行`
        : st.phase === 'WAITING' && st.roundId > 1
        ? `上一局 (#${targetRound}) 排行`
        : `第 #${targetRound} 局即時排行`;
    loadLeaderboard(targetRound, title, 'round');
  }

  async function loadLeaderboard(roundId, titleOverride, scope = 'round') {
    const reqSeq = ++app.lbRequestSeq;
    dom.lbRoundTitle.textContent = titleOverride || (scope === 'all' ? '全站 TOP 10 排行' : `第 #${roundId} 局成績`);
    try {
      const data = await apiGetLeaderboard(roundId, scope);
      if (reqSeq !== app.lbRequestSeq) return; // 避免切換模式時舊請求蓋過新資料
      app.lastLbRound = scope === 'all' ? 'all' : roundId;
      renderLeaderboard(data);
    } catch (err) {
      if (reqSeq !== app.lbRequestSeq) return;
      console.error('loadLeaderboard failed:', err);
      dom.leaderboardList.innerHTML = '<li class="lb-empty">查詢失敗，請點「重新整理」重試</li>';
    }
  }

  function renderLeaderboard(data) {
    const entries = (data && data.entries) || [];
    if (entries.length === 0) {
      dom.leaderboardList.innerHTML = '<li class="lb-empty">本局尚無成績紀錄，快趁老師背對時摸魚搶第一！</li>';
      return;
    }

    dom.leaderboardList.innerHTML = entries
      .map((entry) => {
        const isMe = entry.playerId === identity.playerId;
        const rankClass = entry.rank <= 3 ? `r${entry.rank}` : '';
        const statusIcon = entry.caught ? '☠️' : '✅';
        return `
          <li class="lb-row ${isMe ? 'is-me' : ''}">
            <span class="lb-rank ${rankClass}">${entry.rank}</span>
            <span class="lb-name">${escapeHtml(entry.nickname)}${isMe ? ' (你)' : ''}</span>
            <span class="lb-status" title="${entry.caught ? '生命耗盡' : '安全下課'}">${statusIcon}</span>
            <span class="lb-score">${entry.score.toLocaleString()}</span>
          </li>
        `;
      })
      .join('');
  }

  // =========================================================================
  // 7. 遊戲核心操作：點「摸魚 +10」(M) 與「認真上課」(Space) + 3 顆心系統
  // =========================================================================
  function getTeacherStateAt(schedule, elapsedMs) {
    const events = (schedule && schedule.events) || [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (elapsedMs >= ev.warnAt && elapsedMs < ev.endAt) {
        if (ev.type === 'fakeout') {
          if (elapsedMs >= ev.endAt - 320) return { state: 'fakeout', event: ev };
          return { state: 'warning', event: ev };
        }
        if (ev.watchAt !== null && elapsedMs >= ev.watchAt) {
          return { state: 'watching', event: ev };
        }
        return { state: 'warning', event: ev };
      }
    }
    return { state: 'safe', event: null };
  }

  function getComboMultiplier() {
    // 連續摸魚次數轉倍率：0~2 -> x1.0, 3~6 -> x1.5, 7~12 -> x2.0, 13~20 -> x2.5, 21+ -> x3.0
    if (app.streak >= 21) return 3.0;
    if (app.streak >= 13) return 2.5;
    if (app.streak >= 7) return 2.0;
    if (app.streak >= 3) return 1.5;
    return 1.0;
  }

  function updateStatsUI() {
    dom.statScore.textContent = Math.round(app.score).toLocaleString();
    dom.statLives.textContent = '❤️'.repeat(Math.max(0, app.lives)) + '🖤'.repeat(Math.max(0, MAX_LIVES - app.lives));
    dom.statSlackCount.textContent = String(app.slackCount);
    const mult = getComboMultiplier();
    dom.statCombo.textContent = `x${mult.toFixed(1)}`;
  }

  function updateButtonHighlights() {
    dom.btnSlack.classList.toggle('is-active', app.phoneOut);
    dom.btnStudy.classList.toggle('is-active', !app.phoneOut);
    dom.btnStudyLabel.textContent = app.phoneOut ? '立刻收起手機！' : '認真上課中';
  }

  function setPhoneOut(out) {
    app.phoneOut = out;
    dom.classroomStage.classList.toggle('phone-out', out);
    updateButtonHighlights();
  }

  function spawnFxText(text, kind, xPct = 50, yPct = 62) {
    const el = document.createElement('div');
    el.className = `fx-pop ${kind}`;
    el.textContent = text;
    el.style.left = `${xPct}%`;
    el.style.top = `${yPct}%`;
    dom.fxLayer.appendChild(el);
    setTimeout(() => el.remove(), 850);
  }

  function handleSlackClick() {
    const st = getActiveState();
    if (!st || st.phase !== 'PLAYING' || app.enrolledRoundId !== st.roundId || app.failed) return;
    sfx.ensureContext();

    const activeNow = getActiveNow();
    if (activeNow < app.invulnUntil) return;

    const elapsedMs = Math.max(0, Math.min(PLAYING_MS, activeNow - st.playingStartTime));
    const tInfo = getTeacherStateAt(st.schedule, elapsedMs);

    if (tInfo.state === 'watching' && tInfo.event && elapsedMs >= tInfo.event.watchAt + 60) {
      hitByTeacher('被抓包！老師正在看你');
      return;
    }

    setPhoneOut(true);
    dom.classroomStage.classList.add('phone-tap');
    if (app.phoneTapTimer) clearTimeout(app.phoneTapTimer);
    app.phoneTapTimer = setTimeout(() => dom.classroomStage.classList.remove('phone-tap'), 95);

    const mod = st.modifier || { scoreMult: 1, feverStartMs: 45_000 };
    const isFever = elapsedMs >= (mod.feverStartMs || 45_000);
    app.streak += 1;
    app.lastTapAt = activeNow;
    const comboMult = getComboMultiplier();
    app.maxComboMult = Math.max(app.maxComboMult, comboMult);

    const pts = Math.round(10 * (mod.scoreMult || 1) * comboMult * (isFever ? 1.5 : 1));
    app.score += pts;
    app.slackCount += 1;

    sfx.playSlackTap(comboMult);
    spawnFxText(`+${pts}${comboMult >= 2 ? ` x${comboMult}` : ''}`, 'score', 48 + (Math.random() * 16 - 8), 60);
    updateStatsUI();
  }

  function handleStudyClick() {
    const st = getActiveState();
    if (!st || st.phase !== 'PLAYING' || app.enrolledRoundId !== st.roundId || app.failed) return;
    sfx.ensureContext();

    const wasPhoneOut = app.phoneOut;
    setPhoneOut(false);

    if (wasPhoneOut) {
      sfx.playHidePhone();
      const elapsedMs = Math.max(0, Math.min(PLAYING_MS, getActiveNow() - st.playingStartTime));
      const tInfo = getTeacherStateAt(st.schedule, elapsedMs);

      if (
        tInfo.state === 'warning' &&
        tInfo.event &&
        tInfo.event.watchAt !== null &&
        !app.dodgedEventIds.has(tInfo.event.id)
      ) {
        const msLeft = tInfo.event.watchAt - elapsedMs;
        if (msLeft <= 720 && msLeft >= -GRACE_MS) {
          app.dodgedEventIds.add(tInfo.event.id);
          app.perfectDodges += 1;
          const bonus = (st.modifier && st.modifier.dodgeBonus) || 30;
          app.score += bonus;
          sfx.playPerfectDodge();
          spawnFxText(`⚡ 完美閃避 +${bonus}!`, 'dodge', 50, 44);
          updateStatsUI();
        }
      }
    }
  }

  function hitByTeacher(reasonText) {
    const st = getActiveState();
    if (!st || app.failed) return;
    const now = getActiveNow();
    if (now < app.invulnUntil) return;

    app.lives = Math.max(0, app.lives - 1);
    app.streak = 0;
    app.invulnUntil = now + 950;
    setPhoneOut(false);

    dom.classroomStage.classList.remove('shake');
    void dom.classroomStage.offsetWidth;
    dom.classroomStage.classList.add('shake');

    updateStatsUI();

    if (app.lives <= 0) {
      app.failed = true;
      sfx.playFailed();
      spawnFxText('💔 沒收手機！本局失敗', 'hurt', 50, 46);
      submitCurrentRoundScore(true);
      app.renderedPhaseKey = '';
      handlePhaseState();
    } else {
      sfx.playLoseHeart();
      spawnFxText(`💔 ${reasonText} (-1 ❤️)`, 'hurt', 50, 46);
    }
  }

  function claimBonus(bonus) {
    const st = getActiveState();
    if (!st || st.phase !== 'PLAYING' || app.enrolledRoundId !== st.roundId || app.failed) return;
    if (app.claimedBonusIds.has(bonus.id)) return;
    app.claimedBonusIds.add(bonus.id);

    const pts = Math.round(bonus.points * (app.phoneOut ? 1.2 : 1.0));
    app.score += pts;
    app.slackCount += 1;

    const el = dom.bonusLayer.querySelector(`[data-bonus-id="${bonus.id}"]`);
    if (el) el.remove();

    sfx.playBonus();
    spawnFxText(`${bonus.icon} +${pts}!`, 'bonus', bonus.xPct, bonus.yPct);
    updateStatsUI();
  }

  function updateBonuses(schedule, elapsedMs) {
    const st = getActiveState();
    if (!st) return;
    const bonuses = (schedule && schedule.bonuses) || [];
    for (let i = 0; i < bonuses.length; i++) {
      const b = bonuses[i];
      const active =
        elapsedMs >= b.at &&
        elapsedMs < b.at + b.duration &&
        !app.claimedBonusIds.has(b.id) &&
        !app.failed &&
        app.enrolledRoundId === st.roundId;

      const existing = dom.bonusLayer.querySelector(`[data-bonus-id="${b.id}"]`);
      if (active && !existing) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bonus-btn';
        btn.dataset.bonusId = String(b.id);
        btn.style.left = `${b.xPct}%`;
        btn.style.top = `${b.yPct}%`;
        btn.innerHTML = `<span>${b.icon}</span><span>${escapeHtml(b.label)} +${b.points}</span>`;
        btn.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          claimBonus(b);
        });
        dom.bonusLayer.appendChild(btn);
      } else if (!active && existing) {
        existing.remove();
      }
    }
  }

  function claimAnyActiveBonusByKey() {
    const st = getActiveState();
    if (!st || st.phase !== 'PLAYING' || app.enrolledRoundId !== st.roundId || app.failed) return;
    const elapsedMs = Math.max(0, Math.min(PLAYING_MS, getActiveNow() - st.playingStartTime));
    const bonuses = (st.schedule && st.schedule.bonuses) || [];
    for (let i = 0; i < bonuses.length; i++) {
      const b = bonuses[i];
      if (elapsedMs >= b.at && elapsedMs < b.at + b.duration && !app.claimedBonusIds.has(b.id)) {
        claimBonus(b);
        return;
      }
    }
  }

  function applyTeacherVisualState(state, event) {
    if (state === app.lastTeacherState && (!event || event.id === app.lastEventId)) return;
    app.lastTeacherState = state;
    app.lastEventId = event ? event.id : 0;

    dom.classroomStage.classList.remove('state-safe', 'state-warning', 'state-watching', 'state-fakeout');
    dom.teacherPill.classList.remove('state-safe', 'state-warning', 'state-watching', 'state-fakeout');
    dom.classroomStage.classList.add(`state-${state}`);
    dom.teacherPill.classList.add(`state-${state}`);

    const st = getActiveState();
    const playingActive = st && st.phase === 'PLAYING' && app.enrolledRoundId === st.roundId && !app.failed;

    if (state === 'safe') {
      dom.teacherPill.textContent = '老師背對中';
    } else if (state === 'warning') {
      dom.teacherPill.textContent =
        event && event.type === 'double' ? '⚡ 老師殺回馬槍！快收手機！' : '⚠️ 老師準備轉身！快按空白鍵';
      if (playingActive) sfx.playWarning();
    } else if (state === 'watching') {
      dom.teacherPill.textContent = '👁️ 老師看過來了！裝認真！';
      dom.teacherSpeechText.textContent = (event && event.quote) || '「後面不要偷滑手機！」';
      if (playingActive) sfx.playWatching();
    } else if (state === 'fakeout') {
      dom.teacherPill.textContent = '😅 虛驚一場！老師沒回頭';
      dom.teacherSpeechText.textContent = '「嗯…繼續寫黑板。」';
      if (playingActive && event && !app.fakeoutNotifiedIds.has(event.id)) {
        app.fakeoutNotifiedIds.add(event.id);
        sfx.playFakeout();
        spawnFxText('😅 虛驚一場！', 'fakeout', 50, 36);
      }
    }
  }

  // 主 60fps 動畫與倒數迴圈
  function frameLoop(nowPerf) {
    app.lastFrameMs = nowPerf;
    const st = getActiveState();
    const isIndependent = app.gameMode === 'independent';

    if (st) {
      if (st.phase === 'IDLE') {
        requestAnimationFrame(frameLoop);
        return;
      }
      const activeNow = getActiveNow();
      const remainingMs = Math.max(0, st.phaseEndTime - activeNow);

      dom.clockTime.textContent = formatMMSS(remainingMs);
      dom.clockTime.className = remainingMs <= 5000 ? 'clock-time urgent' : 'clock-time';

      if (isIndependent) {
        // 獨立遊玩完整三階段循環：WAITING (15s) -> PLAYING (60s) -> RESULT (15s) -> 下一局
        if (st.phase === 'WAITING') {
          dom.overlayExtra.textContent = `✨ ${st.modifier ? st.modifier.name : '標準課堂'}｜⏳ ${(remainingMs / 1000).toFixed(1)} 秒後開局`;
          if (remainingMs <= 0) {
            beginIndependentPlayingNow();
          }
        } else if (st.phase === 'PLAYING' && remainingMs <= 0) {
          finishIndependentRound(app.failed);
        } else if (st.phase === 'RESULT') {
          dom.overlayExtra.textContent = `⏳ ${(remainingMs / 1000).toFixed(1)} 秒後進入下一局準備倒數`;
          if (remainingMs <= 0) {
            prepareIndependentRound(true);
          }
        }
      } else {
        // 雲端同步跨階段 -> 向 Worker 重新同步
        if (st.phase === 'WAITING') {
          dom.overlayExtra.textContent = `✨ ${st.modifier ? st.modifier.name : '標準課堂'}｜⏳ ${(remainingMs / 1000).toFixed(1)} 秒後全員同步開局`;
        }
        if (remainingMs <= 0 && !app.syncInFlight && nowPerf - app.lastBoundarySyncAt > 350) {
          app.lastBoundarySyncAt = nowPerf;
          syncWithServer('phase_boundary');
        }
      }

      if (st.phase === 'PLAYING') {
        const elapsedMs = Math.max(0, Math.min(PLAYING_MS, activeNow - st.playingStartTime));
        const tInfo = getTeacherStateAt(st.schedule, elapsedMs);
        const mod = st.modifier || { feverStartMs: 45_000 };
        const isFever = elapsedMs >= (mod.feverStartMs || 45_000);

        applyTeacherVisualState(tInfo.state, tInfo.event);
        dom.feverTag.hidden = !(isFever && app.enrolledRoundId === st.roundId && !app.failed);
        updateBonuses(st.schedule, elapsedMs);

        if (app.streak > 0 && activeNow - app.lastTapAt > 2400) {
          app.streak = 0;
          updateStatsUI();
        }

        if (
          app.enrolledRoundId === st.roundId &&
          !app.failed &&
          app.phoneOut &&
          tInfo.state === 'watching' &&
          tInfo.event &&
          tInfo.event.watchAt !== null &&
          elapsedMs >= tInfo.event.watchAt + GRACE_MS
        ) {
          hitByTeacher('沒收手機被抓包！');
        }

        if (app.failed) {
          dom.overlayExtra.textContent = isIndependent
            ? `⏳ 本局尚餘 ${(remainingMs / 1000).toFixed(1)} 秒進入結算（或點下方按鈕直接開新局）`
            : `⏳ 停止操作與計分｜本局剩餘 ${(remainingMs / 1000).toFixed(1)} 秒後全員同步結算`;
        } else if (!isIndependent && app.enrolledRoundId !== st.roundId) {
          dom.overlayExtra.textContent = `⏳ 本局剩餘 ${(remainingMs / 1000).toFixed(1)} 秒進入結算｜可先修改右側暱稱預約下一局`;
        }
      } else if (st.phase === 'RESULT' && !isIndependent) {
        dom.overlayExtra.textContent = `⏳ ${(remainingMs / 1000).toFixed(1)} 秒後全員同步進入第 #${st.roundId + 1} 局等待`;
      }
    }

    requestAnimationFrame(frameLoop);
  }

  // =========================================================================
  // 8. D1 資料庫即時檢視器與設定 Modal
  // =========================================================================
  async function openD1Inspector() {
    dom.d1Modal.hidden = false;
    dom.d1ScoresBody.innerHTML = '<tr><td colspan="8" class="lb-empty-cell">查詢中…</td></tr>';
    dom.d1RoundsBody.innerHTML = '<tr><td colspan="4" class="lb-empty-cell">查詢中…</td></tr>';
    await reloadD1Records();
  }

  async function reloadD1Records() {
    try {
      const data = await apiGetRecords();
      dom.d1SourceTip.innerHTML = app.usingLocalSim
        ? '目前為 <strong>本機模擬模式</strong>（讀取 localStorage）。以 <code>npm.cmd run dev</code> 或部署至 Cloudflare Worker 後即直接讀取真實 Cloudflare D1！'
        : '目前即時讀取 <strong>Cloudflare Worker + D1</strong>（<code>GET /api/records</code>），以下為真實寫入 D1 的資料表紀錄：';

      const scores = data.scores || [];
      if (scores.length === 0) {
        dom.d1ScoresBody.innerHTML = '<tr><td colspan="8" class="lb-empty-cell">D1 scores 表尚無紀錄，完成一局後再重新查詢！</td></tr>';
      } else {
        dom.d1ScoresBody.innerHTML = scores
          .map((r) => {
            const t = new Date(r.submitted_at).toLocaleTimeString('zh-TW', { hour12: false });
            return `
              <tr>
                <td>${r.id}</td>
                <td>#${r.round_id}</td>
                <td>${escapeHtml(r.nickname)}</td>
                <td><strong>${r.score}</strong></td>
                <td>x${Math.max(1, (r.max_combo || 10) / 10).toFixed(1)}</td>
                <td>${r.perfect_dodges}</td>
                <td>${r.caught ? '1 (失敗)' : '0 (過關)'}</td>
                <td>${t}</td>
              </tr>
            `;
          })
          .join('');
      }

      const rounds = data.rounds || [];
      if (rounds.length === 0) {
        dom.d1RoundsBody.innerHTML = '<tr><td colspan="4" class="lb-empty-cell">D1 rounds 表尚無紀錄</td></tr>';
      } else {
        dom.d1RoundsBody.innerHTML = rounds
          .map((r) => {
            const s = new Date(r.start_time).toLocaleTimeString('zh-TW', { hour12: false });
            const e = new Date(r.end_time).toLocaleTimeString('zh-TW', { hour12: false });
            return `
              <tr>
                <td>#${r.round_id}</td>
                <td>${escapeHtml(r.modifier_name)}</td>
                <td>${s}</td>
                <td>${e}</td>
              </tr>
            `;
          })
          .join('');
      }
    } catch (err) {
      dom.d1ScoresBody.innerHTML = `<tr><td colspan="8" class="lb-empty-cell">查詢失敗：${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // =========================================================================
  // 9. 事件綁定（按鈕點擊、M / Space / E 快捷鍵、分頁切回校時）
  // =========================================================================
  function bindEvents() {
    dom.nicknameInput.value = identity.nickname;
    dom.nicknameInput.addEventListener('input', () => {
      const val = dom.nicknameInput.value.trim().slice(0, 16);
      if (val) {
        identity.nickname = val;
        sessionStorage.setItem('classroom_tab_nickname', val);
      }
    });

    dom.btnRandomName.addEventListener('click', () => {
      const name = generateRandomNickname();
      identity.nickname = name;
      dom.nicknameInput.value = name;
      sessionStorage.setItem('classroom_tab_nickname', name);
    });

    dom.modeSelect.value = app.gameMode;
    dom.modeSelect.addEventListener('change', () => {
      app.gameMode = dom.modeSelect.value === 'cloud-sync' ? 'cloud-sync' : 'independent';
      localStorage.setItem('classroom_game_mode', app.gameMode);
      app.renderedPhaseKey = '';
      app.lastLbRound = null;
      updateSyncBadge();
      if (app.gameMode === 'independent') {
        prepareIndependentRound(false);
      } else {
        // 切入雲端同步時清除獨立局的 enrolledRoundId，確保本局進行中進站會停在等待畫面
        app.enrolledRoundId = Number.parseInt(sessionStorage.getItem('classroom_enrolled_round') || '0', 10) || null;
        refreshLeaderboardForCurrentMode();
        handlePhaseState();
        syncWithServer('mode_switch');
      }
    });

    dom.btnSound.addEventListener('click', () => {
      sfx.enabled = !sfx.enabled;
      dom.btnSound.textContent = sfx.enabled ? '🔊 音效開' : '🔇 音效關';
    });

    const handleIndependentStartAction = () => {
      sfx.ensureContext();
      if (!app.soloState || app.soloState.phase === 'IDLE') {
        startIndependentCountdown();
      } else if (app.soloState.phase === 'WAITING') {
        beginIndependentPlayingNow();
      } else {
        prepareIndependentRound(true);
      }
    };

    dom.btnReadyState.addEventListener('click', () => {
      if (app.gameMode === 'independent') {
        handleIndependentStartAction();
      } else {
        sfx.ensureContext();
        syncWithServer('manual_ready_click');
      }
    });

    dom.btnOverlayRestart.addEventListener('click', () => {
      if (app.gameMode === 'independent') {
        handleIndependentStartAction();
      }
    });

    // 雙按鈕操作：摸魚 +10 與 認真上課
    dom.btnSlack.addEventListener('click', handleSlackClick);
    dom.btnStudy.addEventListener('click', handleStudyClick);

    // 鍵盤快捷鍵：M 摸魚、Space 收起手機認真上課、E 搶彩蛋
    window.addEventListener('keydown', (e) => {
      if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
      if (e.code === 'KeyM') {
        e.preventDefault();
        if (!e.repeat) handleSlackClick();
      } else if (e.code === 'Space') {
        e.preventDefault();
        handleStudyClick();
      } else if (e.code === 'KeyE') {
        e.preventDefault();
        claimAnyActiveBonusByKey();
      }
    });

    dom.btnRefreshLb.addEventListener('click', () => {
      refreshLeaderboardForCurrentMode();
    });

    // D1 Modal
    dom.btnD1Inspector.addEventListener('click', openD1Inspector);
    dom.btnReloadD1.addEventListener('click', reloadD1Records);
    dom.btnCloseD1.addEventListener('click', () => (dom.d1Modal.hidden = true));
    dom.d1Modal.addEventListener('click', (e) => {
      if (e.target === dom.d1Modal) dom.d1Modal.hidden = true;
    });

    // 切回分頁時立即向 Worker 校正時間與階段
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        syncWithServer('visibility_resume');
      }
    });
    window.addEventListener('focus', () => {
      if (Date.now() - app.lastSyncAt > 1200) {
        syncWithServer('window_focus');
      }
    });

    if (simChannel) {
      simChannel.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'score_saved' && app.usingLocalSim) {
          if (app.gameMode === 'independent') {
            loadLeaderboard(0, '全站 TOP 10 排行', 'all');
          } else if (app.serverState && app.serverState.phase === 'RESULT') {
            loadLeaderboard(app.serverState.roundId, `第 #${app.serverState.roundId} 局結算排行`, 'round');
          }
        }
      });
    }
  }

  // =========================================================================
  // 10. 啟動
  // =========================================================================
  bindEvents();
  updateStatsUI();
  if (app.gameMode === 'independent') {
    prepareIndependentRound(false);
  }
  syncWithServer('init');
  setInterval(() => syncWithServer('periodic'), SYNC_INTERVAL_MS);
  requestAnimationFrame(frameLoop);
})();
