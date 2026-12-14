// Recipient identification. Sources, in priority order:
//   1. an address written in the job post itself;
//   2. an address on a company careers/job page the user supplies;
//   3. an address the user enters manually.
// Addresses are only ever *found*, never generated: no "firstname.lastname@"
// pattern guessing, no people search, no scraping of employee profiles.

import dns from "node:dns/promises";
import net from "node:net";
import * as cheerio from "cheerio";

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g;
const STRICT_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;

const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.in", "yahoo.in", "outlook.com", "hotmail.com",
  "live.com", "msn.com", "icloud.com", "me.com", "aol.com", "rediffmail.com", "proton.me", "protonmail.com",
  "zoho.com", "zohomail.in", "gmx.com", "yandex.com", "mail.com",
]);
const ATS_HOSTS = [
  "greenhouse.io", "lever.co", "myworkdayjobs.com", "workday.com", "smartrecruiters.com", "ashbyhq.com",
  "icims.com", "taleo.net", "successfactors.com", "naukri.com", "keka.com", "darwinbox.in", "zohorecruit.com",
  "zohorecruit.in", "freshteam.com", "bamboohr.com", "jobvite.com", "recruitee.com", "linkedin.com", "indeed.com",
  "breezy.hr", "workable.com", "teamtailor.com", "personio.de", "instahyre.com",
];
const TWO_LEVEL_TLDS = new Set(["co.in", "co.uk", "com.au", "co.jp", "com.sg", "co.nz", "org.in", "net.in", "com.br", "co.za", "ac.in", "gov.in"]);
const RECRUIT_LOCAL = /^(careers?|jobs?|hr|hiring|recruit\w*|talent\w*|resumes?|cv|apply|people|join\w*|work\w*|staffing|ta)$/i;
const BLOCKED_LOCAL = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|abuse|privacy|legal|support|sales|billing|press|media|security|webmaster)$/i;
const COMPANY_STOPWORDS = new Set([
  "inc", "ltd", "limited", "llc", "llp", "pvt", "private", "corp", "corporation", "co", "company", "group", "the",
  "technologies", "technology", "tech", "solutions", "services", "software", "systems", "global", "india", "labs",
  "consulting", "and", "of", "international", "digital", "analytics", "enterprises",
]);

export function registrableDomain(host) {
  const parts = String(host || "").toLowerCase().replace(/\.$/, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  const last2 = parts.slice(-2).join(".");
  return TWO_LEVEL_TLDS.has(last2) ? parts.slice(-3).join(".") : last2;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Company domains we can trust from job metadata (company website, non-ATS apply link, careers page). */
export function companyDomains({ companyUrl, applyUrl, careersPageUrl }) {
  const out = new Set();
  for (const u of [companyUrl, applyUrl, careersPageUrl]) {
    const h = hostOf(u);
    if (!h) continue;
    const reg = registrableDomain(h);
    if (ATS_HOSTS.some((a) => reg === a || h.endsWith(`.${a}`))) continue;
    out.add(reg);
  }
  return [...out];
}

function companyTokens(company) {
  return String(company || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !COMPANY_STOPWORDS.has(t));
}

export function domainMatch(domain, { company, knownDomains }) {
  const reg = registrableDomain(domain);
  if (FREEMAIL.has(reg)) return "freemail";
  if ((knownDomains || []).includes(reg)) return "exact";
  const label = reg.split(".")[0].replace(/-/g, "");
  const toks = companyTokens(company);
  if (toks.length && toks.join("") === label) return "name";
  if (toks.some((t) => t.length >= 4 && label.includes(t))) return "name";
  return "none";
}

/** Find addresses in free text, including "[at]"/"(dot)" obfuscation. */
export function extractEmails(text) {
  const deob = String(text || "")
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, "@")
    .replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".");
  const found = new Map();
  for (const m of deob.matchAll(EMAIL_RE)) {
    const email = m[0].replace(/\.+$/, "").toLowerCase();
    if (!found.has(email)) {
      const i = m.index ?? 0;
      found.set(email, deob.slice(Math.max(0, i - 120), i + email.length + 60).replace(/\s+/g, " ").trim());
    }
  }
  return [...found].map(([email, context]) => ({ email, context }));
}

async function hasMailServer(domain) {
  const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error("DNS timeout")), ms));
  try {
    const mx = await Promise.race([dns.resolveMx(domain), timeout(5000)]);
    if (mx.length) return { ok: true, detail: `MX: ${mx.sort((a, b) => a.priority - b.priority)[0].exchange}` };
  } catch (e) {
    if (e.message === "DNS timeout") return { ok: null, detail: "DNS lookup timed out" };
  }
  try {
    const a = await Promise.race([dns.resolve4(domain), timeout(5000)]);
    if (a.length) return { ok: true, detail: "No MX record; domain has an A record (implicit MX)" };
  } catch {
    /* fall through */
  }
  return { ok: false, detail: "Domain has no mail server (no MX/A record)" };
}

export async function assessEmail(email, source, ctx) {
  const e = String(email || "").trim().toLowerCase();
  const syntax = STRICT_EMAIL_RE.test(e);
  const [local, domain] = e.split("@");
  const result = { email: e, source, context: ctx.context || null, checks: {}, notes: [], verified: false, confidence: "low" };
  result.checks.syntax = syntax;
  if (!syntax) {
    result.notes.push("Invalid email address format.");
    return result;
  }
  if (BLOCKED_LOCAL.test(local)) result.notes.push("This looks like a no-reply or non-recruiting mailbox.");
  const mail = await hasMailServer(domain);
  result.checks.mailServer = mail.ok;
  result.notes.push(mail.detail);
  result.checks.domainMatch = domainMatch(domain, ctx);
  result.checks.recruitingMailbox = RECRUIT_LOCAL.test(local);

  const dm = result.checks.domainMatch;
  if (dm === "exact") result.notes.push("Domain matches the company's website/careers domain.");
  if (dm === "name") result.notes.push("Domain contains the company name (no company website was available to confirm).");
  if (dm === "freemail") result.notes.push("Personal/free email domain - confirm it belongs to the hiring team.");
  if (dm === "none") result.notes.push("Domain does not match the company name or website - verify before sending.");

  const mailOk = mail.ok !== false;
  const blocked = BLOCKED_LOCAL.test(local);
  if (source === "manual") {
    result.verified = mailOk;
    result.confidence = mailOk ? (dm === "exact" || dm === "name" ? "high" : "medium") : "low";
  } else if (source === "job_post") {
    // Written in the post itself, so it is associated with the job by definition.
    result.verified = mailOk && !blocked;
    result.confidence = !result.verified ? "low" : dm === "exact" || dm === "name" ? "high" : "medium";
  } else {
    // careers page: must be on the company's own domain.
    result.verified = mailOk && !blocked && (dm === "exact" || dm === "name");
    result.confidence = result.verified ? (result.checks.recruitingMailbox ? "high" : "medium") : "low";
  }
  return result;
}

// ----- careers page fetch (user-supplied URL), with SSRF protection -----

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("::ffff:127.") || v === "::";
}

export async function fetchCareersPageEmails(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("Careers page URL is invalid.");
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Careers page URL must use http(s).");
  const { address } = await dns.lookup(u.hostname);
  if (isPrivateIp(address)) throw new Error("Careers page URL points to a private network address.");
  const res = await fetch(u, {
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
    headers: { "User-Agent": "Mozilla/5.0 (compatible; PersonalJobApplicationAssistant/1.0)", Accept: "text/html" },
  });
  if (!res.ok) throw new Error(`Careers page returned HTTP ${res.status}.`);
  const finalHost = hostOf(res.url);
  if (finalHost) {
    const { address: finalAddr } = await dns.lookup(finalHost);
    if (isPrivateIp(finalAddr)) throw new Error("Careers page redirected to a private network address.");
  }
  const html = (await res.text()).slice(0, 2_000_000);
  const $ = cheerio.load(html);
  const mailtos = $('a[href^="mailto:"]')
    .map((_, el) => decodeURIComponent(($(el).attr("href") || "").slice(7).split("?")[0]))
    .get();
  $("script, style, noscript").remove();
  const text = `${$("body").text()}\n${mailtos.join("\n")}`;
  return { finalUrl: res.url, emails: extractEmails(text) };
}

/**
 * Collect and assess candidates. Returns the best verified recipient (or null)
 * plus every candidate with its checks, so the dashboard can show why.
 */
export async function identifyRecipient({ jobDescription, company, companyUrl, applyUrl, careersPageUrl, manualEmail }) {
  const knownDomains = companyDomains({ companyUrl, applyUrl, careersPageUrl });
  const ctxBase = { company, knownDomains };
  const candidates = [];
  const problems = [];

  if (manualEmail) {
    candidates.push(await assessEmail(manualEmail, "manual", { ...ctxBase, context: "Entered by you" }));
  }
  for (const f of extractEmails(jobDescription)) {
    candidates.push(await assessEmail(f.email, "job_post", { ...ctxBase, context: f.context }));
  }
  if (careersPageUrl) {
    try {
      const page = await fetchCareersPageEmails(careersPageUrl);
      for (const f of page.emails) {
        if (candidates.some((c) => c.email === f.email)) continue;
        candidates.push(await assessEmail(f.email, "careers_page", { ...ctxBase, context: f.context }));
      }
      if (!page.emails.length) problems.push("No email address was found on the careers page.");
    } catch (e) {
      problems.push(`Careers page could not be checked: ${e.message}`);
    }
  }

  const sourceRank = { manual: 0, job_post: 1, careers_page: 2 };
  const confRank = { high: 0, medium: 1, low: 2 };
  candidates.sort(
    (a, b) =>
      Number(b.verified) - Number(a.verified) ||
      sourceRank[a.source] - sourceRank[b.source] ||
      confRank[a.confidence] - confRank[b.confidence] ||
      Number(b.checks.recruitingMailbox) - Number(a.checks.recruitingMailbox)
  );
  const best = candidates.find((c) => c.verified) || null;

  let reason = null;
  if (!best) {
    if (!candidates.length) {
      reason = careersPageUrl
        ? "The job post and the careers page do not list an email address."
        : "The job post does not list an email address. Add the company's careers page URL or enter a recipient you have confirmed.";
    } else {
      reason = "Email addresses were found but none passed verification (see the checks for each).";
    }
  }
  return { best, candidates, knownDomains, problems, reason };
}
