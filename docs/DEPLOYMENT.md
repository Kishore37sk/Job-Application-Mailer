# Deployment and production security

## Recommended: run it locally

This app sends email as you and holds your resume, so the safest deployment is your own machine. That's the default:

```bash
npm start          # http://localhost:3000, bound to 127.0.0.1 only
```

To keep it running in the background on Windows, use `pm2` (`npm i -g pm2`, `pm2 start server/index.js --name job-mailer --node-args="--disable-warning=ExperimentalWarning"`) or a Task Scheduler entry that runs `npm start` at log-on.

## If you host it (VPS or home server)

1. Use Node.js 22.13 or later (it uses the built-in `node:sqlite`).
2. `git clone` → `npm ci` → `npm run setup:mcp`.
3. Copy `.env` securely, or better, inject the variables from a secrets manager. Set:
   - `HOST=0.0.0.0` **and** `DASHBOARD_TOKEN=<long random string>`. The server refuses to listen beyond localhost without it.
   - `ALLOWED_HOSTS=jobs.yourdomain.com`
4. Put it behind HTTPS (Caddy or nginx with Let's Encrypt). Never expose plain HTTP, because Basic auth credentials would travel in clear text.
5. The Gmail token must be created on a machine with a browser: run `npm run gmail:auth` locally and copy the three `GOOGLE_*` values.
6. Back up `data/` (SQLite + resume) and restrict it: `chmod 700 data`.

## Production security checklist

- [ ] `.env`, `credentials.json` and `data/` are **not** committed (`.gitignore` covers them) and are readable only by your user.
- [ ] **OneDrive:** this project folder is inside OneDrive, so `.env` (refresh token), `credentials.json` and `data/` (resume, history) sync to the cloud. Either move the project outside OneDrive, or exclude those items from sync.
- [ ] The Gmail token has **only `gmail.send`** (plus `gmail.readonly` if you enabled the duplicate check). Check at https://myaccount.google.com/permissions.
- [ ] The OAuth client secret was never pasted into chats or tickets. If it was exposed, delete the client in Google Cloud and create a new one.
- [ ] The Testing-mode 7-day refresh-token expiry is understood. To avoid weekly re-auth, publish the app ("In production"). For personal use you can stay unverified and accept the warning screen; the 100-user cap is irrelevant.
- [ ] `ANTHROPIC_API_KEY` is scoped to a dedicated workspace with a spend limit.
- [ ] The dashboard is bound to localhost, or protected by `DASHBOARD_TOKEN` + HTTPS + `ALLOWED_HOSTS`.
- [ ] Sending always goes through **Approve and Send** + the confirm dialog. There's no auto-send code path.
- [ ] Recipient addresses are only ones found in the job post or a careers page you supplied, or ones you entered. The app never generates guesses.
- [ ] Every AI claim is checked against the resume text, and the PDF hash is checked before each send.
- [ ] Gmail errors (`invalid_grant`, rate limits) set `Failed`, never `Sent`.
- [ ] Keep `LINKEDIN_FETCH_MODE=manual` if you prefer the app never contacts LinkedIn. LinkedIn's User Agreement restricts automated access, and the public mode makes one plain request per job you submit.
- [ ] Rotate credentials if the machine is lost: revoke the Google grant, delete the OAuth client secret, and rotate the Anthropic key.

## Handling failures in operation

| Symptom | Cause | Fix |
|---|---|---|
| "Gmail authorization has expired or was revoked" | Testing-mode token older than 7 days, or revoked | `npm run gmail:auth`, restart, **Retry Send** |
| "Gmail rate limit reached" | Too many sends in a short time | Wait, then retry. Sending dozens per hour also looks like spam to recipients. |
| "Send result UNCONFIRMED" | The MCP process crashed or timed out mid-send | Check Gmail **Sent** before retrying |
| "Anthropic API rate limit" | API limits | Wait a minute; **Retry automatically** |
| `Job Description Needed` | LinkedIn requires sign-in | Paste the description |
