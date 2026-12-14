# Changes to upstream gsuite-mcp

Upstream: https://github.com/rishipradeep-think41/gsuite-mcp, commit `139e160` (2025-06-02), MIT licence (see `LICENSE`).

Only the files that were reviewed line by line were copied (`src/index.ts`, `package.json`, `package-lock.json`, `tsconfig.json`, `LICENSE`, `.gitignore`). The original `README.md` and `src/index.ts` are kept in `upstream/` for reference.

| Change | Why |
|---|---|
| New tool `send_email_with_attachment` (in `src/index.ts`) | Upstream `send_email` sends `text/plain` only: no attachments and no HTML. A job application has to carry the resume PDF. |
| New module `src/mime.ts` | Builds a `multipart/mixed` message (optional `multipart/alternative` HTML part), base64 line-wrapped, with RFC 2231 filenames and a 25 MB size check. It rejects CR/LF in headers (header injection) and validates addresses. |
| Tool returns JSON `{status, id, threadId, labelIds}` | The app only marks an application "Sent" when Gmail returns a message id. Upstream returns free text. |
| Messages over 4 MB use the Gmail media upload endpoint | The JSON `raw` field suits small messages. The upload endpoint takes messages up to 35 MB, and Gmail itself caps a message at 25 MB. |
| `path` attachments are only allowed inside `GSUITE_MCP_ATTACHMENT_DIR` | Otherwise any MCP client, or a model that has been prompt-injected, could email out arbitrary local files. This app always sends `contentBase64`. |
| Upstream `send_email`: subject is now RFC 2047-encoded | Non-ASCII subjects (such as the en dash in "Application for X – Name") were sent raw and arrived garbled. |

The other upstream tools (`list_emails`, `search_emails`, `modify_email`, calendar tools) are unchanged. The full diff is in `upstream/index.ts.patch`.

Not changed: `get-refresh-token.js` is not used. It requests `gmail.modify` and full Calendar access. This project's `scripts/gmail-auth.js` requests only `gmail.send`, plus `gmail.readonly` if you opt in.

## Build

```bash
npm ci --ignore-scripts   # installs dependencies without running package lifecycle scripts
npx tsc                   # -> build/index.js, build/mime.js
```

Or, from the project root: `npm run setup:mcp`.
