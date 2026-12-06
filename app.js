/**
 * app.js — main application: P2P mesh (PeerJS), media, chat, transcripts.
 *
 * Topology: full mesh for up to 3 participants.
 *  - Host creates a Peer whose ID encodes the room code.
 *  - Joiners connect to the host; the host tells them about other members
 *    so everyone holds a direct data connection + media call to everyone.
 *  - Signaling uses PeerJS's free public broker (0.peerjs.com). All media
 *    and data afterwards use WebRTC, with TURN when required.
 */

"use strict";

// ---------- Constants ----------
const APP_VERSION = "1.0.0";
const ID_PREFIX = "vcs2-local-";
const MAX_PEERS = 2;
const SESSION_KEY = "vcs2-session";
const GUEST_PAGE = "https://michaelpearcey.github.io/vcs2/";
const CF_TURN_URL = "https://masha-deepl-relay.mpearcey775.workers.dev/turn";

const JOIN_TIMEOUT_MS = 20000;
const THEME_KEY = "masha-theme";
const VOLUME_KEY = "masha-volume"; // remembered slider position (1 = 100%)
let peer = null;
let localStream = null;
let myName = "";
let myLang = "uk";
let roomCode = "";
let isHost = false;
let hostReady = false;
let sttEnabled = true;

let rejoining = false;
let rejoinAttempts = 0;
let joinTimeout = null;

/** peerId -> { conn, call, name, lang } */
const peers = new Map();

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const lobby = $("lobby");
const app = $("app");
const lobbyStatus = $("lobbyStatus");
const videoGrid = $("videoGrid");
const chatMessages = $("chatMessages");
const voiceMessages = $("voiceMessages");
const interimBar = $("interimBar");

// ================================================================
// Lobby
// ================================================================
document.querySelectorAll("#langToggle button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document
      .querySelectorAll("#langToggle button")
      .forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    myLang = btn.dataset.lang;
  });
});

let resumeRoomCode = null;
$("createBtn").addEventListener("click", () => enterRoom(null, resumeRoomCode));
$("joinBtn").addEventListener("click", () => {
  const code = $("joinInput").value.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) {
    lobbyStatus.textContent = "Enter a valid room code.";
    return;
  }
  enterRoom(code);
});
$("joinInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("joinBtn").click();
});

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), n => chars[n % chars.length]).join("");
}

$("versionBadge").textContent = `v${APP_VERSION}`;

// ---------- Colour themes ----------
// One colour pick generates the whole palette from its hue. Stored as
// "custom:#rrggbb"; saved preset names from older versions map to the
// closest colour so nobody loses their theme on upgrade.
const DEFAULT_THEME_HEX = "#4f8cff";
const LEGACY_THEMES = {
  midnight: "#4f8cff",
  ocean: "#2dd4bf",
  sunset: "#ff8a4f",
  forest: "#3ecf8e",
  light: "#4f8cff",
};

function hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function applyTheme(hex) {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) hex = DEFAULT_THEME_HEX;
  const { h, s, l } = hexToHsl(hex);
  // Tame extremes so any pick stays readable: backgrounds get a muted tint
  // of the hue, the accent keeps the colour's character but stays visible.
  const bgSat = Math.min(Math.max(s, 15), 35);
  const accentSat = Math.max(s, 55);
  const accentL = Math.min(Math.max(l, 48), 68);
  const set = (k, v) => document.body.style.setProperty(k, v);
  set("--bg", `hsl(${h}, ${bgSat}%, 8%)`);
  set("--bg-2", `hsl(${h}, ${Math.max(bgSat - 4, 12)}%, 12%)`);
  set("--bg-3", `hsl(${h}, ${Math.max(bgSat - 6, 10)}%, 17%)`);
  set("--border", `hsl(${h}, ${Math.max(bgSat - 8, 10)}%, 27%)`);
  set("--accent", `hsl(${h}, ${accentSat}%, ${accentL}%)`);
  set("--accent-2", `hsl(${(h + 45) % 360}, 85%, 70%)`);
  set("--accent-soft", `hsla(${h}, ${accentSat}%, ${accentL}%, 0.16)`);
  localStorage.setItem(THEME_KEY, `custom:${hex}`);
  document.querySelectorAll(".theme-wheel").forEach((input) => {
    if (input.value !== hex) input.value = hex;
  });
}

(function initTheme() {
  const saved = localStorage.getItem(THEME_KEY) || "";
  const hex = saved.startsWith("custom:")
    ? saved.slice(7)
    : LEGACY_THEMES[saved] || DEFAULT_THEME_HEX;
  applyTheme(hex);
})();
document.querySelectorAll(".theme-wheel").forEach((input) => {
  input.addEventListener("input", () => applyTheme(input.value));
});

// Brief non-blocking notification in the corner (#toast div in index.html).
let toastTimer = null;
function toast(message) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3000);
}



// Public no-signup TURN servers (static credentials, best-effort community
// services). Used only if the Cloudflare credentials fetch fails. WebRTC
// treats TURN as a last resort, so direct connections are always preferred.
const PUBLIC_TURN_SERVERS = [
  {
    urls: [
      "turn:openrelay.metered.ca:80",
      "turn:openrelay.metered.ca:443",
      "turn:openrelay.metered.ca:443?transport=tcp",
    ],
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: ["turn:freestun.net:3478"],
    username: "free",
    credential: "free",
  },
];

async function fetchTurnServers(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5500);
  let res;
  try { res = await fetch(url, {signal: ctrl.signal}); } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error(`TURN fetch ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list) || !list.length) throw new Error("empty TURN list");
  return list;
}

/**
 * STUN alone can't traverse strict NATs/CGNAT (common on mobile networks).
 * TURN relays, in order of preference: Cloudflare (via our worker),
 * then the public no-signup servers above.
 */
async function buildIceServers() {
  const servers = [
    {
      urls: [
        "stun:stun.l.google.com:19302",
        "stun:stun1.l.google.com:19302",
      ],
    },
  ];
  try {
    servers.push(...(await fetchTurnServers(CF_TURN_URL)));
    return servers;
  } catch (e) {
    console.warn("Cloudflare TURN unavailable, using community relays:", e);
  }

  servers.push(...PUBLIC_TURN_SERVERS);
  return servers;
}

async function enterRoom(code, reuseCode) {
  if (code === null && !hostReady) return;
  try {
    if (!audioCtx) audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  } catch { /* Video element audio is still available. */ }
  if (code === null) {
    setLobbyBusy(true, "Starting local audio…");
    try { await Captions.prepare(); } catch {
      setLobbyBusy(false, "The audio processor could not start. Open the local host page in Chrome or Edge and retry.");
      return;
    }
  }
  myName = $("nameInput").value.trim() || "Guest";
  isHost = code === null;
  roomCode = isHost ? (reuseCode || generateRoomCode()) : code;

  if (peer && !peer.destroyed) peer.destroy();

  if (!localStream) {
    setLobbyBusy(true, "Requesting camera & microphone… · Запит камери та мікрофона…");
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (e) {
      setLobbyBusy(false, "Camera/microphone access denied. · Доступ до камери/мікрофона заборонено.");
      return;
    }
  }

  setLobbyBusy(true, "Connecting… · З'єднання…");

  const peerOptions = { config: { iceServers: await buildIceServers() } };

  // Host claims the room-coded ID; joiners get a random ID.
  peer = isHost
    ? new Peer(ID_PREFIX + roomCode, peerOptions)
    : new Peer(peerOptions);

  peer.on("open", () => {
    if (isHost) {
      showApp();
    } else {
      setLobbyBusy(true, "Joining room… · Приєднання до кімнати…");
      connectToPeer(ID_PREFIX + roomCode, true);
      // If ICE can't get through (strict NAT/CGNAT), nothing errors — it
      // just hangs. Detect that and explain instead of spinning forever.
      clearTimeout(joinTimeout);
      joinTimeout = setTimeout(() => {
        if (app.classList.contains("hidden")) {
          setLobbyBusy(
            false,
            "Couldn't establish a connection (strict NAT/firewall?). Try again. · " +
              "Не вдалося встановити з'єднання. Спробуйте ще раз."
          );
        }
      }, JOIN_TIMEOUT_MS);
    }
  });

  const thisPeer = peer;
  peer.on("connection", handleIncomingConnection);
  peer.on("call", handleIncomingCall);

  peer.on("error", (err) => {
    const inApp = !app.classList.contains("hidden");
    if (err.type === "unavailable-id") {
      // After a refresh the broker can take a moment to free our old host ID.
      if (rejoining && rejoinAttempts < 5) {
        rejoinAttempts++;
        setLobbyBusy(true, `Rejoining room ${roomCode}… (${rejoinAttempts})`);
        setTimeout(() => enterRoom(null, roomCode), 1500);
        return;
      }
      setLobbyBusy(false, "Room code collision — try creating again.");
    } else if (err.type === "peer-unavailable") {
      // In-app this fires during host-reconnect attempts — the retry loop handles it.
      if (inApp) return;
      // Rejoining before the host is back — retry.
      if (rejoining && rejoinAttempts < 5) {
        rejoinAttempts++;
        setLobbyBusy(true, `Rejoining room ${roomCode}… (${rejoinAttempts})`);
        setTimeout(() => connectToPeer(ID_PREFIX + roomCode, true), 1500);
        return;
      }
      setLobbyBusy(false, "Room not found. Check the code. · Кімнату не знайдено. Перевірте код.");
    } else {
      console.error("Peer error:", err);
      if (!app.classList.contains("hidden")) {
        toast(`Connection error: ${err.type}`);
      } else {
        setLobbyBusy(false, `Connection error: ${err.type}`);
      }
    }
  });

  peer.on("disconnected", () => {
    // Reconnect to the broker (existing P2P links keep working regardless).
    if (peer === thisPeer && !peer.destroyed) peer.reconnect();
  });
}

function setLobbyBusy(busy, msg) {
  lobbyStatus.textContent = msg || "";
  $("createBtn").disabled = busy;
  $("joinBtn").disabled = busy;
  if (!busy && localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  if (!busy && peer) {
    const oldPeer = peer;
    peer = null;
    oldPeer.destroy();
  }
}

// ================================================================
// Connections (data)
// ================================================================
function connectToPeer(remoteId, thenShowApp) {
  if (peers.has(remoteId) || remoteId === peer.id) return;

  if (!peer || peer.destroyed) return;
  const conn = peer.connect(remoteId, {
    reliable: true,
    metadata: { name: myName, lang: myLang },
  });

  conn.on("open", () => {
    registerPeer(remoteId, conn);
    // Caller initiates the media call.
    const call = peer.call(remoteId, localStream, {
      metadata: { name: myName, lang: myLang },
    });
    wireCall(remoteId, call);
    if (thenShowApp) showApp();
  });

  conn.on("data", (msg) => handleData(conn, msg));
  conn.on("close", () => { if (peers.get(remoteId)?.conn === conn) removePeer(remoteId); });
  conn.on("error", () => { if (peers.get(remoteId)?.conn === conn) removePeer(remoteId); });
}

function handleIncomingConnection(conn) {
  if (peers.size >= MAX_PEERS) {
    conn.on("open", () => {
      conn.send({ type: "room-full" });
      setTimeout(() => conn.close(), 500);
    });
    return;
  }

  conn.on("open", () => {
    // Tell the newcomer about everyone else so they can complete the mesh.
    if (isHost) {
      const others = [...peers.keys()].filter((id) => id !== conn.peer);
      if (others.length) conn.send({ type: "peers", ids: others });
    }
    registerPeer(conn.peer, conn);
  });

  conn.on("data", (msg) => handleData(conn, msg));
  conn.on("close", () => { if (peers.get(conn.peer)?.conn === conn) removePeer(conn.peer); });
  conn.on("error", () => { if (peers.get(conn.peer)?.conn === conn) removePeer(conn.peer); });
}

function registerPeer(id, conn) {
  const meta = conn.metadata || {};
  const existing = peers.get(id) || {};
  peers.set(id, {
    ...existing,
    conn,
    name: meta.name || existing.name || "Guest",
    lang: meta.lang === "uk" ? "uk" : "en",
  });
  // Announce ourselves (metadata only flows one way).
  if (isHost) resetCaptions();
  conn.send({ type: "hello", name: myName, lang: myLang, captions: sttEnabled });
}

function removePeer(id) {
  const info = peers.get(id);
  if (!info) return;
  peers.delete(id);
  if (isHost) resetCaptions();
  if (info.call) info.call.close();
  const node = gainNodes.get(id);
  if (node) {
    try {
      node.source.disconnect();
      node.gain.disconnect();
    } catch {
      /* already disconnected */
    }
    gainNodes.delete(id);
  }
  const tile = document.getElementById(`tile-${id}`);
  if (tile) tile.remove();
  updateGridCount();
  addSystemMessage(`${info.name} left`);

  // If we lost the host (e.g. they refreshed), keep trying to reconnect —
  // the host reclaims the same room ID when they come back.
  if (!isHost && id === ID_PREFIX + roomCode) {
    interruptPendingCaptions();
    addSystemMessage("Host disconnected — waiting for them to return…");
    scheduleHostReconnect(0);
  }
}

function scheduleHostReconnect(attempt) {
  if (attempt >= 20) {
    addSystemMessage("Couldn't reach the host. Leave and rejoin when they're back.");
    return;
  }
  setTimeout(() => {
    if (!peer || peer.destroyed) return;
    if (peers.has(ID_PREFIX + roomCode)) return; // reconnected
    connectToPeer(ID_PREFIX + roomCode, false);
    scheduleHostReconnect(attempt + 1);
  }, 3000);
}

function broadcast(msg) {
  for (const { conn } of peers.values()) {
    if (conn && conn.open) conn.send(msg);
  }
}

// ================================================================
// Data protocol
// ================================================================
function handleData(conn, msg) {
  const id = conn.peer;
  const info = peers.get(id);
  const fromHost = !isHost && id === ID_PREFIX + roomCode;
  if (!msg || typeof msg !== "object" || info?.conn !== conn) return;
  switch (msg.type) {
    case "hello":
      const firstHello = typeof info.captions !== "boolean";
      info.name = String(msg.name || "Guest").slice(0, 24);
      info.lang = msg.lang === "uk" ? "uk" : "en";
      info.captions = msg.captions === true;
      const tag = document.getElementById("tile-" + id)?.querySelector(".name-tag");
      if (tag) tag.textContent = displayName(info);
      if (firstHello) addSystemMessage(info.name + " connected");
      syncCapture(id);
      break;
    case "consent":
      info.captions = msg.enabled === true;
      syncCapture(id);
      break;
    case "peers":
      if (fromHost && Array.isArray(msg.ids)) {
        msg.ids.slice(0, MAX_PEERS - 1).filter(p => typeof p === "string").forEach(p => connectToPeer(p, false));
      }
      break;
    case "chat":
      if (isHost && typeof msg.text === "string" && msg.text.trim()) {
        Captions.submit(id, "chat", msg.text.trim().slice(0, 500));
      }
      break;
    case "result":
      if (fromHost) showResult(msg);
      break;
    case "reset-pending":
      if (fromHost) interruptPendingCaptions();
      break;
    case "notice":
      if (fromHost && typeof msg.text === "string") addSystemMessage(msg.text.slice(0, 200));
      break;
    case "room-full":
      if (fromHost) { sessionStorage.removeItem(SESSION_KEY); alert("Room is full · Кімната заповнена"); location.reload(); }
      break;
  }
}

function shouldCapture(id) {
  if (!isHost || !peer || app.classList.contains("hidden")) return false;
  if (id === peer.id) return sttEnabled && localStream?.getAudioTracks()[0]?.enabled;
  return peers.get(id)?.captions === true;
}

function syncCapture(id) {
  if (!isHost || !peer) return;
  const stream = id === peer.id ? localStream : peers.get(id)?.stream;
  if (shouldCapture(id) && stream) {
    Captions.attach(id, stream).catch(() => addSystemMessage("Audio capture failed. Toggle captions to retry."));
  } else {
    Captions.detach(id);
  }
}

function resetCaptions() {
  Captions.reset();
  interruptPendingCaptions();
  broadcast({type: "reset-pending"});
  if (!peer) return;
  for (const id of [peer.id, ...peers.keys()]) syncCapture(id);
}

// ================================================================
// Media
// ================================================================
function handleIncomingCall(call) {
  if (!peers.get(call.peer)?.conn?.open) { call.close(); return; }
  call.answer(localStream);
  wireCall(call.peer, call);
}

function wireCall(id, call) {
  const existing = peers.get(id) || {};
  const meta = call.metadata || {};
  peers.set(id, {
    ...existing,
    call,
    name: existing.name || meta.name || "Guest",
    lang: existing.lang || meta.lang || "en",
  });

  call.on("stream", (stream) => {
    const info = peers.get(id);
    if (info?.call !== call) return;
    info.stream = stream;
    addVideoTile(id, stream, false);
    syncCapture(id);
  });
  call.on("close", () => { if (peers.get(id)?.call === call) removePeer(id); });
}

function addVideoTile(id, stream, isLocal) {
  let tile = document.getElementById(`tile-${id}`);
  if (!tile) {
    tile = document.createElement("div");
    tile.className = "video-tile";
    tile.id = `tile-${id}`;

    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    if (isLocal) {
      video.muted = true;
      video.classList.add("mirror");
    }
    const tag = document.createElement("div");
    tag.className = "name-tag";

    tile.appendChild(video);
    tile.appendChild(tag);
    if (!isLocal) tile.appendChild(buildVolumeControl(id));
    tile.appendChild(buildMicMeter(isLocal));
    videoGrid.appendChild(tile);
  }
  const video = tile.querySelector("video");
  video.srcObject = stream;
  if (!isLocal) wireTileAudio(id, stream, video);
  tile.querySelector(".name-tag").textContent = isLocal
    ? `${myName} (you)`
    : displayName(peers.get(id) || { name: "Guest", lang: "en" });
  updateGridCount();
}

// ---------- Per-participant volume (Web Audio gain, allows >100% boost) ----------
let audioCtx = null;
const gainNodes = new Map(); // peer id -> { source, gain }

function savedVolume() {
  const v = parseFloat(localStorage.getItem(VOLUME_KEY));
  return Number.isFinite(v) ? Math.min(Math.max(v, 0), 2) : 1;
}

/**
 * Route a remote stream through a GainNode so its volume is adjustable
 * independently of system volume — including boosting up to 200%. The
 * video element is muted (audio flows via Web Audio instead) but must
 * stay attached to the stream: Chrome won't feed a remote stream into
 * Web Audio unless a media element is also consuming it.
 */
function wireTileAudio(id, stream, video) {
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === "suspended") audioCtx.resume();

    const old = gainNodes.get(id);
    if (old) {
      try {
        old.source.disconnect();
        old.gain.disconnect();
      } catch {
        /* already disconnected */
      }
    }

    const source = audioCtx.createMediaStreamSource(stream);
    const gain = audioCtx.createGain();
    gain.gain.value = savedVolume();
    source.connect(gain);
    gain.connect(audioCtx.destination);
    // Tap the stream for the tile's mic meter (analysis only, no output).
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    gainNodes.set(id, { source, gain, analyser });
    startRemoteMeters();
    video.muted = true;
  } catch (e) {
    // No Web Audio — fall back to the element's own volume (capped at 100%).
    console.warn("Web Audio unavailable — volume capped at 100%:", e);
    video.muted = false;
    video.volume = Math.min(savedVolume(), 1);
  }
}

function buildVolumeControl(id) {
  const wrap = document.createElement("div");
  wrap.className = "volume-ctrl";
  wrap.title = "Volume for this person only · Гучність лише цієї людини";

  const label = document.createElement("span");
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = "200";
  slider.step = "5";

  const initial = Math.round(savedVolume() * 100);
  slider.value = String(initial);
  label.textContent = `🔊 ${initial}%`;

  slider.addEventListener("input", () => {
    const pct = Number(slider.value);
    const v = pct / 100;
    label.textContent = `${pct === 0 ? "🔇" : "🔊"} ${pct}%`;
    localStorage.setItem(VOLUME_KEY, String(v));
    const node = gainNodes.get(id);
    if (node) {
      node.gain.gain.value = v;
    } else {
      const vid = document.querySelector(`#tile-${id} video`);
      if (vid) vid.volume = Math.min(v, 1);
    }
  });

  wrap.appendChild(label);
  wrap.appendChild(slider);
  return wrap;
}

// Mic level meter on the local tile — shows whether your voice is actually
// registering (green = loud enough to count as speech, grey = below the
// speech threshold). Doubles as a diagnostic for quiet-mic problems.
function buildMicMeter(isLocal) {
  const wrap = document.createElement("div");
  wrap.className = isLocal ? "mic-meter" : "mic-meter remote";
  wrap.title = isLocal
    ? "Mic level — green means your voice is registering · Рівень мікрофона — зелений означає, що ваш голос чутно"
    : "Their mic level as it reaches you · Рівень їхнього мікрофона";
  const icon = document.createElement("span");
  icon.textContent = "🎙️";
  const bar = document.createElement("div");
  bar.className = "mic-meter-bar";
  const fill = document.createElement("div");
  fill.className = "mic-meter-fill";
  bar.appendChild(fill);
  wrap.appendChild(icon);
  wrap.appendChild(bar);
  return wrap;
}

function updateTileMeter(id, rms, speaking) {
  const fill = document.querySelector(`#tile-${id} .mic-meter-fill`);
  if (!fill) return;
  // sqrt scaling makes quiet speech visible instead of a sliver
  const pct = Math.min(100, Math.round(Math.sqrt(rms) * 250));
  fill.style.width = `${pct}%`;
  fill.classList.toggle("speaking", speaking);
}

function updateMicMeter(rms, speaking) {
  updateTileMeter("self", rms, speaking);
}

// Remote tiles get meters too — measured locally from the incoming audio,
// no network traffic. Lets you *see* "her mic is too quiet" instead of
// guessing why transcription is missing her.
let remoteMeterTimer = null;
function startRemoteMeters() {
  if (remoteMeterTimer) return;
  const buf = new Float32Array(512);
  remoteMeterTimer = setInterval(() => {
    for (const [id, node] of gainNodes) {
      if (!node.analyser) continue;
      node.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      updateTileMeter(id, rms, rms > 0.01);
    }
  }, 120);
}

function displayName(info) {
  const flag = info.lang === "uk" ? "🇺🇦" : "🇬🇧";
  return `${flag} ${info.name}`;
}

function updateGridCount() {
  videoGrid.dataset.count = String(videoGrid.children.length);
}

// ================================================================
// Main app UI
// ================================================================
function showApp() {
  clearTimeout(joinTimeout);
  lobby.classList.add("hidden");
  app.classList.remove("hidden");
  $("roomCode").textContent = roomCode;
  sessionStorage.setItem(
    SESSION_KEY,
    JSON.stringify({ name: myName, lang: myLang, roomCode, isHost, captions: sttEnabled })
  );
  rejoining = false;
  rejoinAttempts = 0;
  addVideoTile("self", localStream, true);
  if (audioCtx && !gainNodes.has("self")) {
    const source = audioCtx.createMediaStreamSource(localStream);
    const analyser = audioCtx.createAnalyser();
    source.connect(analyser);
    gainNodes.set("self", {source, analyser});
    startRemoteMeters();
  }
  if (isHost) syncCapture(peer.id);
  addSystemMessage(
    isHost
      ? `Room ${roomCode} created — use 📋 to copy the guest link.`
      : `Joined room ${roomCode}.`
  );
}

$("copyBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(GUEST_PAGE + "#room=" + roomCode);
    toast("Invite link copied · Посилання скопійовано");
  } catch {
    toast(`Room code: ${roomCode}`);
  }
});

$("micBtn").addEventListener("click", () => {
  const track = localStream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  if (isHost) syncCapture(peer.id);

  $("micBtn").classList.toggle("off", !track.enabled);
});

$("camBtn").addEventListener("click", () => {
  const track = localStream.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $("camBtn").classList.toggle("off", !track.enabled);
});

$("sttBtn").addEventListener("click", () => {
  sttEnabled = !sttEnabled;
  $("sttBtn").classList.toggle("off", !sttEnabled);
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({name: myName, lang: myLang, roomCode, isHost, captions: sttEnabled}));
  if (isHost) syncCapture(peer.id);
  broadcast({type: "consent", enabled: sttEnabled});
});

$("leaveBtn").addEventListener("click", () => {
  sessionStorage.removeItem(SESSION_KEY); // deliberate exit — don't auto-rejoin
  broadcast({ type: "bye" });
  if (peer) peer.destroy();
  if (localStream) localStream.getTracks().forEach((t) => t.stop());
  Captions.reset();

  location.reload();
});

// Panel minimise / maximise
document.querySelectorAll(".min-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const panel = $(btn.dataset.target);
    const minimised = panel.classList.toggle("minimised");
    btn.textContent = minimised ? "▢" : "—";
  });
});

// ================================================================
// Text chat
// ================================================================
$("chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("chatInput");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";

  if (isHost) {
    Captions.submit(peer.id, "chat", text);
  } else {
    const host = peers.get(ID_PREFIX + roomCode)?.conn;
    if (host?.open) host.send({type: "chat", text});
    else { input.value = text; toast("Waiting for the host · Очікування організатора"); }
  }
});

const MAX_MESSAGES = 60;
function trimMessages(container) {
  while (container.children.length > MAX_MESSAGES) container.firstChild.remove();
}

function showResult(msg) {
  if (!peer || typeof msg.text !== "string" || typeof msg.key !== "string") return;
  const container = msg.kind === "chat" ? chatMessages : voiceMessages;
  let el = document.getElementById("caption-" + msg.key);
  if (!el) {
    el = document.createElement("div");
    el.id = "caption-" + msg.key;
    el.className = "msg" + (msg.speaker === peer.id ? " mine" : "");
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.textContent = (msg.lang === "uk" ? "🇺🇦 " : "🇬🇧 ") + msg.name + " · " +
      new Date().toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"});
    const original = document.createElement("div");
    original.textContent = msg.text + (msg.uncertain ? " (unclear audio · нечіткий звук)" : "");
    const translated = document.createElement("div");
    translated.className = "translated";
    el.append(meta, original, translated);
    container.appendChild(el);
    trimMessages(container);
  }
  el.lastElementChild.textContent = msg.failed ? "Translation unavailable · Переклад недоступний" :
    (msg.translation === null ? "Translating… · Перекладаємо…" : "↳ " + msg.translation);
  el.lastElementChild.toggleAttribute("data-pending", msg.translation === null);
  scrollToBottom(container);
}

function interruptPendingCaptions() {
  document.querySelectorAll(".translated[data-pending]").forEach(el => {
    el.textContent = "Translation interrupted · Переклад перервано";
    el.removeAttribute("data-pending");
  });
}

function addSystemMessage(text) {
  for (const container of [chatMessages, voiceMessages]) {
    const el = document.createElement("div");
    el.className = "msg system";
    el.textContent = text;
    container.appendChild(el);
    trimMessages(container);
    scrollToBottom(container);
  }
}

function scrollToBottom(container) {
  container.scrollTop = container.scrollHeight;
}

// Clean up on tab close so peers get notified quickly.
window.addEventListener("beforeunload", () => {
  if (peer) peer.destroy();
});

// Auto-rejoin after a refresh (session survives per-tab reloads only).
(async function initialiseLobby() {
  const params = new URLSearchParams(location.hash.slice(1));
  const invited = params.get("room")?.toUpperCase();
  if (invited && /^[A-Z0-9]{8}$/.test(invited)) $("joinInput").value = invited;
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    try {
      const response = await fetch("./api/info", {cache: "no-store"});
      hostReady = response.ok && (await response.json()).ready === true;
    } catch { /* a static preview acts as a guest */ }
  }
  $("createBtn").classList.toggle("hidden", !hostReady);
  if (hostReady) {
    document.querySelector('[data-lang="en"]').click();
    document.querySelector(".join-row").classList.add("hidden");
    $("setupHint").textContent = "Both voices are captioned on this PC. Create a room and copy the invite link.";
  }

  const raw = sessionStorage.getItem(SESSION_KEY);
  if (!raw) return;
  let s;
  try {
    s = JSON.parse(raw);
  } catch {
    sessionStorage.removeItem(SESSION_KEY);
    return;
  }
  if ((s.isHost && !hostReady) || (invited && invited !== s.roomCode)) {
    sessionStorage.removeItem(SESSION_KEY);
    return;
  }
  $("nameInput").value = s.name;
  sttEnabled = s.captions !== false;
  $("sttBtn").classList.toggle("off", !sttEnabled);
  myLang = s.lang;
  document
    .querySelectorAll("#langToggle button")
    .forEach((b) => b.classList.toggle("active", b.dataset.lang === s.lang));
  rejoining = true;
  lobbyStatus.textContent = `Rejoining room ${s.roomCode}…`;
  if (s.isHost) {
    $("createBtn").textContent = "Resume room " + s.roomCode;
    resumeRoomCode = s.roomCode;
    lobbyStatus.textContent = "Click Resume to reconnect the microphone.";
  } else { enterRoom(s.roomCode); }
})();
