import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import multer from "multer";
import { ROOT, config, setupStatus } from "./config.js";
import {
  STATUS, addEvent, createApplication, findByJobKey, findSentSimilar, getActiveResume, getApplication,
  insertResume, listApplications, listEvents, openDb, transitionStatus, updateApplication, updateResumeProfile,
} from "./db.js";
import { AiError, analyzeResume } from "./services/ai.js";
import { listMcpTools } from "./services/gmailMcp.js";
import { LinkedInUrlError, parseLinkedInJobUrl } from "./services/linkedin.js";
import {
  approveAndSend, draftAndRoute, isRunning, processApplication, recheckEmail, refreshRecipient, runInBackground, setManualRecipient,
} from "./services/pipeline.js";
import { ResumeError, experienceMonths, formatMonths, storeResume } from "./services/resume.js";

openDb();
const app = express();
app.disable("x-powered-by");

// ---------- security middleware ----------
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
app.use((req, res, next) => {
  // DNS-rebinding protection: only answer for expected Host names.
  const host = String(req.headers.host || "").toLowerCase().replace(/:\d+$/, "");
  if (!LOCAL_HOSTS.has(host) && !config.allowedHosts.includes(host)) {
    return res.status(421).send("Unexpected Host header. Add it to ALLOWED_HOSTS if this is intentional.");
  }
  res.set({
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
  });
  next();
});

if (config.dashboardToken) {
  app.use((req, res, next) => {
    const [scheme, value] = String(req.headers.authorization || "").split(" ");
    const pass = scheme === "Basic" && value ? Buffer.from(value, "base64").toString().split(":").slice(1).join(":") : "";
    if (pass === config.dashboardToken) return next();
    res.set("WWW-Authenticate", 'Basic realm="Job Application Mailer"').status(401).send("Authentication required");
  });
}

// CSRF: state-changing requests must carry a custom header, which browsers
// will not send cross-origin without a CORS preflight that we never approve.
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.headers["x-requested-with"] !== "job-mailer") {
    return res.status(403).json({ error: "Missing X-Requested-With header" });
  }
  next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(ROOT, "public"), { index: "index.html" }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxResumeBytes, files: 1 } });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });

function resumeSummary(r) {
  if (!r) return null;
  const months = r.profile ? experienceMonths(r.profile.experience) : null;
  return {
    id: r.id,
    filename: r.filename,
    sizeBytes: r.size_bytes,
    pageCount: r.page_count,
    sha256: r.sha256,
    uploadedAt: r.uploaded_at,
    profile: r.profile,
    textWarnings: r.textWarnings,
    experience: months == null ? null : { months, text: formatMonths(months) },
    textPreview: r.text,
  };
}

// ---------- status ----------
app.get("/api/status", (req, res) => {
  const r = getActiveResume();
  res.json({ setup: setupStatus(), resume: r ? { filename: r.filename, analyzed: Boolean(r.profile) } : null, statuses: STATUS });
});

app.get("/api/gmail/check", wrap(async (req, res) => {
  const tools = await listMcpTools();
  res.json({ ok: tools.includes("send_email_with_attachment"), tools, credentialsConfigured: setupStatus().gmailCredentials });
}));

// ---------- resume ----------
app.post("/api/resume", upload.single("resume"), wrap(async (req, res) => {
  if (!req.file) throw httpError(400, "Choose a PDF file to upload.");
  const stored = await storeResume(req.file.buffer, req.file.originalname);
  const id = insertResume(stored);
  let aiError = null;
  try {
    const profile = await analyzeResume({ pdfBase64: req.file.buffer.toString("base64"), text: stored.text });
    updateResumeProfile(id, profile);
  } catch (e) {
    if (!(e instanceof AiError)) throw e;
    aiError = e.message;
  }
  res.json({ resume: resumeSummary(getActiveResume()), aiError });
}));

app.post("/api/resume/analyze", wrap(async (req, res) => {
  const r = getActiveResume();
  if (!r) throw httpError(400, "Upload a resume first.");
  const profile = await analyzeResume({ pdfBase64: readFileSync(r.stored_path).toString("base64"), text: r.text });
  updateResumeProfile(r.id, profile);
  res.json({ resume: resumeSummary(getActiveResume()) });
}));

app.get("/api/resume", (req, res) => res.json({ resume: resumeSummary(getActiveResume()) }));

app.get("/api/resume/file", (req, res) => {
  const r = getActiveResume();
  if (!r || !existsSync(r.stored_path)) return res.status(404).send("No resume uploaded");
  res.set("Content-Type", "application/pdf");
  res.set("Content-Disposition", `inline; filename="${r.filename.replace(/"/g, "")}"`);
  res.send(readFileSync(r.stored_path));
});

// ---------- applications ----------
app.get("/api/applications", (req, res) => res.json({ applications: listApplications() }));

app.post("/api/applications", wrap(async (req, res) => {
  const { linkedinUrl, careersPageUrl, recipientEmail, jobDescription, jobTitle, company } = req.body || {};
  let parsed;
  try {
    parsed = parseLinkedInJobUrl(linkedinUrl);
  } catch (e) {
    if (e instanceof LinkedInUrlError) throw httpError(400, e.message);
    throw e;
  }
  const resume = getActiveResume();
  if (!resume?.profile) throw httpError(400, "Upload your resume (and let it finish analyzing) before adding jobs.");

  const existing = findByJobKey(parsed.jobKey);
  if (existing) {
    return res.status(409).json({
      error: `This job was already processed (status: ${existing.status}).`,
      duplicateOf: existing.id,
    });
  }
  if (careersPageUrl) {
    try {
      new URL(careersPageUrl);
    } catch {
      throw httpError(400, "The careers page URL is not valid.");
    }
  }
  const id = createApplication({ ...parsed, linkedinUrl: String(linkedinUrl).trim(), careersPageUrl: careersPageUrl || null });
  if (recipientEmail) updateApplication(id, { recipient_email: String(recipientEmail).trim().toLowerCase(), recipient_source: "manual" });

  const manualJd = jobDescription && String(jobDescription).trim().length >= 100
    ? { description: String(jobDescription).trim(), title: jobTitle?.trim() || null, company: company?.trim() || null }
    : null;
  if (manualJd && (!manualJd.title || !manualJd.company)) {
    updateApplication(id, { status: STATUS.NEEDS_JD, status_reason: "Add the job title and company along with the pasted description." });
  } else {
    runInBackground(id, "Processing", () => processApplication(id, { manualJd }));
  }
  res.status(202).json({ id });
}));

app.get("/api/applications/:id", (req, res) => {
  const a = getApplication(req.params.id);
  if (!a) return res.status(404).json({ error: "Not found" });
  res.json({
    application: a,
    events: listEvents(a.id),
    running: isRunning(a.id),
    similarSent: a.status === STATUS.SENT ? [] : findSentSimilar(a.company, a.job_title, a.id),
  });
});

function load(id, { notIn = [STATUS.SENT, STATUS.APPROVED] } = {}) {
  const a = getApplication(id);
  if (!a) throw httpError(404, "Application not found");
  if (notIn.includes(a.status)) throw httpError(409, `Not allowed while status is "${a.status}".`);
  if (isRunning(id)) throw httpError(409, "This application is still processing. Wait for it to finish.");
  return a;
}

app.post("/api/applications/:id/job-description", wrap(async (req, res) => {
  const a = load(req.params.id);
  const { description, title, company, location } = req.body || {};
  if (!description || description.trim().length < 100) throw httpError(400, "Paste the full job description (at least 100 characters).");
  if (!title?.trim() || !company?.trim()) throw httpError(400, "Job title and company are required.");
  updateApplication(a.id, { status: STATUS.ANALYZING, status_reason: "Analyzing the job description you provided", relevance_override: 0 });
  runInBackground(a.id, "Processing", () =>
    processApplication(a.id, { manualJd: { description: description.trim(), title: title.trim(), company: company.trim(), location: location?.trim() || null } })
  );
  res.status(202).json({ ok: true });
}));

app.post("/api/applications/:id/proceed", wrap(async (req, res) => {
  const a = load(req.params.id);
  if (a.status !== STATUS.LOW_RELEVANCE) throw httpError(409, "Only low-relevance applications need this decision.");
  updateApplication(a.id, { relevance_override: 1 });
  addEvent(a.id, "relevance_override", "You chose to proceed despite low relevance");
  runInBackground(a.id, "Drafting", () => draftAndRoute(a.id));
  res.status(202).json({ ok: true });
}));

app.post("/api/applications/:id/regenerate", wrap(async (req, res) => {
  const a = load(req.params.id);
  if (!a.analysis) throw httpError(409, "There is no analysis yet.");
  runInBackground(a.id, "Drafting", () => draftAndRoute(a.id));
  res.status(202).json({ ok: true });
}));

app.post("/api/applications/:id/retry-analysis", wrap(async (req, res) => {
  const a = load(req.params.id);
  const manualJd = a.jd_source === "manual" && a.job_description
    ? { description: a.job_description, title: a.job_title, company: a.company, location: a.location }
    : null;
  updateApplication(a.id, { status: STATUS.ANALYZING, status_reason: "Retrying", last_error: null });
  runInBackground(a.id, "Processing", () => processApplication(a.id, { manualJd }));
  res.status(202).json({ ok: true });
}));

app.patch("/api/applications/:id/email", wrap(async (req, res) => {
  const a = load(req.params.id);
  const { subject, body } = req.body || {};
  if (typeof subject !== "string" || typeof body !== "string") throw httpError(400, "subject and body are required.");
  if (/[\r\n]/.test(subject)) throw httpError(400, "The subject must be a single line.");
  updateApplication(a.id, { email_subject: subject.trim(), email_body: body.replace(/\r\n/g, "\n").trim() });
  addEvent(a.id, "email_edited", `${body.trim().split(/\s+/).length} words`);
  const checks = recheckEmail(a.id);
  res.json({ checks, application: getApplication(a.id) });
}));

app.patch("/api/applications/:id/recipient", wrap(async (req, res) => {
  const a = load(req.params.id);
  try {
    const assessed = await setManualRecipient(a.id, String(req.body?.email || ""));
    res.json({ recipient: assessed, application: getApplication(a.id) });
  } catch (e) {
    throw httpError(400, e.message);
  }
}));

app.post("/api/applications/:id/careers-page", wrap(async (req, res) => {
  const a = load(req.params.id);
  const url = String(req.body?.url || "").trim();
  try {
    new URL(url);
  } catch {
    throw httpError(400, "Enter a valid careers page URL.");
  }
  updateApplication(a.id, { careers_page_url: url });
  runInBackground(a.id, "Recipient lookup", () => refreshRecipient(a.id));
  res.status(202).json({ ok: true });
}));

app.post("/api/applications/:id/send", wrap(async (req, res) => {
  const { reviewedAt, recipient, confirm } = req.body || {};
  if (confirm !== true) throw httpError(400, "Explicit confirmation is required to send.");
  if (isRunning(req.params.id)) throw httpError(409, "This application is still processing.");
  const sent = await approveAndSend(req.params.id, { reviewedAt, recipient });
  res.json({ application: sent });
}));

app.post("/api/applications/:id/reject", wrap(async (req, res) => {
  const a = load(req.params.id);
  transitionStatus(a.id, [a.status], STATUS.REJECTED, { status_reason: req.body?.reason?.slice(0, 300) || "Rejected by you" });
  addEvent(a.id, "rejected", req.body?.reason || null);
  res.json({ application: getApplication(a.id) });
}));

app.post("/api/applications/:id/manual", wrap(async (req, res) => {
  const a = load(req.params.id);
  transitionStatus(a.id, [a.status], STATUS.MANUAL, {
    status_reason: `Apply through the application link: ${a.application_link || a.canonical_url}`,
  });
  addEvent(a.id, "manual_application", a.application_link || a.canonical_url);
  res.json({ application: getApplication(a.id) });
}));

// ---------- errors ----------
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? `The file is larger than ${config.maxResumeBytes / 1048576} MB.` : err.message });
  }
  const status = err.status || (err instanceof ResumeError || err instanceof AiError ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || "Unexpected error", authExpired: err.authExpired || undefined });
});

export { app };

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(ROOT, "server", "index.js")) {
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) && !config.dashboardToken) {
    console.error(`Refusing to listen on ${config.host} without DASHBOARD_TOKEN: the dashboard can send email as you.`);
    process.exit(1);
  }
  app.listen(config.port, config.host, () => {
    const s = setupStatus();
    console.log(`Job Application Mailer running at http://localhost:${config.port}`);
    if (!s.anthropicKey) console.log("  ! ANTHROPIC_API_KEY is not set - AI analysis will fail.");
    if (!s.mcpBuilt) console.log("  ! GSuite MCP is not built - run: npm run setup:mcp");
    if (!s.gmailCredentials) console.log("  ! Gmail is not authorized - run: npm run gmail:auth");
  });
}
