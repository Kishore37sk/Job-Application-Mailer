// LinkedIn job URL handling.
//
// LinkedIn has no public Jobs API for individual job seekers, and GSuite MCP
// has no LinkedIn capability. This module therefore:
//   1. validates the URL and extracts the numeric job ID (no network);
//   2. in "public" mode, makes ONE plain, logged-out GET of the canonical job
//      page (what any logged-out browser receives), with an honest User-Agent,
//      no cookies, no login, no retries, no proxy/UA rotation;
//   3. if LinkedIn answers with a login wall, HTTP 999/403/429, or an
//      incomplete page, it stops and asks the user to paste the JD.
// Set LINKEDIN_FETCH_MODE=manual to never contact LinkedIn at all.

import * as cheerio from "cheerio";

const HOST_RE = /^([a-z]{2,3}\.)?(www\.)?linkedin\.com$/i;

export class LinkedInUrlError extends Error {}

export function parseLinkedInJobUrl(input) {
  let url;
  try {
    url = new URL(String(input || "").trim());
  } catch {
    throw new LinkedInUrlError("That is not a valid URL.");
  }
  if (!/^https?:$/.test(url.protocol)) throw new LinkedInUrlError("The URL must start with https://");
  if (!HOST_RE.test(url.hostname)) throw new LinkedInUrlError("The URL must be on linkedin.com.");

  let jobId = null;
  const viewMatch = url.pathname.match(/\/jobs\/view\/(?:[^/]*?-)?(\d{6,})\/?/i);
  if (viewMatch) jobId = viewMatch[1];
  if (!jobId) {
    const current = url.searchParams.get("currentJobId");
    if (current && /^\d{6,}$/.test(current)) jobId = current;
  }
  if (!jobId) {
    throw new LinkedInUrlError(
      "Could not find a job ID. Use a job post link like https://www.linkedin.com/jobs/view/1234567890/"
    );
  }
  return {
    jobId,
    jobKey: `linkedin:${jobId}`,
    canonicalUrl: `https://www.linkedin.com/jobs/view/${jobId}/`,
  };
}

/** Recruiter hiring posts (feed posts), e.g. /posts/name_hiring-...-share-7529779915202760704-ejHH/ */
export function parseLinkedInPostUrl(input) {
  let url;
  try {
    url = new URL(String(input || "").trim());
  } catch {
    throw new LinkedInUrlError("That is not a valid URL.");
  }
  if (!HOST_RE.test(url.hostname)) throw new LinkedInUrlError("The URL must be on linkedin.com.");
  const m =
    url.pathname.match(/(?:activity|share|ugcPost)[-:](\d{15,25})/) ||
    decodeURIComponent(url.pathname).match(/urn:li:(?:activity|share|ugcPost):(\d{15,25})/);
  if (!m) throw new LinkedInUrlError("Could not find a post ID in this LinkedIn URL.");
  return { jobId: m[1], jobKey: `linkedin-post:${m[1]}`, canonicalUrl: `https://www.linkedin.com${url.pathname}` };
}

/** Accept either a job listing URL or a hiring post URL. */
export function parseLinkedInAnyUrl(input) {
  try {
    return parseLinkedInJobUrl(input);
  } catch (e) {
    if (!(e instanceof LinkedInUrlError)) throw e;
    try {
      return parseLinkedInPostUrl(input);
    } catch {
      throw e;
    }
  }
}

function htmlToText(html) {
  if (!html) return "";
  const $ = cheerio.load(`<div id="r">${html}</div>`);
  $("br").replaceWith("\n");
  $("li").each((_, el) => {
    $(el).prepend("• ");
    $(el).append("\n");
  });
  $("p, div, h1, h2, h3, h4, ul, ol").each((_, el) => {
    $(el).append("\n");
  });
  return $("#r")
    .text()
    .replace(/ /g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeLinkedInRedirect(href) {
  try {
    const u = new URL(href);
    if (/linkedin\.com$/i.test(u.hostname) && u.searchParams.get("url")) return u.searchParams.get("url");
    return href;
  } catch {
    return null;
  }
}

/** Parse a logged-out LinkedIn job page. Exported for tests. */
export function parseJobPage(html) {
  const $ = cheerio.load(html);
  const job = {
    title: null,
    company: null,
    companyUrl: null,
    location: null,
    employmentType: null,
    seniority: null,
    descriptionText: "",
    datePosted: null,
    applyUrl: null,
  };

  // Structured data first (schema.org JobPosting), when present.
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const items = Array.isArray(data) ? data : data["@graph"] || [data];
      for (const item of items) {
        if (item?.["@type"] !== "JobPosting") continue;
        job.title ||= item.title || null;
        const org = item.hiringOrganization || {};
        job.company ||= org.name || null;
        job.companyUrl ||= org.sameAs || org.url || null;
        const loc = Array.isArray(item.jobLocation) ? item.jobLocation[0] : item.jobLocation;
        const addr = loc?.address || {};
        const locStr = [addr.addressLocality, addr.addressRegion, addr.addressCountry].filter(Boolean).join(", ");
        job.location ||= locStr || null;
        job.employmentType ||= Array.isArray(item.employmentType)
          ? item.employmentType.join(", ")
          : item.employmentType || null;
        job.datePosted ||= item.datePosted || null;
        if (!job.descriptionText && item.description) job.descriptionText = htmlToText(item.description);
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  });

  // Logged-out page markup as fallback.
  job.title ||= $(".top-card-layout__title, h1.topcard__title").first().text().trim() || null;
  job.company ||= $("a.topcard__org-name-link, .topcard__org-name-link").first().text().trim() || null;
  job.companyUrl ||= $("a.topcard__org-name-link").attr("href") || null;
  job.location ||= $(".topcard__flavor--bullet").first().text().trim() || null;
  if (!job.descriptionText) {
    job.descriptionText = htmlToText($(".show-more-less-html__markup, .description__text").first().html() || "");
  }
  $(".description__job-criteria-item").each((_, el) => {
    const label = $(el).find(".description__job-criteria-subheader").text().trim().toLowerCase();
    const value = $(el).find(".description__job-criteria-text").text().trim();
    if (label.includes("employment type")) job.employmentType ||= value || null;
    if (label.includes("seniority")) job.seniority ||= value || null;
  });

  // Off-site "Apply" link is embedded in an HTML comment inside <code id="applyUrl">.
  const applyRaw = $("code#applyUrl").html();
  if (applyRaw) {
    const m = applyRaw.match(/"(https?:[^"]+)"/);
    if (m) job.applyUrl = decodeLinkedInRedirect(m[1].replace(/&amp;/g, "&"));
  }
  return job;
}

export class JobFetchUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const MIN_DESCRIPTION_CHARS = 300;

export async function fetchPublicJob(canonicalUrl, { mode, fetchImpl = fetch } = {}) {
  if (mode === "manual") {
    throw new JobFetchUnavailable("Automatic LinkedIn fetching is turned off (LINKEDIN_FETCH_MODE=manual).");
  }
  let res;
  try {
    res = await fetchImpl(canonicalUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; PersonalJobApplicationAssistant/1.0)",
        Accept: "text/html",
        "Accept-Language": "en",
      },
    });
  } catch (e) {
    throw new JobFetchUnavailable(`Could not reach LinkedIn (${e.name === "TimeoutError" ? "timed out" : e.message}).`);
  }
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location") || "";
    throw new JobFetchUnavailable(
      /authwall|login|signup|checkpoint/i.test(loc)
        ? "LinkedIn requires sign-in to view this job."
        : "LinkedIn redirected the request instead of showing the job."
    );
  }
  if (res.status === 999 || res.status === 403 || res.status === 429) {
    throw new JobFetchUnavailable(`LinkedIn declined the automated request (HTTP ${res.status}).`);
  }
  if (res.status === 404 || res.status === 410) {
    throw new JobFetchUnavailable("LinkedIn says this job post does not exist or has been removed.");
  }
  if (!res.ok) throw new JobFetchUnavailable(`LinkedIn returned HTTP ${res.status}.`);

  const html = await res.text();
  if (/authwall|join to view|sign in to view/i.test(html) && !/show-more-less-html|JobPosting/.test(html)) {
    throw new JobFetchUnavailable("LinkedIn requires sign-in to view this job.");
  }
  const job = parseJobPage(html);
  if (!job.title || !job.company || job.descriptionText.length < MIN_DESCRIPTION_CHARS) {
    throw new JobFetchUnavailable("LinkedIn returned an incomplete job page (title, company or description missing).");
  }
  return job;
}
