# Architecture and data flow

```
 Browser (dashboard, public/)                       Local machine
 ┌──────────────────────────┐   JSON over HTTP   ┌─────────────────────────────────────────────┐
 │ Job URL form · Resume    │ ─────────────────▶ │ Express backend (server/index.js)           │
 │ Match report · Recipient │ ◀───────────────── │  • security: localhost bind, Host check,    │
 │ Email editor · Approve   │   (polls status)   │    CSRF header, CSP, optional Basic auth    │
 └──────────────────────────┘                    │  • pipeline.js: job → match → recipient →   │
                                                 │    draft → review → send                    │
                                                 │                                             │
                                                 │  SQLite (data/app.db)   Resume PDF          │
                                                 │  applications, events   (data/resume/,      │
                                                 │  resumes                 SHA-256 checked)   │
                                                 └───┬──────────┬──────────┬──────────┬────────┘
                                                     │          │          │          │ stdio (MCP JSON-RPC)
                              one logged-out GET     │          │ HTTPS    │ DNS      ▼
                              (optional)             ▼          ▼          ▼   ┌─────────────────────────┐
                                            LinkedIn job   Claude API   MX     │ GSuite MCP server       │
                                            page           (Anthropic)  lookup │ gsuite-mcp/build/       │
                                                                               │ send_email_with_        │
                                            Company careers page               │ attachment, search_     │
                                            (only if you supply it)            │ emails …                │
                                                                               └───────────┬─────────────┘
                                                                                           │ OAuth 2.0 (gmail.send)
                                                                                           ▼
                                                                                       Gmail API
```

## Components

| Component | Files | Responsibility |
|---|---|---|
| Frontend | `public/index.html`, `app.js`, `styles.css` | Job URL input, resume upload, match report, recipient checks, email edit, approval. All untrusted text is rendered with `textContent`. |
| Backend API | `server/index.js` | REST endpoints, security middleware, upload handling |
| Pipeline | `server/services/pipeline.js` | Orchestration and status transitions; atomic send claim |
| LinkedIn | `server/services/linkedin.js` | URL parsing, canonical job ID, single public-page fetch and parse |
| Resume | `server/services/resume.js` | PDF validation, text extraction, ATS text warnings, experience duration |
| AI | `server/services/ai.js` | Claude structured outputs: resume profile, JD analysis + match, email draft |
| Guards | `server/services/guards.js` | Evidence verification, ATS keyword alignment, email fact checks |
| Recipient | `server/services/recipient.js` | Email extraction, MX check, company-domain match, careers page fetch (SSRF-protected) |
| MCP client | `server/services/gmailMcp.js` | Spawns GSuite MCP, calls tools, maps Google errors |
| Database | `server/db.js` | SQLite schema, unique job key, atomic status transitions, event log |
| GSuite MCP | `gsuite-mcp/` | Upstream server + attachment tool (see `gsuite-mcp/CHANGES.md`) |

## Request flow (one application)

1. `POST /api/applications` → URL validated → job ID → **duplicate check** (unique `linkedin:<id>`) → row created as `Analyzing` → background pipeline starts. The browser polls `GET /api/applications/:id`.
2. **Job description:** a logged-out public-page fetch, or the text you pasted. If it's unavailable, the status becomes `Job Description Needed`.
3. **Match:** Claude returns JD requirements and a match with verbatim evidence. `guards.verifyAnalysis` marks any evidence not found in the resume text as unverified and excludes it from the email. ATS keyword coverage is computed locally.
4. **Relevance gate:** below the threshold, the status becomes `Low Relevance - Decision Needed` until you choose Proceed or Skip.
5. **Recipient:** emails from the post or careers page are checked (syntax, MX, domain). The best verified address is chosen; otherwise the status is `Email Not Found` and the application link is shown.
6. **Draft:** Claude writes the body. The subject is built deterministically as `Application for <title> – <name>`. Checks run for numbers, skills and placeholders.
7. **Review:** the status is `Pending Review`. You can edit the email, change the recipient, reject, or approve.
8. **Send:** `POST /send` with `confirm: true`, the `updated_at` you reviewed, and the recipient. The server re-runs the checks, re-verifies the PDF hash, then atomically moves the row to `Approved` (only one request can win). It calls MCP `send_email_with_attachment`. Only a returned Gmail message id sets `Sent`, with the message and thread ids. A Gmail rejection sets `Failed` (retry allowed); a transport failure also sets `Failed`, labelled "unconfirmed: check Sent folder first".

## Statuses

`Analyzing` → `Job Description Needed` | `Low Relevance - Decision Needed` | `Email Not Found` | `Pending Review` → `Approved` → `Sent` | `Failed`. Plus `Rejected` and `Manual Application Required`. Every transition is written to the `events` table and shown as **History** in the dashboard.

## Data model (SQLite)

- `resumes`: filename, stored path, sha256, size, pages, extracted text, AI profile JSON, text warnings, active flag.
- `applications`: job key (unique), URLs, job fields, JD text and source, analysis JSON, relevance, recipient and its checks, application link, email subject/body/checks, resume id/filename/sha256, status, reason, Gmail message/thread id, approved/sent timestamps, last error.
- `events`: an append-only audit log per application.

## Project folder structure

```
.
├── README.md                    setup + usage guide
├── .env.example                 configuration template (copy to .env)
├── package.json                 app scripts and dependencies
├── credentials.json             your Google OAuth client (gitignored)
├── docs/
│   ├── REPOSITORY_ANALYSIS.md   repo capabilities + feasibility
│   ├── ARCHITECTURE.md          this file
│   ├── TESTING.md               tests, sample workflow, acceptance test
│   └── DEPLOYMENT.md            deployment + production security checklist
├── gsuite-mcp/                  vendored GSuite MCP server
│   ├── src/index.ts             upstream server + send_email_with_attachment
│   ├── src/mime.ts              MIME builder (added)
│   ├── upstream/                original README, original index.ts, patch
│   └── CHANGES.md
├── public/                      dashboard (no build step)
├── scripts/
│   ├── gmail-auth.js            OAuth consent → refresh token in .env
│   ├── setup-mcp.js             install + build gsuite-mcp
│   └── check-mcp.js             verify MCP; optional self-test send
├── server/
│   ├── index.js  config.js  db.js
│   └── services/ ai.js guards.js gmailMcp.js linkedin.js pipeline.js recipient.js resume.js
├── test/                        node:test suites
└── data/                        runtime: app.db, resume/ (gitignored)
```
