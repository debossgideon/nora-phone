// Nora phone app: sends commands to the laptop through the cloud, shows replies,
// answers Nora's questions, and shows tasks and alerts. No libraries, no trackers.
"use strict";

const CFG = window.NORA_CLOUD || null;
const $ = (id) => document.getElementById(id);
const STORE = "nora.session";
const ONLINE_S = 90;
const STATUS_WORDS = { listening: "Listening", thinking: "Working…", speaking: "Speaking", asleep: "Paused", starting: "Starting…" };
const FEED_ICONS = { alert: "🔔", reminder: "⏰", briefing: "☀️", stranger: "🚫" };
const CHIPS = ["Brief me", "What's on my list", "What did I miss", "Read the screen", "Lock my computer"];

let session = JSON.parse(localStorage.getItem(STORE) || "null");
let email = "";
let tab = "chat";
let speakReplies = localStorage.getItem("nora.speak") === "1";
let spoken = new Set(JSON.parse(localStorage.getItem("nora.spoken") || "[]"));
let seenFeed = Number(localStorage.getItem("nora.seenFeed") || 0);
let pending = [];   // optimistic messages not yet confirmed by the server
let lastCommands = [];
let timer = null;

function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function flash(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(flash.t); flash.t = setTimeout(() => t.classList.remove("show"), 2200); }
function show(id) { for (const s of ["setup", "signin", "app"]) $(s).hidden = s !== id; }
function time(ts) { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
function when(ts) {
  const d = new Date(ts), now = new Date();
  const day = d.toDateString() === now.toDateString() ? "Today" : d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
  return `${day} · ${time(ts)}`;
}

// --- cloud --------------------------------------------------------------------
function saveSession(s) { session = s; s ? localStorage.setItem(STORE, JSON.stringify(s)) : localStorage.removeItem(STORE); }

async function call(method, path, { params, body, prefer, auth = true } = {}, retried = false) {
  const url = new URL(CFG.url + path);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
  const headers = { apikey: CFG.key, "Content-Type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  if (auth) {
    if (!session) throw new Error("signed out");
    if (session.expires_at - Date.now() / 1000 < 60 && !retried) await refresh();
    headers.Authorization = `Bearer ${session.access_token}`;
  }
  const r = await fetch(url, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  if (r.status === 401 && auth && !retried) { await refresh(); return call(method, path, { params, body, prefer, auth }, true); }
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error((data && (data.msg || data.message || data.error_description)) || `Error ${r.status}`);
  return data;
}

function takeSession(data) {
  saveSession({ access_token: data.access_token, refresh_token: data.refresh_token,
                expires_at: Date.now() / 1000 + (data.expires_in || 3600), email: data.user?.email || email });
}

async function refresh() {
  try { takeSession(await call("POST", "/auth/v1/token", { params: { grant_type: "refresh_token" }, body: { refresh_token: session.refresh_token }, auth: false })); }
  catch (e) { saveSession(null); show("signin"); throw e; }
}

const db = {
  select: (t, params) => call("GET", `/rest/v1/${t}`, { params: { select: "*", ...params } }),
  insert: (t, row) => call("POST", `/rest/v1/${t}`, { body: row, prefer: "return=representation" }),
  update: (t, params, values) => call("PATCH", `/rest/v1/${t}`, { params, body: values, prefer: "return=representation" }),
};

// --- sign in --------------------------------------------------------------------
$("emailForm").onsubmit = async (ev) => {
  ev.preventDefault(); $("signinErr").textContent = "";
  email = $("email").value.trim();
  try {
    const back = location.origin + location.pathname;
    await call("POST", "/auth/v1/otp", { params: { redirect_to: back }, body: { email, create_user: false }, auth: false });
    $("emailForm").hidden = true; $("codeForm").hidden = false;
    $("signinHint").textContent = `We emailed a sign-in link to ${email}. Open it on this phone and Nora opens signed in. If the email has a code, type it here instead.`;
  } catch (e) { $("signinErr").textContent = e.message; }
};
$("codeForm").onsubmit = async (ev) => {
  ev.preventDefault(); $("signinErr").textContent = "";
  try {
    takeSession(await call("POST", "/auth/v1/verify", { body: { type: "email", email, token: $("code").value.trim() }, auth: false }));
    start();
  } catch (e) { $("signinErr").textContent = e.message; }
};
$("back").onclick = () => { $("emailForm").hidden = false; $("codeForm").hidden = true; $("signinHint").textContent = "Sign in with the same email you used on the laptop."; };
$("menu").onclick = () => { if (confirm("Sign out of Nora on this phone?")) { saveSession(null); clearInterval(timer); show("signin"); } };

// --- laptop status ------------------------------------------------------------------
function renderDevices(devices) {
  const fresh = devices.filter((d) => (Date.now() - new Date(d.last_seen)) / 1000 < ONLINE_S && d.status !== "offline");
  const d = fresh.sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen))[0];
  if (!d) {
    const last = devices.sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen))[0];
    $("orb").className = "orb offline"; $("laptopState").textContent = "Laptop offline";
    $("laptopName").textContent = last ? `${last.name} · last seen ${when(last.last_seen)}. Commands wait up to 2 minutes.` : "Start Nora on the laptop and sign in there.";
    return;
  }
  $("orb").className = `orb ${d.status}`; $("laptopState").textContent = STATUS_WORDS[d.status] || d.status;
  $("laptopName").textContent = `${d.name} · online`;
}

// --- chat ---------------------------------------------------------------------------
function speak(text) { if (speakReplies && "speechSynthesis" in window) speechSynthesis.speak(new SpeechSynthesisUtterance(text)); }

function questionCard(c) {
  const card = el("div", "ask");
  card.append(el("div", "q", c.question));
  if (c.question_kind === "confirm") {
    const row = el("div", "row");
    const yes = el("button", "btn ok", "Yes"), no = el("button", "btn no", "No");
    yes.onclick = () => answer(c.id, "yes"); no.onclick = () => answer(c.id, "no");
    row.append(no, yes); card.append(row);
  } else {
    const f = el("form", "row"); const inp = el("input", "field"); inp.placeholder = "Your answer"; inp.maxLength = 500;
    f.append(inp, el("button", "btn", "Send")); f.onsubmit = (ev) => { ev.preventDefault(); if (inp.value.trim()) answer(c.id, inp.value.trim()); };
    card.append(f);
  }
  const cancel = el("button", "link", "Cancel this command"); cancel.onclick = () => cancelCmd(c.id); card.append(cancel);
  return card;
}

let threadSig = "";
const shown = new Set();
function bubble(cls, text, key) {
  const b = el("div", `bubble ${cls}${shown.has(key) ? "" : " fresh"}`, text);
  shown.add(key);
  return b;
}

function renderThread(commands) {
  const sig = JSON.stringify([commands, pending.map((p) => p.text)]);
  if (sig === threadSig) return;  // nothing changed: keep the DOM (and focus, animations) as is
  threadSig = sig;
  const main = $("thread");
  const near = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
  const items = [...commands].reverse();
  pending = pending.filter((p) => !items.some((c) => c.text === p.text && new Date(c.created_at) >= p.at - 5000));
  main.textContent = "";
  if (!items.length && !pending.length) { main.append(el("div", "empty", "Ask Nora anything. It runs on your laptop.")); return; }
  for (const c of items) {
    if (c.action) continue;
    const me = bubble("me", c.text, `q${c.id}`); me.append(el("div", "meta", time(c.created_at))); main.append(me);
    if (c.status === "pending" || c.status === "running") {
      const w = el("div", "working"); w.append(el("i"), el("i"), el("i"), el("span", "", c.status === "pending" ? "Waiting for the laptop" : "Working on it"));
      main.append(w);
      if (c.status === "pending") { const x = el("button", "link", "Cancel"); x.onclick = () => cancelCmd(c.id); main.append(x); }
    } else if (c.status === "asking") main.append(questionCard(c));
    else if (c.reply || c.status === "cancelled") {
      const bad = ["failed", "expired", "cancelled"].includes(c.status);
      const r = bubble(`nora${bad ? " bad" : ""}`, c.reply || "Cancelled.", `r${c.id}`); r.append(el("div", "meta", time(c.updated_at)));
      main.append(r);
      if (c.status === "done" && !spoken.has(c.id)) { spoken.add(c.id); localStorage.setItem("nora.spoken", JSON.stringify([...spoken].slice(-200))); speak(c.reply); }
    }
  }
  for (const p of pending) { main.append(el("div", "bubble me", p.text)); const w = el("div", "working"); w.append(el("i"), el("i"), el("i"), el("span", "", "Sending")); main.append(w); }
  if (near) main.scrollTop = main.scrollHeight;
}

async function send(text) {
  text = text.trim().slice(0, 500); if (!text) return;
  pending.push({ text, at: Date.now() }); renderThread(lastCommands);
  try { await db.insert("commands", { text }); } catch (e) { pending = pending.filter((p) => p.text !== text); flash(`Not sent: ${e.message}`); }
  tick();
}
async function answer(id, value) { try { await db.update("commands", { id: `eq.${id}` }, { answer: value }); tick(); } catch (e) { flash(e.message); } }
async function cancelCmd(id) {
  try { await db.update("commands", { id: `eq.${id}`, status: "in.(pending,asking)" }, { status: "cancelled", reply: "Cancelled from the phone." }); tick(); }
  catch (e) { flash(e.message); }
}

$("composer").onsubmit = (ev) => { ev.preventDefault(); const v = $("say").value; $("say").value = ""; send(v); };
for (const c of CHIPS) { const b = el("button", "", c); b.type = "button"; b.onclick = () => send(c); $("chips").append(b); }

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Recognition) {
  const mic = $("mic"); mic.hidden = false;
  let rec = null;
  mic.onclick = () => {
    if (rec) { rec.stop(); return; }
    rec = new Recognition(); rec.lang = navigator.language || "en-US"; rec.interimResults = true;
    mic.classList.add("on");
    rec.onresult = (e) => { const r = e.results[e.results.length - 1]; $("say").value = r[0].transcript; if (r.isFinal) { const v = $("say").value; $("say").value = ""; send(v); } };
    rec.onend = () => { mic.classList.remove("on"); rec = null; };
    rec.onerror = () => flash("I couldn't hear that. Try again or type.");
    rec.start();
  };
}

$("speak").onclick = () => { speakReplies = !speakReplies; localStorage.setItem("nora.speak", speakReplies ? "1" : "0"); paintSpeak(); flash(speakReplies ? "🔊 Replies read aloud" : "🔇 Replies silent"); };
function paintSpeak() { $("speak").textContent = speakReplies ? "🔊" : "🔇"; }

// --- tasks ----------------------------------------------------------------------------
let tasksSig = "";
function renderTasks(tasks) {
  const sig = JSON.stringify(tasks);
  if (sig === tasksSig) return;
  tasksSig = sig;
  const ul = $("tasks"); ul.textContent = "";
  const sorted = [...tasks].sort((a, b) => (a.status === b.status ? (a.due || "9") < (b.due || "9") ? -1 : 1 : a.status === "open" ? -1 : 1));
  if (!sorted.length) { ul.append(el("li", "empty", "No tasks yet.")); return; }
  for (const t of sorted) {
    const li = el("li", `card item${t.status === "done" ? " done" : ""}`);
    const box = el("button", "check"); box.setAttribute("aria-label", `Mark ${t.title} done`);
    if (t.status === "open") box.onclick = async () => { li.classList.add("done"); await db.insert("commands", { action: { type: "complete_task", local_id: t.local_id } }); flash("✅ Marked done"); };
    const body = el("div"); body.append(el("div", "t", t.title));
    if (t.due) { const late = t.status === "open" && new Date(t.due) < new Date(); body.append(el("div", `d${late ? " late" : ""}`, `${late ? "⏰ Was due " : "⏰ "}${when(t.due)}`)); }
    li.append(box, body); ul.append(li);
  }
}
$("taskForm").onsubmit = async (ev) => {
  ev.preventDefault(); const title = $("taskTitle").value.trim(); if (!title) return;
  const dueRaw = $("taskDue").value; const due = dueRaw ? new Date(dueRaw).toISOString() : null;
  try { await db.insert("commands", { action: { type: "add_task", title, due } }); $("taskTitle").value = ""; $("taskDue").value = ""; flash("📝 Sent to the laptop"); }
  catch (e) { flash(e.message); }
};

// --- alerts ---------------------------------------------------------------------------
let feedSig = "";
function renderFeed(feed) {
  const newest = feed.length ? feed[0].id : 0;
  if (tab === "feed" && newest > seenFeed) { seenFeed = newest; localStorage.setItem("nora.seenFeed", String(seenFeed)); }
  const unseen = feed.filter((f) => f.id > seenFeed).length;
  $("badge").hidden = !unseen; $("badge").textContent = unseen;
  const sig = JSON.stringify(feed);
  if (sig === feedSig) return;
  feedSig = sig;
  const ul = $("feed"); ul.textContent = "";
  if (!feed.length) { ul.append(el("li", "empty", "Important notifications, reminders and briefings show up here.")); return; }
  for (const f of feed) {
    const li = el("li", "card item"); li.append(el("div", `feed-ico ${f.kind}`, FEED_ICONS[f.kind] || "•"));
    const body = el("div"); body.append(el("div", "t", f.text), el("div", "d", when(f.created_at))); li.append(body); ul.append(li);
  }
}

// --- tabs and polling ---------------------------------------------------------------------
for (const b of document.querySelectorAll("nav button")) b.onclick = () => {
  tab = b.dataset.tab;
  for (const x of document.querySelectorAll("nav button")) x.classList.toggle("on", x === b);
  for (const t of ["chat", "tasks", "feed"]) $(`tab-${t}`).hidden = t !== tab;
  $(`tab-chat`).style.display = tab === "chat" ? "flex" : "none";
  tick();
};

let n = 0;
async function tick() {
  if (!session || document.hidden) return;
  try {
    const [devices, commands] = await Promise.all([db.select("devices", {}), db.select("commands", { order: "id.desc", limit: "30" })]);
    renderDevices(devices); lastCommands = commands; renderThread(commands);
    if (n++ % 3 === 0 || tab !== "chat") {
      const [tasks, feed] = await Promise.all([db.select("tasks", {}), db.select("feed", { order: "id.desc", limit: "40" })]);
      renderTasks(tasks); renderFeed(feed);
    }
  } catch (e) { if (session) { $("laptopState").textContent = "No connection"; $("laptopName").textContent = "Retrying…"; $("orb").className = "orb offline"; } }
}

function start() { show("app"); paintSpeak(); tick(); clearInterval(timer); timer = setInterval(tick, 2000); }
document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });

let installEvent = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; $("install").hidden = false; });
$("install").onclick = async () => { if (!installEvent) return; installEvent.prompt(); await installEvent.userChoice; installEvent = null; $("install").hidden = true; };
if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});

// Coming back from the emailed sign-in link: the session is in the address after "#".
function takeLinkSession() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.get("access_token") && !h.get("error_description")) return;
  history.replaceState(null, "", location.pathname);
  if (h.get("error_description")) { show("signin"); $("signinErr").textContent = h.get("error_description"); return "error"; }
  takeSession({ access_token: h.get("access_token"), refresh_token: h.get("refresh_token"), expires_in: Number(h.get("expires_in") || 3600) });
}

const linkResult = CFG ? takeLinkSession() : null;
if (!CFG || !CFG.url || !CFG.key) show("setup");
else if (linkResult === "error") { /* message shown */ }
else if (session) start();
else show("signin");
