import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMimeMessage, encodeHeaderText, toBase64Url } from "../gsuite-mcp/build/mime.js";

const pdf = Buffer.from("%PDF-1.4\n% fake test pdf\n%%EOF");

test("encodes non-ASCII subjects (en dash) as RFC 2047", () => {
  const s = encodeHeaderText("Application for Data Analyst – Kishore Kumar S");
  assert.match(s, /^=\?UTF-8\?B\?/);
  const decoded = s
    .split(/\r\n /)
    .map((w) => Buffer.from(w.replace(/^=\?UTF-8\?B\?|\?=$/g, ""), "base64").toString("utf8"))
    .join("");
  assert.equal(decoded, "Application for Data Analyst – Kishore Kumar S");
  assert.equal(encodeHeaderText("Plain ASCII"), "Plain ASCII");
});

test("builds multipart/mixed with the PDF attached byte-for-byte", () => {
  const msg = buildMimeMessage({
    to: "careers@example.com",
    subject: "Application for Analyst – Test",
    body: "Hello,\n\nPlease find my resume attached.",
    attachments: [{ filename: "Kishore.pdf", mimeType: "application/pdf", contentBase64: pdf.toString("base64") }],
  });
  assert.match(msg, /^MIME-Version: 1\.0\r\n/);
  assert.match(msg, /Content-Type: multipart\/mixed; boundary="([^"]+)"/);
  assert.match(msg, /Content-Disposition: attachment; filename="Kishore.pdf"/);
  const b64 = msg.split('filename="Kishore.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1].split("\r\n--")[0];
  assert.deepEqual(Buffer.from(b64.replace(/\r\n/g, ""), "base64"), pdf);
  const boundary = msg.match(/boundary="([^"]+)"/)[1];
  assert.ok(msg.includes(`--${boundary}--`));
  assert.doesNotMatch(toBase64Url(msg), /[+/=]/);
});

test("rejects header injection and invalid addresses", () => {
  assert.throws(() => buildMimeMessage({ to: "a@b.com\r\nBcc: x@y.com", subject: "s", body: "b" }), /line breaks|Invalid/);
  assert.throws(() => buildMimeMessage({ to: "a@b.com", subject: "s\nBcc: x@y.com", body: "b" }), /line breaks/);
  assert.throws(() => buildMimeMessage({ to: "not-an-email", subject: "s", body: "b" }), /Invalid email/);
  assert.throws(() => buildMimeMessage({ to: "a@b.com", subject: "", body: "b" }), /subject/);
});

test("path attachments are disabled unless inside GSUITE_MCP_ATTACHMENT_DIR", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mcp-att-"));
  const file = path.join(dir, "r.pdf");
  writeFileSync(file, pdf);
  delete process.env.GSUITE_MCP_ATTACHMENT_DIR;
  assert.throws(() => buildMimeMessage({ to: "a@b.com", subject: "s", body: "b", attachments: [{ path: file }] }), /disabled/);
  process.env.GSUITE_MCP_ATTACHMENT_DIR = dir;
  assert.match(buildMimeMessage({ to: "a@b.com", subject: "s", body: "b", attachments: [{ path: file }] }), /filename="r.pdf"/);
  assert.throws(
    () => buildMimeMessage({ to: "a@b.com", subject: "s", body: "b", attachments: [{ path: path.join(dir, "..", "..", "etc") }] }),
    /outside|ENOENT|not a file/
  );
  delete process.env.GSUITE_MCP_ATTACHMENT_DIR;
});
