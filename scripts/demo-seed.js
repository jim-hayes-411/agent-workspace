// demo-seed.js — fills the Reports page with about two weeks of made-up past conversations.
// Run it with:  npm run demo:seed   (the workspace must be running)
// It sends 60 closed conversations, 36 for lumina and 24 for the retail bot, each with that
// bot's key. The workspace marks them demo: true, so "Clear demo data" on the Reports page
// removes them and nothing else. Running it again replaces the last set.

import "dotenv/config";

const WORKSPACE_URL = process.env.WORKSPACE_URL || `http://localhost:${process.env.PORT || 3100}`;
const botKeys = new Map((process.env.BOT_KEYS || "").split(",").map((pair) => pair.trim().split(":")));
const DAYS = 14;
const MINUTE = 60 * 1000;

// What each bot escalates. "weight" is how common it is, "handle" is typical minutes with
// the agent, "agents" is who takes it (listed twice = twice as likely).
const BOTS = [
  {
    id: "lumina",
    name: "Lumina",
    count: 36,
    verified: 0.8,
    customers: ["Dana Morgan", "Sam Rivera", "Chris Lee"],
    topics: [
      { weight: 9, skill: "banking.lending", reason: "Customer asked about home equity rates", handle: 11, agents: ["maria"] },
      { weight: 6, skill: "banking.lending", reason: "Customer asked for a person mid-procedure", handle: 9, agents: ["maria"] },
      { weight: 7, skill: "banking.service", reason: "Customer wants to dispute a charge", handle: 8, agents: ["alex", "alex", "maria"] },
      { weight: 4, skill: "banking.service", reason: "Verification locked after wrong codes", handle: 5, agents: ["alex", "alex", "maria"], verified: 0 },
      { weight: 4, skill: "banking.deposits", reason: "Customer asked about CD terms", handle: 6, agents: ["alex"] },
      { weight: 2, skill: "general", reason: "Customer asked for a person", handle: 4, agents: ["alex", "jordan"] },
    ],
  },
  {
    id: "retail",
    name: "Retail bot",
    count: 24,
    verified: 0.15,
    customers: ["Pat Quinn", "Robin Shah", "Casey Wong", "Anonymous visitor"],
    topics: [
      { weight: 7, skill: "retail.sales", reason: "Bulk order quote", handle: 13, agents: ["jordan"] },
      { weight: 6, skill: "retail.support", reason: "Question about delivery or returns", handle: 6, agents: ["jordan"] },
      { weight: 4, skill: "retail.support", reason: "Help choosing between two TVs", handle: 8, agents: ["jordan"] },
      { weight: 2, skill: "general", reason: "Customer asked for a person", handle: 4, agents: ["alex", "jordan"] },
    ],
  },
];

// Random numbers that come out the same every run, so the demo tells the same story.
let seed = 411;
function random() {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
}
const between = (min, max) => min + random() * (max - min);
const pick = (list) => list[Math.floor(random() * list.length)];
const pickWeighted = (list) => pick(list.flatMap((item) => Array(item.weight).fill(item)));

// A moment in business hours, or earlier today for day 0. Always over an hour ago,
// so every chat has had time to finish.
function queuedTime(daysAgo) {
  const latest = Date.now() - 65 * MINUTE;
  const day = new Date();
  day.setDate(day.getDate() - daysAgo);
  const open = day.setHours(9, 0, 0, 0);
  const close = day.setHours(17, 30, 0, 0);
  if (close < latest) return between(open, close);
  const midnight = day.setHours(0, 0, 0, 0);
  return latest > open ? between(open, latest) : between(Math.min(midnight, latest), latest);
}

function pastConversation(bot, index) {
  const topic = pickWeighted(bot.topics);
  const queued = queuedTime(index % DAYS); // spread evenly, so every day has some, today included
  // Most customers wait under a minute. About 1 in 5 hits a busy spell.
  const assigned = queued + (random() < 0.2 ? between(2, 9) : between(0.05, 0.9)) * MINUTE;
  const replied = assigned + between(0.2, 1.5) * MINUTE;
  const closed = replied + topic.handle * between(0.5, 1.6) * MINUTE;
  const iso = (ms) => new Date(ms).toISOString();
  return {
    conversationId: `demo-${bot.id}-${index + 1}`,
    skill: topic.skill,
    priority: random() < 0.12 ? "high" : "normal",
    reason: topic.reason,
    customer: { name: pick(bot.customers), verified: random() < (topic.verified ?? bot.verified) },
    agentId: pick(topic.agents),
    outcome: random() < 0.7 ? "resolved" : "handed_back",
    queuedAt: iso(queued),
    assignedAt: iso(assigned),
    firstAgentReplyAt: iso(replied),
    closedAt: iso(closed),
  };
}

for (const bot of BOTS) {
  const key = botKeys.get(bot.id);
  if (!key) {
    console.error(`No key for ${bot.id}. Add ${bot.id}:some-secret to BOT_KEYS in .env and restart the workspace.`);
    process.exit(1);
  }
}

for (const bot of BOTS) {
  const conversations = Array.from({ length: bot.count }, (_, i) => pastConversation(bot, i));
  let res;
  try {
    res = await fetch(`${WORKSPACE_URL}/api/demo/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bot-Key": botKeys.get(bot.id) },
      body: JSON.stringify({ botName: bot.name, conversations }),
    });
  } catch {
    console.error(`Can't reach the workspace at ${WORKSPACE_URL}. Start it with: npm start`);
    process.exit(1);
  }
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({}));
    console.error(error || `The workspace returned ${res.status}. If it was already running, restart it to load the latest code.`);
    process.exit(1);
  }
  console.log(`${bot.name}: ${(await res.json()).added} demo conversations added`);
}
console.log(`See them at ${WORKSPACE_URL}/#reports`);
