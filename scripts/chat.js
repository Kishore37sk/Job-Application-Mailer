// Chat-driven workflow helper: Claude Code does the analysis and writing in
// the conversation; this script does the mechanical parts with the same
// services the dashboard uses (job fetch, recipient checks, fact checks,
// tracking, and sending through GSuite MCP).
//
//   node scripts/chat.js job <linkedin-url> [--careers <url>] [--email <addr>]
//        [--jd-file <path> --title <t> --company <c>]
//   node scripts/chat.js check --url <u> --to <addr> --subject <s> --body-file <path> --title <t> --company <c>
//   node scripts/chat.js send  ...same as check... --confirm [--score <n>] [--jd-file <path>]
//   node scripts/chat.js history

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { config } from "../server/config.js";
import {
  STATUS, addEvent, createApplication, findByJobKey, findSentSimilar, getActiveResume, getApplication,
  listApplications, openDb, transitionStatus, updateApplication,
} from "../server/db.js";
import { sendApplicationEmail } from "../server/services/gmailMcp.js";
import { checkEmail } from "../server/services/guards.js";
import { JobFetchUnavailable, fetchPublicJob, parseLinkedInAnyUrl as parseLinkedIn } from "../server/services/linkedin.js";

/** LinkedIn job/post URLs, plus Naukri job listings (…-<id> at the end of the path). */
function parseLinkedInAnyUrl(input) {
  const s = String(input || "").trim();
  const m = s.match(/^https?:\/\/(?:www\.)?naukri\.com\/job-listings-[^?#]*?-(\d{9,15})(?:[?#/]|$)/i);
  if (m) return { jobId: m[1], jobKey: `naukri:${m[1]}`, canonicalUrl: s.split(/[?#]/)[0] };
  return parseLinkedIn(s);
}
import { assessEmail, companyDomains, identifyRecipient } from "../server/services/recipient.js";
import { loadVerifiedResumeBytes } from "../server/services/resume.js";

const [cmd, ...rest] = process.argv.slice(2);
const opts = { _: [] };
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) {
    const k = rest[i].slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) opts[k] = true;
    else opts[k] = rest[++i];
  } else opts._.push(rest[i]);
}
const out = (o) => console.log(JSON.stringify(o, null, 2));
const fail = (msg, extra = {}) => {
  out({ ok: false, error: msg, ...extra });
  process.exit(1);
};

openDb();
const resume = getActiveResume();
if (!resume) fail("No resume stored. Upload Kishore.pdf first.");

async function jobCmd() {
  const url = opts._[0] || opts.url;
  const parsed = parseLinkedInAnyUrl(url);
  const existing = findByJobKey(parsed.jobKey);
  let job;
  let jdSource;
  if (opts["jd-file"]) {
    job = { title: opts.title || null, company: opts.company || null, descriptionText: readFileSync(opts["jd-file"], "utf8"), companyUrl: null, applyUrl: null };
    jdSource = "pasted";
  } else {
    try {
      job = await fetchPublicJob(parsed.canonicalUrl, { mode: config.linkedinFetchMode });
      jdSource = "linkedin_public";
    } catch (e) {
      if (!(e instanceof JobFetchUnavailable)) throw e;
      return out({ ok: true, jobKey: parsed.jobKey, canonicalUrl: parsed.canonicalUrl, available: false, reason: e.reason,
        duplicate: existing ? { status: existing.status, sentAt: existing.sent_at, to: existing.recipient_email } : null });
    }
  }
  const rec = await identifyRecipient({
    jobDescription: job.descriptionText, company: job.company, companyUrl: job.companyUrl, applyUrl: job.applyUrl,
    careersPageUrl: opts.careers || null, manualEmail: opts.email || null,
  });
  out({
    ok: true,
    jobKey: parsed.jobKey,
    canonicalUrl: parsed.canonicalUrl,
    available: true,
    jdSource,
    duplicate: existing ? { status: existing.status, sentAt: existing.sent_at, to: existing.recipient_email } : null,
    similarSent: findSentSimilar(job.company, job.title, "-"),
    job: { title: job.title, company: job.company, location: job.location, employmentType: job.employmentType, seniority: job.seniority, companyUrl: job.companyUrl, applyUrl: job.applyUrl },
    recipient: { best: rec.best, candidates: rec.candidates, reason: rec.reason, problems: rec.problems },
    description: job.descriptionText,
  });
}

function draftArgs() {
  for (const k of ["url", "to", "subject", "body-file", "title", "company"]) if (!opts[k] || opts[k] === true) fail(`--${k} is required`);
  const parsed = parseLinkedInAnyUrl(opts.url);
  const body = readFileSync(opts["body-file"], "utf8").replace(/\r\n/g, "\n").trim();
  return { parsed, body, to: String(opts.to).trim().toLowerCase(), subject: String(opts.subject).trim() };
}

async function checkDraft({ parsed, body, to, subject }) {
  const assessed = await assessEmail(to, "manual", { company: opts.company, knownDomains: companyDomains({}), context: null });
  const checks = checkEmail({
    subject, body,
    job: { title: opts.title, company: opts.company, url: parsed.canonicalUrl },
    resumeText: resume.text,
    sender: { phone: "+91 7708179480", email: config.senderEmail, links: "kishore.in" },
    atsMissing: [],
  });
  return { assessed, checks };
}

async function checkCmd() {
  const d = draftArgs();
  const { assessed, checks } = await checkDraft(d);
  out({ ok: checks.ok && assessed.checks.syntax && assessed.checks.mailServer !== false, recipient: assessed, checks });
}

async function sendCmd() {
  if (opts.confirm !== true) fail("Refusing to send without --confirm (only after the user approved this exact email).");
  const d = draftArgs();
  const existing = findByJobKey(d.parsed.jobKey);
  if (existing?.status === STATUS.SENT) {
    fail(`Already sent for this job on ${existing.sent_at} to ${existing.recipient_email}.`, { messageId: existing.gmail_message_id });
  }
  // The same LinkedIn post has two link forms (share vs activity id), so the
  // job key alone misses re-posts. Also refuse the same company + title, and
  // the same recruiter address for the same title.
  const similar = findSentSimilar(opts.company, opts.title, existing?.id || "-");
  const sameRecipient = similar.find((s) => s.recipient_email === d.to) || similar[0];
  if (sameRecipient && !opts["allow-duplicate"]) {
    fail(`Already sent "${sameRecipient.job_title}" at ${sameRecipient.company} to ${sameRecipient.recipient_email} on ${sameRecipient.sent_at}. Pass --allow-duplicate to send anyway.`, {
      duplicateOf: sameRecipient.linkedin_url,
    });
  }
  const { assessed, checks } = await checkDraft(d);
  if (!assessed.checks.syntax || assessed.checks.mailServer === false) fail(`Recipient cannot receive email: ${assessed.notes.join(" ")}`);
  if (!checks.ok) fail(`Email has problems: ${checks.errors.join(" ")}`, { checks });
  // --resume <tailored.pdf> attaches a job-tailored resume built by
  // scripts/build-resume.js; otherwise the original uploaded PDF is attached.
  let buffer;
  let attachName;
  if (opts.resume && opts.resume !== true) {
    buffer = readFileSync(opts.resume);
    if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") fail("The tailored resume is not a PDF.");
    if (buffer.length > config.maxResumeBytes) fail("The tailored resume is too large.");
    attachName = path.basename(opts.resume);
  } else {
    buffer = loadVerifiedResumeBytes(resume);
    attachName = resume.filename;
  }
  const attachSha = createHash("sha256").update(buffer).digest("hex");

  const id = existing?.id || createApplication({ jobKey: d.parsed.jobKey, linkedinUrl: opts.url, canonicalUrl: d.parsed.canonicalUrl });
  updateApplication(id, {
    job_title: opts.title,
    company: opts.company,
    job_description: opts["jd-file"] ? readFileSync(opts["jd-file"], "utf8") : getApplication(id).job_description,
    jd_source: opts["jd-file"] ? "chat" : getApplication(id).jd_source,
    relevance_score: opts.score ? Number(opts.score) : null,
    recipient_email: d.to,
    recipient_source: opts["recipient-source"] || "chat",
    recipient_json: { best: assessed, candidates: [assessed] },
    email_subject: d.subject,
    email_body: d.body,
    email_checks_json: checks,
    resume_id: resume.id,
    resume_filename: attachName,
    resume_sha256: attachSha,
    status: STATUS.PENDING_REVIEW,
    status_reason: "Approved in chat",
  });
  if (!transitionStatus(id, [STATUS.PENDING_REVIEW], STATUS.APPROVED, { approved_at: new Date().toISOString() })) {
    fail("Could not claim this application for sending (already in progress?).");
  }
  addEvent(id, "approved", `Approved in chat. To ${d.to}; subject "${d.subject}"`);
  try {
    const sent = await sendApplicationEmail({ to: d.to, subject: d.subject, body: d.body, attachment: { filename: attachName, buffer } });
    updateApplication(id, {
      status: STATUS.SENT, status_reason: "Gmail confirmed the email was sent",
      gmail_message_id: sent.messageId, gmail_thread_id: sent.threadId, sent_at: new Date().toISOString(),
    });
    addEvent(id, "sent", `Gmail message ${sent.messageId}, thread ${sent.threadId}`);
    out({ ok: true, sent: true, messageId: sent.messageId, threadId: sent.threadId, to: d.to, attachment: attachName, warnings: checks.warnings });
  } catch (e) {
    updateApplication(id, { status: STATUS.FAILED, status_reason: e.ambiguous ? "Send result UNCONFIRMED - check Gmail Sent folder" : "Gmail rejected the send", last_error: e.message });
    addEvent(id, "send_failed", e.message);
    fail(e.message, { sent: false, authExpired: Boolean(e.authExpired), unconfirmed: Boolean(e.ambiguous) });
  }
}

function historyCmd() {
  out(listApplications().map((a) => ({ title: a.job_title, company: a.company, status: a.status, to: a.recipient_email, sentAt: a.sent_at, url: a.linkedin_url })));
}

const commands = { job: jobCmd, check: checkCmd, send: sendCmd, history: historyCmd };
if (!commands[cmd]) fail(`Unknown command "${cmd}". Use: job | check | send | history`);
try {
  await commands[cmd]();
} catch (e) {
  fail(e.message);
}
