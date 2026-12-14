import { test } from "node:test";
import assert from "node:assert/strict";
import { companyDomains, domainMatch, extractEmails, registrableDomain } from "../server/services/recipient.js";
import { atsKeywordAlignment, checkEmail, evidenceInResume, verifyAnalysis } from "../server/services/guards.js";
import { detectTextWarnings, experienceMonths, formatMonths } from "../server/services/resume.js";

const resumeText = `Engineered complex SQL pipelines to clean and transform raw data.
Built 10+ Power BI dashboards surfacing product and operational insights for 20+ business stakeholders.
Hard Skills: Power Bi PyS park SQ L Snowflake Airflow BigQuery
Automated reporting with VBA macros, slashing manual workload 30% and reclaiming ~10 hours weekly.`;

test("extracts emails, including [at]/(dot) obfuscation, with context", () => {
  const found = extractEmails("Apply: send CV to Careers@Acme.com. Or hr [at] acme (dot) com.");
  assert.deepEqual(found.map((f) => f.email), ["careers@acme.com", "hr@acme.com"]);
  assert.match(found[0].context, /send CV/);
});

test("domain matching never guesses; it only compares with known data", () => {
  const known = companyDomains({ companyUrl: "https://www.acme-analytics.com", applyUrl: "https://boards.greenhouse.io/acme" });
  assert.deepEqual(known, ["acme-analytics.com"]); // ATS host is ignored
  assert.equal(domainMatch("acme-analytics.com", { company: "Acme Analytics", knownDomains: known }), "exact");
  assert.equal(domainMatch("jobs.acme-analytics.com", { company: "Acme Analytics", knownDomains: known }), "exact");
  assert.equal(domainMatch("gmail.com", { company: "Acme", knownDomains: known }), "freemail");
  assert.equal(domainMatch("acmecorp.io", { company: "Acme Corp Pvt Ltd", knownDomains: [] }), "name");
  assert.equal(domainMatch("randomco.com", { company: "Acme Analytics", knownDomains: known }), "none");
  assert.equal(registrableDomain("mail.tcs.co.in"), "tcs.co.in");
});

test("evidence must appear in the resume (tolerating PDF split words)", () => {
  assert.ok(evidenceInResume("Engineered complex SQL pipelines", resumeText));
  assert.ok(evidenceInResume("PySpark SQL Snowflake", resumeText)); // "PyS park SQ L" in the PDF text
  assert.ok(!evidenceInResume("Led a team of 12 engineers", resumeText));
  const v = verifyAnalysis(
    { jd: {}, match: { matchingSkills: [{ skill: "SQL", evidence: "complex SQL pipelines" }, { skill: "Tableau", evidence: "Tableau dashboards" }], matchingExperience: [], relevantProjects: [] } },
    resumeText
  );
  assert.equal(v.match.matchingSkills[0].verified, true);
  assert.equal(v.match.matchingSkills[1].verified, false);
  assert.equal(v.evidenceStats.unverified, 1);
});

test("ATS keyword alignment is computed deterministically", () => {
  const r = atsKeywordAlignment(["SQL", "Power BI", "PySpark", "Tableau", "R"], resumeText);
  assert.deepEqual(r.matched, ["SQL", "Power BI", "PySpark"]);
  assert.deepEqual(r.missing, ["Tableau", "R"]);
  assert.equal(r.percent, 60);
});

test("email checks flag invented numbers, unsupported skills and placeholders", () => {
  const job = { title: "Data Analyst", company: "Acme", url: "https://www.linkedin.com/jobs/view/4012345678/" };
  const good = checkEmail({
    subject: "Application for Data Analyst – Kishore",
    body: "Dear Hiring Team,\n\nI saw the Data Analyst role at Acme on LinkedIn. I built 10+ Power BI dashboards and cut manual workload 30%. " + "More words here. ".repeat(20),
    job, resumeText, sender: { phone: "+91 7708179480" }, atsMissing: ["Tableau"],
  });
  assert.equal(good.ok, true);
  assert.equal(good.warnings.length, 0, good.warnings.join(" | "));

  const bad = checkEmail({
    subject: "Application for Data Analyst",
    body: "Dear [Hiring Manager],\n\nAt Acme as Data Analyst I improved revenue 45% using Tableau. " + "More words here. ".repeat(20),
    job, resumeText, sender: {}, atsMissing: ["Tableau"],
  });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(), /placeholder/);
  assert.match(bad.warnings.join(), /45/);
  assert.match(bad.warnings.join(), /Tableau/);
});

test("experience duration merges overlapping roles", () => {
  const today = new Date("2026-11-24");
  const months = experienceMonths([{ start: "Apr 2026", end: "Present" }, { start: "Jun 2024", end: "Mar 2026" }], today);
  assert.equal(months, 30); // Jun 2024 .. Nov 2026 inclusive
  assert.equal(formatMonths(months), "2 yrs 6 mo");
  assert.equal(experienceMonths([{ start: "Jan 2020", end: "Dec 2020" }, { start: "Jun 2020", end: "Mar 2021" }], today), 15);
});

test("detects split words an ATS would misread", () => {
  const w = detectTextWarnings("Hard Skills: PyS park SQ L R equirements Analysis Ada ptability", 2);
  assert.equal(w[0].code, "split_words");
  assert.ok(w[0].examples.some((e) => e.includes("SQ L")));
});
