import { test } from "node:test";
import assert from "node:assert/strict";
import { JobFetchUnavailable, LinkedInUrlError, fetchPublicJob, parseJobPage, parseLinkedInJobUrl } from "../server/services/linkedin.js";

test("parses the common LinkedIn job URL shapes", () => {
  const id = "4012345678";
  for (const url of [
    `https://www.linkedin.com/jobs/view/${id}/`,
    `https://www.linkedin.com/jobs/view/${id}?refId=abc&trackingId=xyz`,
    `https://in.linkedin.com/jobs/view/senior-data-analyst-at-acme-${id}`,
    `https://www.linkedin.com/jobs/search/?currentJobId=${id}&keywords=analyst`,
    `https://www.linkedin.com/jobs/collections/recommended/?currentJobId=${id}`,
    `https://www.linkedin.com/comm/jobs/view/${id}/`,
  ]) {
    const r = parseLinkedInJobUrl(url);
    assert.equal(r.jobId, id, url);
    assert.equal(r.jobKey, `linkedin:${id}`);
    assert.equal(r.canonicalUrl, `https://www.linkedin.com/jobs/view/${id}/`);
  }
});

test("parses recruiter hiring-post URLs", async () => {
  const { parseLinkedInAnyUrl } = await import("../server/services/linkedin.js");
  const r = parseLinkedInAnyUrl("https://www.linkedin.com/posts/kalki-k-92a80131a_hiring-powerbi-dataanalytics-share-7529779915202760704-ejHH/?utm_source=x");
  assert.equal(r.jobKey, "linkedin-post:7529779915202760704");
  assert.equal(r.canonicalUrl, "https://www.linkedin.com/posts/kalki-k-92a80131a_hiring-powerbi-dataanalytics-share-7529779915202760704-ejHH/");
  assert.equal(parseLinkedInAnyUrl("https://www.linkedin.com/feed/update/urn:li:activity:7529779915806928896/").jobKey, "linkedin-post:7529779915806928896");
  assert.equal(parseLinkedInAnyUrl("https://www.linkedin.com/jobs/view/4012345678/").jobKey, "linkedin:4012345678");
});

test("rejects non-LinkedIn or non-job URLs", () => {
  assert.throws(() => parseLinkedInJobUrl("https://evil-linkedin.com/jobs/view/4012345678"), LinkedInUrlError);
  assert.throws(() => parseLinkedInJobUrl("https://www.linkedin.com/in/someone"), LinkedInUrlError);
  assert.throws(() => parseLinkedInJobUrl("javascript:alert(1)"), LinkedInUrlError);
  assert.throws(() => parseLinkedInJobUrl("not a url"), LinkedInUrlError);
});

const description = "We are hiring a Data Analyst to build Power BI dashboards and SQL pipelines. ".repeat(6) +
  "Send your resume to careers@acme-analytics.com.";
const fixture = `<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Data Analyst",
  description: `<p>${description}</p><ul><li>SQL</li><li>Power BI</li></ul>`,
  hiringOrganization: { "@type": "Organization", name: "Acme Analytics", sameAs: "https://www.acme-analytics.com" },
  jobLocation: { "@type": "Place", address: { addressLocality: "Chennai", addressRegion: "TN", addressCountry: "IN" } },
  employmentType: "FULL_TIME",
  datePosted: "2026-11-01",
})}</script></head><body>
<code id="applyUrl" style="display:none"><!--"https://www.linkedin.com/jobs/view/externalApply/1?url=https%3A%2F%2Fjobs.acme-analytics.com%2Fapply%2F42&amp;urlHash=x"--></code>
</body></html>`;

test("extracts job details from schema.org JobPosting and the apply link", () => {
  const job = parseJobPage(fixture);
  assert.equal(job.title, "Data Analyst");
  assert.equal(job.company, "Acme Analytics");
  assert.equal(job.companyUrl, "https://www.acme-analytics.com");
  assert.equal(job.location, "Chennai, TN, IN");
  assert.equal(job.employmentType, "FULL_TIME");
  assert.match(job.descriptionText, /careers@acme-analytics\.com/);
  assert.match(job.descriptionText, /• SQL/);
  assert.equal(job.applyUrl, "https://jobs.acme-analytics.com/apply/42");
});

const fakeFetch = (status, body = "", headers = {}) => async () => new Response(body, { status, headers });

test("stops (never retries or evades) when LinkedIn restricts access", async () => {
  const url = "https://www.linkedin.com/jobs/view/4012345678/";
  await assert.rejects(fetchPublicJob(url, { fetchImpl: fakeFetch(999) }), JobFetchUnavailable);
  await assert.rejects(fetchPublicJob(url, { fetchImpl: fakeFetch(302, "", { location: "https://www.linkedin.com/authwall?x" }) }), /sign-in/);
  await assert.rejects(fetchPublicJob(url, { fetchImpl: fakeFetch(200, "<html><body>Join to view</body></html>") }), JobFetchUnavailable);
  await assert.rejects(fetchPublicJob(url, { mode: "manual", fetchImpl: () => assert.fail("must not fetch") }), /turned off/);
  const ok = await fetchPublicJob(url, { fetchImpl: fakeFetch(200, fixture) });
  assert.equal(ok.title, "Data Analyst");
});
