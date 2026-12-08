// reports.js — the Reports tab. Loaded after app.js and uses its small helpers ($, el).
//   GET    /api/reports             the numbers
//   GET    /api/reports.csv         one row per conversation (Download CSV)
//   DELETE /api/demo/conversations  Clear demo data
// The numbers are fetched again whenever the live stream says something changed.

let reportRequest = 0; // so a slow answer to an old filter is ignored
let reportTimer = null;

const onReports = () => location.hash === "#reports";

function duration(seconds) {
  if (seconds === null) return "—";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
const percent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : "—");

// Show the tab named in the URL (#reports), so a refresh or bookmark stays put
function showTab() {
  $("workspace-view").hidden = onReports();
  $("reports-view").hidden = !onReports();
  for (const link of $("tabs").children) {
    link.setAttribute("aria-current", link.hash === (onReports() ? "#reports" : "#workspace") ? "page" : "false");
  }
  if (onReports()) loadReport();
}

async function loadReport() {
  const request = ++reportRequest;
  const query = new URLSearchParams({ range: $("report-range").value, bot: $("report-bot").value });
  $("download-csv").href = `/api/reports.csv?${query}`;
  try {
    const res = await fetch(`/api/reports?${query}`);
    if (!res.ok) throw new Error();
    const report = await res.json();
    if (request !== reportRequest) return;
    $("report-error").hidden = true;
    renderReport(report);
  } catch {
    if (request === reportRequest) $("report-error").hidden = false;
  }
}

function renderReport(report) {
  // Bot filter. Keep the current choice when the list is redrawn.
  const menu = $("report-bot");
  const key = JSON.stringify(report.bots);
  if (menu.dataset.key !== key) {
    menu.replaceChildren(new Option("All bots", ""), ...report.bots.map((b) => new Option(b.name, b.id)));
    menu.value = report.bot;
    menu.dataset.key = key;
    if (menu.selectedIndex === -1) {
      menu.value = ""; // that bot only had demo data, and it was cleared
      return loadReport();
    }
  }

  $("demo-bar").hidden = !report.demoTotal;
  $("demo-note").textContent = `${report.demoInReport} of the ${report.escalations} conversations below are made-up demo data.`;
  $("clear-demo").dataset.count = report.demoTotal;

  const { resolved, handedBack, open } = report.outcomes;
  const closed = resolved + handedBack;
  $("tiles").replaceChildren(
    tile("Escalations", report.escalations, open ? `${open} still open` : "None still open"),
    tile("Avg queue wait", duration(report.avgQueueWait), `Longest ${duration(report.longestQueueWait)}`),
    tile("Avg first response", duration(report.avgFirstResponse), "After an agent gets the chat"),
    tile("Avg handle time", duration(report.avgHandleTime), "From assigned to closed"),
    tile("Resolved by an agent", percent(resolved, closed), `${handedBack} of ${closed} handed back`),
    tile("Verified at handoff", percent(report.verifiedShare ?? 0, report.escalations ? 1 : 0), "Customer already verified by the bot")
  );

  renderContainment(report.containment);
  bars("chart-bot", report.byBot.map((b) => [b.name, b.count]), report.escalations);
  bars("chart-skill", report.bySkill.map((s) => [s.name, s.count]), report.escalations);
  bars("chart-reasons", report.topReasons.map((r) => [r.reason, r.count]), report.escalations);
  bars("chart-outcomes", closed ? [["Resolved", resolved], ["Handed back to bot", handedBack]] : [], closed);

  $("agent-rows").replaceChildren(
    ...report.byAgent.map((a) => {
      const row = el("tr");
      const name = el("th", "", a.name);
      name.scope = "row";
      row.append(name, ...[a.chats, duration(a.avgHandleTime), a.resolved, a.handedBack, a.open].map((v) => el("td", "", v)));
      return row;
    })
  );
}

function tile(label, value, note) {
  const box = el("div", "tile");
  box.append(el("div", "tile-label", label), el("div", "tile-value", value), el("div", "muted", note));
  return box;
}

// One row per bot. The bar is the rate itself, so a full row is 100%. A bot that doesn't
// report its conversations says so, because 0% would look like it escalates everything.
function renderContainment(rows) {
  const items = rows.map(({ name, reported, conversations, escalated, rate }) => {
    const item = el("li");
    item.append(el("span", "bar-label", name));
    if (rate === null) {
      item.append(el("span", "bar-value muted", reported ? "No conversations in this range" : "Not reported"));
      return item;
    }
    const value = el("span", "bar-value", `${percent(conversations - escalated, conversations)} `);
    value.append(el("span", "muted", `(${escalated} of ${conversations} escalated)`));
    const track = el("div", "bar-track");
    const bar = el("div", "bar");
    bar.style.width = `${rate * 100}%`;
    track.append(bar);
    item.append(value, track);
    return item;
  });
  $("chart-containment").replaceChildren(...(items.length ? items : [el("li", "muted", "No bots yet.")]));
}

// A plain CSS bar chart. The longest bar fills the row and the rest are relative to it.
// Every bar has its number next to it, so nothing depends on reading the bar length.
function bars(id, rows, total) {
  const max = Math.max(...rows.map(([, count]) => count));
  const items = rows.map(([label, count]) => {
    const item = el("li");
    const track = el("div", "bar-track");
    const bar = el("div", "bar");
    bar.style.width = `${(count / max) * 100}%`;
    track.append(bar);
    const value = el("span", "bar-value", `${count} `);
    value.append(el("span", "muted", `(${percent(count, total)})`));
    item.append(el("span", "bar-label", label), value, track);
    return item;
  });
  $(id).replaceChildren(...(items.length ? items : [el("li", "muted", "Nothing in this range.")]));
}

$("report-range").onchange = loadReport;
$("report-bot").onchange = loadReport;

$("clear-demo").onclick = async () => {
  const count = $("clear-demo").dataset.count;
  if (!confirm(`Delete all ${count} demo conversations? Real ones are kept. npm run demo:seed brings them back.`)) return;
  const res = await fetch("/api/demo/conversations", { method: "DELETE" }).catch(() => null);
  if (res?.ok) loadReport();
  else $("report-error").hidden = false;
};

window.addEventListener("hashchange", showTab);
document.addEventListener("workspace-update", () => {
  if (!onReports()) return;
  clearTimeout(reportTimer); // several updates in a row → one fetch
  reportTimer = setTimeout(loadReport, 300);
});
showTab();
