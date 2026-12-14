# Job Application Mailer

Find analyst/BI jobs, tailor your resume to each one, and email recruiters from your own Gmail — without inventing anything that isn't on your resume.

It does four things:

1. **Finds jobs** on Naukri and LinkedIn (via Apify), or takes a LinkedIn link you paste.
2. **Tailors your resume** to each job description and renders a clean, ATS-friendly PDF.
3. **Finds and verifies the recruiter's email** — only addresses that are actually published. It never guesses `firstname.lastname@`.
4. **Sends the email with the tailored resume attached** through your Gmail, using the [GSuite MCP server](https://github.com/rishipradeep-think41/gsuite-mcp).

Every claim in a generated resume or email is checked against a master file of your real resume facts. If a skill, number or job isn't in there, the build is **refused** — see [The honesty guard](#the-honesty-guard).

---

## What it's built from

| Piece | What it does here | Cost | Needed? |
|---|---|---|---|
| **GSuite MCP server** (`gsuite-mcp/`) | Sends Gmail. A local Model Context Protocol server the backend starts over stdio and calls a tool on. Vendored from [rishipradeep-think41/gsuite-mcp](https://github.com/rishipradeep-think41/gsuite-mcp) with attachment support added — see [gsuite-mcp/CHANGES.md](gsuite-mcp/CHANGES.md) | Free | **Yes** |
| **Google Cloud OAuth** | Authorises the Gmail send. Scope `gmail.send` only | Free | **Yes** |
| **Apify** | Runs two job-board scrapers: `valig/naukri-jobs-scraper` and `valig/linkedin-jobs-scraper` | ~$0.0004 per job result (≈ $0.40 for a 1,000-job sweep). Free tier covers ~$5 | Only for `job-search` |
| **Anthropic Claude API** | Powers the **optional web dashboard's** automatic analysis and email writing | Pay per use, ~2–3 calls per job | Only for the dashboard |
| **Node.js 22.13+** | Runtime. Uses the built-in `node:sqlite`, so there's no database to install | Free | **Yes** |
| **Chrome or Edge** | Renders the tailored resume PDF in headless mode | Free | **Yes** |

> **You do *not* need the Claude API key** if you use the chat workflow below, where an AI assistant with access to this repo does the reading and writing and calls these scripts.

---

## Setup

### 1. Install

```bash
npm install
npm run setup:mcp          # installs + builds gsuite-mcp/ (--ignore-scripts, then tsc)
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

### 2. Gmail (required)

In [console.cloud.google.com](https://console.cloud.google.com):

1. **APIs & Services → Library → Gmail API → Enable.**
2. **Google Auth Platform → Branding** — app name (must not contain "Google" or "Gmail"), your support email.
3. **Audience** — *External*, leave it in *Testing*, then **Add users** → your own Gmail address.
4. **Data Access → Add or remove scopes** → tick `https://www.googleapis.com/auth/gmail.send` → **Save**. That's the only scope needed.
5. **Clients → Create client** → *Web application* → Authorized redirect URI **`http://localhost:4100/code`** → **Create** → **Download JSON** → save it in this folder as **`credentials.json`**.

Then:

```bash
npm run gmail:auth                          # gmail.send only
npm run gmail:auth -- --no-open             # prints the URL instead of opening a browser
npm run gmail:auth -- --with-readonly       # also allows the Gmail Sent-folder duplicate check
```

Approve in the browser (click through "Google hasn't verified this app" — it's your own). The refresh token is written to `.env`.

> ⚠️ **While the OAuth app is in "Testing", Google expires the refresh token after 7 days.** When a send fails with `invalid_grant`, just run `npm run gmail:auth` again. To stop the weekly re-auth, publish the app ("In production") in Google Auth Platform.

Verify it works:

```bash
npm run check:mcp                   # starts the MCP server, lists its tools, sends nothing
npm run check:mcp -- --send-test    # sends ONE test email to yourself with your resume attached
```

### 3. Apify (only for `job-search`)

1. Sign up at [apify.com](https://apify.com) (free tier is enough).
2. **Settings → API & Integrations → Create a new token.**
3. Put it in `.env` as `APIFY_TOKEN=apify_api_...`.

Nothing else to install — the scrapers run on Apify's servers and are called over HTTPS.

### 4. Your resume facts (required)

`data/resume/master.json` is the **single source of truth**. Every tailored resume is assembled from it, and nothing outside it may appear. Fill in:

- `experience[]` — each role with `id`, `title`, `company`, `location`, `start`, `end`, `bullets[]` (verbatim from your real resume)
- `skills` / `skillsEvidencedInBullets[]` — every skill that may be listed
- `projects[]`, `education[]`, `certifications[]`, `contact`
- `additionalExperienceMonths` — months of real experience you don't want listed as a role (e.g. an internship). This is added to the total that the "X years" check allows.

Check it renders:

```bash
node scripts/build-resume.js --base    # untailored PDF, to eyeball the layout
```

---

## Using it

### Chat workflow (the main one)

You paste a job link to an AI assistant that has this repo; it reads the job, writes the tailoring and the email, and calls these scripts. No Claude API key.

```bash
# 1. Look up a LinkedIn job/post or Naukri listing: job details, recruiter emails, duplicate check
node scripts/chat.js job <url> [--careers <url>] [--email <addr>]

# 2. Build a tailored resume from a tailoring file (see below)
node scripts/build-resume.js data/tailored/<name>.json

# 3. Dry-run the email: verifies the recipient and fact-checks the body
node scripts/chat.js check --url <u> --to <addr> --subject <s> \
  --body-file <path> --title <t> --company <c>

# 4. Send it (refuses without --confirm)
node scripts/chat.js send ...same as check... \
  --resume <tailored.pdf> --jd-file <jd.txt> --score 80 --confirm

# 5. What's been sent
node scripts/chat.js history
```

A **tailoring file** selects and reorders what's already in `master.json`:

```jsonc
{
  "jobKey": "linkedin-post:123", "targetTitle": "Data Analyst",
  "headline": "...", "summary": "...",
  "skills": { "Group": ["SQL", "Power BI"] },        // each item must exist in master
  "experience": [{ "id": "promanage", "bullets": ["..."] }],  // every role must stay
  "projects": [{ "id": "retailer-error" }],
  "certifications": ["pl300", "aws-ccp"]
}
```

Job titles, companies and dates always come from `master.json` and can't be overridden.

### Job search

```bash
node scripts/job-search.js --hours 168 --limit 40 --profile analyst
```

- `--profile analyst` — analyst/MIS/BI/business-analyst titles, excludes engineering roles. Omit for the wider set including Data Engineer.
- `--hours` — how recent (48 or 168 are typical). `--limit` — results per search.

It runs each role × {Chennai, Bengaluru, Remote} on both boards, filters to India / your cities / your experience band, de-duplicates **across boards**, then extracts and verifies any emails in the descriptions. Results land in `data/search/<timestamp>/` and are summarised to stdout.

> Expect few emails. Most listings don't publish one — roughly 1 in 50 on a typical sweep.

```bash
node scripts/jobs-html.js       # → Job_Search.html
```

Builds a clickable page of every job found so far: search box, filters (not applied / analyst only / remote / per board), apply links, and an "Applied" tick box saved in the browser.

### Optional web dashboard

Needs `ANTHROPIC_API_KEY` in `.env`. Claude does the analysis and drafting itself, with a preview-and-approve screen.

```bash
npm start      # http://localhost:3000
```

---

## The honesty guard

`scripts/build-resume.js` refuses to produce a PDF if the tailoring:

- lists a **skill** not in `master.json`
- contains a **number** that doesn't appear in your real resume
- claims **more years** than `experience + additionalExperienceMonths`
- **drops a job**, or invents a title, company or date

`scripts/chat.js check` additionally refuses an email that has placeholders left in (`[Name]`), and warns about numbers or skills not backed by the resume.

```
$ node scripts/build-resume.js bad.json
{ "ok": false, "errors": [
    "Summary: claims \"5 years\" but your experience is 2.5 years.",
    "Skill \"Tableau\" is not on your resume.",
    "NielsenIQ bullet 1: numbers not in your resume: 60",
    "Experience at ProManage.biz was removed; every job must stay on the resume." ] }
```

**Fix the content, never the guard.** If a skill really is yours but is missing, add it to `master.json` with the bullet that evidences it.

Duplicate protection: `chat.js send` refuses a job already sent, and also refuses the **same company + role + recruiter** (one LinkedIn post has two link forms, so job IDs alone aren't enough). Override with `--allow-duplicate`.

---

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `GOOGLE_CLIENT_ID` / `_SECRET` / `_REFRESH_TOKEN` | | Written by `npm run gmail:auth` |
| `SENDER_NAME` / `SENDER_EMAIL` | | From display name; self-test recipient |
| `APIFY_TOKEN` | | For `job-search` |
| `ANTHROPIC_API_KEY` | | Dashboard only |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | `claude-opus-5-5` / `high` | Dashboard only |
| `GMAIL_DUPLICATE_CHECK` | `false` | Search Sent mail via MCP (needs `--with-readonly`) |
| `LINKEDIN_FETCH_MODE` | `public` | `manual` = never contact LinkedIn |
| `RELEVANCE_THRESHOLD` | `55` | Dashboard: below this it asks before drafting |
| `HOST` / `PORT` / `DASHBOARD_TOKEN` / `ALLOWED_HOSTS` | `127.0.0.1` / `3000` | See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |

---

## Project layout

```
scripts/
  chat.js           job lookup · email check · send · history
  build-resume.js   master.json + tailoring → verified PDF
  job-search.js     Apify sweep → filter → de-duplicate → extract emails
  jobs-html.js      → Job_Search.html
  gmail-auth.js     OAuth consent → refresh token in .env
  setup-mcp.js      install + build gsuite-mcp
  check-mcp.js      verify MCP; optional self-test send
server/             Express dashboard + shared services
  services/         ai · guards · gmailMcp · linkedin · recipient · resume · pipeline
gsuite-mcp/         vendored MCP server (+ send_email_with_attachment)
data/               app.db · resume/master.json · tailored/ · search/   (gitignored)
test/               23 tests, no network
docs/               repository analysis · architecture · testing · deployment
```

| Doc | Contents |
|---|---|
| [docs/REPOSITORY_ANALYSIS.md](docs/REPOSITORY_ANALYSIS.md) | What GSuite MCP can and can't do; what's MCP vs other services |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Diagram, data flow, statuses, data model |
| [docs/TESTING.md](docs/TESTING.md) | Tests, sample workflow, failure drills |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Hosting + production security checklist |
| [gsuite-mcp/CHANGES.md](gsuite-mcp/CHANGES.md) | What was added to the upstream MCP server |

```bash
npm test     # 23 tests, no network calls
```

---

## Limitations

- **LinkedIn has no job-seeker API.** The app makes one logged-out request for a public page; if LinkedIn shows a sign-in wall it stops and asks you to paste the description. Access controls are never bypassed. `LINKEDIN_FETCH_MODE=manual` disables the request entirely.
- **Most listings publish no email.** When none is found, you get the apply link instead of a guess.
- **Gmail only sends.** The scope is `gmail.send`; there's no draft support (the upstream MCP server has no draft tool).
- **Your original resume PDF is never modified.** Tailored PDFs are new files built from `master.json`.
- **Secrets live in `.env` and `credentials.json`**, both gitignored. If the project folder is inside OneDrive or Dropbox, exclude `.env`, `credentials.json` and `data/` from sync.
