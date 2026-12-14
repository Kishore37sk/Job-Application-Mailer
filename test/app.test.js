// Integration tests: database duplicate prevention, the HTTP API's safety
// rails, and the real GSuite MCP server over stdio (without contacting Google).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "jam-test-"));
process.env.GOOGLE_CLIENT_ID = "";
process.env.GOOGLE_CLIENT_SECRET = "";
process.env.GOOGLE_REFRESH_TOKEN = "";
process.env.DASHBOARD_TOKEN = "";

const db = await import("../server/db.js");
const { app } = await import("../server/index.js");

let server;
let base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (p, body, headers = {}) =>
  fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "job-mailer", ...headers }, body: JSON.stringify(body) });

test("the same LinkedIn job cannot be created twice", () => {
  db.createApplication({ jobKey: "linkedin:1111111111", linkedinUrl: "u", canonicalUrl: "c" });
  assert.throws(() => db.createApplication({ jobKey: "linkedin:1111111111", linkedinUrl: "u", canonicalUrl: "c" }), /UNIQUE/);
});

test("only one caller can claim the send transition", () => {
  const id = db.createApplication({ jobKey: "linkedin:2222222222", linkedinUrl: "u", canonicalUrl: "c" });
  db.updateApplication(id, { status: db.STATUS.PENDING_REVIEW });
  const first = db.transitionStatus(id, [db.STATUS.PENDING_REVIEW], db.STATUS.APPROVED);
  const second = db.transitionStatus(id, [db.STATUS.PENDING_REVIEW], db.STATUS.APPROVED);
  assert.equal(first, true);
  assert.equal(second, false);
});

test("API rejects writes without the CSRF header and unexpected Host headers", async () => {
  const noHeader = await fetch(`${base}/api/applications`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(noHeader.status, 403);
  // fetch() cannot override Host, so use node:http for the DNS-rebinding case.
  const http = await import("node:http");
  const rebindingStatus = await new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: server.address().port, path: "/api/status", headers: { Host: "attacker.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on("error", reject);
  });
  assert.equal(rebindingStatus, 421);
  const status = await fetch(`${base}/api/status`);
  assert.equal(status.status, 200);
  assert.match(status.headers.get("content-security-policy"), /default-src 'self'/);
});

test("API validates LinkedIn URLs and requires a resume first", async () => {
  const bad = await post("/api/applications", { linkedinUrl: "https://example.com/jobs/1" });
  assert.equal(bad.status, 400);
  const noResume = await post("/api/applications", { linkedinUrl: "https://www.linkedin.com/jobs/view/4012345678/" });
  assert.equal(noResume.status, 400);
  assert.match((await noResume.json()).error, /resume/i);
});

test("sending requires explicit confirmation and a reviewable state", async () => {
  const id = db.createApplication({ jobKey: "linkedin:3333333333", linkedinUrl: "u", canonicalUrl: "c" });
  const noConfirm = await post(`/api/applications/${id}/send`, { reviewedAt: "x", recipient: "a@b.com" });
  assert.equal(noConfirm.status, 400);
  db.updateApplication(id, { status: db.STATUS.SENT, gmail_message_id: "abc" });
  const sent = await post(`/api/applications/${id}/send`, { confirm: true, reviewedAt: db.getApplication(id).updated_at, recipient: "a@b.com" });
  assert.equal(sent.status, 409);
});

test("GSuite MCP server starts over stdio and exposes the attachment tool", async () => {
  const res = await fetch(`${base}/api/gmail/check`);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(body.tools.includes("send_email"));
  assert.ok(body.tools.includes("send_email_with_attachment"));
});

test("MCP tool validates input before contacting Gmail", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport, getDefaultEnvironment } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("gsuite-mcp/build/index.js")],
    env: { ...getDefaultEnvironment(), GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x", GOOGLE_REFRESH_TOKEN: "x" },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const r = await client.callTool({ name: "send_email_with_attachment", arguments: { to: "bad\r\nBcc: x@y.com", subject: "s", body: "b" } });
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).status, "invalid");
  } finally {
    await client.close();
  }
});
