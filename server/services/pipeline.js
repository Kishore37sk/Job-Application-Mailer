import { config } from "../config.js";
import {
  STATUS, addEvent, findSentSimilar, getActiveResume, getApplication, transitionStatus, updateApplication, getResume,
} from "../db.js";
import { analyzeJobMatch, generateEmail } from "./ai.js";
import { findPreviousApplicationEmails, sendApplicationEmail, GmailError } from "./gmailMcp.js";
import { atsKeywordAlignment, checkEmail, verifyAnalysis } from "./guards.js";
import { JobFetchUnavailable, fetchPublicJob } from "./linkedin.js";
import { identifyRecipient, assessEmail, companyDomains } from "./recipient.js";
import { experienceMonths, formatMonths, loadVerifiedResumeBytes } from "./resume.js";

const running = new Set();

/** Fire-and-forget background step, with errors recorded on the application. */
export function runInBackground(id, label, fn) {
  if (running.has(id)) return false;
  running.add(id);
  Promise.resolve()
    .then(fn)
    .catch((e) => {
      console.error(`[${label}] ${id}:`, e);
      updateApplication(id, { status: STATUS.FAILED, status_reason: `${label} failed`, last_error: e.message });
      addEvent(id, "error", `${label}: ${e.message}`);
    })
    .finally(() => running.delete(id));
  return true;
}

export const isRunning = (id) => running.has(id);

export function subjectFor(jobTitle, name) {
  return `Application for ${jobTitle} – ${name}`;
}

function senderDetails(profile) {
  return {
    name: profile?.name || config.senderName,
    phone: profile?.phone || "",
    email: profile?.email || config.senderEmail,
    links: (profile?.links || []).map((l) => l.url || l.label).join(" "),
  };
}

function signature(profile) {
  const s = senderDetails(profile);
  return [s.name, s.phone, s.email].filter(Boolean).join("\n");
}

/** Step 2: obtain the job description (LinkedIn public page or user-provided). */
export async function processApplication(id, { manualJd } = {}) {
  const app = getApplication(id);
  const resume = getActiveResume();
  if (!resume?.profile) throw new Error("Upload and analyze your resume first.");

  let job;
  if (manualJd?.description) {
    job = {
      title: manualJd.title || app.job_title,
      company: manualJd.company || app.company,
      location: manualJd.location || app.location,
      employmentType: null,
      descriptionText: manualJd.description,
      companyUrl: manualJd.companyUrl || null,
      applyUrl: manualJd.applyUrl || null,
    };
    updateApplication(id, { jd_source: "manual" });
    addEvent(id, "jd_manual", `${manualJd.description.length} characters provided`);
  } else {
    try {
      job = await fetchPublicJob(app.canonical_url, { mode: config.linkedinFetchMode });
      updateApplication(id, { jd_source: "linkedin_public" });
      addEvent(id, "jd_fetched", `${job.descriptionText.length} characters from the public job page`);
    } catch (e) {
      if (!(e instanceof JobFetchUnavailable)) throw e;
      updateApplication(id, {
        status: STATUS.NEEDS_JD,
        status_reason: `${e.reason} Paste the job description (and title/company) to continue.`,
      });
      addEvent(id, "jd_unavailable", e.reason);
      return;
    }
  }

  updateApplication(id, {
    job_title: job.title,
    company: job.company,
    location: job.location,
    employment_type: job.employmentType,
    job_description: job.descriptionText,
    job_meta_json: { companyUrl: job.companyUrl, applyUrl: job.applyUrl, seniority: job.seniority || null, datePosted: job.datePosted || null },
    application_link: job.applyUrl || app.canonical_url,
    resume_id: resume.id,
    resume_filename: resume.filename,
    resume_sha256: resume.sha256,
    status: STATUS.ANALYZING,
    status_reason: "Comparing the job description with your resume",
  });

  // Step 3: AI analysis + deterministic verification.
  const months = experienceMonths(resume.profile.experience);
  const raw = await analyzeJobMatch({
    job: { url: app.canonical_url, title: job.title, company: job.company, location: job.location, employmentType: job.employmentType, description: job.descriptionText },
    profile: resume.profile,
    resumeText: resume.text,
    experienceSummary: `${formatMonths(months)} (${months} months)`,
  });
  const analysis = verifyAnalysis(raw, resume.text);
  analysis.ats = atsKeywordAlignment(raw.jd.atsKeywords, resume.text);
  analysis.experienceMonths = months;
  analysis.experienceText = formatMonths(months);
  const title = job.title || raw.jd.title;
  const company = job.company || raw.jd.company;
  updateApplication(id, {
    job_title: title,
    company,
    location: job.location || raw.jd.location,
    employment_type: job.employmentType || raw.jd.employmentType,
    analysis_json: analysis,
    relevance_score: raw.match.relevanceScore,
  });
  addEvent(id, "analyzed", `Relevance ${raw.match.relevanceScore}/100 (${raw.match.relevance}); ATS keywords ${analysis.ats.percent ?? "n/a"}%`);

  const similar = findSentSimilar(company, title, id);
  if (similar.length) addEvent(id, "duplicate_warning", `Already sent for the same company and title on ${similar[0].sent_at}`);

  const fresh = getApplication(id);
  const lowRelevance = raw.match.relevance === "not_relevant" || raw.match.relevanceScore < config.relevanceThreshold;
  if (lowRelevance && !fresh.relevance_override) {
    updateApplication(id, {
      status: STATUS.LOW_RELEVANCE,
      status_reason: `Relevance ${raw.match.relevanceScore}/100 is below your threshold of ${config.relevanceThreshold}. Review the match report and decide whether to proceed.`,
    });
    return;
  }
  await draftAndRoute(id);
}

/** Steps 4-6: find the recipient, write the email, and route to review. */
export async function draftAndRoute(id) {
  const app = getApplication(id);
  const resume = getResume(app.resume_id) || getActiveResume();
  const analysis = app.analysis;
  updateApplication(id, { status: STATUS.ANALYZING, status_reason: "Finding the recipient and drafting the email" });

  const rec = await identifyRecipient({
    jobDescription: app.job_description,
    company: app.company,
    companyUrl: app.job_meta?.companyUrl,
    applyUrl: app.job_meta?.applyUrl,
    careersPageUrl: app.careers_page_url,
    manualEmail: app.recipient_source === "manual" ? app.recipient_email : null,
  });
  addEvent(id, "recipient", rec.best ? `${rec.best.email} (${rec.best.source}, ${rec.best.confidence})` : rec.reason);

  const draft = await generateEmail({
    job: { url: app.canonical_url, title: app.job_title, company: app.company, requirements: analysis.jd.requiredQualifications },
    match: analysis.match,
    profile: resume.profile,
    resumeText: resume.text,
  });
  const body = `${draft.greeting}\n\n${draft.body.trim()}\n\nBest regards,\n${signature(resume.profile)}`;
  const subject = subjectFor(app.job_title, resume.profile.name);
  const checks = checkEmail({
    subject,
    body,
    job: { title: app.job_title, company: app.company, url: app.canonical_url },
    resumeText: resume.text,
    sender: senderDetails(resume.profile),
    atsMissing: analysis.ats?.missing || [],
  });
  addEvent(id, "drafted", `${checks.wordCount} words, ${checks.errors.length} errors, ${checks.warnings.length} warnings`);

  updateApplication(id, {
    recipient_email: rec.best?.email || null,
    recipient_source: rec.best?.source || null,
    recipient_json: rec,
    email_subject: subject,
    email_body: body,
    email_checks_json: { ...checks, claimsUsed: draft.claimsUsed },
    status: rec.best ? STATUS.PENDING_REVIEW : STATUS.EMAIL_NOT_FOUND,
    status_reason: rec.best ? "Ready for your review" : rec.reason,
  });
}

/** Re-run recipient identification only (e.g. after adding a careers page URL), keeping the email text. */
export async function refreshRecipient(id) {
  const app = getApplication(id);
  const rec = await identifyRecipient({
    jobDescription: app.job_description,
    company: app.company,
    companyUrl: app.job_meta?.companyUrl,
    applyUrl: app.job_meta?.applyUrl,
    careersPageUrl: app.careers_page_url,
    manualEmail: app.recipient_source === "manual" ? app.recipient_email : null,
  });
  addEvent(id, "recipient", rec.best ? `${rec.best.email} (${rec.best.source}, ${rec.best.confidence})` : rec.reason);
  const ready = rec.best && app.email_body;
  updateApplication(id, {
    recipient_email: rec.best?.email || null,
    recipient_source: rec.best?.source || null,
    recipient_json: rec,
    status: ready ? STATUS.PENDING_REVIEW : STATUS.EMAIL_NOT_FOUND,
    status_reason: ready ? "Ready for your review" : rec.reason,
  });
}

export function recheckEmail(id) {
  const app = getApplication(id);
  const resume = getResume(app.resume_id) || getActiveResume();
  const checks = checkEmail({
    subject: app.email_subject,
    body: app.email_body,
    job: { title: app.job_title, company: app.company, url: app.canonical_url },
    resumeText: resume.text,
    sender: senderDetails(resume.profile),
    atsMissing: app.analysis?.ats?.missing || [],
  });
  updateApplication(id, { email_checks_json: { ...checks, claimsUsed: app.email_checks?.claimsUsed || [] } });
  return checks;
}

export async function setManualRecipient(id, email) {
  const app = getApplication(id);
  const assessed = await assessEmail(email, "manual", {
    company: app.company,
    knownDomains: companyDomains({ companyUrl: app.job_meta?.companyUrl, applyUrl: app.job_meta?.applyUrl, careersPageUrl: app.careers_page_url }),
    context: "Entered by you",
  });
  if (!assessed.checks.syntax) throw new Error("That email address is not valid.");
  if (assessed.checks.mailServer === false) throw new Error(`That domain cannot receive email: ${assessed.notes.join(" ")}`);
  const prev = app.recipient || { candidates: [] };
  const candidates = [assessed, ...(prev.candidates || []).filter((c) => c.email !== assessed.email)];
  const nextStatus = [STATUS.EMAIL_NOT_FOUND, STATUS.MANUAL, STATUS.FAILED].includes(app.status) && app.email_body ? STATUS.PENDING_REVIEW : app.status;
  updateApplication(id, {
    recipient_email: assessed.email,
    recipient_source: "manual",
    recipient_json: { ...prev, best: assessed, candidates, reason: null },
    status: nextStatus,
    status_reason: nextStatus === STATUS.PENDING_REVIEW ? "Ready for your review" : app.status_reason,
  });
  addEvent(id, "recipient_changed", `${assessed.email} (manual)`);
  return assessed;
}

/**
 * Step 7-8: send after explicit approval. `reviewedAt` must equal the
 * application's updated_at that the user was looking at, so an edit made in
 * another tab (or by a background step) can never be sent unseen.
 */
export async function approveAndSend(id, { reviewedAt, recipient }) {
  const app = getApplication(id);
  if (!app) throw Object.assign(new Error("Application not found"), { status: 404 });
  if (![STATUS.PENDING_REVIEW, STATUS.FAILED].includes(app.status)) {
    throw Object.assign(new Error(`Cannot send while status is "${app.status}".`), { status: 409 });
  }
  if (app.updated_at !== reviewedAt) {
    throw Object.assign(new Error("This application changed after you opened it. Review the latest version and approve again."), { status: 409 });
  }
  if (!app.recipient_email || app.recipient_email !== recipient) {
    throw Object.assign(new Error("The recipient does not match what you reviewed."), { status: 409 });
  }
  if (app.gmail_message_id) throw Object.assign(new Error("Gmail already confirmed this email as sent."), { status: 409 });
  const checks = recheckEmail(id);
  if (!checks.ok) throw Object.assign(new Error(`Fix these before sending: ${checks.errors.join(" ")}`), { status: 422 });

  const resume = getResume(app.resume_id);
  if (!resume) throw Object.assign(new Error("The resume for this application no longer exists."), { status: 422 });
  const buffer = loadVerifiedResumeBytes(resume);

  const previous = await findPreviousApplicationEmails({ to: app.recipient_email, jobTitle: app.job_title });
  if (previous?.length) {
    throw Object.assign(
      new Error(`Gmail shows you already emailed ${app.recipient_email} about "${app.job_title}" (${previous[0].date}).`),
      { status: 409 }
    );
  }

  // Atomic claim: only one request can move this row into "Approved".
  const fromStatus = app.status;
  if (!transitionStatus(id, [fromStatus], STATUS.APPROVED, { approved_at: new Date().toISOString(), status_reason: "Sending through Gmail", last_error: null })) {
    throw Object.assign(new Error("This application is already being sent."), { status: 409 });
  }
  addEvent(id, "approved", `To ${app.recipient_email}; subject "${app.email_subject}"; resume ${resume.filename} (${resume.sha256.slice(0, 12)})`);

  try {
    const sent = await sendApplicationEmail({
      to: app.recipient_email,
      subject: app.email_subject,
      body: app.email_body,
      attachment: { filename: resume.filename, buffer },
    });
    updateApplication(id, {
      status: STATUS.SENT,
      status_reason: "Gmail confirmed the email was sent",
      gmail_message_id: sent.messageId,
      gmail_thread_id: sent.threadId,
      sent_at: new Date().toISOString(),
    });
    addEvent(id, "sent", `Gmail message ${sent.messageId}, thread ${sent.threadId}, labels ${sent.labelIds.join(",")}`);
    return getApplication(id);
  } catch (e) {
    const msg = e instanceof GmailError ? e.message : `Unexpected error: ${e.message}`;
    const reason =
      e instanceof GmailError && !e.ambiguous
        ? "Sending failed - Gmail rejected the request, nothing was sent"
        : "Send result UNCONFIRMED - check your Gmail Sent folder before retrying";
    updateApplication(id, { status: STATUS.FAILED, status_reason: reason, last_error: msg });
    addEvent(id, "send_failed", msg);
    throw Object.assign(new Error(msg), { status: 502, authExpired: e.authExpired || false });
  }
}
