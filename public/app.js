// app.js — the agent page. It only talks to our own server:
//   GET  /api/stream                      live snapshots (Server-Sent Events)
//   POST /api/agents/:id/status           Available / Away
//   POST /api/conversations/:id/open      the agent opened a chat
//   POST /api/conversations/:id/reply     the agent typed a message
//   POST /api/conversations/:id/resolve   close the chat
//   POST /api/conversations/:id/handback  give the chat back to the bot, with a note

const $ = (id) => document.getElementById(id);

// ---- Page state ----
let agentId = sessionStorage.getItem("agentId") || ""; // per tab, so two tabs can be two agents
let state = null; // the last snapshot from the server
let selectedId = null; // the chat on screen
let source = null; // the live connection
let shownChat = ""; // what's drawn now, so we only redraw (and scroll) when it changes
let shownContext = "";
const drafts = new Map(); // half-typed replies, per chat

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Make an element with a class and text. Text is always inserted as text, never as
// HTML, so nothing a customer or bot sends can inject HTML into the page.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

async function post(url, body) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: res.ok, ...(await res.json()) };
  } catch {
    return { ok: false, error: "Can't reach the workspace server" };
  }
}

function showError(message) {
  $("chat-error").textContent = message || "";
  $("chat-error").hidden = !message;
}

// Values inside sections can be anything. Show objects as JSON instead of [object Object].
const show = (value) => (value == null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value));

// "14:05" for a real date; anything else is shown as the bot sent it
function clock(at) {
  const date = new Date(at);
  return isNaN(date) ? String(at) : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function waited(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(since)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Live connection
// ---------------------------------------------------------------------------
function connect() {
  source?.close();
  source = new EventSource(`/api/stream?agentId=${encodeURIComponent(agentId)}`);
  source.onopen = () => ($("connection").hidden = true);
  source.onerror = () => ($("connection").hidden = false); // the browser retries by itself
  source.onmessage = (event) => {
    state = JSON.parse(event.data);
    render();
  };
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------
function render() {
  if (agentId && !state.agents.some((a) => a.id === agentId)) return signIn(""); // removed from agents.json
  if (!state.mine.some((c) => c.id === selectedId)) selectedId = null; // closed
  renderTop();
  renderCards();
  renderChat();
  renderContext();
  document.dispatchEvent(new Event("workspace-update")); // the Reports tab listens for this
}

function renderTop() {
  // Shown on both tabs, so an agent looking at reports notices a new chat
  const fresh = state.mine.filter((c) => c.status === "assigned").length;
  $("new-chats").textContent = fresh ? `${fresh} new` : "";

  const select = $("agent-select");
  if (select.options.length === 1) {
    for (const a of state.agents) select.add(new Option(a.name, a.id));
  }
  select.options[0].text = agentId ? "Sign out" : "Sign in as…";
  select.value = agentId;

  const me = state.agents.find((a) => a.id === agentId);
  $("status-toggle").hidden = !me;
  for (const button of $("status-toggle").children) {
    button.setAttribute("aria-pressed", String(me?.status === button.dataset.status));
  }

  fillStrip("bots", "None yet", state.bots.map((b) => {
    const item = el("li");
    item.append(el("span", `dot ${b.online ? "on" : ""}`), `${b.name} `, el("span", "muted", b.online ? b.brand : "offline"));
    return item;
  }));
  fillStrip("waiting", "Nobody", state.skills.filter((s) => s.waiting).map((s) => el("li", "", `${s.name}: ${s.waiting}`)));
  fillStrip("agents", "Nobody", state.agents.filter((a) => a.status === "available").map((a) => {
    const item = el("li");
    item.append(el("span", "dot on"), `${a.name} `, el("span", "muted", `${a.chats}/${a.maxChats} chats`));
    return item;
  }));
}

function fillStrip(id, emptyText, items) {
  $(id).replaceChildren(...(items.length ? items : [el("li", "muted", emptyText)]));
}

function renderCards() {
  const focused = document.activeElement?.dataset?.chat; // keep keyboard focus across redraws
  $("mine-count").textContent = state.mine.length || "";
  $("queue-count").textContent = state.queue.length || "";
  fillCards("mine", agentId ? "No chats right now." : "Sign in to take chats.", state.mine.map((c) => chatCard(c, true)));
  fillCards("queue", agentId ? "Nobody is waiting." : "Sign in to see the queue.", state.queue.map((c) => chatCard(c, false)));
  if (focused) document.querySelector(`[data-chat="${focused}"]`)?.focus();
}

function fillCards(id, emptyText, cards) {
  $(id).replaceChildren(...(cards.length ? cards : [el("p", "muted", emptyText)]));
}

// My chats are buttons. Queue cards are read-only, because the router hands them out.
function chatCard(chat, mine) {
  const bot = state.bots.find((b) => b.id === chat.botId);
  const card = el(mine ? "button" : "div", "card");
  card.style.borderLeftColor = bot?.color || "";
  if (mine) {
    card.type = "button";
    card.dataset.chat = chat.id;
    card.setAttribute("aria-current", String(chat.id === selectedId));
    card.onclick = () => openChat(chat.id);
  }

  const top = el("span", "card-top");
  top.append(el("strong", "", chat.customer.name));
  if (mine) {
    top.append(el("span", "muted", chat.status === "assigned" ? "New" : "Active"));
  } else {
    const wait = el("span", "muted", waited(chat.queuedAt));
    wait.dataset.since = chat.queuedAt; // ticks every second, see the bottom of this file
    top.append(wait);
  }

  const badges = el("span", "badges");
  if (chat.priority === "high") badges.append(el("span", "badge bad", "High priority"));
  else badges.append(el("span", "badge", "Normal priority"));
  badges.append(el("span", `badge ${chat.customer.verified ? "ok" : "warn"}`, chat.customer.verified ? "Verified" : "Not verified"));

  card.append(
    top,
    el("span", "card-line muted", `${bot?.name ?? chat.botId} · ${chat.skill}`),
    el("span", "card-line", chat.reason),
    badges
  );
  if (mine) {
    card.append(el("span", "card-line muted", `Routed by ${chat.routedBy}. Waited ${waitedBetween(chat)}`));
  } else if (chat.requestedSkill && chat.requestedSkill !== chat.skill) {
    card.append(el("span", "card-line muted", `Unknown skill "${chat.requestedSkill}"`));
  }
  return card;
}

function waitedBetween(chat) {
  const seconds = Math.round((new Date(chat.assignedAt) - new Date(chat.queuedAt)) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const currentChat = () => state?.mine.find((c) => c.id === selectedId);

function renderChat() {
  const chat = currentChat();
  $("chat-body").hidden = !chat;
  $("chat-empty").hidden = Boolean(chat);
  if (!chat) {
    const me = state.agents.find((a) => a.id === agentId);
    $("chat-empty").textContent = !me
      ? "Sign in with the Agent menu at the top right."
      : state.mine.length
        ? "Pick a chat on the left."
        : me.status === "away"
          ? "You're Away. Switch to Available to get chats."
          : "You're Available. New chats show up on the left.";
    shownChat = "";
    if ($("handback-dialog").open) $("handback-dialog").close();
    return;
  }

  const bot = state.bots.find((b) => b.id === chat.botId);
  $("chat-name").textContent = chat.customer.name;
  $("chat-sub").textContent = [chat.customer.email, bot?.brand || bot?.name].filter(Boolean).join(" · ");
  $("chat-summary").textContent = chat.summary || "The bot didn't send a summary.";
  $("reply").placeholder = `Reply to ${chat.customer.name}`;

  const key = JSON.stringify([chat.id, chat.messages]);
  if (key === shownChat) return;
  shownChat = key;
  $("messages").replaceChildren(...chat.messages.map((m) => messageBubble(m, chat, bot)));
  $("messages").scrollTop = $("messages").scrollHeight;
}

function messageBubble(message, chat, bot) {
  const time = message.at ? clock(message.at) : "";
  if (message.role === "system") return el("div", "system", `${message.text}${time ? ` · ${time}` : ""}`);
  const who = { customer: chat.customer.name, bot: bot?.name ?? "Bot", agent: message.name }[message.role];
  const row = el("div", `message ${message.role}`);
  row.append(el("div", "meta", [who, time].filter(Boolean).join(" · ")), el("div", "bubble", message.text));
  if (message.delivery === "failed") row.append(el("div", "meta failed", "Not delivered. The bot couldn't be reached."));
  if (message.delivery === "sending") row.append(el("div", "meta", "Sending…"));
  return row;
}

// ---------------------------------------------------------------------------
// Context panel: one small function per section type. Anything we don't know,
// or that has the wrong shape, falls back to raw JSON.
// ---------------------------------------------------------------------------
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const SECTION_TYPES = {
  // { "Status": "Verified", "Method": "OTP" }
  fields(data) {
    if (!isObject(data)) return null;
    const list = el("dl", "fields");
    for (const [label, value] of Object.entries(data)) list.append(el("dt", "", label), el("dd", "", show(value)));
    return list;
  },

  // [ "Home equity: eligible", "CD: not eligible" ]
  list(data) {
    if (!Array.isArray(data)) return null;
    const list = el("ul", "list");
    for (const item of data) list.append(el("li", "", show(item)));
    return list;
  },

  // [ { "at": "...", "label": "OTP verified", "status": "ok" } ]
  timeline(data) {
    if (!Array.isArray(data) || !data.every(isObject)) return null;
    const list = el("ol", "timeline");
    for (const item of data) {
      const row = el("li", ["ok", "fail", "blocked"].includes(item.status) ? item.status : "");
      row.append(el("span", "muted", item.at ? clock(item.at) : ""), el("span", "", show(item.label)));
      list.append(row);
    }
    return list;
  },

  // { "label": "Salesforce Case 500...", "url": "https://..." }
  link(data) {
    // Only web links, so a bot can't send a "javascript:" link
    if (!isObject(data) || !/^https?:\/\//i.test(data.url)) return null;
    const link = el("a", "", show(data.label ?? data.url));
    link.href = data.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  },

  json(data) {
    return el("pre", "", JSON.stringify(data, null, 2));
  },
};

function renderContext() {
  const chat = currentChat();
  const key = JSON.stringify([chat?.id, chat?.context]);
  if (key === shownContext) return;
  shownContext = key;
  const sections = (chat?.context.sections ?? []).map(({ title, type, data }) => {
    const draw = Object.hasOwn(SECTION_TYPES, type) ? SECTION_TYPES[type] : SECTION_TYPES.json;
    const section = el("section", "section");
    section.append(el("h3", "", title), draw(data) ?? SECTION_TYPES.json(data));
    return section;
  });
  const emptyText = chat ? "The bot didn't send any context." : "Open a chat to see what the bot knows.";
  $("context").replaceChildren(...(sections.length ? sections : [el("p", "muted", emptyText)]));
}

// ---------------------------------------------------------------------------
// What the agent does
// ---------------------------------------------------------------------------
function signIn(id) {
  if (agentId && agentId !== id) post(`/api/agents/${agentId}/status`, { status: "away" });
  agentId = id;
  selectedId = null;
  sessionStorage.setItem("agentId", id);
  connect();
}

function openChat(id) {
  if (selectedId) drafts.set(selectedId, $("reply").value);
  selectedId = id;
  $("reply").value = drafts.get(id) || "";
  showError("");
  render();
  $("reply").focus();
  if (currentChat()?.status === "assigned") post(`/api/conversations/${id}/open`, { agentId });
}

async function endChat(action, extra = {}) {
  const id = selectedId;
  const buttons = [$("resolve-btn"), $("handback-btn")];
  buttons.forEach((b) => (b.disabled = true));
  showError("");
  let result = await post(`/api/conversations/${id}/${action}`, { agentId, ...extra });
  if (result.botUnreachable && confirm("The bot couldn't be reached, so the customer won't be told. Close the chat here anyway?")) {
    result = await post(`/api/conversations/${id}/${action}`, { agentId, ...extra, force: true });
  }
  buttons.forEach((b) => (b.disabled = false));
  if (!result.ok && selectedId === id) showError(`${result.error}. The chat is still open.`);
}

$("agent-select").onchange = (event) => signIn(event.target.value);

$("status-toggle").onclick = (event) => {
  const status = event.target.dataset.status;
  if (status) post(`/api/agents/${agentId}/status`, { status });
};

$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const id = selectedId;
  const text = $("reply").value.trim();
  if (!text) return;
  $("reply").value = "";
  showError("");
  const result = await post(`/api/conversations/${id}/reply`, { agentId, text });
  if (!result.ok && selectedId === id) {
    if (!$("reply").value) $("reply").value = text; // don't lose what they typed
    showError(result.error);
  }
};

$("resolve-btn").onclick = () => endChat("resolve");
$("handback-btn").onclick = () => {
  $("handback-note").value = "";
  $("handback-dialog").showModal();
};
$("handback-cancel").onclick = () => $("handback-dialog").close();
$("handback-form").onsubmit = (event) => {
  event.preventDefault();
  const note = $("handback-note").value.trim();
  if (!note) return;
  $("handback-dialog").close();
  endChat("handback", { note });
};

// Tick the wait times
setInterval(() => {
  for (const node of document.querySelectorAll("[data-since]")) node.textContent = waited(node.dataset.since);
}, 1000);

// Browsers can keep a page alive in the background after you leave it. Close the live
// connection so the server knows we're gone, and reconnect if the Back button returns here.
window.addEventListener("pagehide", () => source.close());
window.addEventListener("pageshow", (event) => {
  if (event.persisted) connect();
});

connect();
