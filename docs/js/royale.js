// mangadle battle royale: the page. All game rules run on the room server (worker/src/game.js);
// this file shows the state it sends and passes on what the player does.

import CONFIG from "./config.js";
import { loadTitleList, buildIndex, search, highlightParts, MAX_RESULTS } from "./picker.js";

const params = new URLSearchParams(location.search);
const WORKER_URL = (params.has("api") ? params.get("api") : CONFIG.workerUrl || "").replace(/\/$/, "");
const HINTS = {
  cover: { label: "Cover", emoji: "🖼️" },
  summary: { label: "Summary", emoji: "📖" },
  characters: { label: "Characters", emoji: "😀" },
  tags: { label: "Tags", emoji: "🏷️" },
  creators: { label: "Author & artist", emoji: "✏️" },
};
const POOL_LABEL = { easy: "Easy", normal: "Normal", hard: "Hard", all: "Anything" };
const TYPES = [["manga", "Manga"], ["manhwa", "Manhwa"], ["manhua", "Manhua"]];
const ORIGIN_LABEL = { manga: "Manga (Japan)", manhwa: "Manhwa (Korea)", manhua: "Manhua (China)" };

const $ = (sel) => document.querySelector(sel);
const fmt = (n) => Number(n || 0).toLocaleString("en-US");
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Each tab is its own player (so you can test with two tabs), and a reload keeps your seat.
function myId() {
  let id = sessionStorage.getItem("mangadle:royale:player");
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now();
    sessionStorage.setItem("mangadle:royale:player", id);
  }
  return id;
}
const savedName = () => localStorage.getItem("mangadle:royale:name") || "";

// ------------------------------------------------------------------ state --
let ws = null;
let code = (params.get("room") || "").toUpperCase();
let state = null;
let clockOffset = 0;          // server clock minus ours
let titleList = [];
let index = [];
let indexRound = null;
let roundKey = null;          // rebuild the guess box when this changes
let lobbyBuilt = false;
let leaving = false;
let retries = 0;
const shownSpoilers = new Set();

const serverNow = () => Date.now() + clockOffset;
const me = () => state?.players.find((p) => p.id === myId());
const isHost = () => state && state.hostId === myId();

// ---------------------------------------------------------------- landing --
function showLanding(message = "") {
  leaving = true;
  if (ws) { try { ws.close(); } catch { /* already closed */ } ws = null; }
  state = null;
  lobbyBuilt = false;
  roundKey = null;
  document.body.dataset.view = "landing";
  const name = h("input", { type: "text", id: "name-input", maxlength: 20, placeholder: "Your name", value: savedName(), autocomplete: "off" });
  const codeInput = h("input", { type: "text", id: "code-input", maxlength: 4, placeholder: "Room code", value: code, autocomplete: "off", style: "text-transform: uppercase" });
  const status = h("p", { class: "muted small", role: "status" }, message);
  const say = (text, error = false) => { status.textContent = text; status.className = error ? "form-error" : "muted small"; };
  name.addEventListener("input", () => name.classList.remove("invalid"));
  const needName = () => {
    const n = name.value.trim();
    if (!n) { say("Pick a name first!", true); name.classList.add("invalid"); name.focus(); return null; }
    localStorage.setItem("mangadle:royale:name", n);
    return n;
  };
  const create = async () => {
    if (!needName()) return;
    if (!WORKER_URL) { say("The server isn't set up yet (workerUrl in config.js).", true); return; }
    say("Making a room...");
    try {
      const res = await fetch(`${WORKER_URL}/room`, { method: "POST" });
      const out = await res.json();
      if (!out.code) throw new Error(out.error || "no code");
      enterRoom(out.code);
    } catch (e) {
      say(`Couldn't make a room (${e.message}). Try again in a moment.`, true);
    }
  };
  const join = async () => {
    if (!needName()) return;
    const c = codeInput.value.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(c)) { say("Room codes are 4 letters.", true); return; }
    say("Looking for the room...");
    try {
      const res = await fetch(`${WORKER_URL}/room/${c}/info`);
      const info = await res.json();
      if (!res.ok) { say(`The server had a problem (${info.error || res.status}). Try again in a moment.`, true); return; }
      if (!info.active) { say(`There's no room called ${c} right now.`, true); return; }
      enterRoom(c);
    } catch {
      say("Couldn't reach the server. Try again in a moment.", true);
    }
  };
  $("#app").replaceChildren(h("section", { class: "panel landing" },
    h("h2", {}, "Battle royale"),
    h("p", { class: "muted" }, "Everyone guesses the same title at once while hints appear. The fastest correct guesses score the most, and every few rounds the lowest scorers are knocked out. Last one standing wins."),
    h("label", { class: "field-label", for: "name-input" }, "Name"),
    h("div", { class: "row" }, name),
    h("div", { class: "landing-actions" },
      h("button", { class: "btn primary", onclick: create }, "Create a room"),
      h("span", { class: "muted" }, "or"),
      h("form", { class: "row", onsubmit: (e) => { e.preventDefault(); join(); } }, codeInput, h("button", { class: "btn" }, "Join"))),
    status,
  ));
  if (code && savedName()) codeInput.focus(); else name.focus();
}

function enterRoom(c) {
  code = c.toUpperCase();
  history.replaceState(null, "", `?room=${code}${params.has("api") ? `&api=${encodeURIComponent(params.get("api"))}` : ""}`);
  leaving = false;
  retries = 0;
  buildRoomShell();
  connect();
}

// ------------------------------------------------------------- connection --
function connect() {
  const url = `${WORKER_URL.replace(/^http/, "ws")}/room/${code}`;
  setConn("Connecting...");
  ws = new WebSocket(url);
  ws.addEventListener("open", () => {
    retries = 0;
    setConn("");
    ws.send(JSON.stringify({ t: "join", playerId: myId(), name: savedName() || "Player" }));
  });
  ws.addEventListener("message", (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.t === "state") { clockOffset = msg.now - Date.now(); state = msg; render(); }
    else if (msg.t === "chat") addChat(msg.entry);
    else if (msg.t === "welcome") { $("#chat-log").replaceChildren(); msg.chat.forEach(addChat); }
    else if (msg.t === "error") toast(msg.error === "room is full" ? "That room is full." : msg.error);
    else if (msg.t === "closed") showLanding("The room closed because everyone left.");
  });
  ws.addEventListener("close", () => {
    if (leaving) return;
    if (retries >= 8) { showLanding("Lost connection to the room."); return; }
    const wait = Math.min(8000, 500 * 2 ** retries++);
    setConn("Reconnecting...");
    setTimeout(() => { if (!leaving) connect(); }, wait);
  });
}

const send = (msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function setConn(text) {
  const el = $("#conn");
  if (el) { el.textContent = text; el.hidden = !text; }
}

function toast(text) {
  const el = h("div", { class: "toast" }, text);
  document.body.append(el);
  setTimeout(() => el.remove(), 3500);
}

// ------------------------------------------------------------------ shell --
function buildRoomShell() {
  document.body.dataset.view = "room";
  const chatInput = h("input", { type: "text", id: "chat-input", maxlength: 200, placeholder: "Chat", autocomplete: "off" });
  $("#app").replaceChildren(
    h("div", { class: "conn", id: "conn", hidden: true }),
    h("div", { class: "royale" },
      h("section", { class: "stage" },
        h("div", { id: "stage-top" }),
        h("div", { id: "guess-area" }, h("div", { id: "guess-box" }), h("div", { id: "skip-box" }))),
      h("aside", { class: "side" },
        h("div", { class: "panel", id: "scoreboard" }),
        h("div", { class: "panel chat" },
          h("ul", { id: "chat-log", class: "chat-log" }),
          h("form", { class: "row", onsubmit: (e) => {
            e.preventDefault();
            const text = chatInput.value.trim();
            if (text) send({ t: "chat", text });
            chatInput.value = "";
          } }, chatInput, h("button", { class: "btn" }, "Send"))))),
  );
}

function addChat(entry) {
  const log = $("#chat-log");
  if (!log) return;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const li = entry.kind === "chat"
    ? h("li", {}, h("b", {}, entry.from), ": ", entry.text)
    : h("li", { class: `sys ${entry.kind}` }, entry.text);
  log.append(li);
  while (log.children.length > 120) log.firstChild.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ----------------------------------------------------------------- render --
function render() {
  if (!state || !$("#stage-top")) return;
  renderScoreboard();
  if (state.phase === "lobby") return renderLobby();
  lobbyBuilt = false;
  renderGame();
}

function renderScoreboard() {
  const box = $("#scoreboard");
  const players = state.players;
  const lobby = state.phase === "lobby";
  const alive = players.filter((p) => p.role === "player" && p.alive)
    .sort((a, b) => lobby ? a.name.localeCompare(b.name) : b.stage - a.stage || b.total - a.total);
  const out = players.filter((p) => p.role === "player" && !p.alive).sort((a, b) => (a.place || 99) - (b.place || 99));
  const spectators = players.filter((p) => p.role === "spectator");
  const row = (p) => {
    const tags = [];
    if (p.id === state.hostId) tags.push(h("span", { class: "host", title: "Host" }, "👑"));
    if (p.id === myId()) tags.push(h("span", { class: "you" }, "you"));
    if (!p.connected) tags.push(h("span", { class: "away" }, "away"));
    const status = state.phase === "round"
      ? (p.correct ? h("span", { class: "got", title: "Guessed it" }, "✓") : p.skip ? h("span", { class: "skipping", title: "Voted to skip" }, "⏭") : null)
      : null;
    return h("li", { class: `sb-row ${p.alive ? "" : "out"} ${p.id === myId() ? "me" : ""}` },
      h("div", { class: "sb-main" },
        h("span", { class: "sb-name" }, p.name, ...tags),
        status,
        lobby || !p.alive ? null : h("span", { class: "lives", title: `${p.lives} ${p.lives === 1 ? "life" : "lives"}` }, "♥".repeat(Math.max(0, p.lives))),
        lobby || !p.alive ? null : state.phase === "over"
          ? h("span", { class: "sb-score", title: "Total points" }, fmt(p.total))
          : h("span", { class: "sb-score", title: "Points since the last elimination" }, fmt(p.stage))),
      lobby ? null : h("div", { class: "sb-sub muted small" },
        p.alive ? `${fmt(p.total)} total` : `#${p.place ?? "?"}`,
        p.wrong.length && state.phase === "round" ? h("span", { class: "sb-wrong", title: p.wrong.join(", ") }, `✗ ${p.wrong[p.wrong.length - 1]}`) : null),
    );
  };
  box.replaceChildren(...[
    h("h3", { class: "section-label" }, lobby ? `Players (${alive.length}/${state.settings.maxPlayers})` : "Still in"),
    h("ul", { class: "sb-list" }, alive.map(row)),
    out.length ? h("h3", { class: "section-label" }, "Eliminated") : null,
    out.length ? h("ul", { class: "sb-list" }, out.map(row)) : null,
    spectators.length ? h("p", { class: "muted small" }, `Watching: ${spectators.map((p) => p.name).join(", ")}`) : null,
  ].filter(Boolean));
}

// ------------------------------------------------------------------ lobby --
const SETTING_FIELDS = [
  ["roundSeconds", "Round length (seconds)"],
  ["revealSeconds", "Seconds per hint"],
  ["roundsPerElimination", "Rounds per elimination"],
  ["lives", "Lives"],
  ["breakSeconds", "Break between rounds (seconds)"],
  ["maxPoints", "Points at the start of a round"],
  ["minPoints", "Points when time runs out"],
  ["orderStep", "Points lost per earlier correct guess"],
  ["guessLimit", "Guesses per round (0 = unlimited)"],
  ["lockoutSeconds", "Wait after a wrong guess (seconds)"],
  ["maxPlayers", "Max players"],
];

function renderLobby() {
  const top = $("#stage-top");
  $("#guess-box").replaceChildren();
  $("#skip-box").replaceChildren();
  roundKey = null;
  const link = `${location.origin}${location.pathname}?room=${state.code}`;
  if (!lobbyBuilt) {
    const host = isHost();
    const field = (key, label, value, extra = {}) => h("label", { class: "setting" },
      h("span", {}, label),
      h("input", { type: "number", "data-key": key, value, disabled: !host, ...extra,
        onchange: () => isHost() && sendSettings() }));
    top.replaceChildren(h("section", { class: "panel" },
      h("div", { class: "card-head" },
        h("div", {}, h("div", { class: "muted small" }, "Room code"), h("div", { class: "room-code" }, state.code)),
        h("button", { class: "btn", onclick: async () => {
          try { await navigator.clipboard.writeText(link); toast("Invite link copied"); } catch { prompt("Copy this link:", link); }
        } }, "Copy invite link")),
      h("h3", { class: "section-label" }, host ? "Settings" : "Settings (the host picks these)"),
      h("div", { class: "type-row", id: "types" },
        h("span", { class: "muted small" }, "Types:"),
        TYPES.map(([k, label]) => h("label", { class: "type-check" },
          h("input", { type: "checkbox", "data-origin": k, checked: state.settings.origins[k], disabled: !host,
            onchange: () => isHost() && sendSettings() }), ` ${label}`))),
      h("div", { class: "settings-grid", id: "settings" },
        field("odds.easy", "Easy pool odds (%): top 300", state.settings.odds.easy ?? 0, { min: 0, max: 100 }),
        field("odds.normal", "Normal pool odds (%)", state.settings.odds.normal, { min: 0, max: 100 }),
        field("odds.hard", "Hard pool odds (%)", state.settings.odds.hard, { min: 0, max: 100 }),
        field("odds.all", "Anything pool odds (%)", state.settings.odds.all, { min: 0, max: 100 }),
        SETTING_FIELDS.map(([k, label]) => field(k, label, state.settings[k]))),
      h("p", { class: "muted small", id: "length-estimate" }),
      h("div", { class: "row lobby-actions", id: "lobby-actions" }),
    ));
    lobbyBuilt = true;
  }
  // Keep the form in step with the server, except a field the host is typing in.
  for (const input of document.querySelectorAll("#settings input")) {
    if (document.activeElement === input) continue;
    const [a, b] = input.dataset.key.split(".");
    input.value = (b ? state.settings[a][b] : state.settings[a]) ?? 0;
    input.disabled = !isHost();
  }
  for (const box of document.querySelectorAll("#types input")) {
    box.checked = !!state.settings.origins[box.dataset.origin];
    box.disabled = !isHost();
  }
  const seated = state.players.filter((p) => p.role === "player" && p.connected).length;
  $("#length-estimate").textContent = lengthEstimate(Math.max(seated, 2));
  $("#lobby-actions").replaceChildren(isHost()
    ? h("button", { class: "btn primary", disabled: seated < 2, onclick: () => send({ t: "start" }) },
      seated < 2 ? "Waiting for at least 2 players" : `Start game (${seated} players)`)
    : h("p", { class: "muted" }, "Waiting for the host to start the game."));
}

function sendSettings() {
  const s = { odds: {}, origins: {} };
  for (const box of document.querySelectorAll("#types input")) s.origins[box.dataset.origin] = box.checked;
  if (!Object.values(s.origins).some(Boolean)) { toast("Keep at least one type"); render(); return; }
  for (const input of document.querySelectorAll("#settings input")) {
    const [a, b] = input.dataset.key.split(".");
    if (b) s[a][b] = Number(input.value); else s[a] = Number(input.value);
  }
  send({ t: "settings", settings: s });
}

// Most rounds a game can take: eliminations needed x lives x rounds per elimination.
function lengthEstimate(n) {
  const s = state.settings;
  let alive = n, events = 0;
  while (alive > 1) { alive -= alive >= 6 ? 2 : 1; events++; }
  const rounds = events * s.lives * s.roundsPerElimination;
  const minutes = Math.round((rounds * (s.roundSeconds + s.breakSeconds)) / 60);
  const mins = minutes <= 1 ? "about a minute" : `about ${minutes} minutes`;
  return `With ${n} players: at most ${rounds} round${rounds === 1 ? "" : "s"}, ${mins} (less when rounds end early).`;
}

// ------------------------------------------------------------------- game --
function renderGame() {
  const r = state.round;
  const top = $("#stage-top");
  if (!r) { top.replaceChildren(h("p", { class: "loading" }, "Loading the first title...")); return; }
  if (state.phase === "break") top.replaceChildren(renderReveal());
  else if (state.phase === "over") top.replaceChildren(renderFinal());
  else top.replaceChildren(renderRoundCard());
  renderGuessBox();
  renderSkipBox();
  tick();
}

function roundLine() {
  const r = state.round;
  const elim = state.phase === "over" ? "Game over"
    : state.phase === "round" && state.roundsUntilElimination === 1 ? "Elimination after this round"
      : state.phase === "break" && state.lastEliminated.length ? "Elimination round"
        : `Elimination in ${state.roundsUntilElimination - (state.phase === "round" ? 1 : 0)} rounds`;
  return h("div", { class: "muted small" }, `Round ${r.number} · `, h("span", { class: `pool pool-${r.pool}` }, POOL_LABEL[r.pool]), ` · ${elim}`);
}

function renderRoundCard() {
  const r = state.round;
  const header = h("div", { class: "card-head" },
    h("div", {}, roundLine(), h("h2", { class: "card-title" }, "Which series is this?")),
    state.phase === "round"
      ? h("div", { class: "worth" }, h("span", { class: "worth-num", id: "points-now" }, fmt(r.pointsNow)), h("span", { class: "muted small" }, "points if you get it now"))
      : null);
  const bar = state.phase === "round" ? h("div", { class: "timer" }, h("div", { class: "timer-fill", id: "timer-fill" })) : null;
  const b = r.basics || {};
  const info = h("div", { class: "info-grid" },
    infoItem("Origin", ORIGIN_LABEL[b.origin] || b.origin),
    infoItem("Format", b.format === "oneshot" ? "Oneshot" : "Series"),
    infoItem("Released", b.release),
    infoItem("Popularity", b.popularity ? `${fmt(b.popularity)} AniList users` : null),
    infoItem("Score", b.average_score ? `${b.average_score}%` : null),
    infoItem("Demographic", b.demographic),
    infoItem("Genres", b.genres));
  const hints = h("div", { class: "hint-panels" }, r.revealed.map((k) => renderHint(k, r.hints[k], false)));
  const progress = state.phase === "round"
    ? h("p", { class: "muted small" }, r.revealed.length < r.total ? `${r.revealed.length} of ${r.total} hints shown · next one soon` : `All ${r.total} hints shown`)
    : null;
  const paused = state.phase === "paused" ? h("div", { class: "banner" }, "Paused: everyone still in the game disconnected. The room closes in a minute unless someone comes back.") : null;
  return h("article", { class: "card" }, paused, header, bar, info, hints, progress);
}

function infoItem(label, value) {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return null;
  return h("div", { class: "info-item" }, h("span", { class: "info-label" }, label), h("span", { class: "info-value" }, Array.isArray(value) ? value.join(", ") : value));
}

function renderHint(key, data, showAnswer) {
  const def = HINTS[key];
  const box = (...kids) => h("section", { class: `hint hint-${key}` }, h("h4", {}, `${def.emoji} ${def.label}`), ...kids);
  if (!data) return box();
  if (key === "cover") return box(h("div", { class: "cover-wrap" }, h("img", { src: data.url, alt: "Blurred cover", class: showAnswer ? "cover" : "cover blurred" })));
  if (key === "summary") return box(h("p", { class: "prewrap" }, data.text));
  if (key === "tags") {
    return box(h("div", { class: "chips" }, data.items.map((tag, n) => {
      const id = `${state.round.number}:${n}`;
      if (tag.spoiler && !shownSpoilers.has(id) && !showAnswer) {
        return h("button", { class: "chip spoiler", onclick: () => { shownSpoilers.add(id); render(); } }, "Spoiler, click to show");
      }
      return h("span", { class: "chip" }, `${tag.name} `, h("span", { class: "rank" }, `${tag.rank}%`));
    })));
  }
  if (key === "creators") {
    return box(h("ul", { class: "plain" }, data.items.map((c) => h("li", {}, h("b", {}, c.name), c.native ? ` (${c.native})` : "", h("span", { class: "muted" }, ` · ${c.role}`)))));
  }
  if (key === "characters") {
    const group = (label, list) => list && list.length ? h("div", { class: "char-group" }, h("div", { class: "muted small" }, label), h("div", { class: "chips" }, list.map((c) => h("span", { class: "chip" }, c.name)))) : null;
    return box(group("Main", data.main), group("Supporting", data.supporting));
  }
  return box();
}

// Between rounds the answer takes the hint card's place, so it's the first thing on screen.
function renderReveal() {
  const r = state.round;
  const a = r.answer;
  const got = state.players.filter((p) => p.correct).sort((x, y) => y.points - x.points);
  const outNow = state.players.filter((p) => state.lastEliminated.includes(p.id));
  const mine = me();
  const iGotIt = got.some((p) => p.id === myId());
  return h("article", { class: `card reveal ${iGotIt ? "right" : "wrong"}` },
    roundLine(),
    h("div", { class: "reveal-banner" }, r.endedBy === "skip" ? "Skipped!" : got.length ? (iGotIt ? `You got it! +${fmt(mine.points)}` : `${got.length} got it`) : "Nobody got it"),
    h("div", { class: "reveal-body" },
      a.cover ? h("img", { class: "reveal-cover", src: a.cover, alt: "" }) : null,
      h("div", { class: "reveal-info" },
        h("div", { class: "reveal-title" }, a.title || a.romaji),
        a.romaji && a.romaji !== a.title ? h("div", { class: "muted" }, a.romaji) : null,
        a.url ? h("a", { href: a.url, target: "_blank", rel: "noopener", class: "small" }, "View on AniList") : null,
        got.length ? h("ul", { class: "plain got-list" }, got.map((p) => h("li", {}, h("span", {}, p.name), h("b", {}, `+${fmt(p.points)}`)))) : null)),
    outNow.length ? h("p", { class: "elim-note" }, `Eliminated: ${outNow.map((p) => `${p.name} (#${p.place})`).join(", ")}`) : null,
    h("p", { class: "muted", id: "next-in" }));
}

function renderFinal() {
  const r = state.round;
  const ranked = state.players.filter((p) => p.role === "player")
    .sort((a, b) => (a.place || 99) - (b.place || 99) || b.total - a.total);
  const podium = ranked.slice(0, 3);
  const medal = ["🥇", "🥈", "🥉"];
  return h("article", { class: "card final" },
    h("div", { class: "muted small" }, `Game over after ${r.number} round${r.number === 1 ? "" : "s"}`),
    h("h2", { class: "card-title" }, ranked[0] ? `${ranked[0].name} wins!` : "Game over"),
    h("div", { class: "podium" }, podium.map((p, k) => h("div", { class: `podium-spot spot-${k + 1}` },
      h("div", { class: "podium-medal" }, medal[Math.min(2, (p.place || k + 1) - 1)]),
      h("div", { class: "podium-name" }, p.name),
      h("div", { class: "podium-points" }, `${fmt(p.total)} total points`)))),
    h("table", { class: "board" },
      h("thead", {}, h("tr", {}, h("th", {}, "Place"), h("th", {}, "Player"), h("th", {}, "Total points"), h("th", {}, "Guessed"), h("th", {}, "Out in"))),
      h("tbody", {}, ranked.map((p) => h("tr", { class: p.id === myId() ? "me" : "" },
        h("td", {}, `#${p.place ?? "?"}`),
        h("td", {}, p.name),
        h("td", {}, fmt(p.total)),
        h("td", {}, String(p.correctCount)),
        h("td", {}, p.outRound ? `Round ${p.outRound}` : p.place === 1 ? "Winner" : "–"))))),
    h("p", { class: "muted small" }, `Last title: ${r.answer.title || r.answer.romaji}`),
    h("div", { class: "row spread" },
      h("span", { class: "muted", id: "lobby-in" }),
      isHost() ? h("button", { class: "btn primary", onclick: () => send({ t: "lobby" }) }, "Back to the lobby") : null));
}

function renderSkipBox() {
  const box = $("#skip-box");
  const mine = me();
  const living = state.players.filter((p) => p.role === "player" && p.alive && p.connected);
  if (state.phase === "round") {
    const guessing = living.filter((p) => !p.correct && !(state.settings.guessLimit && p.guesses >= state.settings.guessLimit));
    const votes = guessing.filter((p) => p.skip).length;
    const canVote = mine && guessing.some((p) => p.id === mine.id);
    box.replaceChildren(canVote
      ? h("button", { class: `btn skip-btn ${mine.skip ? "voted" : ""}`, onclick: () => send({ t: "skip" }) },
        mine.skip ? `Voted to skip (${votes} of ${guessing.length}) · tap to undo` : `Vote to skip this round (${votes} of ${guessing.length})`)
      : guessing.length ? h("p", { class: "muted small skip-count" }, `Skip votes: ${votes} of ${guessing.length}`) : "");
  } else if (state.phase === "break") {
    const ready = living.filter((p) => p.ready).length;
    const canVote = mine && living.some((p) => p.id === mine.id);
    box.replaceChildren(canVote
      ? h("button", { class: `btn skip-btn ${mine.ready ? "voted" : ""}`, onclick: () => send({ t: "skip" }) },
        mine.ready ? `Ready (${ready} of ${living.length}) · tap to undo` : `Ready for the next round (${ready} of ${living.length})`)
      : h("p", { class: "muted small skip-count" }, `Ready: ${ready} of ${living.length}`));
  } else {
    box.replaceChildren();
  }
}

// ---------------------------------------------------------------- guessing --
function renderGuessBox() {
  const box = $("#guess-box");
  const r = state.round;
  const mine = me();
  if (state.phase !== "round" || !mine) { box.replaceChildren(); roundKey = null; return; }
  if (mine.role === "spectator") { box.replaceChildren(h("p", { class: "panel muted" }, "You joined mid-game, so you're watching this one. You'll play in the next game.")); roundKey = null; return; }
  if (mine.correct) { box.replaceChildren(h("p", { class: "panel got-it" }, `You got it! +${fmt(mine.points)}`)); roundKey = null; return; }
  if (mine.fun) { box.replaceChildren(h("p", { class: "panel got-it" }, "You got it! (No points, you're out.)")); roundKey = null; return; }
  const outOfGuesses = state.settings.guessLimit && mine.guesses >= state.settings.guessLimit;
  if (outOfGuesses) { box.replaceChildren(h("p", { class: "panel muted" }, "No guesses left this round.")); roundKey = null; return; }

  const key = `${r.number}:${r.startedAt}`;
  if (roundKey !== key) {
    roundKey = key;
    if (indexRound !== key) {
      // Only the allowed types can come up, so only they are in the list.
      const allowed = state.settings.origins;
      const list = titleList.filter((e) => !e.o || allowed[e.o]);
      index = buildIndex(list, { titles: [], choices: r.choice ? [r.choice] : [] });
      indexRound = key;
    }
    box.replaceChildren(makePicker());
  }
  const note = $("#guess-note");
  if (note) {
    const left = state.settings.guessLimit ? `${state.settings.guessLimit - mine.guesses} guesses left. ` : "";
    note.textContent = mine.alive ? left : `${left}You're out, so guesses are just for fun.`;
  }
}

function makePicker() {
  const listId = "picker-list";
  const input = h("input", { type: "text", id: "guess-input", role: "combobox", "aria-expanded": "false", "aria-controls": listId, "aria-autocomplete": "list", placeholder: "Type part of a title, then pick it", autocomplete: "off" });
  const list = h("ul", { id: listId, class: "picker-list", role: "listbox", hidden: true });
  let hits = [];
  let active = -1;
  const close = () => { list.hidden = true; input.setAttribute("aria-expanded", "false"); active = -1; };
  const choose = (k) => {
    const hit = hits[k];
    if (!hit) return;
    if (serverNow() < (me()?.lockedUntil || 0)) { toast("Wait a moment after a wrong guess"); return; }
    send({ t: "guess", id: hit.entry.i, name: hit.entry.n });
    input.value = "";
    close();
  };
  const show = () => {
    const q = input.value;
    hits = search(index, q, MAX_RESULTS);
    active = hits.length ? 0 : -1;
    if (!q.trim()) { close(); return; }
    list.replaceChildren(...(hits.length ? hits.map((hit, k) => {
      const e = hit.entry;
      const marked = (text) => highlightParts(text, q).map((part) => part.hit ? h("mark", {}, part.text) : part.text);
      const sub = [];
      if (e.r && e.r !== e.n) sub.push(...marked(e.r));
      if (hit.matched && hit.matched !== e.n && hit.matched !== e.r) { if (sub.length) sub.push(" · "); sub.push("aka ", ...marked(hit.matched)); }
      return h("li", { id: `${listId}-${k}`, role: "option", "data-id": e.i, class: `picker-item ${k === active ? "active" : ""}`,
        onmousedown: (ev) => { ev.preventDefault(); choose(k); } },
      h("div", { class: "picker-name" }, ...marked(e.n)),
      sub.length ? h("div", { class: "picker-sub" }, ...sub) : null);
    }) : [h("li", { class: "picker-empty" }, input.value.trim().length < 2 ? "Keep typing..." : "No titles match")]));
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };
  const highlight = () => {
    [...list.children].forEach((li, k) => li.classList.toggle("active", k === active));
    list.children[active]?.scrollIntoView({ block: "nearest" });
  };
  input.addEventListener("input", show);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && hits.length) { e.preventDefault(); active = (active + 1) % hits.length; highlight(); }
    else if (e.key === "ArrowUp" && hits.length) { e.preventDefault(); active = (active - 1 + hits.length) % hits.length; highlight(); }
    else if (e.key === "Enter") { e.preventDefault(); if (active >= 0) choose(active); }
    else if (e.key === "Escape") close();
  });
  input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) close(); }, 150));
  setTimeout(() => input.focus(), 0);
  return h("div", { class: "panel guess-form" },
    h("div", { class: "picker" }, input, list),
    h("p", { class: "muted small", id: "guess-note" }),
    h("p", { class: "lockout small", id: "lockout", hidden: true }, "Wrong! Wait a second..."));
}

// ------------------------------------------------------------------ clock --
function tick() {
  if (!state || !state.round) return;
  const r = state.round;
  const now = serverNow();
  if (state.phase === "round") {
    const s = state.settings;
    const frac = Math.max(0, Math.min(1, (r.endsAt - now) / (s.roundSeconds * 1000)));
    const fill = $("#timer-fill");
    if (fill) fill.style.width = `${frac * 100}%`;
    const pts = $("#points-now");
    if (pts) {
      const before = state.players.filter((p) => p.alive && p.correct).length;
      pts.textContent = fmt(Math.max(s.minPoints, Math.round(s.minPoints + (s.maxPoints - s.minPoints) * frac - (s.orderStep ?? 100) * before)));
    }
    const lock = $("#lockout");
    if (lock) lock.hidden = !(me() && now < me().lockedUntil);
  }
  const next = $("#next-in");
  if (next && r.nextAt) next.textContent = `Next round in ${Math.max(0, Math.ceil((r.nextAt - now) / 1000))}...`;
  const lobby = $("#lobby-in");
  if (lobby && r.lobbyAt) lobby.textContent = `Back to the lobby in ${Math.max(0, Math.ceil((r.lobbyAt - now) / 1000))}...`;
}
setInterval(tick, 200);

// ------------------------------------------------------------------- boot --
async function boot() {
  titleList = await loadTitleList();
  if (!WORKER_URL) return showLanding("The server isn't set up yet (workerUrl in config.js).");
  if (code && savedName()) enterRoom(code);
  else showLanding();
}
boot();
