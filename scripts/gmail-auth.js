// Obtain a Gmail refresh token for the GSuite MCP server.
//
// Replaces upstream gsuite-mcp/get-refresh-token.js for this project because
// upstream requests gmail.modify + full calendar access; this app only needs
// gmail.send (and optionally gmail.readonly for the Gmail duplicate check).
//
// Usage:  npm run gmail:auth                    (gmail.send only)
//         npm run gmail:auth -- --with-readonly (adds gmail.readonly)
//         npm run gmail:auth -- --credentials path/to/credentials.json

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { google } from "googleapis";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const credArg = args.indexOf("--credentials");
const credPath = path.resolve(ROOT, credArg >= 0 ? args[credArg + 1] : "credentials.json");
const scopes = ["https://www.googleapis.com/auth/gmail.send"];
if (args.includes("--with-readonly")) scopes.push("https://www.googleapis.com/auth/gmail.readonly");

const PORT = 4100;
const REDIRECT = `http://localhost:${PORT}/code`;

if (!existsSync(credPath)) {
  console.error(`\nCould not find ${credPath}\n`);
  console.error("Create an OAuth client in Google Cloud Console > Google Auth Platform > Clients");
  console.error(`(type "Web application", redirect URI ${REDIRECT}), download the JSON, and save it as credentials.json in the project folder.\n`);
  process.exit(1);
}

const raw = JSON.parse(readFileSync(credPath, "utf8"));
const conf = raw.web || raw.installed;
if (!conf?.client_id || !conf?.client_secret) {
  console.error("credentials.json does not look like an OAuth client file (no web/installed client_id).");
  process.exit(1);
}
if (raw.web && !(conf.redirect_uris || []).includes(REDIRECT)) {
  console.error(`\nYour Web OAuth client must list this Authorized redirect URI: ${REDIRECT}`);
  console.error("Add it in Google Auth Platform > Clients > (your client), save, re-download credentials.json, and run this again.\n");
  process.exit(1);
}

const oauth2 = new google.auth.OAuth2(conf.client_id, conf.client_secret, REDIRECT);
const state = randomBytes(16).toString("hex");
const authUrl = oauth2.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: scopes, state, include_granted_scopes: false });

function openBrowser(url) {
  const [cmd, cmdArgs] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, cmdArgs, { stdio: "ignore", detached: true }).unref();
  } catch {
    /* user can copy the URL */
  }
}

function upsertEnv(values) {
  const envPath = path.join(ROOT, ".env");
  if (!existsSync(envPath) && existsSync(path.join(ROOT, ".env.example"))) copyFileSync(path.join(ROOT, ".env.example"), envPath);
  let text = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  for (const [k, v] of Object.entries(values)) {
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k}=.*$`, "m");
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\s*$/, "\n")}${line}\n`;
  }
  writeFileSync(envPath, text);
  return envPath;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT);
  if (url.pathname !== "/code") {
    res.writeHead(404).end();
    return;
  }
  const finish = (status, msg) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>Gmail authorization</title><body style="font-family:system-ui;padding:40px"><h2>${msg}</h2><p>You can close this tab and return to the terminal.</p></body>`);
  };
  if (url.searchParams.get("error")) {
    finish(400, "Authorization was cancelled.");
    console.error(`\nGoogle returned an error: ${url.searchParams.get("error")}`);
    return shutdown(1);
  }
  if (url.searchParams.get("state") !== state) {
    finish(400, "State mismatch - ignoring this request.");
    return;
  }
  try {
    const { tokens } = await oauth2.getToken(url.searchParams.get("code"));
    if (!tokens.refresh_token) {
      finish(500, "Google did not return a refresh token.");
      console.error("\nNo refresh token returned. Remove the app's access at https://myaccount.google.com/permissions and run this again.");
      return shutdown(1);
    }
    const granted = String(tokens.scope || "").split(" ");
    if (!granted.includes("https://www.googleapis.com/auth/gmail.send")) {
      finish(400, "The gmail.send permission was not granted.");
      console.error("\nThe consent screen was approved without the 'Send email on your behalf' permission. Run again and tick it.");
      return shutdown(1);
    }
    const envPath = upsertEnv({
      GOOGLE_CLIENT_ID: conf.client_id,
      GOOGLE_CLIENT_SECRET: conf.client_secret,
      GOOGLE_REFRESH_TOKEN: tokens.refresh_token,
      ...(granted.includes("https://www.googleapis.com/auth/gmail.readonly") ? { GMAIL_DUPLICATE_CHECK: "true" } : {}),
    });
    finish(200, "Gmail authorized.");
    console.log(`\nSuccess. Granted scopes: ${granted.join(", ")}`);
    console.log(`Refresh token ${tokens.refresh_token.slice(0, 6)}... written to ${envPath}`);
    console.log("Restart the app (npm start) so it picks up the new credentials.");
    console.log("Note: while your OAuth app is in 'Testing', this token expires after 7 days; just run this script again.");
    shutdown(0);
  } catch (e) {
    finish(500, "Token exchange failed.");
    console.error(`\nToken exchange failed: ${e.message}`);
    shutdown(1);
  }
});

function shutdown(code) {
  setTimeout(() => {
    server.close();
    process.exit(code);
  }, 300);
}

server.on("error", (e) => {
  console.error(`Could not listen on port ${PORT}: ${e.message}. Close whatever is using it and retry.`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\nRequesting scopes: ${scopes.join(", ")}`);
  console.log("Opening your browser. If it does not open, visit this URL:\n");
  console.log(authUrl + "\n");
  if (!args.includes("--no-open")) openBrowser(authUrl);
  setTimeout(() => {
    console.error("Timed out after 5 minutes waiting for authorization.");
    process.exit(1);
  }, 5 * 60 * 1000).unref();
});
