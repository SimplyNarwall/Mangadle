// mangadle battle royale: the rules of one room, with no Cloudflare-specific code.
//
// The Durable Object in room.js (and the local test server) gives a RoomGame:
//   send(connId, message)          deliver one message to one connection
//   loadTitle(pool, excludeIds, origins)   a promise of one banked title from that pool whose
//                                  origin is in origins (manga / manhwa / manhua), or null
//   now(), setTimer(fn, ms), clearTimer(handle)
// and calls connect / disconnect / message as players come and go.
// Players' browsers only ever see public state: the answer is sent when a round ends.

export const DEFAULT_SETTINGS = {
  odds: { easy: 0, normal: 70, hard: 20, all: 10 },   // easy = the 300 most popular titles
  origins: { manga: true, manhwa: true, manhua: true },
  roundSeconds: 45,
  revealSeconds: 5,
  maxPoints: 1000,
  minPoints: 500,
  orderStep: 100,             // each earlier correct guess this round takes this much off (never below minPoints)
  guessLimit: 0,              // 0 = unlimited
  lockoutSeconds: 1,
  roundsPerElimination: 3,
  lives: 1,
  breakSeconds: 15,
  maxPlayers: 12,
};

const LIMITS = {
  roundSeconds: [15, 180], revealSeconds: [2, 30], maxPoints: [100, 5000], minPoints: [0, 5000],
  orderStep: [0, 1000], guessLimit: [0, 20], lockoutSeconds: [0, 10], roundsPerElimination: [1, 10], lives: [1, 5],
  breakSeconds: [5, 60], maxPlayers: [2, 12],
};

export const POOLS = ["easy", "normal", "hard", "all"];
export const ORIGINS = ["manga", "manhwa", "manhua"];
export const HINT_COSTS = { cover: 150, summary: 100, characters: 75, tags: 50, creators: 50 };
const HOST_GRACE_MS = 15_000;      // a locked phone shouldn't move host
const LOBBY_GHOST_MS = 30_000;     // closed tabs drop off the lobby list
const EMPTY_CLOSE_MS = 60_000;     // no living player connected: close after a minute
const DOUBLE_ELIMINATION_AT = 6;   // while this many are alive, the bottom 2 lose a life
const CHAT_KEEP = 80;
const OVER_TO_LOBBY_MS = 15_000;   // the final leaderboard returns to the lobby on its own if the host doesn't

const clean = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export class RoomGame {
  constructor(code, io) {
    this.code = code;
    this.io = io;
    this.settings = structuredClone(DEFAULT_SETTINGS);
    this.players = new Map();        // playerId -> player
    this.conns = new Map();          // connId -> playerId
    this.hostId = null;
    this.phase = "lobby";            // lobby | round | break | paused | over
    this.round = null;
    this.roundNumber = 0;
    this.roundsSinceElimination = 0;
    this.used = new Set();           // titles this room has played, across games
    this.chat = [];
    this.lastEliminated = [];
    this.timers = {};
    this.joinOrder = 0;
    this.closed = false;
    this.pausedFrom = null;
  }

  // ------------------------------------------------------------ connections --
  connect(connId) {
    this.conns.set(connId, null);
  }

  disconnect(connId) {
    const pid = this.conns.get(connId);
    this.conns.delete(connId);
    const p = pid && this.players.get(pid);
    if (!p) return;
    if ([...this.conns.values()].includes(pid)) return;   // still open in another connection
    p.connected = false;
    p.leftAt = this.io.now();
    if (this.phase === "lobby") {
      this.timer(`ghost:${pid}`, LOBBY_GHOST_MS, () => {
        if (!p.connected && this.phase === "lobby") {
          this.players.delete(pid);
          if (this.hostId === pid) this.pickHost();
          this.broadcast();
        }
      });
    }
    if (pid === this.hostId) {
      this.timer("host", HOST_GRACE_MS, () => {
        const host = this.players.get(this.hostId);
        if (!host || !host.connected) { this.pickHost(); this.broadcast(); }
      });
    }
    this.checkPause();
    this.checkRoundOver();
    this.broadcast();
  }

  message(connId, raw) {
    let msg;
    try { msg = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "join") return this.join(connId, msg);
    const pid = this.conns.get(connId);
    const p = pid && this.players.get(pid);
    if (!p) return this.io.send(connId, { t: "error", error: "join first" });
    switch (msg.t) {
      case "chat": return this.onChat(p, msg);
      case "guess": return this.onGuess(p, msg);
      case "skip": return this.onSkip(p);
      case "settings": return this.onSettings(p, msg);
      case "start": return this.onStart(p);
      case "lobby": return this.onBackToLobby(p);
      case "ping": return this.io.send(connId, { t: "pong", now: this.io.now() });
    }
  }

  join(connId, msg) {
    const pid = clean(msg.playerId, 64);
    const name = clean(msg.name, 20) || "Player";
    if (!pid) return this.io.send(connId, { t: "error", error: "missing player id" });
    let p = this.players.get(pid);
    if (!p) {
      const seats = [...this.players.values()].filter((x) => x.role === "player").length;
      const midGame = this.phase !== "lobby";
      if (!midGame && seats >= this.settings.maxPlayers) {
        return this.io.send(connId, { t: "error", error: "room is full" });
      }
      p = {
        id: pid, name, order: this.joinOrder++, connected: true, leftAt: null,
        role: midGame ? "spectator" : "player",
        alive: !midGame, lives: this.settings.lives, stage: 0, total: 0, place: null,
        r: null,
      };
      this.players.set(pid, p);
      if (midGame) this.system(`${name} joined as a spectator`);
    } else {
      p.name = name;
    }
    const wasPaused = this.phase === "paused";
    p.connected = true;
    p.leftAt = null;
    this.clearTimer(`ghost:${pid}`);
    this.conns.set(connId, pid);
    if (!this.hostId || !this.players.has(this.hostId)) this.hostId = pid;
    if (this.phase === "paused" && p.role === "player" && p.alive) {
      // The host stays host if they come back; if they're gone, the first living player back takes over.
      const host = this.players.get(this.hostId);
      if (!host || !host.connected) this.hostId = pid;
      this.resume();
    }
    if (pid === this.hostId) this.clearTimer("host");
    this.io.send(connId, { t: "welcome", playerId: pid, code: this.code, chat: this.chat });
    if (!wasPaused) this.broadcast();
  }

  pickHost() {
    const rank = (p) => (p.role === "player" && p.alive ? 0 : p.role === "player" ? 1 : 2);
    const best = [...this.players.values()].filter((p) => p.connected)
      .sort((a, b) => rank(a) - rank(b) || a.order - b.order)[0];
    if (best && best.id !== this.hostId) {
      this.hostId = best.id;
      this.system(`${best.name} is now the host`);
    } else if (!best) {
      this.hostId = null;
    }
  }

  // ---------------------------------------------------------------- lobby --
  onSettings(p, msg) {
    if (p.id !== this.hostId || this.phase !== "lobby") return;
    const s = msg.settings || {};
    const next = structuredClone(this.settings);
    for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
      if (s[k] !== undefined && Number.isFinite(Number(s[k]))) next[k] = Math.round(Math.min(hi, Math.max(lo, Number(s[k]))));
    }
    if (next.minPoints > next.maxPoints) next.minPoints = next.maxPoints;
    if (s.odds) {
      const o = {};
      for (const k of POOLS) o[k] = Math.max(0, Math.min(100, Math.round(Number(s.odds[k]) || 0)));
      if (POOLS.some((k) => o[k] > 0)) next.odds = o;
    }
    if (s.origins) {
      const o = {};
      for (const k of ORIGINS) o[k] = !!s.origins[k];
      if (ORIGINS.some((k) => o[k])) next.origins = o;     // at least one type stays allowed
    }
    this.settings = next;
    for (const q of this.players.values()) q.lives = next.lives;
    this.broadcast();
  }

  onStart(p) {
    if (p.id !== this.hostId || this.phase !== "lobby") return;
    const seated = [...this.players.values()].filter((x) => x.role === "player" && x.connected);
    if (seated.length < 2) return this.io.send(this.connOf(p.id), { t: "error", error: "need at least 2 players" });
    for (const [id, q] of this.players) {
      if (!q.connected) { this.players.delete(id); continue; }
      Object.assign(q, { role: "player", alive: true, lives: this.settings.lives, stage: 0, total: 0, place: null, r: null, correctCount: 0, outRound: null });
    }
    this.roundNumber = 0;
    this.roundsSinceElimination = 0;
    this.lastEliminated = [];
    this.system("The game has started. Good luck!");
    this.startRound();
  }

  // The host takes the room back to the lobby after a game; it also happens on its own.
  onBackToLobby(p) {
    if (p.id !== this.hostId || this.phase !== "over") return;
    this.backToLobby();
  }

  backToLobby() {
    if (this.phase !== "over") return;
    this.clearTimer("toLobby");
    this.phase = "lobby";
    this.round = null;
    for (const [id, q] of this.players) {
      if (!q.connected) { this.players.delete(id); continue; }
      Object.assign(q, { role: "player", alive: true, lives: this.settings.lives, stage: 0, total: 0, place: null, r: null, correctCount: 0, outRound: null });
    }
    if (!this.players.size) this.closeSoon();
    this.broadcast();
  }

  // --------------------------------------------------------------- rounds --
  async startRound() {
    if (this.loading) return;
    this.loading = true;
    this.clearRoundTimers();
    const pool = this.pickPool();
    try {
      await this.loadAndBegin(pool);
    } finally {
      this.loading = false;
    }
  }

  async loadAndBegin(pool) {
    const origins = ORIGINS.filter((k) => this.settings.origins[k]);
    // The picked pool first; if it has nothing left (or nothing of the allowed types), the others.
    const order = [pool, ...["normal", "easy", "hard", "all"].filter((p) => p !== pool)];
    let title = null;
    let used = pool;
    for (const p of order) {
      title = await this.io.loadTitle(p, [...this.used], origins);
      if (title) { used = p; break; }
    }
    if (!title) {
      // Everything has been seen: allow repeats rather than stop the game.
      this.used.clear();
      for (const p of order) {
        title = await this.io.loadTitle(p, [], origins);
        if (title) { used = p; break; }
      }
    }
    if (this.closed) return;
    if (this.phase === "paused") { this.pausedFrom = "break"; return; }   // resume() will load another
    if (!title) {
      this.phase = "lobby";
      this.system("No banked titles match these settings (check the allowed types), so the game can't start.");
      return this.broadcast();
    }
    this.used.add(title.anilist_id);
    this.roundNumber += 1;
    this.beginRound(title, used);
  }

  beginRound(title, pool) {
    const now = this.io.now();
    const order = this.hintOrder(title);
    this.round = {
      number: this.roundNumber, pool, title, order, revealed: [],
      startedAt: now, endsAt: now + this.settings.roundSeconds * 1000,
    };
    for (const q of this.players.values()) {
      q.r = { correct: false, points: 0, guesses: 0, wrong: [], lockedUntil: 0, skip: false, fun: false };
    }
    this.phase = "round";
    order.forEach((key, n) => {
      this.timer(`reveal${n}`, (n + 1) * this.settings.revealSeconds * 1000, () => {
        this.round.revealed.push(key);
        this.broadcast();
      });
    });
    this.timer("roundEnd", this.settings.roundSeconds * 1000, () => this.endRound("time"));
    this.broadcast();
  }

  pickPool() {
    const o = this.settings.odds;
    const total = POOLS.reduce((a, k) => a + (o[k] || 0), 0);
    let x = Math.random() * total;
    for (const k of POOLS) { if ((x -= o[k] || 0) < 0) return k; }
    return "normal";
  }

  // Random order, cheaper hints a little more likely to come first (weight 1 / sqrt(cost)).
  hintOrder(title) {
    const left = Object.keys(HINT_COSTS).filter((k) => hintAvailable(title, k));
    const out = [];
    while (left.length) {
      const w = left.map((k) => 1 / Math.sqrt(HINT_COSTS[k]));
      let x = Math.random() * w.reduce((a, b) => a + b, 0);
      let i = 0;
      while ((x -= w[i]) > 0 && i < left.length - 1) i++;
      out.push(left.splice(i, 1)[0]);
    }
    return out;
  }

  // Worth more the sooner you get it, and less for each living player who got it before you,
  // so being first by a hair beats being second by a hair. Never below minPoints.
  pointsNow() {
    const { maxPoints, minPoints, roundSeconds, orderStep } = this.settings;
    const left = Math.max(0, this.round.endsAt - this.io.now()) / (roundSeconds * 1000);
    const before = [...this.players.values()].filter((p) => p.alive && p.r && p.r.correct).length;
    return Math.max(minPoints, Math.round(minPoints + (maxPoints - minPoints) * left - (orderStep || 0) * before));
  }

  onGuess(p, msg) {
    if (this.phase !== "round" || p.role !== "player" || !p.r) return;
    const r = p.r;
    const now = this.io.now();
    if (r.correct || r.fun || now < r.lockedUntil) return;
    if (this.settings.guessLimit && r.guesses >= this.settings.guessLimit) return;
    const id = Number(msg.id);
    if (!Number.isInteger(id)) return;
    r.guesses += 1;
    if (id === this.round.title.anilist_id) {
      if (p.alive) {
        r.points = this.pointsNow();       // before marking correct, so you don't count against yourself
        r.correct = true;
        p.correctCount = (p.correctCount || 0) + 1;
        p.stage += r.points;
        p.total += r.points;
        this.system(`${p.name} guessed correctly! (+${r.points})`, "correct");
      } else {
        r.fun = true;
        this.system(`${p.name} (out) guessed it too`, "correct");
      }
    } else {
      const name = clean(msg.name, 120) || "a wrong title";
      r.wrong.push(name);
      r.lockedUntil = now + this.settings.lockoutSeconds * 1000;
      this.system(`${p.name} guessed ${name}`, "wrong");
    }
    if (!this.checkRoundOver()) this.broadcast();
  }

  onSkip(p) {
    if (this.phase === "break") return this.onSkipBreak(p);
    if (this.phase !== "round" || !this.stillGuessing(p)) return;
    p.r.skip = !p.r.skip;
    if (p.r.skip) this.system(`${p.name} voted to skip`);
    if (!this.checkRoundOver()) this.broadcast();
  }

  // During the answer screen: once every living, connected player is ready, the next round starts.
  onSkipBreak(p) {
    if (!(p.role === "player" && p.alive && p.connected)) return;
    p.ready = !p.ready;
    const living = [...this.players.values()].filter((q) => q.role === "player" && q.alive && q.connected);
    if (living.length && living.every((q) => q.ready)) {
      this.clearTimer("break");
      this.system("Everyone's ready, next round!");
      this.startRound();
      return;
    }
    this.broadcast();
  }

  // A living, connected player who could still get this round.
  stillGuessing(p) {
    return p.role === "player" && p.alive && p.connected && p.r && !p.r.correct
      && !(this.settings.guessLimit && p.r.guesses >= this.settings.guessLimit);
  }

  checkRoundOver() {
    if (this.phase !== "round") return false;
    const living = [...this.players.values()].filter((p) => p.role === "player" && p.alive && p.connected);
    if (!living.length) return false;                     // the pause handles this
    const guessing = living.filter((p) => this.stillGuessing(p));
    if (!guessing.length) { this.endRound("done"); return true; }
    if (guessing.every((p) => p.r.skip)) { this.endRound("skip"); return true; }
    return false;
  }

  endRound(why) {
    if (this.phase !== "round") return;
    this.clearRoundTimers();
    if (why === "skip") this.system("Round skipped");
    this.round.revealed = [...this.round.order];
    this.round.answerShown = true;
    for (const q of this.players.values()) q.ready = false;
    this.round.endedBy = why;
    this.roundsSinceElimination += 1;
    this.lastEliminated = [];
    if (this.roundsSinceElimination >= this.settings.roundsPerElimination) {
      this.roundsSinceElimination = 0;
      this.eliminate();
    }
    const alive = [...this.players.values()].filter((p) => p.role === "player" && p.alive);
    if (alive.length <= 1) {
      if (alive[0]) { alive[0].place = 1; this.system(`${alive[0].name} wins!`); }
      this.phase = "over";
      this.round.lobbyAt = this.io.now() + OVER_TO_LOBBY_MS;
      this.timer("toLobby", OVER_TO_LOBBY_MS, () => this.backToLobby());
      return this.broadcast();
    }
    this.phase = "break";
    this.round.nextAt = this.io.now() + this.settings.breakSeconds * 1000;
    this.timer("break", this.settings.breakSeconds * 1000, () => this.startRound());
    this.broadcast();
  }

  // The lowest stage score loses a life (bottom 2 while 6+ are alive). Everyone tied for the
  // cutoff loses one, unless that's every living player, in which case nobody does.
  eliminate() {
    const alive = [...this.players.values()].filter((p) => p.role === "player" && p.alive);
    const n = alive.length >= DOUBLE_ELIMINATION_AT ? 2 : 1;
    const sorted = [...alive].sort((a, b) => a.stage - b.stage);
    const cutoff = sorted[Math.min(n, sorted.length) - 1].stage;
    const hit = alive.filter((p) => p.stage <= cutoff);
    if (hit.length === alive.length) {
      this.system("Everyone tied at the bottom, so nobody loses a life");
    } else {
      const out = [];
      for (const p of hit) {
        p.lives -= 1;
        if (p.lives <= 0) { p.alive = false; out.push(p); }
        else this.system(`${p.name} loses a life (${p.lives} left)`, "elim");
      }
      const place = alive.length - out.length + 1;
      for (const p of out) { p.place = place; p.outRound = this.roundNumber; this.system(`${p.name} is eliminated (#${place})`, "elim"); }
      this.lastEliminated = out.map((p) => p.id);
    }
    for (const p of alive) p.stage = 0;
  }

  // ------------------------------------------------------------ pausing --
  checkPause() {
    if (!["round", "break"].includes(this.phase)) {
      if (this.phase === "lobby" && ![...this.players.values()].some((p) => p.connected)) this.closeSoon();
      if (this.phase === "over" && ![...this.players.values()].some((p) => p.connected)) this.closeSoon();
      return;
    }
    const livingConnected = [...this.players.values()].some((p) => p.role === "player" && p.alive && p.connected);
    if (livingConnected) return;
    this.pausedFrom = this.phase;
    this.clearRoundTimers();
    this.phase = "paused";
    this.system("Everyone still in the game has disconnected. Waiting 1 minute for someone to come back.");
    this.timer("close", EMPTY_CLOSE_MS, () => this.close());
  }

  closeSoon() {
    this.timer("close", EMPTY_CLOSE_MS, () => {
      if (![...this.players.values()].some((p) => p.connected)) this.close();
    });
  }

  resume() {
    this.clearTimer("close");
    const from = this.pausedFrom;
    this.pausedFrom = null;
    this.system("Welcome back! The game continues.");
    if (from === "round" && this.round) {
      // Restart the paused round from the beginning, undoing any points it gave out.
      for (const p of this.players.values()) {
        if (p.r && p.r.points) { p.stage -= p.r.points; p.total -= p.r.points; }
        if (p.r && p.r.correct) p.correctCount = Math.max(0, (p.correctCount || 1) - 1);
      }
      this.beginRound(this.round.title, this.round.pool);
    } else {
      this.phase = "break";
      this.startRound();
    }
  }

  close() {
    this.closed = true;
    for (const connId of this.conns.keys()) this.io.send(connId, { t: "closed" });
    for (const k of Object.keys(this.timers)) this.clearTimer(k);
    this.io.onClose?.();
  }

  // ----------------------------------------------------------------- chat --
  onChat(p, msg) {
    const text = clean(msg.text, 200);
    if (!text) return;
    this.push({ kind: "chat", from: p.name, playerId: p.id, text, at: this.io.now() });
  }

  system(text, kind = "system") {
    this.push({ kind, text, at: this.io.now() });
  }

  push(entry) {
    this.chat.push(entry);
    if (this.chat.length > CHAT_KEEP) this.chat.shift();
    for (const [connId, pid] of this.conns) if (pid) this.io.send(connId, { t: "chat", entry });
  }

  // --------------------------------------------------------------- state --
  publicState() {
    const r = this.round;
    const showAnswer = r && (this.phase === "break" || this.phase === "over");
    const players = [...this.players.values()].sort((a, b) => a.order - b.order).map((p) => ({
      id: p.id, name: p.name, connected: p.connected, role: p.role, alive: p.alive, lives: p.lives,
      stage: p.stage, total: p.total, place: p.place,
      correctCount: p.correctCount || 0, outRound: p.outRound ?? null,
      correct: !!p.r?.correct, fun: !!p.r?.fun, points: p.r?.points || 0, wrong: p.r?.wrong || [],
      guesses: p.r?.guesses || 0, lockedUntil: p.r?.lockedUntil || 0, skip: !!p.r?.skip, ready: !!p.ready,
    }));
    let round = null;
    if (r) {
      const t = r.title;
      const hints = {};
      for (const k of r.revealed) hints[k] = t.hints[k];
      round = {
        number: r.number, pool: r.pool, startedAt: r.startedAt, endsAt: r.endsAt, nextAt: r.nextAt || null,
        lobbyAt: this.phase === "over" ? r.lobbyAt || null : null,
        revealed: r.revealed, total: r.order.length, basics: t.revealed, hints,
        // Easy and normal titles are already in everyone's dropdown.
        choice: r.pool === "normal" || r.pool === "easy" ? null : choiceEntry(t),
        answer: showAnswer ? t.answer : null,
        endedBy: showAnswer ? r.endedBy : null,
        pointsNow: this.phase === "round" ? this.pointsNow() : null,
      };
    }
    return {
      t: "state", code: this.code, phase: this.phase, hostId: this.hostId, settings: this.settings,
      now: this.io.now(), players, round,
      roundsUntilElimination: this.settings.roundsPerElimination - this.roundsSinceElimination,
      lastEliminated: this.lastEliminated,
    };
  }

  broadcast() {
    if (this.closed) return;
    const state = this.publicState();
    for (const [connId, pid] of this.conns) if (pid) this.io.send(connId, state);
  }

  connOf(pid) {
    for (const [c, p] of this.conns) if (p === pid) return c;
    return null;
  }

  // -------------------------------------------------------------- timers --
  timer(name, ms, fn) {
    this.clearTimer(name);
    this.timers[name] = this.io.setTimer(() => { delete this.timers[name]; fn(); }, ms);
  }

  clearTimer(name) {
    if (this.timers[name] !== undefined) { this.io.clearTimer(this.timers[name]); delete this.timers[name]; }
  }

  clearRoundTimers() {
    for (const k of Object.keys(this.timers)) {
      if (k.startsWith("reveal") || k === "roundEnd" || k === "break") this.clearTimer(k);
    }
  }
}

export function hintAvailable(title, key) {
  const h = title.hints?.[key];
  if (!h) return false;
  if (key === "cover") return !!h.url;
  if (key === "summary") return !!h.text;
  if (key === "tags" || key === "creators") return !!(h.items && h.items.length);
  if (key === "characters") return !!((h.main && h.main.length) || (h.supporting && h.supporting.length));
  return false;
}

// The answer's dropdown entry, so hard and all-pool answers can be guessed.
// (Sent at round start; the browser merges it into the list it already has.)
export function choiceEntry(t) {
  const a = t.answer || {};
  const n = a.title || a.romaji;
  const r = a.romaji && a.romaji !== n ? a.romaji : undefined;
  const al = (a.accepted_aliases || []).filter((x) => x !== n && x !== r);
  return { i: t.anilist_id, n, r, a: al, p: t.revealed?.popularity || 0, o: t.revealed?.origin };
}
