// Build a job-tailored resume PDF from data/resume/master.json plus a
// tailoring file, and refuse to build if the tailoring adds facts that are
// not in the master resume.
//
//   node scripts/build-resume.js <tailored.json> [--out <file.pdf>]
//   node scripts/build-resume.js --base [--out <file.pdf>]     (untailored, for preview)
//
// Tailoring file (all fields optional; anything omitted comes from master):
// {
//   "jobKey": "linkedin:123", "targetTitle": "Data Analyst",
//   "headline": "...", "summary": "...",
//   "skills": { "Group name": ["SQL", "Power BI"] },             // items must exist in master
//   "experience": [{ "id": "promanage", "bullets": ["..."] }],   // titles/companies/dates always from master
//   "projects": [{ "id": "gbp-audit-app", "description": "..." }],
//   "certifications": ["pl300", "aws-ccp"]
// }
// Experience bullets and descriptions may be reworded, but every number in
// them must already appear in the master resume.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../server/config.js";
import { compact } from "../server/services/guards.js";
import { detectTextWarnings, experienceMonths, extractPdf } from "../server/services/resume.js";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const out = (o) => console.log(JSON.stringify(o, null, 2));
const fail = (errors) => {
  out({ ok: false, errors: [].concat(errors) });
  process.exit(1);
};

const master = JSON.parse(readFileSync(path.join(ROOT, "data", "resume", "master.json"), "utf8"));
const tailored = args.includes("--base") ? {} : JSON.parse(readFileSync(args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--out"), "utf8"));

// ---------------- validation ----------------
const errors = [];
const warnings = [];
// Listed roles plus any experience the user stated but chose not to list (e.g. an internship).
const months = experienceMonths(master.experience) + (master.additionalExperienceMonths || 0);
const years = Math.floor(months / 12);
const halfYears = Math.floor((months / 12) * 2) / 2; // e.g. 42 months -> 3.5
const masterText = JSON.stringify(master);
const numbersIn = (s) => [...String(s || "").matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, "").replace(/\.$/, ""));
const allowedNumbers = new Set([...numbersIn(masterText), String(years), String(halfYears), String(months)]);
function checkNumbers(where, text) {
  const bad = [...new Set(numbersIn(text).filter((n) => !allowedNumbers.has(n)))];
  if (bad.length) errors.push(`${where}: numbers not in your resume: ${bad.join(", ")}`);
  // "5 years", "3+ years of experience" etc. must not exceed real experience.
  for (const m of String(text || "").matchAll(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)/gi)) {
    if (Number(m[1]) > months / 12) errors.push(`${where}: claims "${m[0].trim()}" but your experience is ${(months / 12).toFixed(1)} years.`);
  }
}

const allSkills = [...Object.values(master.skills).flat(), ...master.skillsEvidencedInBullets];
const skillKey = new Map(allSkills.map((s) => [compact(s), s]));

const resume = {
  name: master.name,
  contact: master.contact,
  headline: tailored.headline || master.headline,
  summary: tailored.summary || null,
  skills: tailored.skills || master.skills,
  experience: master.experience.map((e) => ({ ...e })),
  projects: master.projects.map((p) => ({ ...p })),
  education: master.education,
  certifications: master.certifications.map((c) => c.text),
  languages: master.languages,
};

checkNumbers("Headline", resume.headline);
if (resume.summary) checkNumbers("Summary", resume.summary);

for (const [group, items] of Object.entries(resume.skills)) {
  if (!Array.isArray(items) || !items.length) errors.push(`Skills group "${group}" is empty.`);
  for (const item of items || []) {
    if (!skillKey.has(compact(item))) errors.push(`Skill "${item}" is not on your resume.`);
  }
}

if (tailored.experience) {
  const byId = new Map(master.experience.map((e) => [e.id, e]));
  const seen = new Set();
  resume.experience = tailored.experience.map((t) => {
    const m = byId.get(t.id);
    if (!m) {
      errors.push(`Unknown experience id "${t.id}".`);
      return null;
    }
    seen.add(t.id);
    const bullets = t.bullets?.length ? t.bullets : m.bullets;
    bullets.forEach((b, i) => checkNumbers(`${m.company} bullet ${i + 1}`, b));
    return { ...m, bullets };
  }).filter(Boolean);
  for (const m of master.experience) {
    if (!seen.has(m.id)) errors.push(`Experience at ${m.company} was removed; every job must stay on the resume.`);
  }
}

if (tailored.projects) {
  const byId = new Map(master.projects.map((p) => [p.id, p]));
  resume.projects = tailored.projects.map((t) => {
    const m = byId.get(t.id);
    if (!m) {
      errors.push(`Unknown project id "${t.id}".`);
      return null;
    }
    const description = t.description || m.description;
    checkNumbers(`Project "${m.name}"`, description);
    return { ...m, description };
  }).filter(Boolean);
}

if (tailored.certifications) {
  const byId = new Map(master.certifications.map((c) => [c.id, c.text]));
  resume.certifications = tailored.certifications.map((id) => {
    if (!byId.has(id)) errors.push(`Unknown certification id "${id}".`);
    return byId.get(id);
  }).filter(Boolean);
}

if (errors.length) fail(errors);

// ---------------- HTML ----------------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const linkText = (u) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(resume.name)} - Resume</title>
<style>
@page { size: A4; margin: 13mm 15mm; }
* { box-sizing: border-box; }
body { font-family: Calibri, "Segoe UI", Arial, sans-serif; font-size: 10.5pt; line-height: 1.35; color: #111; margin: 0; }
h1 { font-size: 20pt; margin: 0; letter-spacing: .5px; }
.headline { font-size: 11.5pt; margin: 2px 0 4px; font-weight: 600; color: #1f3a5f; }
.contact { font-size: 9.5pt; color: #333; }
.contact a { color: #1f3a5f; text-decoration: none; }
h2 { font-size: 11pt; text-transform: uppercase; letter-spacing: .8px; color: #1f3a5f; border-bottom: 1px solid #1f3a5f; margin: 11px 0 5px; padding-bottom: 1px; }
p { margin: 0 0 4px; }
.role { display: flex; justify-content: space-between; gap: 8px; margin-top: 6px; }
.role strong { font-size: 10.5pt; }
.dates { white-space: nowrap; color: #333; }
.org { color: #333; font-style: italic; margin-bottom: 2px; }
ul { margin: 2px 0 4px; padding-left: 16px; }
li { margin: 0 0 2px; }
.skills p { margin-bottom: 2px; }
.proj { margin-bottom: 4px; }
section { break-inside: auto; }
.role, .proj-title { break-after: avoid; }
li { break-inside: avoid; }
</style></head><body>
<h1>${esc(resume.name)}</h1>
<div class="headline">${esc(resume.headline)}</div>
<div class="contact">${esc(resume.contact.location)} &nbsp;|&nbsp; ${esc(resume.contact.phone)} &nbsp;|&nbsp; <a href="mailto:${esc(resume.contact.email)}">${esc(resume.contact.email)}</a>
${resume.contact.links.map((l) => ` &nbsp;|&nbsp; <a href="${esc(l.url)}"><u>${esc(l.label)}</u></a>`).join("")}</div>
${resume.summary ? `<h2>Professional Summary</h2><p>${esc(resume.summary)}</p>` : ""}
<h2>Skills</h2><div class="skills">
${Object.entries(resume.skills).map(([g, items]) => `<p><strong>${esc(g)}:</strong> ${items.map(esc).join(", ")}</p>`).join("\n")}
</div>
<h2>Work Experience</h2>
${resume.experience.map((e) => `<div class="role"><strong>${esc(e.title)}</strong><span class="dates">${esc(e.start)} – ${esc(e.end)}</span></div>
<div class="org">${esc(e.company)}, ${esc(e.location)}</div>
<ul>${e.bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`).join("\n")}
<h2>Projects</h2>
${resume.projects.map((p) => `<div class="proj"><strong class="proj-title">${esc(p.name)}</strong><br>${esc(p.description)}</div>`).join("\n")}
<h2>Certifications</h2>
<ul>${resume.certifications.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
<h2>Education</h2>
${resume.education.map((e) => `<div class="role"><span><strong>${esc(e.degree)}</strong>, ${esc(e.institution)}</span><span class="dates">${esc(e.years)} | ${esc(e.grade)}</span></div>`).join("\n")}
<h2>Languages</h2><p>${resume.languages.map(esc).join(", ")}</p>
</body></html>`;

// ---------------- PDF via headless Chrome ----------------
function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter(Boolean);
  return candidates.find((c) => existsSync(c));
}

const slug = (s) => String(s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
const outPath = path.resolve(
  outIdx >= 0
    ? args[outIdx + 1]
    : path.join(ROOT, "data", "tailored", slug(tailored.jobKey || "base"), `Kishore_Kumar_S_${slug(tailored.targetTitle || "Resume")}${tailored.targetTitle ? "_Resume" : ""}.pdf`)
);
mkdirSync(path.dirname(outPath), { recursive: true });

const browser = findBrowser();
if (!browser) fail("Chrome or Edge was not found (set CHROME_PATH).");
const work = mkdtempSync(path.join(tmpdir(), "resume-build-"));
const htmlPath = path.join(work, "resume.html");
writeFileSync(htmlPath, html);
try {
  execFileSync(browser, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    `--user-data-dir=${path.join(work, "profile")}`,
    "--no-pdf-header-footer", "--print-to-pdf-no-header",
    `--print-to-pdf=${outPath}`,
    pathToFileURL(htmlPath).href,
  ], { stdio: "ignore", timeout: 60000 });
} catch (e) {
  if (!existsSync(outPath)) fail(`PDF rendering failed: ${e.message}`);
} finally {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* Chrome may still hold the profile briefly */
  }
}

// ---------------- verify the produced PDF ----------------
const buf = readFileSync(outPath);
const { pageCount, text } = await extractPdf(buf);
const checks = [];
if (pageCount > 2) warnings.push(`The resume is ${pageCount} pages; consider fewer bullets or projects.`);
const split = detectTextWarnings(text, pageCount).filter((w) => w.code === "split_words");
if (split.length) warnings.push(`Text layer has split words: ${split[0].examples.join(", ")}`);
for (const must of [master.name, master.contact.email, ...resume.experience.map((e) => e.company)]) {
  if (!compact(text).includes(compact(must))) checks.push(`"${must}" is missing from the PDF text.`);
}
if (checks.length) fail(checks);

out({
  ok: true,
  path: outPath,
  filename: path.basename(outPath),
  pages: pageCount,
  sizeKB: Math.round(statSync(outPath).size / 1024),
  sha256: createHash("sha256").update(buf).digest("hex"),
  warnings,
});
