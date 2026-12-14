# Testing

## Automated tests

```bash
npm test
```

There are 23 tests (`node:test`). None of them contact Google, LinkedIn or Anthropic.

| Suite | Covers |
|---|---|
| `test/mime.test.js` | RFC 2047 subject encoding (en dash), multipart structure, PDF round-trips byte-for-byte, header-injection rejection, attachment-path sandbox |
| `test/linkedin.test.js` | All common LinkedIn URL shapes → canonical job ID; rejects look-alike domains; parses `JobPosting` JSON-LD and the off-site apply link; **stops** on HTTP 999, sign-in redirect or wall, and in manual mode |
| `test/recipient-guards.test.js` | Email extraction (incl. `[at]`/`(dot)`), company-domain matching (ATS hosts ignored), evidence verification tolerant of PDF split words, ATS keyword %, email checks (invented numbers, unsupported skills, placeholders), experience-duration merging, split-word detection |
| `test/app.test.js` | Unique job key, atomic send claim (double-click safety), CSRF header, DNS-rebinding Host check, CSP header, URL validation, explicit-confirm requirement, **the real GSuite MCP server over stdio** (tool list, input validation before any Gmail call) |

## Manual verification, step by step

| Step | Command / action | Expected |
|---|---|---|
| MCP server builds | `npm run setup:mcp` | `GSuite MCP server built: …/build/index.js` |
| MCP integration | `npm run check:mcp` | Tool list includes `send_email_with_attachment` |
| Gmail auth | `npm run gmail:auth` | Browser consent → `Granted scopes: …gmail.send` |
| **Live send to yourself** | `npm run check:mcp -- --send-test` (after uploading your resume) | An email arrives in your own inbox with the resume attached; open it to confirm the PDF is intact |
| Dashboard | `npm start` → http://localhost:3000 | Header chips all show ✓ |
| Resume | Upload `Kishore.pdf` | Name, experience (≈2 yrs 6 mo), skill count, and an ATS warning for split words |

## Sample workflow (end-to-end acceptance test)

1. **Paste a LinkedIn job URL** in "New application" → **Analyze job**.
2. The status shows `Analyzing`, then either:
   - the job is retrieved from the public page, or
   - `Job Description Needed`: open the job in Chrome (signed in), copy the full description, paste it with the title and company, and click **Analyze**.
3. Read the **job-match report**: relevance score, ATS keyword %, matching skills with resume quotes (red items were not found in your resume and are excluded), and missing qualifications. Low relevance stops at **Proceed anyway / Skip this job**.
4. **Recipient:** a verified address from the post or careers page, or `Email Not Found` with the application link. Use **Change recipient** to enter one you've confirmed, or **Search a careers page**.
5. **Email:** subject `Application for <Title> – Kishore Kumar S`, body, and check results. Use **Edit Email** to change anything; the checks re-run on save.
6. **Attachment:** `Kishore.pdf` (SHA-256 shown; verified again at send).
7. **Approve and Send** → confirmation dialog (To / Subject / Attachment / Job) → **Send now**.
8. The status becomes `Sent` with the Gmail message id and an **Open in Gmail** link. Check your Gmail **Sent** folder.
9. Paste the same URL again → `This job was already processed` (duplicate blocked).

## Failure drills

| Drill | How | Expected |
|---|---|---|
| Expired Gmail token | Revoke the app at https://myaccount.google.com/permissions, then send | `Failed`: "Gmail authorization has expired or was revoked. Run npm run gmail:auth…"; after re-auth, **Retry Send** works |
| No AI key | Remove `ANTHROPIC_API_KEY`, restart | Upload shows "AI analysis failed"; applications go to `Failed` with the reason |
| LinkedIn blocks | Set `LINKEDIN_FETCH_MODE=manual` | Every job asks for the pasted description |
| Double click | Click Send in two tabs | One succeeds; the other gets "already being sent" or a status conflict |
| Edited elsewhere | Edit the email in tab A, approve in stale tab B | 409 "changed after you opened it" |
