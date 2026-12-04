// One battle royale room = one Durable Object, named by its 4-letter code.
// The game rules live in game.js; this file only connects them to WebSockets, timers and D1.

import { RoomGame } from "./game.js";

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.game = null;
    this.sockets = new Map();   // connection id -> WebSocket
    this.nextConn = 1;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const code = url.searchParams.get("code") || "";

    if (url.pathname.endsWith("/info")) {
      const players = this.game && !this.game.closed ? [...this.game.players.values()].filter((p) => p.connected).length : 0;
      return Response.json({ active: players > 0, players, phase: this.game?.phase || null });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected a WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    if (!this.game || this.game.closed) this.game = this.makeGame(code);
    const id = this.nextConn++;
    this.sockets.set(id, server);
    this.game.connect(id);

    server.addEventListener("message", (e) => {
      try { this.game?.message(id, e.data); } catch (err) { console.error("message failed", err); }
    });
    const gone = () => {
      if (this.sockets.delete(id)) {
        try { this.game?.disconnect(id); } catch (err) { console.error("disconnect failed", err); }
      }
    };
    server.addEventListener("close", gone);
    server.addEventListener("error", gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  makeGame(code) {
    return new RoomGame(code, {
      send: (id, msg) => {
        const ws = this.sockets.get(id);
        if (!ws) return;
        try { ws.send(JSON.stringify(msg)); } catch { /* socket already closing */ }
      },
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(() => {
        try { fn(); } catch (err) { console.error("timer failed", err); }
      }, ms),
      clearTimer: (handle) => clearTimeout(handle),
      loadTitle: (pool, exclude, origins) => loadTitle(this.env, pool, exclude, origins),
      onClose: () => {
        const open = [...this.sockets.values()];
        this.sockets.clear();
        this.game = null;
        for (const ws of open) { try { ws.close(1000, "room closed"); } catch { /* already closed */ } }
      },
    });
  }
}

// One random banked title from a pool, of an allowed type, skipping titles this room has already
// played. "easy" is the normal pool's EASY_RANK most popular titles. (D1 allows 100 parameters
// per query, so only the most recent 90 played titles are excluded.)
const EASY_RANK = 300;
const ALL_ORIGINS = ["manga", "manhwa", "manhua"];

async function loadTitle(env, pool, exclude, origins = ALL_ORIGINS) {
  const where = [];
  const args = [];
  if (pool === "easy") { where.push("pool = 'normal' AND rank IS NOT NULL AND rank <= ?"); args.push(EASY_RANK); }
  else { where.push("pool = ?"); args.push(pool); }
  const allowed = origins.filter((o) => ALL_ORIGINS.includes(o));
  if (allowed.length && allowed.length < ALL_ORIGINS.length) {
    where.push(`origin IN (${allowed.map(() => "?").join(",")})`);
    args.push(...allowed);
  }
  const ids = exclude.slice(-90);
  if (ids.length) { where.push(`anilist_id NOT IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
  const row = await env.DB.prepare(`SELECT data FROM bank WHERE ${where.join(" AND ")} ORDER BY RANDOM() LIMIT 1`)
    .bind(...args).first();
  return row ? JSON.parse(row.data) : null;
}
