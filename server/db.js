import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

export const STATUS = Object.freeze({
  ANALYZING: "Analyzing",
  NEEDS_JD: "Job Description Needed",
  LOW_RELEVANCE: "Low Relevance - Decision Needed",
  EMAIL_NOT_FOUND: "Email Not Found",
  MANUAL: "Manual Application Required",
  PENDING_REVIEW: "Pending Review",
  APPROVED: "Approved",
  SENT: "Sent",
  FAILED: "Failed",
  REJECTED: "Rejected",
});

let db;

export function openDb(file = config.dbPath) {
  if (db) return db;
  if (file !== ":memory:") mkdirSync(config.dataDir, { recursive: true });
  db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS resumes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      page_count INTEGER,
      text TEXT NOT NULL,
      profile_json TEXT,
      text_warnings_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 0,
      uploaded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS applications (
      id TEXT PRIMARY KEY,
      job_key TEXT NOT NULL UNIQUE,
      linkedin_url TEXT NOT NULL,
      canonical_url TEXT NOT NULL,
      job_title TEXT,
      company TEXT,
      location TEXT,
      employment_type TEXT,
      job_description TEXT,
      jd_source TEXT,
      job_meta_json TEXT,
      analysis_json TEXT,
      relevance_score INTEGER,
      relevance_override INTEGER NOT NULL DEFAULT 0,
      recipient_email TEXT,
      recipient_source TEXT,
      recipient_json TEXT,
      application_link TEXT,
      careers_page_url TEXT,
      email_subject TEXT,
      email_body TEXT,
      email_checks_json TEXT,
      resume_id INTEGER REFERENCES resumes(id),
      resume_filename TEXT,
      resume_sha256 TEXT,
      status TEXT NOT NULL,
      status_reason TEXT,
      gmail_message_id TEXT,
      gmail_thread_id TEXT,
      approved_at TEXT,
      sent_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      type TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_app ON events(application_id);
  `);
  return db;
}

export const now = () => new Date().toISOString();

const JSON_COLS = ["job_meta_json", "analysis_json", "recipient_json", "email_checks_json"];

function hydrate(row) {
  if (!row) return null;
  const out = { ...row };
  for (const c of JSON_COLS) {
    out[c.replace(/_json$/, "")] = row[c] ? JSON.parse(row[c]) : null;
    delete out[c];
  }
  return out;
}

// ---------- resumes ----------
export function insertResume(r) {
  const d = openDb();
  d.exec("BEGIN");
  try {
    d.prepare("UPDATE resumes SET is_active = 0").run();
    const info = d
      .prepare(
        `INSERT INTO resumes (filename, stored_path, sha256, size_bytes, page_count, text, profile_json, text_warnings_json, is_active, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(
        r.filename,
        r.storedPath,
        r.sha256,
        r.sizeBytes,
        r.pageCount ?? null,
        r.text,
        r.profile ? JSON.stringify(r.profile) : null,
        JSON.stringify(r.textWarnings || []),
        now()
      );
    d.exec("COMMIT");
    return Number(info.lastInsertRowid);
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

export function updateResumeProfile(id, profile) {
  openDb().prepare("UPDATE resumes SET profile_json = ? WHERE id = ?").run(JSON.stringify(profile), id);
}

function hydrateResume(row) {
  if (!row) return null;
  const { profile_json, text_warnings_json, ...rest } = row;
  return {
    ...rest,
    profile: profile_json ? JSON.parse(profile_json) : null,
    textWarnings: text_warnings_json ? JSON.parse(text_warnings_json) : [],
  };
}

export function getActiveResume() {
  return hydrateResume(openDb().prepare("SELECT * FROM resumes WHERE is_active = 1 ORDER BY id DESC LIMIT 1").get());
}

export function getResume(id) {
  return hydrateResume(openDb().prepare("SELECT * FROM resumes WHERE id = ?").get(id));
}

// ---------- applications ----------
export function findByJobKey(jobKey) {
  return hydrate(openDb().prepare("SELECT * FROM applications WHERE job_key = ?").get(jobKey));
}

export function createApplication(a) {
  const id = randomUUID();
  const t = now();
  openDb()
    .prepare(
      `INSERT INTO applications (id, job_key, linkedin_url, canonical_url, careers_page_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, a.jobKey, a.linkedinUrl, a.canonicalUrl, a.careersPageUrl || null, STATUS.ANALYZING, t, t);
  addEvent(id, "created", a.linkedinUrl);
  return id;
}

export function getApplication(id) {
  return hydrate(openDb().prepare("SELECT * FROM applications WHERE id = ?").get(id));
}

export function listApplications() {
  return openDb()
    .prepare(
      `SELECT id, job_title, company, location, status, relevance_score, recipient_email, sent_at, created_at, updated_at, linkedin_url
       FROM applications ORDER BY updated_at DESC`
    )
    .all();
}

const UPDATABLE = new Set([
  "job_title", "company", "location", "employment_type", "job_description", "jd_source",
  "job_meta_json", "analysis_json", "relevance_score", "relevance_override", "recipient_email",
  "recipient_source", "recipient_json", "application_link", "careers_page_url", "email_subject",
  "email_body", "email_checks_json", "resume_id", "resume_filename", "resume_sha256", "status",
  "status_reason", "gmail_message_id", "gmail_thread_id", "approved_at", "sent_at", "last_error",
]);

export function updateApplication(id, fields) {
  const cols = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!UPDATABLE.has(k)) throw new Error(`Column not updatable: ${k}`);
    cols.push(`${k} = ?`);
    vals.push(v !== null && typeof v === "object" ? JSON.stringify(v) : v ?? null);
  }
  cols.push("updated_at = ?");
  vals.push(now());
  openDb().prepare(`UPDATE applications SET ${cols.join(", ")} WHERE id = ?`).run(...vals, id);
}

/**
 * Atomically move an application from one of `fromStatuses` to `toStatus`.
 * Returns true only for the caller that won the transition, which is what
 * stops a double-click (or two tabs) from sending the same email twice.
 */
export function transitionStatus(id, fromStatuses, toStatus, extra = {}) {
  const sets = ["status = ?", "updated_at = ?"];
  const vals = [toStatus, now()];
  for (const [k, v] of Object.entries(extra)) {
    if (!UPDATABLE.has(k)) throw new Error(`Column not updatable: ${k}`);
    sets.push(`${k} = ?`);
    vals.push(v ?? null);
  }
  const placeholders = fromStatuses.map(() => "?").join(", ");
  const info = openDb()
    .prepare(`UPDATE applications SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`)
    .run(...vals, id, ...fromStatuses);
  return info.changes === 1;
}

/** Already-sent applications to the same company and role (catches reposted jobs with new IDs). */
export function findSentSimilar(company, jobTitle, excludeId) {
  if (!company || !jobTitle) return [];
  return openDb()
    .prepare(
      `SELECT id, job_title, company, recipient_email, sent_at, linkedin_url FROM applications
       WHERE status = ? AND id != ? AND lower(trim(company)) = lower(trim(?)) AND lower(trim(job_title)) = lower(trim(?))`
    )
    .all(STATUS.SENT, excludeId, company, jobTitle);
}

export function addEvent(applicationId, type, detail) {
  openDb()
    .prepare("INSERT INTO events (application_id, at, type, detail) VALUES (?, ?, ?, ?)")
    .run(applicationId, now(), type, detail == null ? null : typeof detail === "string" ? detail : JSON.stringify(detail));
}

export function listEvents(applicationId) {
  return openDb().prepare("SELECT at, type, detail FROM events WHERE application_id = ? ORDER BY id").all(applicationId);
}
