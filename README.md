# Agent Workspace: Human Handoff for AI Bots

A small contact center workspace where a human agent picks up chats that AI bots escalate. It
knows nothing about banking or retail. Bots register themselves, send escalations in one shared
format, and the workspace routes each chat by skill and shows whatever context the bot sent.

Two bots are connected to it: [Lumina](https://github.com/jim-hayes-411/lumina-banking-agent),
a banking agent for the fictional Northlake Bank, and a
[retail bot](https://github.com/jim-hayes-411/retail-ai-agent-demo). A demo script can also
play the part of a bot, so you can try the workspace on its own.

## Connected bots

- [Lumina](https://github.com/jim-hayes-411/lumina-banking-agent): a banking agent that answers FAQs, verifies customers, looks up account data and qualifies them for loans and CDs.
- [Retail agents](https://github.com/jim-hayes-411/retail-ai-agent-demo): Zoltan qualifies bulk electronics buyers, and Nova helps shoppers choose a TV and add-ons.

## What it demonstrates

- **One escalation contract for every bot.** Adding a bot means adding a key to `.env`. The
  workspace code doesn't change.
- **Context as generic sections.** The bot sends its info panel as `fields`, `list`, `timeline`,
  `link` or `json` sections and the page draws them. It never needs to know what a HELOC is.
- **Skill routing from config.** `data/skills.json` and `data/agents.json` hold the skills,
  proficiency levels and chat limits. Each card says why the chat was routed to that agent.
- **No repeating yourself.** The agent sees the AI summary, the transcript and the verified status
  before typing a word.
- **Live two-way chat.** The customer stays in the bot's chat window and the bot relays messages.
  The agent page updates over Server-Sent Events, with no refresh and no extra library.
- **Resolve or hand back.** Hand back sends the bot a note so it can pick up where the agent left off.
- **Per-bot keys.** Remove a bot's key and restart to switch it off. A bot can only touch its own chats.
- **Reports.** Escalations by bot, skill and reason, queue wait, first response, handle time,
  outcomes and a by-agent table, with a CSV download.
- **Audit trail.** Each chat records who it was routed to, who opened it and who closed it.

## Demo script

Put a terminal and the browser side by side.

| Step | Do this | What it shows |
|---|---|---|
| 1 | Open http://localhost:3100 and sign in as **Maria Chen**. Stay **Away** | Agents start Away, so nothing is routed yet |
| 2 | In a second terminal, run `npm run demo:escalate` | The bot appears under Connected bots, and Dana Morgan waits in the lending queue |
| 3 | Click **Available** | Dana is routed to Maria: `banking.lending, proficiency 5` |
| 4 | Open Dana's chat | AI summary, transcript, and Dana's profile, eligibility and procedure step |
| 5 | Send a reply, then type an answer in the terminal | Live chat in both directions |
| 6 | Click **Hand back to bot** and add a note, or click **Resolve** | The bot gets the event and the note, and the fake bot stops |

For the **Reports** tab, run `npm run demo:seed` first. It adds 60 made-up past conversations
(36 Lumina, 24 retail) over the last two weeks, so the charts have something to show. Then
resolve a live chat with Reports open in another window and watch the numbers move.
**Clear demo data** removes the made-up ones and keeps the rest.

Also try:
- Signing in as **Alex Park** in a second tab. Alex doesn't have the lending skill, so Dana still waits for Maria.
- Stopping the fake bot (Ctrl+C) mid-chat. Its dot goes grey within about 10 seconds, replies are
  marked "Not delivered", and Resolve asks before closing a chat the bot can't be told about.

## Architecture

```
┌──────────────┐             ┌──────────────────────────┐              ┌──────────────┐
│  Lumina      │  register,  │    Agent Workspace       │  snapshots   │  Agent page  │
│  (banking)   │  escalate,  │    Node.js / Express     │  over SSE    │              │
├──────────────┤  customer   │                          │ ───────────▶ │  queue       │
│  Retail bot  │  messages   │  X-Bot-Key check         │              │  chat        │
│  (sales)     │ ──────────▶ │  skill router            │ ◀─────────── │  context     │
├──────────────┤             │  live updates            │  reply,      │  panel       │
│  demo-       │ ◀────────── │                          │  resolve,    └──────────────┘
│  escalate.js │  callbackUrl└────────────┬─────────────┘  hand back
└──────────────┘  /messages               │
                  /resolve                ▼
                  /handback  ┌──────────────────────────┐
                             │ data/                    │
                             │ skills.json, agents.json │  edited by hand
                             │ bots.json,               │  written by the server
                             │ conversations.json       │
                             └──────────────────────────┘
```

```
server.js                  Express server: bot API, agent API, callbacks, live updates
routing.js                 Skill routing rules
reports.js                 Report numbers and the CSV
store.js                   Reads and writes the JSON files
data/                      Skills and agents (bots.json and conversations.json are written here)
public/                    Agent page (vanilla HTML/CSS/JS)
scripts/demo-escalate.js   Fake Lumina bot with a Dana Morgan escalation
scripts/demo-seed.js       60 made-up past conversations for the Reports tab
```

**Stack:** Node.js, Express, vanilla HTML/CSS/JS. No database.

### How a chat gets routed

1. The escalation names a skill. If it's missing or not in `skills.json`, the chat goes to `general`.
2. Among agents who are Available, have the skill and are under their max chats, the highest
   proficiency wins, then the fewest chats.
3. If nobody is free, the chat waits. Verified customers and `priority: high` go to the front,
   then oldest first.
4. The router runs again whenever a chat or an agent's status changes.

Chat states: `queued` → `assigned` → `active` (agent opened it) → `resolved` or `handed_back`.

## Reports

`GET /api/reports?range=today|7d|all&bot=<id>` returns everything on the Reports tab as JSON, with
times in seconds. `range` defaults to `today`; leave `bot` out for all bots. A chat belongs to the
range it was queued in. `GET /api/reports.csv` takes the same filters and returns one row per
conversation, without names, emails or transcripts.

| Number | How it's measured |
|---|---|
| Queue wait | `queuedAt` → `assignedAt`. The longest wait also counts anyone still waiting |
| First response | `assignedAt` → `firstAgentReplyAt`, the first reply the bot accepted |
| Handle time | `assignedAt` → `closedAt` |
| Resolved by an agent | Resolved chats as a share of closed chats. The rest were handed back |
| Verified at handoff | Share of customers already verified when the bot escalated |
| Bot containment | Per bot: conversations that never reached a person ÷ all conversations the bot reported, by when they started. One still going counts as contained until it escalates. A bot that has never reported one shows "Not reported". Demo data doesn't count |
| Live now | Chats waiting and agents Available at this moment, whatever the filters say |

Top reasons groups chats whose reason text is the same, ignoring capitals. A bot that words every
reason differently won't group well, so bots should send short, consistent reasons.

Escalated chats are kept in `data/conversations.json` and the bots' conversation ids in
`data/bot-conversations.json`, so reports survive a restart.

## Bot API

Every call needs an `X-Bot-Key` header that matches the bot's entry in `BOT_KEYS`.

| Call | What it does |
|---|---|
| `POST /api/bots/register` | `{ botId, name, brand, color, callbackUrl, skills }`. Call it every time the bot starts |
| `POST /api/bot-conversations` | `{ conversationId, startedAt }`. A customer started talking to the bot. Use the same `conversationId` if it escalates. Optional, but containment needs it. `startedAt` defaults to now |
| `POST /api/escalations` | `{ conversationId, skill, priority, reason, customer, summary, transcript, context }`. Only `conversationId` is required. Returns the escalation `id`. Sending an open conversation again returns the same `id` |
| `PUT /api/escalations/:id/context` | `{ context, customer }`. Replaces the context, e.g. when the customer verifies later. `customer` is optional |
| `POST /api/conversations/:id/messages` | `{ text }`. A message from the customer. `:id` is the escalation `id`. Returns 409 once the chat is closed |

`scripts/demo-escalate.js` has a full example payload. Send account numbers as last 4 digits only.

The workspace calls the bot back with a POST. Each one includes `escalationId`, `conversationId`,
`agent: { id, name }` and `at`, plus the bot's own `X-Bot-Key` so the bot can check the sender.

| Callback | Extra fields |
|---|---|
| `callbackUrl/messages` | `event: "message"`, `text` |
| `callbackUrl/resolve` | `event: "resolved"` |
| `callbackUrl/handback` | `event: "handed_back"`, `note` |

It also sends a plain GET to `callbackUrl` every 10 seconds for the online dot. Any answer counts,
even a 404.

### Try the API in Postman

[`postman/`](postman) has a Postman collection for the whole flow, from both sides: Postman registers
as a bot and escalates a customer, then plays Maria Chen to pick the chat up, reply and resolve.
It also has the reports calls and a status code drill (400, 401, 403, 404, 409).

1. Add `postman:<any-key>` to `BOT_KEYS` in `.env` and restart the workspace.
2. In Postman, import both files in `postman/`.
3. In the **Local workspace** environment, set `botKey` to that key and `callbackUrl` to a
   [webhook.site](https://webhook.site) URL, where agent replies and resolves arrive as webhooks.
   Select the environment, then run the folders in order.

The free webhook.site URL takes 50 requests, and the online-dot GET fills that in about 8 minutes.
Open a new URL and send **Register bot** again when it runs out.

## Setup

Requires Node.js 20+.

```bash
npm install
cp .env.example .env        # then edit .env and set a key for each bot
npm start
```

Open **http://localhost:3100**. To start fresh, stop the server and delete `data/bots.json`,
`data/conversations.json` and `data/bot-conversations.json`.

## Limits

- **Agents have no login.** Anyone who can open the page can sign in as anyone, so the server only
  accepts connections from your own computer by default.
- No transfers between agents or admin screen. A chat stays with its agent even if they go Away.
- Agents go Away when their page has been closed for 10 seconds, or when the server restarts.

## Disclaimer

Northlake Bank, Lumina, the agents and all customer data are **fictional**. This is a portfolio
demo, **not production contact center software**.

---

Built by Jim Hayes with AI-assisted development (Claude Code) ·
[linkedin.com/in/jim-hayes-4108129](https://www.linkedin.com/in/jim-hayes-4108129)
