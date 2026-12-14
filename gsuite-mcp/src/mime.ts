// MIME message builder for the send_email_with_attachment tool.
// Added on top of upstream gsuite-mcp (commit 139e160), which only supports
// plain-text messages with no attachments and no RFC 2047 subject encoding.

import { randomBytes } from "crypto";
import { readFileSync, realpathSync, statSync } from "fs";
import { basename, resolve, sep } from "path";

export interface AttachmentInput {
  filename?: string;
  mimeType?: string;
  /** Standard base64 (not base64url) file content. Preferred. */
  contentBase64?: string;
  /** Absolute path; only honoured inside GSUITE_MCP_ATTACHMENT_DIR. */
  path?: string;
}

export interface MessageInput {
  to: string;
  subject: string;
  body: string;
  htmlBody?: string;
  cc?: string;
  bcc?: string;
  replyTo?: string;
  fromName?: string;
  fromEmail?: string;
  attachments?: AttachmentInput[];
}

/** Gmail rejects messages larger than 25 MB (after base64 encoding). */
export const GMAIL_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

const EMAIL_RE = /^[^\s@<>(),;:"\[\]\\]+@[^\s@<>(),;:"\[\]\\]+\.[^\s@<>(),;:"\[\]\\]+$/;

function assertNoNewlines(name: string, value: string | undefined) {
  if (value && /[\r\n]/.test(value)) {
    throw new Error(`Header "${name}" must not contain line breaks`);
  }
}

function assertAddressList(name: string, value: string | undefined, required = false) {
  if (!value) {
    if (required) throw new Error(`"${name}" is required`);
    return;
  }
  assertNoNewlines(name, value);
  for (const part of value.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/<([^>]+)>\s*$/);
    const addr = m ? m[1] : part;
    if (!EMAIL_RE.test(addr)) throw new Error(`Invalid email address in "${name}": ${part}`);
  }
}

/** RFC 2047 encoded-word(s) for non-ASCII header text. */
export function encodeHeaderText(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = "";
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words
    .map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`)
    .join("\r\n ");
}

function encodeDisplayName(name: string): string {
  if (/^[\x20-\x7e]*$/.test(name)) return `"${name.replace(/(["\\])/g, "\\$1")}"`;
  return encodeHeaderText(name);
}

function filenameParams(filename: string): string {
  if (/^[\x20-\x7e]*$/.test(filename)) {
    return `filename="${filename.replace(/(["\\])/g, "\\$1")}"`;
  }
  return `filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function wrapBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

function boundary(): string {
  return `=_gsuite_mcp_${randomBytes(12).toString("hex")}`;
}

function resolveAttachment(att: AttachmentInput): { filename: string; mimeType: string; data: Buffer } {
  let data: Buffer;
  let filename = att.filename;
  if (att.contentBase64) {
    data = Buffer.from(att.contentBase64, "base64");
    if (data.length === 0) throw new Error("Attachment content is empty");
  } else if (att.path) {
    // Reading arbitrary paths would let any MCP client (or a prompt-injected
    // model) mail out local secrets, so paths are restricted to one directory.
    const allowedDir = process.env.GSUITE_MCP_ATTACHMENT_DIR;
    if (!allowedDir) {
      throw new Error("Path attachments are disabled. Send contentBase64, or set GSUITE_MCP_ATTACHMENT_DIR.");
    }
    const root = realpathSync(resolve(allowedDir));
    const full = realpathSync(resolve(att.path));
    if (full !== root && !full.startsWith(root + sep)) {
      throw new Error("Attachment path is outside GSUITE_MCP_ATTACHMENT_DIR");
    }
    if (!statSync(full).isFile()) throw new Error("Attachment path is not a file");
    data = readFileSync(full);
    filename = filename || basename(full);
  } else {
    throw new Error("Each attachment needs contentBase64 or path");
  }
  if (!filename) throw new Error("Attachment filename is required");
  assertNoNewlines("attachment filename", filename);
  const mimeType = att.mimeType || "application/octet-stream";
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) throw new Error(`Invalid attachment mimeType: ${mimeType}`);
  return { filename, mimeType, data };
}

/** Builds an RFC 5322 message (CRLF line endings) ready for Gmail. */
export function buildMimeMessage(input: MessageInput): string {
  assertAddressList("to", input.to, true);
  assertAddressList("cc", input.cc);
  assertAddressList("bcc", input.bcc);
  assertAddressList("replyTo", input.replyTo);
  assertNoNewlines("subject", input.subject);
  assertNoNewlines("fromName", input.fromName);
  if (input.fromEmail) assertAddressList("fromEmail", input.fromEmail);
  if (!input.subject?.trim()) throw new Error('"subject" is required');
  if (!input.body?.trim()) throw new Error('"body" is required');

  const headers: string[] = ["MIME-Version: 1.0"];
  if (input.fromEmail) {
    headers.push(
      input.fromName
        ? `From: ${encodeDisplayName(input.fromName)} <${input.fromEmail}>`
        : `From: ${input.fromEmail}`
    );
  }
  headers.push(`To: ${input.to}`);
  if (input.cc) headers.push(`Cc: ${input.cc}`);
  if (input.bcc) headers.push(`Bcc: ${input.bcc}`);
  if (input.replyTo) headers.push(`Reply-To: ${input.replyTo}`);
  headers.push(`Subject: ${encodeHeaderText(input.subject)}`);

  const textPart = [
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(input.body, "utf8").toString("base64")),
  ].join("\r\n");

  let bodyPart = textPart;
  if (input.htmlBody) {
    const alt = boundary();
    const htmlPart = [
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(Buffer.from(input.htmlBody, "utf8").toString("base64")),
    ].join("\r\n");
    bodyPart = [
      `Content-Type: multipart/alternative; boundary="${alt}"`,
      "",
      `--${alt}`,
      textPart,
      `--${alt}`,
      htmlPart,
      `--${alt}--`,
    ].join("\r\n");
  }

  const attachments = (input.attachments || []).map(resolveAttachment);
  let message: string;
  if (attachments.length === 0) {
    message = `${headers.join("\r\n")}\r\n${bodyPart}`;
  } else {
    const mixed = boundary();
    const parts = [bodyPart];
    for (const a of attachments) {
      parts.push(
        [
          `Content-Type: ${a.mimeType}; name="${a.filename.replace(/(["\\])/g, "\\$1")}"`,
          `Content-Disposition: attachment; ${filenameParams(a.filename)}`,
          "Content-Transfer-Encoding: base64",
          "",
          wrapBase64(a.data.toString("base64")),
        ].join("\r\n")
      );
    }
    message = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${mixed}"`,
      "",
      ...parts.flatMap((p) => [`--${mixed}`, p]),
      `--${mixed}--`,
      "",
    ].join("\r\n");
  }

  const size = Buffer.byteLength(message, "utf8");
  if (size > GMAIL_MAX_MESSAGE_BYTES) {
    throw new Error(`Message is ${(size / 1048576).toFixed(1)} MB; Gmail's limit is 25 MB`);
  }
  return message;
}

export function toBase64Url(message: string): string {
  return Buffer.from(message, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
