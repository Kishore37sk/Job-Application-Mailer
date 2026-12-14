import "dotenv/config";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function bool(v, dflt = false) {
  if (v === undefined || v === "") return dflt;
  return ["1", "true", "yes", "on"].includes(String(v).toLowerCase());
}

const dataDir = path.resolve(ROOT, process.env.DATA_DIR || "data");

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "127.0.0.1",
  allowedHosts: (process.env.ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  dashboardToken: process.env.DASHBOARD_TOKEN || "",

  dataDir,
  dbPath: path.join(dataDir, "app.db"),
  resumeDir: path.join(dataDir, "resume"),

  claudeModel: process.env.CLAUDE_MODEL || "claude-opus-5-5",
  claudeEffort: process.env.CLAUDE_EFFORT || "high",
  claudeFallbacks: bool(process.env.CLAUDE_SERVER_FALLBACKS, true),

  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    refreshToken: process.env.GOOGLE_REFRESH_TOKEN || "",
  },
  mcpServerPath: path.resolve(ROOT, process.env.GSUITE_MCP_PATH || "gsuite-mcp/build/index.js"),
  gmailDuplicateCheck: bool(process.env.GMAIL_DUPLICATE_CHECK, false),

  senderName: process.env.SENDER_NAME || "",
  senderEmail: process.env.SENDER_EMAIL || "",

  linkedinFetchMode: (process.env.LINKEDIN_FETCH_MODE || "public").toLowerCase(),
  relevanceThreshold: Number(process.env.RELEVANCE_THRESHOLD || 55),
  maxResumeBytes: Number(process.env.MAX_RESUME_MB || 10) * 1024 * 1024,
};

export function setupStatus() {
  return {
    anthropicKey: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    gmailCredentials: Boolean(config.google.clientId && config.google.clientSecret && config.google.refreshToken),
    mcpBuilt: existsSync(config.mcpServerPath),
    linkedinFetchMode: config.linkedinFetchMode,
    senderEmail: Boolean(config.senderEmail),
  };
}
