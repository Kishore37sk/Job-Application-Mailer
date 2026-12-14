# GSuite MCP: repository analysis and feasibility

Inspected: https://github.com/rishipradeep-think41/gsuite-mcp at commit `139e160` (2 June 2025). The repository is a single 724-line TypeScript file (`src/index.ts`), plus `get-refresh-token.js`, a Dockerfile and a Smithery config. Everything below comes from reading that code, not just the README.

## 1. What it is

It's a Model Context Protocol (MCP) server that exposes Gmail and Google Calendar as tools. It uses `@modelcontextprotocol/sdk` **0.6.0** (protocol `2024-10-07`) over **stdio**: an MCP client starts it as a child process and sends JSON-RPC over stdin/stdout. There's no HTTP endpoint.

At startup it reads `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN` from the environment, and **refuses to start** if any are missing. It then builds a `google.auth.OAuth2` client from the refresh token and uses `googleapis` for Gmail v1 and Calendar v3. Access tokens are refreshed automatically from the refresh token.

## 2. Tools available upstream

| Tool | What it actually does | Used here? |
|---|---|---|
| `list_emails` | `messages.list` + `messages.get`; returns id, subject, from, date and the plain-text body | No |
| `search_emails` | Same as above, with Gmail query syntax; also returns labels | Optional duplicate check (Sent folder) |
| `send_email` | Builds a **`text/plain`** message (`to`, `subject`, `body`, `cc`, `bcc`) and calls `messages.send`; returns the text `"Email sent successfully. Message ID: …"` | Kept; not used for applications |
| `modify_email` | Adds or removes labels | No |
| `list_events`, `create_event`, `update_event`, `delete_event` | Calendar CRUD on the primary calendar | No |

## 3. Authentication and authorization

- **OAuth 2.0 with a long-lived refresh token.** The README says to create a *Web application* OAuth client with redirect `http://localhost:4100/code`, then run `node get-refresh-token.js` (which uses `@google-cloud/local-auth`).
- **Upstream asks for more than this app needs:** `gmail.modify`, `calendar` and `gmail.send`. This project uses `scripts/gmail-auth.js` instead, which requests **only `gmail.send`**, plus `gmail.readonly` if you opt in to the Gmail duplicate check.
- While the OAuth app's publishing status is **Testing**, Google expires refresh tokens after **7 days**. The app detects `invalid_grant` and tells you to re-run `npm run gmail:auth`.

## 4. Reading, creating and sending email

| Capability | Upstream support |
|---|---|
| Read / search mail | Yes (`list_emails`, `search_emails`) |
| Send plain-text mail | Yes (`send_email`) |
| Send HTML | **No.** The body is labelled "can include HTML", but `Content-Type` is hard-coded to `text/plain` |
| **Attachments** | **No.** There's no multipart MIME at all |
| Drafts | **No** |
| Non-ASCII subjects | **Broken.** The subject goes into the header raw, without RFC 2047 encoding |
| Machine-readable result | **No.** Only a free-text message id |

## 5. Gaps, and what this project added

1. **Attachment support (required).** I added a `send_email_with_attachment` tool and `src/mime.ts` to the vendored copy in `gsuite-mcp/`. See `gsuite-mcp/CHANGES.md` and `gsuite-mcp/upstream/index.ts.patch`.
2. **Structured send result.** The new tool returns `{status, id, threadId, labelIds}`, so "Sent" is recorded only when Gmail confirms.
3. **Subject encoding fix** in the upstream `send_email` as well.
4. **Least-privilege token script** (`scripts/gmail-auth.js`).
5. **No LinkedIn, job-board or people-search capability exists in the repository**, so all of that is built separately (next section).

## 6. Feasibility: what is automated, and how

| Step | Automated? | Implemented with |
|---|---|---|
| Validate the LinkedIn URL and extract the job ID | Fully | App code (no network) |
| Retrieve the job description | **Partially** | LinkedIn has **no public Jobs API** for individuals. The app makes one logged-out request for the public job page and parses schema.org `JobPosting` data. If LinkedIn shows a sign-in wall, returns HTTP 999/403/429, or the page is incomplete, the app **stops and asks you to paste the description**. There's no login automation, cookie reuse, proxying or retrying. Set `LINKEDIN_FETCH_MODE=manual` to never contact LinkedIn. |
| Resume extraction | Fully | `unpdf` (text layer) + Claude reading the PDF visually (needed for multi-column layouts) |
| JD analysis and matching | Fully | Claude (`claude-opus-5-5`, structured outputs) + deterministic evidence verification and ATS keyword scoring |
| Relevance gate | Fully | Below `RELEVANCE_THRESHOLD`, the app waits for your decision |
| Recipient email | **Only when one is published** | Addresses written in the job post, or on a careers page you supply, are checked for syntax, MX record and company-domain match. **No pattern guessing and no people search.** Otherwise the status is "Email Not Found" and the application link is shown. |
| Email generation | Fully | Claude, then checks that every number and skill appears in your resume |
| Attach the original PDF | Fully | SHA-256 verified at upload and again at send time |
| Preview and approval | Fully (human in the loop by design) | Dashboard; sending requires an explicit confirm |
| Send | Fully | **GSuite MCP** `send_email_with_attachment` over stdio |
| Tracking and duplicate prevention | Fully | SQLite: unique LinkedIn job ID, a same company + title warning, and an optional Gmail Sent-folder search through MCP `search_emails` |

### Features by integration

- **Through GSuite MCP:** sending email (with attachment), and the optional Sent-folder duplicate search.
- **Separate services:** Claude API (analysis and writing), LinkedIn public job page (one optional request), DNS (MX checks), the company careers page (only if you supply it), local SQLite and file storage.
