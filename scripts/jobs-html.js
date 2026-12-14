// Build Job_Search.html: every job from data/search/*/jobs.json (newest first),
// with clickable apply links and which ones were already emailed.
//   node scripts/jobs-html.js

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "../server/config.js";
import { listApplications, openDb, findByJobKey } from "../server/db.js";

const searchDir = path.join(ROOT, "data", "search");
const jobs = new Map();
for (const d of readdirSync(searchDir).sort()) {
  const f = path.join(searchDir, d, "jobs.json");
  if (!existsSync(f)) continue;
  for (const j of JSON.parse(readFileSync(f, "utf8"))) jobs.set(j.id, j); // later searches win
}

openDb();
const sentCompanies = new Set(listApplications().filter((a) => a.status === "Sent").map((a) => String(a.company).toLowerCase()));
const rows = [...jobs.values()]
  .map((j) => {
    const app = findByJobKey(j.id);
    const emailed = app?.status === "Sent";
    return {
      platform: j.platform,
      company: j.company,
      title: j.title,
      location: j.location,
      remote: j.remote,
      exp: j.exp ? `${j.exp.min}${j.exp.max ? `–${j.exp.max}` : "+"} yrs` : "",
      posted: j.postedAt ? j.postedAt.slice(0, 10) : "",
      url: j.url,
      email: j.email || "",
      status: emailed ? `Emailed ${app.sent_at.slice(0, 10)}` : j.email ? "Email found" : "Apply via link",
      emailed,
      companyApplied: !emailed && sentCompanies.has(String(j.company).toLowerCase()),
      id: j.id,
    };
  })
  .sort((a, b) => (b.posted || "").localeCompare(a.posted || "") || a.company.localeCompare(b.company));

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const generated = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Job Search – Kishore</title>
<style>
:root{--bg:#f5f7fa;--card:#fff;--text:#16202c;--muted:#5d6b7b;--line:#e1e6ec;--accent:#0a66c2;--ok:#1a7f37;--okbg:#e6f4ea;--warn:#8a5a00;--warnbg:#fff4d6;--naukri:#4a6ee0;--li:#0a66c2}
@media (prefers-color-scheme:dark){:root{--bg:#10151b;--card:#18202a;--text:#e6ebf1;--muted:#98a6b5;--line:#2a3542;--accent:#5aa2f0;--ok:#62c27c;--okbg:#163021;--warn:#e3b341;--warnbg:#332a10;--naukri:#7d97f0;--li:#5aa2f0}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,"Segoe UI",Roboto,sans-serif}
header{padding:18px 20px 10px;max-width:1300px;margin:auto}h1{font-size:22px;margin:0 0 4px}.muted{color:var(--muted);font-size:13px}
.bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;max-width:1300px;margin:0 auto;padding:8px 20px 14px}
input[type=search]{flex:1;min-width:220px;padding:9px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--text);font:inherit}
.chip{border:1px solid var(--line);background:var(--card);color:var(--text);padding:6px 12px;border-radius:999px;cursor:pointer;font:inherit;font-size:13px}
.chip.on{background:var(--accent);border-color:var(--accent);color:#fff}
main{max-width:1300px;margin:0 auto;padding:0 20px 40px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{padding:10px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);background:var(--card);position:sticky;top:0}
tr:last-child td{border-bottom:0}tr.done{opacity:.55}
.role{font-weight:600}.co{color:var(--muted);font-size:13px}
.plat{font-size:12px;font-weight:700;padding:2px 8px;border-radius:6px;color:#fff;white-space:nowrap}.Naukri{background:var(--naukri)}.LinkedIn{background:var(--li)}
.st{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap}.st.sent{background:var(--okbg);color:var(--ok)}.st.link{background:var(--warnbg);color:var(--warn)}
a.apply{display:inline-block;background:var(--accent);color:#fff;text-decoration:none;font-weight:600;padding:7px 14px;border-radius:8px;white-space:nowrap}
a.apply:hover{filter:brightness(1.1)}label.tick{font-size:13px;white-space:nowrap;cursor:pointer}
.note{font-size:12px;color:var(--warn)}
@media (max-width:820px){thead{display:none}table,tbody,tr,td{display:block;width:100%}tr{border-bottom:1px solid var(--line);padding:8px 0}td{border:0;padding:4px 12px}}
</style></head><body>
<header><h1>Job Search</h1>
<div class="muted">${rows.length} jobs · Analyst, MIS, BI & Data roles · Chennai, Bengaluru & Remote (India) · updated ${esc(generated)}</div></header>
<div class="bar">
<input type="search" id="q" placeholder="Search company, role or location…" aria-label="Search jobs">
<button class="chip on" data-f="all">All</button>
<button class="chip" data-f="todo">Not applied</button>
<button class="chip" data-f="analyst">Analyst / MIS only</button>
<button class="chip" data-f="remote">Remote</button>
<button class="chip" data-f="Naukri">Naukri</button>
<button class="chip" data-f="LinkedIn">LinkedIn</button>
</div>
<main><table><thead><tr><th>Platform</th><th>Role / Company</th><th>Location</th><th>Experience</th><th>Posted</th><th>Status</th><th>Apply</th><th>Done</th></tr></thead><tbody>
${rows
  .map(
    (r) => `<tr data-id="${esc(r.id)}" data-platform="${esc(r.platform)}" data-remote="${r.remote ? 1 : 0}" data-sent="${r.emailed ? 1 : 0}" data-text="${esc(`${r.company} ${r.title} ${r.location}`.toLowerCase())}">
<td><span class="plat ${esc(r.platform)}">${esc(r.platform)}</span></td>
<td><div class="role">${esc(r.title)}</div><div class="co">${esc(r.company)}</div>${r.companyApplied ? `<div class="note">You already emailed ${esc(r.company)} for another role</div>` : ""}</td>
<td>${esc(r.location)}</td><td>${esc(r.exp)}</td><td>${esc(r.posted)}</td>
<td><span class="st ${r.emailed ? "sent" : "link"}">${esc(r.status)}</span>${r.email && !r.emailed ? `<div class="co">${esc(r.email)}</div>` : ""}</td>
<td><a class="apply" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">Apply ↗</a></td>
<td><label class="tick"><input type="checkbox" class="done"${r.emailed ? " checked disabled" : ""}> Applied</label></td></tr>`
  )
  .join("\n")}
</tbody></table></main>
<script>
const KEY="job-search-applied";let applied={};try{applied=JSON.parse(localStorage.getItem(KEY)||"{}")}catch{}
const rows=[...document.querySelectorAll("tbody tr")];let filter="all";
const ANALYST=/(analyst|mis|management information|reporting|dashboard|power bi|business intelligence)/i;
for(const tr of rows){const cb=tr.querySelector(".done");if(applied[tr.dataset.id])cb.checked=true;if(cb.checked)tr.classList.add("done");
cb.addEventListener("change",()=>{applied[tr.dataset.id]=cb.checked;if(!cb.checked)delete applied[tr.dataset.id];try{localStorage.setItem(KEY,JSON.stringify(applied))}catch{};tr.classList.toggle("done",cb.checked);apply()})}
function apply(){const q=document.getElementById("q").value.trim().toLowerCase();for(const tr of rows){let ok=!q||tr.dataset.text.includes(q);
if(filter==="todo")ok=ok&&!tr.querySelector(".done").checked;else if(filter==="remote")ok=ok&&tr.dataset.remote==="1";
else if(filter==="analyst")ok=ok&&ANALYST.test(tr.querySelector(".role").textContent);else if(filter!=="all")ok=ok&&tr.dataset.platform===filter;tr.hidden=!ok}}
document.getElementById("q").addEventListener("input",apply);
for(const b of document.querySelectorAll(".chip"))b.addEventListener("click",()=>{document.querySelectorAll(".chip").forEach(x=>x.classList.remove("on"));b.classList.add("on");filter=b.dataset.f;apply()});
</script></body></html>`;

const out = path.join(ROOT, "Job_Search.html");
writeFileSync(out, html);
console.log(JSON.stringify({ file: out, jobs: rows.length, emailed: rows.filter((r) => r.emailed).length }));
