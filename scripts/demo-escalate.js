// demo-escalate.js — a fake Lumina bot, so you can try the workspace on its own.
// Run it with:  npm run demo:escalate   (the workspace must be running)
//   1. Starts a tiny server to receive what the agent does (the callbackUrl)
//   2. Registers with the workspace as "lumina-demo", so it never replaces the real Lumina
//   3. Sends an escalation from Dana Morgan, partway through the home equity procedure
//   4. Stays open: agent replies print here, and anything you type is sent as Dana
// It stops when the agent resolves the chat or hands it back. All data is fictional.

import "dotenv/config";
import crypto from "node:crypto";
import readline from "node:readline";
import express from "express";

const BOT_ID = "lumina-demo";
const BOT_PORT = 3199;
const WORKSPACE_URL = process.env.WORKSPACE_URL || `http://localhost:${process.env.PORT || 3100}`;
const BOT_KEY = (process.env.BOT_KEYS || "")
  .split(",")
  .map((pair) => pair.trim().split(":"))
  .find(([id]) => id === BOT_ID)?.[1];

function stop(message) {
  console.error(message);
  process.exit(1);
}
if (!BOT_KEY) stop(`No key for ${BOT_ID}. Add ${BOT_ID}:some-secret to BOT_KEYS in .env and restart the workspace.`);

async function callWorkspace(path, body) {
  let res;
  try {
    res = await fetch(WORKSPACE_URL + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bot-Key": BOT_KEY },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(`Can't reach the workspace at ${WORKSPACE_URL}. Start it with: npm start`);
  }
  const data = await res.json();
  if (!res.ok) throw new Error(`${path} returned ${res.status}: ${data.error}`);
  return data;
}

// ---------------------------------------------------------------------------
// Dana's chat so far. Same shape the real Lumina will send.
// ---------------------------------------------------------------------------
const minutesAgo = (n) => new Date(Date.now() - n * 60 * 1000).toISOString();

const escalation = {
  botId: BOT_ID,
  conversationId: crypto.randomUUID(), // a new chat every run
  skill: "banking.lending",
  priority: "normal",
  reason: "Customer asked for a person mid-procedure",
  customer: { name: "Dana Morgan", email: "dana.morgan@example.com", verified: true },
  summary:
    "Dana is a verified Northlake mortgage customer looking into a home equity line to renovate a kitchen. " +
    "Dana wants to borrow $50K–$100K and hasn't given a timeline yet.\n" +
    "Still open: Dana asked what the rate would be. Lumina doesn't quote rates, so Dana asked for a person.",
  transcript: [
    { role: "bot", text: "Hi, I'm Lumina, Northlake Bank's virtual assistant. What can I help you with today?", at: minutesAgo(8) },
    { role: "customer", text: "Can you show me my mortgage details?", at: minutesAgo(8) },
    { role: "bot", text: "Happy to. I've sent a one-time code to your email. Please enter it in the secure form.", at: minutesAgo(7) },
    { role: "bot", text: "Thanks, Dana, you're verified. Your mortgage details are in the card above. Since you've been with us a while on your mortgage, you may have equity available in your home. Would you like to hear about home equity options?", at: minutesAgo(6) },
    { role: "customer", text: "Sure, we've been wanting to redo the kitchen.", at: minutesAgo(5) },
    { role: "bot", text: "Great project. Roughly how much are you thinking of borrowing?", at: minutesAgo(4) },
    { role: "customer", text: "Somewhere between 50 and 100 thousand. What would my rate be?", at: minutesAgo(3) },
    { role: "bot", text: "I can't quote rates, but a loan officer can go over your options. When would you need the funds?", at: minutesAgo(2) },
    { role: "customer", text: "I'd rather talk to a person about the rate first.", at: minutesAgo(1) },
  ],
  // One of each section type: fields, list, timeline, link and json
  context: {
    sections: [
      { title: "Identity", type: "fields", data: { Status: "Verified", Method: "One-time passcode" } },
      {
        title: "Customer profile",
        type: "fields",
        data: {
          "Customer since": "2014",
          Checking: "...4821, $4,213.57",
          Savings: "...7730, $18,502.11",
          Mortgage: "...3195, 30-year fixed",
          "Mortgage balance": "$212,340.18",
          "Est. home value": "$430,000",
          "Payment status": "Current",
        },
      },
      { title: "Eligibility", type: "list", data: ["Home equity & refinance: eligible (est. equity over $50K)", "Deposit growth: not eligible"] },
      { title: "Procedure", type: "fields", data: { Name: "Home equity & refinance", Step: "3 of 6 (timeline)" } },
      { title: "Procedure answers", type: "json", data: { purpose: "Renovation", amount_range: "$50K–$100K" } },
      {
        title: "Activity",
        type: "timeline",
        data: [
          { at: minutesAgo(8), label: "Data connector blocked (not verified)", status: "blocked" },
          { at: minutesAgo(7), label: "Verification code sent", status: "ok" },
          { at: minutesAgo(6), label: "Code accepted, verified Dana Morgan", status: "ok" },
          { at: minutesAgo(6), label: "Offer made: home equity", status: "info" },
          { at: minutesAgo(5), label: "Procedure started", status: "ok" },
          { at: minutesAgo(1), label: "Escalated to a person", status: "ok" },
        ],
      },
      { title: "CRM record", type: "link", data: { label: "Salesforce Case (sample link)", url: "https://example.com/sample-case" } },
    ],
  },
};

// ---------------------------------------------------------------------------
// The callback routes a real bot will have under /api/handoff
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use("/api/handoff", (req, res, next) => {
  // The workspace sends our own key back, which proves the call came from it
  if (req.method === "POST" && req.get("X-Bot-Key") !== BOT_KEY) return res.status(401).json({ error: "Bad key" });
  next();
});

// Answer the workspace, print the line, and stop once the answer has gone out
function finish(res, message) {
  res.on("finish", () => {
    console.log(message);
    setTimeout(() => process.exit(0), 100);
  });
  res.json({ status: "ok" });
}

app.post("/api/handoff/messages", (req, res) => {
  console.log(`${req.body.agent.name}: ${req.body.text}`);
  res.json({ status: "ok" });
});
app.post("/api/handoff/resolve", (req, res) => finish(res, `${req.body.agent.name} has closed this chat.`));
app.post("/api/handoff/handback", (req, res) =>
  finish(res, `${req.body.agent.name} handed the chat back to the bot. Note: ${req.body.note}`)
);

const server = app.listen(BOT_PORT, "127.0.0.1");
server.on("error", (err) =>
  stop(err.code === "EADDRINUSE" ? `Port ${BOT_PORT} is in use. Is the demo already running in another window?` : err.message)
);
server.on("listening", async () => {
  try {
    await callWorkspace("/api/bots/register", {
      botId: BOT_ID,
      name: "Lumina (demo)",
      brand: "Northlake Bank",
      color: "#1f4e8c",
      callbackUrl: `http://localhost:${BOT_PORT}/api/handoff`,
      skills: ["banking.service", "banking.lending", "banking.deposits"],
    });
    const result = await callWorkspace("/api/escalations", escalation);
    console.log(result.agent ? `Dana is with ${result.agent}.` : `Dana is waiting in the ${result.skill} queue.`);
    console.log("Type a message and press Enter to send it as Dana. Ctrl+C stops the fake bot.\n");

    readline.createInterface({ input: process.stdin }).on("line", async (line) => {
      if (!line.trim()) return;
      try {
        await callWorkspace(`/api/conversations/${result.id}/messages`, { text: line });
      } catch (err) {
        console.error(err.message);
      }
    });
  } catch (err) {
    stop(err.message);
  }
});
