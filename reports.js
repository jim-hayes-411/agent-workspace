// reports.js — turns saved conversations into the numbers on the Reports page. No web code in here.
// How each number is measured:
//   queue wait      queuedAt → assignedAt
//   first response  assignedAt → firstAgentReplyAt (the first reply the bot accepted)
//   handle time     assignedAt → closedAt
//   containment     reported bot conversations that never reached a person ÷ all reported ones
// Averages are in whole seconds, or null when there's nothing to average.

import { sortQueue } from "./routing.js";

export const RANGES = ["today", "7d", "all"];

// Fill in report fields on conversations saved before reports existed.
export function upgrade({ createdAt, ...chat }) {
  const closed = chat.status === "resolved" || chat.status === "handed_back";
  const verifiedLater = chat.messages.some((m) => m.role === "system" && m.text === "Customer verified");
  return {
    ...chat,
    queuedAt: chat.queuedAt ?? createdAt,
    assignedAt: chat.assignedAt ?? null,
    firstAgentReplyAt: chat.firstAgentReplyAt ?? chat.messages.find((m) => m.delivery === "delivered")?.at ?? null,
    closedAt: chat.closedAt ?? null,
    outcome: chat.outcome ?? (closed ? chat.status : null),
    verifiedAtHandoff: chat.verifiedAtHandoff ?? (chat.customer.verified && !verifiedLater),
  };
}

// "today" starts at midnight on this computer's clock, "7d" is the last 7 × 24 hours.
const rangeStart = (range) => {
  if (range === "today") return new Date().setHours(0, 0, 0, 0);
  if (range === "7d") return Date.now() - 7 * 24 * 60 * 60 * 1000;
  return 0;
};

// Conversations that were queued in the range
export function filterChats(chats, range, botId) {
  const from = rangeStart(range);
  return chats.filter((c) => new Date(c.queuedAt) >= from && (!botId || c.botId === botId));
}

const seconds = (from, to) => (from && to ? Math.max(0, (new Date(to) - new Date(from)) / 1000) : null);
const queueWait = (c) => seconds(c.queuedAt, c.assignedAt);
const firstResponse = (c) => seconds(c.assignedAt, c.firstAgentReplyAt);
const handleTime = (c) => seconds(c.assignedAt, c.closedAt);

function average(values) {
  const known = values.filter((v) => v !== null);
  return known.length ? Math.round(known.reduce((sum, v) => sum + v, 0) / known.length) : null;
}

function outcomes(chats) {
  const count = (outcome) => chats.filter((c) => c.outcome === outcome).length;
  return { resolved: count("resolved"), handedBack: count("handed_back"), open: count(null) };
}

// Count chats per key, biggest first: [{ id, name, count }]
function countBy(chats, key, name) {
  const counts = new Map();
  for (const chat of chats) counts.set(key(chat), (counts.get(key(chat)) ?? 0) + 1);
  return [...counts].map(([id, count]) => ({ id, name: name(id), count })).sort((a, b) => b.count - a.count);
}

// Containment for one bot, for conversations that started in the range. Demo escalations have
// no matching bot conversation, so they don't count either way.
//   reported: false  the bot has never sent a conversation, so there's no rate to show
//   rate: null       nothing to divide by in this range
function containment(botId, allChats, botConversations, range) {
  const all = botConversations.filter((c) => c.botId === botId);
  const started = all.filter((c) => new Date(c.startedAt) >= rangeStart(range));
  const escalatedIds = new Set(allChats.filter((c) => c.botId === botId && !c.demo).map((c) => c.conversationId));
  const escalated = started.filter((c) => escalatedIds.has(c.conversationId)).length;
  return {
    reported: all.length > 0,
    conversations: started.length,
    escalated,
    rate: started.length ? (started.length - escalated) / started.length : null,
  };
}

export function buildReport(allChats, { botConversations, bots, skills, agents, range, botId }) {
  const chats = filterChats(allChats, range, botId);
  const botName = (id) => bots.find((b) => b.id === id)?.name ?? allChats.find((c) => c.botId === id && c.botName)?.botName ?? id;
  const nameIn = (list) => (id) => list.find((x) => x.id === id)?.name ?? id;

  // The same reason in different capitals counts once. Show the first spelling we saw.
  const reasonKey = (c) => c.reason.toLowerCase();
  const reasonText = (key) => chats.find((c) => reasonKey(c) === key).reason;

  // Someone still waiting counts toward the longest wait, so a stuck chat can't hide.
  const now = new Date();
  const waits = chats.map((c) => (c.status === "queued" ? seconds(c.queuedAt, now) : queueWait(c))).filter((w) => w !== null);

  const queue = sortQueue(allChats);
  const agentIds = new Set([...agents.map((a) => a.id), ...chats.map((c) => c.agentId).filter(Boolean)]);
  const botIds = new Set([...bots.map((b) => b.id), ...allChats.map((c) => c.botId), ...botConversations.map((c) => c.botId)]);

  return {
    range,
    bot: botId,
    escalations: chats.length,
    byBot: countBy(chats, (c) => c.botId, botName),
    bySkill: countBy(chats, (c) => c.skill, nameIn(skills)),
    topReasons: countBy(chats, reasonKey, reasonText).slice(0, 5).map(({ name, count }) => ({ reason: name, count })),
    avgQueueWait: average(chats.map(queueWait)),
    longestQueueWait: waits.length ? Math.round(Math.max(...waits)) : null,
    avgFirstResponse: average(chats.map(firstResponse)),
    avgHandleTime: average(chats.map(handleTime)),
    outcomes: outcomes(chats),
    verifiedShare: chats.length ? chats.filter((c) => c.verifiedAtHandoff).length / chats.length : null,
    containment: [...botIds]
      .filter((id) => !botId || id === botId)
      .map((id) => ({ id, name: botName(id), ...containment(id, allChats, botConversations, range) })),
    byAgent: [...agentIds].map((id) => {
      const mine = chats.filter((c) => c.agentId === id);
      return { id, name: nameIn(agents)(id), chats: mine.length, avgHandleTime: average(mine.map(handleTime)), ...outcomes(mine) };
    }),
    // Right now, whatever the range and bot filters say
    live: {
      waiting: skills.map((s) => ({ id: s.id, name: s.name, count: queue.filter((c) => c.skill === s.id).length })),
      agentsAvailable: agents.filter((a) => a.status === "available").length,
      agentsTotal: agents.length,
    },
    bots: [...botIds].map((id) => ({ id, name: botName(id) })), // for the filter menu
    demoInReport: chats.filter((c) => c.demo).length,
    demoTotal: allChats.filter((c) => c.demo).length,
  };
}

// One row per conversation. No names, emails or transcripts.
export function toCsv(chats) {
  const columns = {
    id: (c) => c.id,
    bot: (c) => c.botId,
    skill: (c) => c.skill,
    priority: (c) => c.priority,
    reason: (c) => c.reason,
    verified_at_handoff: (c) => c.verifiedAtHandoff,
    agent_id: (c) => c.agentId,
    outcome: (c) => c.outcome ?? "open",
    queued_at: (c) => c.queuedAt,
    assigned_at: (c) => c.assignedAt,
    first_agent_reply_at: (c) => c.firstAgentReplyAt,
    closed_at: (c) => c.closedAt,
    queue_wait_seconds: (c) => rounded(queueWait(c)),
    first_response_seconds: (c) => rounded(firstResponse(c)),
    handle_time_seconds: (c) => rounded(handleTime(c)),
    demo: (c) => Boolean(c.demo),
  };
  const rounded = (value) => (value === null ? null : Math.round(value));
  const cell = (value) => {
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // stop a spreadsheet running it as a formula
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const rows = chats.map((c) => Object.values(columns).map((get) => cell(get(c))).join(","));
  return [Object.keys(columns).join(","), ...rows].join("\r\n") + "\r\n";
}
