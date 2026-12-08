// server.js — the back end of the agent workspace.
// It does five jobs:
//   1. Serves the agent page (the files in /public)
//   2. Takes calls from bots: register, new conversation, escalate, customer messages, fresh context.
//      Every one needs an X-Bot-Key that matches BOT_KEYS in .env
//   3. Routes escalated chats to agents by skill (see routing.js)
//   4. Sends what the agent does (reply, resolve, hand back) to the bot's callbackUrl,
//      and keeps every open agent page up to date over Server-Sent Events
//   5. Serves the numbers for the Reports tab (see reports.js)
//
// It knows nothing about banking or retail. Bots send their context as generic
// sections and the agent page just draws them.

import "dotenv/config"; // loads variables from .env into process.env
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load, save } from "./store.js";
import { RANGES, buildReport, filterChats, toCsv, upgrade } from "./reports.js";
import { isWithAgent, pickAgent, resolveSkill, sortQueue } from "./routing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3100;
const HOST = process.env.HOST || "127.0.0.1";
const CALLBACK_TIMEOUT_MS = 5000; // how long to wait for a bot to answer
const BOT_CHECK_MS = 10 * 1000; // how often to check which bots are online
const AGENT_GONE_MS = 10 * 1000; // page closed this long → agent goes Away

// BOT_KEYS=lumina:secret1,retail:secret2  →  Map { lumina → secret1, retail → secret2 }
const botKeys = new Map(
  (process.env.BOT_KEYS || "")
    .split(",")
    .map((pair) => pair.trim().split(":"))
    .filter(([id, key]) => id && key)
);
if (!botKeys.size) {
  console.error("Missing BOT_KEYS. Copy .env.example to .env and set a key for each bot.");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// State. Bots and chats are saved to /data so they survive a restart.
// Agent status and bot online dots live in memory only.
//   chat status: queued → assigned → active → resolved | handed_back
// ---------------------------------------------------------------------------
const skills = load("skills.json");
const agents = load("agents.json").map((a) => ({ ...a, status: "away" }));
const bots = load("bots.json", []);
const chats = load("conversations.json", []).map(upgrade); // closed chats stay here for reports

// Every conversation a bot has reported, escalated or not: { botId, conversationId, startedAt }.
// Only used for the containment rate, so there's no name or transcript.
const botConversations = load("bot-conversations.json", []);

const onlineBots = new Set(); // ids of bots that answered last time we checked
const closing = new Set(); // chats being closed right now, so a double click can't close twice
const streams = new Set(); // open agent pages: { res, agentId }

const now = () => new Date().toISOString();
const findAgent = (id) => agents.find((a) => a.id === id);
const findBot = (id) => bots.find((b) => b.id === id);
const isOpen = (chat) => chat.status === "queued" || isWithAgent(chat);
const text = (value, max = 500) => (value == null ? "" : String(value)).trim().slice(0, max);

// Grey "system" lines in the chat double as the audit trail of who handled it.
function addMessage(chat, role, body, extra = {}) {
  const message = { role, text: body, at: now(), ...extra };
  chat.messages.push(message);
  return message;
}

// Call after any change to a chat or an agent: route, save, update every page.
function changed() {
  for (const chat of sortQueue(chats)) {
    const agent = pickAgent(chat.skill, agents, chats);
    if (!agent) continue; // nobody free, so it keeps waiting
    chat.status = "assigned";
    chat.agentId = agent.id;
    chat.assignedAt = now();
    chat.routedBy = `${chat.skill}, proficiency ${agent.skills[chat.skill]}`;
    addMessage(chat, "system", `Routed to ${agent.name} (${chat.routedBy})`);
    console.log(`[router] ${chat.customer.name} → ${agent.name} (${chat.routedBy})`);
  }
  save("conversations.json", chats);
  broadcast();
}

// ---------------------------------------------------------------------------
// Live updates (Server-Sent Events). Each change sends the page a full snapshot,
// so a page that reconnects is right again straight away.
// ---------------------------------------------------------------------------

// What a card needs. The transcript and context only go to the agent who has the chat.
function card(chat) {
  const { messages, context, summary, ...rest } = chat;
  return rest;
}

function snapshot(agentId) {
  const queue = sortQueue(chats);
  return {
    bots: bots.map(({ id, name, brand, color }) => ({ id, name, brand, color, online: onlineBots.has(id) })),
    skills: skills.map((s) => ({ ...s, waiting: queue.filter((c) => c.skill === s.id).length })),
    agents: agents.map((a) => ({ ...a, chats: chats.filter((c) => isWithAgent(c) && c.agentId === a.id).length })),
    queue: agentId ? queue.map(card) : [],
    mine: agentId ? chats.filter((c) => isWithAgent(c) && c.agentId === agentId) : [],
  };
}

function broadcast() {
  for (const { res, agentId } of streams) res.write(`data: ${JSON.stringify(snapshot(agentId))}\n\n`);
}

// ---------------------------------------------------------------------------
// Workspace → bot
// ---------------------------------------------------------------------------

// POST to callbackUrl/messages, /resolve or /handback. Returns true if the bot took it.
// We send the bot's own key back so the bot can check the call came from the workspace.
async function callBot(chat, action, body) {
  const bot = findBot(chat.botId);
  const key = botKeys.get(chat.botId);
  if (!bot || !key) return false; // key removed from .env: this bot is switched off
  const agent = findAgent(chat.agentId);
  try {
    const res = await fetch(`${bot.callbackUrl}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bot-Key": key },
      body: JSON.stringify({
        escalationId: chat.id,
        conversationId: chat.conversationId,
        agent: { id: agent.id, name: agent.name },
        at: now(),
        ...body,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
    if (!res.ok) console.error(`[${bot.id}] ${action} callback returned ${res.status}`);
    return res.ok;
  } catch (err) {
    console.error(`[${bot.id}] ${action} callback failed: ${err.cause?.code || err.message}`);
    return false;
  }
}

// Online dots: any answer from the callbackUrl, even a 404, means the bot is running.
async function checkBots() {
  const before = [...onlineBots].sort().join();
  await Promise.all(
    bots.map(async (bot) => {
      try {
        if (!botKeys.has(bot.id)) throw new Error("switched off");
        const res = await fetch(bot.callbackUrl, { redirect: "manual", signal: AbortSignal.timeout(2000) });
        await res.body?.cancel();
        onlineBots.add(bot.id);
      } catch {
        onlineBots.delete(bot.id);
      }
    })
  );
  if ([...onlineBots].sort().join() !== before) broadcast();
}

// ---------------------------------------------------------------------------
// Bot API. Every route here needs a valid X-Bot-Key.
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(here, "public")));

// Compare hashes so the check takes the same time however close a guess is.
const hash = (value) => crypto.createHash("sha256").update(value).digest();

function requireBot(req, res, next) {
  const given = hash(req.get("X-Bot-Key") || "");
  const match = [...botKeys].find(([, key]) => crypto.timingSafeEqual(hash(key), given));
  if (!match) return res.status(401).json({ error: "Missing or unknown X-Bot-Key" });
  req.botId = match[0];
  if (req.body?.botId && req.body.botId !== req.botId) {
    return res.status(403).json({ error: "This key belongs to a different bot" });
  }
  next();
}

// Find the chat in the URL. A bot can only touch its own chats.
function requireBotChat(req, res, next) {
  req.chat = chats.find((c) => c.id === req.params.id && c.botId === req.botId);
  if (!req.chat) return res.status(404).json({ error: "No such escalation" });
  if (!isOpen(req.chat)) return res.status(409).json({ error: "This chat is closed", status: req.chat.status });
  next();
}

const cleanCustomer = (c) => ({
  name: text(c?.name, 100) || "Anonymous visitor",
  email: text(c?.email, 200) || null,
  verified: c?.verified === true,
});

const cleanContext = (context) => ({
  sections: (Array.isArray(context?.sections) ? context.sections : [])
    .filter((s) => s && typeof s === "object")
    .map((s) => ({ title: text(s.title, 100) || "Details", type: text(s.type, 20), data: s.data ?? null })),
});

app.post("/api/bots/register", requireBot, (req, res) => {
  const { name, brand, color, callbackUrl, skills: botSkills } = req.body ?? {};
  const url = text(callbackUrl);
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    return res.status(400).json({ error: "callbackUrl must be an http(s) URL" });
  }
  const bot = {
    id: req.botId,
    name: text(name, 60) || req.botId,
    brand: text(brand, 60),
    color: /^#[0-9a-f]{6}$/i.test(color) ? color : "#627d98",
    callbackUrl: url.replace(/\/+$/, ""),
    skills: Array.isArray(botSkills) ? botSkills.map((s) => text(s, 60)) : [],
    registeredAt: now(),
  };
  const index = bots.findIndex((b) => b.id === bot.id);
  if (index === -1) bots.push(bot);
  else bots[index] = bot;
  save("bots.json", bots);
  onlineBots.add(bot.id);
  broadcast();

  // Tell the bot about skills we don't have. Those chats would go to the general queue.
  const unknownSkills = bot.skills.filter((s) => !skills.some((k) => k.id === s));
  console.log(`[${bot.id}] registered, callback ${bot.callbackUrl}`);
  res.json({ status: "registered", botId: bot.id, unknownSkills });
});

// A customer started talking to the bot. Reports compares these with escalations.
app.post("/api/bot-conversations", requireBot, (req, res) => {
  const conversationId = text(req.body?.conversationId, 200);
  if (!conversationId) return res.status(400).json({ error: "conversationId is required" });
  // Reporting the same conversation twice doesn't count it twice.
  if (botConversations.some((c) => c.botId === req.botId && c.conversationId === conversationId)) {
    return res.json({ status: "already_recorded" });
  }
  const started = new Date(text(req.body.startedAt, 40) || now());
  if (isNaN(started)) return res.status(400).json({ error: "startedAt must be a date" });
  botConversations.push({ botId: req.botId, conversationId, startedAt: started.toISOString() });
  save("bot-conversations.json", botConversations);
  broadcast(); // an open Reports tab fetches the numbers again
  res.status(201).json({ status: "recorded" });
});

app.post("/api/escalations", requireBot, (req, res) => {
  const body = req.body ?? {};
  if (!findBot(req.botId)) return res.status(409).json({ error: "Register first: POST /api/bots/register" });
  const conversationId = text(body.conversationId, 200);
  if (!conversationId) return res.status(400).json({ error: "conversationId is required" });

  // A bot that retries gets the chat it already has, not a second one.
  const existing = chats.find((c) => c.botId === req.botId && c.conversationId === conversationId && isOpen(c));
  if (existing) return res.json({ id: existing.id, status: existing.status });

  const chat = {
    id: crypto.randomUUID(),
    botId: req.botId,
    conversationId,
    skill: resolveSkill(body.skill, skills),
    requestedSkill: text(body.skill, 60) || null,
    priority: body.priority === "high" ? "high" : "normal",
    reason: text(body.reason) || "Customer asked for a person",
    customer: cleanCustomer(body.customer),
    summary: text(body.summary, 5000),
    context: cleanContext(body.context),
    messages: (Array.isArray(body.transcript) ? body.transcript : [])
      .filter((m) => m?.text)
      .map((m) => ({ role: m.role === "customer" ? "customer" : "bot", text: text(m.text, 5000), at: text(m.at, 40) || null })),
    status: "queued",
    agentId: null,
    // For reports. customer.verified can change later, verifiedAtHandoff doesn't.
    verifiedAtHandoff: body.customer?.verified === true,
    queuedAt: now(),
    assignedAt: null,
    firstAgentReplyAt: null,
    closedAt: null,
    outcome: null, // resolved | handed_back
  };
  addMessage(chat, "system", `Escalated by ${findBot(req.botId).name}: ${chat.reason}`);
  chats.push(chat);
  console.log(`[${req.botId}] escalated ${chat.customer.name} to ${chat.skill}`);
  changed();
  res.status(201).json({ id: chat.id, status: chat.status, skill: chat.skill, agent: findAgent(chat.agentId)?.name ?? null });
});

// The bot pushes fresh context, e.g. when the customer verifies after escalating.
app.put("/api/escalations/:id/context", requireBot, requireBotChat, (req, res) => {
  const { context, customer } = req.body ?? {};
  if (!Array.isArray(context?.sections)) return res.status(400).json({ error: "context.sections must be a list" });
  req.chat.context = cleanContext(context);
  if (customer) {
    const wasVerified = req.chat.customer.verified;
    req.chat.customer = cleanCustomer({ ...req.chat.customer, ...customer });
    if (!wasVerified && req.chat.customer.verified) addMessage(req.chat, "system", "Customer verified");
  }
  changed();
  res.json({ status: "updated" });
});

// The customer typed something in the bot's chat window.
app.post("/api/conversations/:id/messages", requireBot, requireBotChat, (req, res) => {
  const body = text(req.body?.text, 5000);
  if (!body) return res.status(400).json({ error: "text is required" });
  addMessage(req.chat, "customer", body);
  changed();
  res.status(201).json({ status: req.chat.status, agent: findAgent(req.chat.agentId)?.name ?? null });
});

// ---------------------------------------------------------------------------
// Agent API, used by the agent page. There's no login in the barebones version:
// the page says which agent it is, and we check that agent has the chat.
// ---------------------------------------------------------------------------
app.get("/api/stream", (req, res) => {
  const agent = findAgent(req.query.agentId);
  const stream = { res, agentId: agent?.id ?? null };
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`data: ${JSON.stringify(snapshot(stream.agentId))}\n\n`);
  streams.add(stream);

  res.on("close", () => {
    streams.delete(stream);
    if (!agent) return;
    // Page closed and not reopened: stop routing chats to an empty chair.
    setTimeout(() => {
      if (agent.status === "away" || [...streams].some((s) => s.agentId === agent.id)) return;
      agent.status = "away";
      changed();
    }, AGENT_GONE_MS);
  });
});

app.post("/api/agents/:id/status", (req, res) => {
  const agent = findAgent(req.params.id);
  const status = req.body?.status;
  if (!agent) return res.status(404).json({ error: "No such agent" });
  if (status !== "available" && status !== "away") return res.status(400).json({ error: "status must be available or away" });
  agent.status = status;
  changed(); // going Available can pull chats out of the queue
  res.json({ status });
});

function requireAgentChat(req, res, next) {
  req.agent = findAgent(req.body?.agentId);
  req.chat = chats.find((c) => c.id === req.params.id);
  if (!req.agent || !req.chat || req.chat.agentId !== req.agent.id) {
    return res.status(403).json({ error: "This chat isn't assigned to you" });
  }
  if (!isOpen(req.chat) || closing.has(req.chat.id)) return res.status(409).json({ error: "This chat is closed" });
  next();
}

// The agent opened the chat: assigned → active
app.post("/api/conversations/:id/open", requireAgentChat, (req, res) => {
  if (req.chat.status === "assigned") {
    req.chat.status = "active";
    addMessage(req.chat, "system", `${req.agent.name} opened the chat`);
    changed();
  }
  res.json({ status: req.chat.status });
});

app.post("/api/conversations/:id/reply", requireAgentChat, async (req, res) => {
  const body = text(req.body?.text, 5000);
  if (!body) return res.status(400).json({ error: "text is required" });
  req.chat.status = "active";
  const message = addMessage(req.chat, "agent", body, { name: req.agent.name, delivery: "sending" });
  changed();
  message.delivery = (await callBot(req.chat, "messages", { event: "message", text: body })) ? "delivered" : "failed";
  if (message.delivery === "delivered") req.chat.firstAgentReplyAt ??= message.at;
  changed();
  res.json({ delivery: message.delivery });
});

// Resolve and Hand back work the same way: tell the bot first, then close.
// If the bot can't be reached the chat stays open, because the customer would be
// left talking to nobody. The agent can then choose to close it anyway (force).
async function closeChat(req, res, { action, status, body, label }) {
  const { chat, agent } = req;
  closing.add(chat.id);
  try {
    const told = await callBot(chat, action, { event: status, ...body });
    if (!told && req.body.force !== true) {
      return res.status(502).json({ error: "The bot couldn't be reached", botUnreachable: true });
    }
    chat.status = status;
    chat.outcome = status;
    chat.closedAt = now();
    addMessage(chat, "system", `${label} by ${agent.name}${told ? "" : " (bot not notified)"}`);
    console.log(`[${chat.botId}] ${chat.customer.name}: ${status} by ${agent.name}`);
    changed(); // the agent has room again, so this can route the next chat
    res.json({ status });
  } finally {
    closing.delete(chat.id);
  }
}

app.post("/api/conversations/:id/resolve", requireAgentChat, (req, res) =>
  closeChat(req, res, { action: "resolve", status: "resolved", body: {}, label: "Resolved" })
);

app.post("/api/conversations/:id/handback", requireAgentChat, (req, res) => {
  const note = text(req.body.note, 1000);
  if (!note) return res.status(400).json({ error: "Add a note for the bot" });
  return closeChat(req, res, {
    action: "handback",
    status: "handed_back",
    body: { note },
    label: `Handed back to the bot with the note "${note}"`,
  });
});

// ---------------------------------------------------------------------------
// Reports:  ?range=today|7d|all&bot=<id>   (leave bot out for all bots)
// ---------------------------------------------------------------------------
function reportFilters(req, res, next) {
  req.range = req.query.range || "today";
  req.reportBot = text(req.query.bot, 60);
  if (!RANGES.includes(req.range)) return res.status(400).json({ error: `range must be one of: ${RANGES.join(", ")}` });
  next();
}

app.get("/api/reports", reportFilters, (req, res) => {
  res.json(buildReport(chats, { botConversations, bots, skills, agents, range: req.range, botId: req.reportBot }));
});

app.get("/api/reports.csv", reportFilters, (req, res) => {
  res.attachment(`agent-workspace-${req.range}.csv`);
  res.send(toCsv(filterChats(chats, req.range, req.reportBot)));
});

// Demo data for reports. Only ever touches conversations marked demo: true.
function removeDemo(botId) {
  const keep = chats.filter((c) => !c.demo || (botId && c.botId !== botId));
  const removed = chats.length - keep.length;
  chats.splice(0, chats.length, ...keep);
  return removed;
}

// scripts/demo-seed.js sends closed conversations here, replacing that bot's last set.
app.post("/api/demo/conversations", requireBot, (req, res) => {
  const list = req.body?.conversations;
  const isTime = (value) => typeof value === "string" && !isNaN(new Date(value));
  const valid = (c) =>
    findAgent(c?.agentId) &&
    ["resolved", "handed_back"].includes(c.outcome) &&
    [c.queuedAt, c.assignedAt, c.firstAgentReplyAt, c.closedAt].every(isTime);
  if (!Array.isArray(list) || !list.every(valid)) {
    return res.status(400).json({ error: "Each demo conversation needs an agent from agents.json, an outcome and all four times" });
  }
  removeDemo(req.botId);
  for (const c of list) {
    const customer = cleanCustomer(c.customer);
    chats.push({
      id: crypto.randomUUID(),
      demo: true,
      botId: req.botId,
      botName: text(req.body.botName, 60), // the bot may not have registered yet
      conversationId: text(c.conversationId, 200),
      skill: resolveSkill(c.skill, skills),
      requestedSkill: text(c.skill, 60) || null,
      priority: c.priority === "high" ? "high" : "normal",
      reason: text(c.reason) || "Customer asked for a person",
      customer,
      summary: "",
      context: { sections: [] },
      messages: [],
      status: c.outcome,
      agentId: c.agentId,
      verifiedAtHandoff: customer.verified,
      queuedAt: c.queuedAt,
      assignedAt: c.assignedAt,
      firstAgentReplyAt: c.firstAgentReplyAt,
      closedAt: c.closedAt,
      outcome: c.outcome,
    });
  }
  changed();
  res.status(201).json({ added: list.length });
});

app.delete("/api/demo/conversations", (req, res) => {
  const removed = removeDemo();
  changed();
  res.json({ removed });
});

// Errors as JSON, without leaking internals.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error("Unexpected error:", err);
  res.status(status).json({ error: status >= 500 ? "Something went wrong" : "Bad request" });
});

const server = app.listen(PORT, HOST);
server.on("listening", () => {
  console.log(`Agent workspace running at http://localhost:${PORT}`);
  console.log(`Bots with a key: ${[...botKeys.keys()].join(", ")}`);
  changed();
  checkBots();
  setInterval(checkBots, BOT_CHECK_MS);
  // A comment line now and then keeps idle streams from being dropped.
  setInterval(() => streams.forEach((s) => s.res.write(": ping\n\n")), 25 * 1000);
});
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use (probably another copy of this server).\n` +
        `Stop it first, or pick another port, e.g.  PORT=${Number(PORT) + 1} npm start`
    );
  } else {
    console.error("Server failed to start:", err.message);
  }
  process.exit(1);
});
