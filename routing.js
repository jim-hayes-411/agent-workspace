// routing.js — decides which agent gets which chat. No web code in here.
// Skills and agents come from data/skills.json and data/agents.json.

export const FALLBACK_SKILL = "general";

// Chats an agent is handling now. These count toward their max.
export const isWithAgent = (chat) => chat.status === "assigned" || chat.status === "active";

// A missing or unknown skill goes to the general queue.
export function resolveSkill(skill, skills) {
  return skills.some((s) => s.id === skill) ? skill : FALLBACK_SKILL;
}

// Verified customers and high priority chats go to the front, then oldest first.
export function sortQueue(chats) {
  const front = (c) => (c.priority === "high" || c.customer.verified ? 0 : 1);
  return chats
    .filter((c) => c.status === "queued")
    .sort((a, b) => front(a) - front(b) || a.createdAt.localeCompare(b.createdAt));
}

// Of the agents who are Available, have the skill and are under their max chats:
// highest proficiency wins, then fewest chats.
export function pickAgent(skill, agents, chats) {
  const load = (agent) => chats.filter((c) => isWithAgent(c) && c.agentId === agent.id).length;
  return agents
    .filter((a) => a.status === "available" && a.skills[skill] && load(a) < a.maxChats)
    .sort((a, b) => b.skills[skill] - a.skills[skill] || load(a) - load(b))[0];
}
