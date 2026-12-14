// Gmail access goes exclusively through the GSuite MCP server
// (gsuite-mcp/, upstream rishipradeep-think41/gsuite-mcp + attachment support).
// The backend acts as an MCP client: it spawns the server over stdio with the
// OAuth credentials in its environment, calls a tool, and exits.

import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { config } from "../config.js";

export class GmailError extends Error {
  constructor(message, { code = null, authExpired = false, retryable = true, ambiguous = false } = {}) {
    super(message);
    this.code = code;
    this.authExpired = authExpired;
    this.retryable = retryable;
    // true when the failure happened in transport (timeout, crash), so Gmail
    // may or may not have sent the message.
    this.ambiguous = ambiguous;
  }
}

async function withMcp(fn, { requireCredentials = true } = {}) {
  if (!existsSync(config.mcpServerPath)) {
    throw new GmailError("GSuite MCP server is not built. Run: npm run setup:mcp", { retryable: false });
  }
  const { clientId, clientSecret, refreshToken } = config.google;
  if (requireCredentials && !(clientId && clientSecret && refreshToken)) {
    throw new GmailError("Gmail is not authorized yet. Run: npm run gmail:auth", { retryable: false, authExpired: true });
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [config.mcpServerPath],
    env: {
      ...getDefaultEnvironment(),
      // The upstream server refuses to start without these, even to list tools.
      GOOGLE_CLIENT_ID: clientId || "not-configured",
      GOOGLE_CLIENT_SECRET: clientSecret || "not-configured",
      GOOGLE_REFRESH_TOKEN: refreshToken || "not-configured",
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (d) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const client = new Client({ name: "job-application-mailer", version: "1.0.0" });
  try {
    await client.connect(transport);
    return await fn(client);
  } catch (e) {
    if (e instanceof GmailError) throw e;
    throw new GmailError(`GSuite MCP error: ${e.message}${stderr ? ` | server: ${stderr.trim().split("\n").pop()}` : ""}`, {
      ambiguous: true,
    });
  } finally {
    await client.close().catch(() => {});
  }
}

export async function listMcpTools() {
  return withMcp(async (client) => (await client.listTools()).tools.map((t) => t.name), { requireCredentials: false });
}

function classifyGoogleError(payload) {
  const text = JSON.stringify(payload).toLowerCase();
  if (text.includes("invalid_grant") || text.includes("token has been expired or revoked")) {
    return new GmailError(
      "Gmail authorization has expired or was revoked. Run `npm run gmail:auth` again, restart the app, then retry. (Refresh tokens from OAuth apps in 'Testing' expire after 7 days.)",
      { code: "invalid_grant", authExpired: true, retryable: false }
    );
  }
  if (text.includes("insufficient") && text.includes("scope")) {
    return new GmailError("The Gmail token lacks the gmail.send permission. Run `npm run gmail:auth` again.", {
      code: "insufficient_scope",
      authExpired: true,
      retryable: false,
    });
  }
  if (payload?.httpStatus === 429 || text.includes("ratelimitexceeded") || text.includes("user-rate limit")) {
    return new GmailError("Gmail rate limit reached. Wait a few minutes and retry.", { code: "rate_limited" });
  }
  if (text.includes("invalid_client") || text.includes("unauthorized_client")) {
    return new GmailError("Google rejected the OAuth client ID/secret. Check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.", {
      code: "invalid_client",
      retryable: false,
    });
  }
  return new GmailError(`Gmail send failed: ${payload?.error || "unknown error"}`, { code: payload?.code || null });
}

function parseToolResult(result) {
  const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { status: result.isError ? "error" : "unknown", error: text };
  }
  return { payload, isError: Boolean(result.isError) };
}

/**
 * Send via the MCP `send_email_with_attachment` tool. Resolves only when Gmail
 * returned a message id; anything else throws GmailError.
 */
export async function sendApplicationEmail({ to, subject, body, attachment }) {
  return withMcp(async (client) => {
    const result = await client.callTool(
      {
        name: "send_email_with_attachment",
        arguments: {
          to,
          subject,
          body,
          ...(config.senderEmail ? { fromEmail: config.senderEmail } : {}),
          ...(config.senderEmail && config.senderName ? { fromName: config.senderName } : {}),
          attachments: [
            { filename: attachment.filename, mimeType: "application/pdf", contentBase64: attachment.buffer.toString("base64") },
          ],
        },
      },
      undefined,
      { timeout: 120000 }
    );
    const { payload, isError } = parseToolResult(result);
    if (isError || payload.status !== "sent") {
      if (payload.status === "invalid") throw new GmailError(`Email rejected before sending: ${payload.error}`, { retryable: false });
      throw classifyGoogleError(payload);
    }
    if (!payload.id) throw new GmailError("Gmail did not return a message ID, so the send is unconfirmed.");
    return { messageId: payload.id, threadId: payload.threadId || null, labelIds: payload.labelIds || [] };
  });
}

/**
 * Optional: search Sent mail for an earlier application (MCP `search_emails`).
 * Needs the gmail.readonly scope (`npm run gmail:auth -- --with-readonly`).
 * Returns null when the check could not run.
 */
export async function findPreviousApplicationEmails({ to, jobTitle }) {
  if (!config.gmailDuplicateCheck) return null;
  try {
    return await withMcp(async (client) => {
      const q = `in:sent to:${to} subject:"${String(jobTitle).replace(/"/g, "")}" newer_than:365d`;
      const result = await client.callTool({ name: "search_emails", arguments: { query: q, maxResults: 5 } });
      if (result.isError) return null;
      const text = (result.content || []).map((c) => c.text || "").join("");
      const list = JSON.parse(text);
      return list.map((m) => ({ id: m.id, subject: m.subject, date: m.date }));
    });
  } catch {
    return null;
  }
}
