// Verify the GSuite MCP integration.
//   npm run check:mcp                  -> starts the server, lists its tools (sends nothing)
//   npm run check:mcp -- --send-test   -> also sends ONE test email with your resume
//                                         attached, to SENDER_EMAIL (yourself) only

import { config, setupStatus } from "../server/config.js";
import { getActiveResume, openDb } from "../server/db.js";
import { listMcpTools, sendApplicationEmail } from "../server/services/gmailMcp.js";
import { loadVerifiedResumeBytes } from "../server/services/resume.js";

const status = setupStatus();
console.log("Setup:", status);

const tools = await listMcpTools();
console.log("\nGSuite MCP tools:", tools.join(", "));
if (!tools.includes("send_email_with_attachment")) {
  console.error("send_email_with_attachment is missing - rebuild with: npm run setup:mcp");
  process.exit(1);
}
console.log("OK: MCP server starts and exposes send_email_with_attachment.");

if (process.argv.includes("--send-test")) {
  if (!config.senderEmail) {
    console.error("\nSet SENDER_EMAIL in .env (your own Gmail address) to send a test email to yourself.");
    process.exit(1);
  }
  openDb();
  const resume = getActiveResume();
  if (!resume) {
    console.error("\nUpload your resume in the dashboard first.");
    process.exit(1);
  }
  const res = await sendApplicationEmail({
    to: config.senderEmail,
    subject: "Test – Job Application Mailer (resume attachment check)",
    body: "This is a test email sent to yourself by the Job Application Mailer through GSuite MCP.\n\nOpen the attachment to confirm the resume arrives intact.",
    attachment: { filename: resume.filename, buffer: loadVerifiedResumeBytes(resume) },
  });
  console.log(`\nSent to ${config.senderEmail}. Gmail message id ${res.messageId}, thread ${res.threadId}.`);
}
