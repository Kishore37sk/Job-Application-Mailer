// Search Naukri + LinkedIn via Apify, filter, de-duplicate, and extract
// recruiter emails from job descriptions.
//   node scripts/job-search.js [--hours 48] [--limit 40]
// Output: data/search/<timestamp>/{raw-*.json, jobs.json, summary.txt}

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import "dotenv/config";
import { ROOT } from "../server/config.js";
import { assessEmail, extractEmails } from "../server/services/recipient.js";

const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(`--${k}`) ? args[args.indexOf(`--${k}`) + 1] : d);
const HOURS = Number(arg("hours", 48));
const LIMIT = Number(arg("limit", 40));
const TOKEN = process.env.APIFY_TOKEN;
if (!TOKEN) throw new Error("APIFY_TOKEN missing in .env");

// --profile analyst: analyst + MIS roles only, no engineering titles.
const PROFILE = arg("profile", "all");
const ROLES =
  PROFILE === "analyst"
    ? ["Data Analyst", "Senior Data Analyst", "MIS Analyst", "MIS Executive", "Reporting Analyst", "Power BI Analyst", "Business Analyst SQL"]
    : ["Senior Data Analyst", "Data Analyst", "Data Engineer", "Power BI Developer", "Analytics Engineer"];
const TITLE_OK =
  PROFILE === "analyst"
    ? /(data\s*analyst|\bmis\b|management\s*information|reporting\s*(analyst|specialist|executive|lead)|power\s*bi\s*(analyst|developer|consultant)|\bbi\s*analyst|business\s*intelligence\s*analyst|business\s*analyst|analytics\s*(consultant|specialist|analyst|associate)|insights?\s*analyst|operations\s*analyst|dashboard|excel\s*analyst|sql\s*analyst)/i
    : /(data\s*analyst|data\s*engineer|power\s*bi|\bbi\b|business\s*intelligence|analytics\s*engineer|reporting\s*analyst|mis\s*analyst|sql\s*developer|analytics\s*(consultant|specialist|lead|analyst))/i;
const TITLE_EXCLUDE_PROFILE = PROFILE === "analyst" ? /(engineer|scientist|developer(?!.*power\s*bi))/i : /$^/;
const TITLE_BAD = /(intern|trainee|fresher|principal|director|head of|vice president|\bvp\b|architect|manager|sales|marketing executive|teacher|tutor|faculty)/i;
const CITY_OK = /(chennai|bengaluru|bangalore)/i;

const outDir = path.join(ROOT, "data", "search", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
mkdirSync(outDir, { recursive: true });

async function runActor(actor, input, label) {
  const url = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?timeout=280`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(300000),
      });
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error(JSON.stringify(data).slice(0, 200));
      writeFileSync(path.join(outDir, `raw-${label.replace(/\W+/g, "_")}.json`), JSON.stringify(data));
      console.error(`  ${label}: ${data.length}`);
      return data;
    } catch (e) {
      console.error(`  ${label}: attempt ${attempt} failed: ${e.message}`);
    }
  }
  return [];
}

async function pool(tasks, n) {
  const results = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < tasks.length) {
        const t = tasks[i++];
        results.push(...(await t()));
      }
    })
  );
  return results;
}

const stripHtml = (h) =>
  String(h || "").replace(/<br\s*\/?>|<\/p>|<\/li>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

function expFromText(t) {
  const m = String(t).match(/(\d{1,2})\s*(?:\+|-|–|to)?\s*(\d{1,2})?\s*\+?\s*(?:years|yrs)/i);
  return m ? { min: Number(m[1]), max: m[2] ? Number(m[2]) : null } : null;
}

// ---------- normalizers ----------
function fromNaukri(x, searchLabel) {
  const locs = (x.locations || []).map((l) => l.label).join(", ");
  const remote = String(x.wfhType) === "2" || /remote/i.test(locs);
  return {
    platform: "Naukri",
    id: `naukri:${x.id}`,
    title: x.title,
    company: x.company?.name || "",
    location: remote ? `Remote${locs ? ` (${locs})` : ""}` : locs,
    remote,
    url: x.url,
    postedAt: x.createdDate ? new Date(x.createdDate).toISOString() : null,
    exp: x.experience ? { min: Number(x.experience.minimum), max: Number(x.experience.maximum) } : null,
    description: stripHtml(x.description?.full || ""),
    extraText: JSON.stringify({ c: x.company, a: x.ambitionBox?.companyInfo?.Url }),
    consultant: Boolean(x.consultant),
    search: searchLabel,
  };
}

function fromLinkedIn(x, searchLabel) {
  const desc = x.description || stripHtml(x.descriptionHtml);
  const remote = /remote/i.test(`${x.location} ${x.title}`) || /\b(fully remote|100% remote|remote role|work from home|remote \(india\)|remote - india|location:\s*remote)\b/i.test(desc);
  return {
    platform: "LinkedIn",
    id: `linkedin:${x.id}`,
    title: x.title,
    company: x.companyName || "",
    location: remote && !/remote/i.test(x.location) ? `Remote (${x.location})` : x.location,
    remote,
    url: (x.url || "").split("?")[0],
    postedAt: x.postedDate || null,
    postedTimeAgo: x.postedTimeAgo,
    exp: expFromText(desc),
    description: desc,
    extraText: `${x.recruiterName || ""} ${x.recruiterUrl || ""} ${x.applyUrl || ""}`,
    recruiter: x.recruiterName || null,
    companyUrl: x.companyUrl,
    applyUrl: x.applyUrl || null,
    search: searchLabel,
  };
}

// ---------- searches ----------
const tasks = [];
for (const role of ROLES) {
  for (const city of ["Chennai", "Bengaluru"]) {
    tasks.push(() =>
      runActor("valig~naukri-jobs-scraper", { keywords: role, location: city, jobAge: HOURS > 72 ? "7" : "3", experience: 4, sort: "f", limit: LIMIT }, `naukri ${role} ${city}`).then((a) => a.map((x) => fromNaukri(x, `${role} / ${city}`)))
    );
    tasks.push(() =>
      runActor("valig~linkedin-jobs-scraper", { keywords: role, location: `${city}, India`, datePosted: HOURS > 72 ? "r604800" : "r604800", limit: LIMIT }, `linkedin ${role} ${city}`).then((a) => a.map((x) => fromLinkedIn(x, `${role} / ${city}`)))
    );
  }
  tasks.push(() =>
    runActor("valig~naukri-jobs-scraper", { keywords: role, jobAge: HOURS > 72 ? "7" : "3", experience: 4, sort: "f", limit: LIMIT, wfhType: ["2"] }, `naukri ${role} remote`).then((a) => a.map((x) => fromNaukri(x, `${role} / Remote`)))
  );
  tasks.push(() =>
    runActor("valig~linkedin-jobs-scraper", { keywords: `${role} remote`, location: "India", datePosted: HOURS > 72 ? "r604800" : "r604800", limit: LIMIT, urlParam: [{ key: "f_WT", value: "2" }] }, `linkedin ${role} remote`).then((a) => a.map((x) => fromLinkedIn(x, `${role} / Remote`)))
  );
}

console.error(`Running ${tasks.length} searches (last ${HOURS}h, up to ${LIMIT} each)...`);
const all = await pool(tasks, 4);
console.error(`Fetched ${all.length} listings`);

// ---------- filters ----------
const cutoff = Date.now() - HOURS * 3600 * 1000;
const reasons = {};
const drop = (r) => ((reasons[r] = (reasons[r] || 0) + 1), false);

const seenIds = new Set();
const kept = all.filter((j) => {
  if (seenIds.has(j.id)) return drop("same listing found twice");
  seenIds.add(j.id);
  if (!TITLE_OK.test(j.title) || TITLE_BAD.test(j.title) || TITLE_EXCLUDE_PROFILE.test(j.title)) return drop("title not a target role");
  const india = /india/i.test(j.location) || j.platform === "Naukri";
  if (!india) return drop("outside India");
  if (!j.remote && !CITY_OK.test(j.location)) return drop("not Chennai/Bengaluru/remote");
  if (j.postedAt && new Date(j.postedAt).getTime() < cutoff - (j.platform === "LinkedIn" ? 24 * 3600 * 1000 : 0)) return drop(`older than ${HOURS}h`);
  if (j.platform === "LinkedIn" && /(week|month)s? ago/i.test(j.postedTimeAgo || "")) return drop(`older than ${HOURS}h`);
  if (j.exp && (j.exp.min > 6 || (j.exp.max != null && j.exp.max < 3))) return drop("experience outside 3-6 yrs");
  return true;
});

// Cross-platform de-duplication: same company + same normalized title.
const norm = (s) => String(s || "").toLowerCase().replace(/\(.*?\)|[^a-z0-9 ]/g, " ").replace(/\b(pvt|ltd|limited|private|inc|llp|india|technologies|solutions|services)\b/g, "").replace(/\s+/g, " ").trim();
const byKey = new Map();
for (const j of kept) {
  const key = `${norm(j.company)}|${norm(j.title)}`;
  if (byKey.has(key)) {
    drop("duplicate across Naukri/LinkedIn");
    const prev = byKey.get(key);
    prev.alsoOn = [...new Set([...(prev.alsoOn || []), j.platform])];
    if (!prev.emailsFound && extractEmails(j.description).length) Object.assign(prev, { description: `${prev.description}\n${j.description}` });
    continue;
  }
  byKey.set(key, j);
}
const unique = [...byKey.values()];

// ---------- email extraction + verification ----------
const SKIP_EMAIL = /(noreply|no-reply|donotreply|privacy|support@|abuse|example\.com|grievance|unsubscribe|accommodation|fraud|scam|security)/i;
for (const j of unique) {
  const found = extractEmails(`${j.description}\n${j.extraText}`).filter((e) => !SKIP_EMAIL.test(e.email));
  j.emailsFound = found.map((f) => f.email);
  j.email = null;
  for (const f of found) {
    const a = await assessEmail(f.email, "job_post", { company: j.company, knownDomains: [], context: f.context });
    if (a.verified) {
      j.email = a.email;
      j.emailCheck = { domainMatch: a.checks.domainMatch, notes: a.notes };
      break;
    }
  }
}

const withEmail = unique.filter((j) => j.email);
writeFileSync(path.join(outDir, "jobs.json"), JSON.stringify(unique, null, 2));
const summary = {
  outDir,
  fetched: all.length,
  afterFilters: kept.length,
  unique: unique.length,
  withEmail: withEmail.length,
  dropped: reasons,
  jobsWithEmail: withEmail.map((j) => ({ platform: j.platform, company: j.company, title: j.title, location: j.location, exp: j.exp, postedAt: j.postedAt, email: j.email, domain: j.emailCheck.domainMatch, url: j.url, consultant: j.consultant })),
  noEmail: unique.filter((j) => !j.email).map((j) => `${j.platform} | ${j.company} | ${j.title} | ${j.location}`),
};
writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
