// Deterministic checks that do not trust the model: evidence quotes must
// exist in the resume text, numbers in the email must exist in the resume,
// and JD skills missing from the resume must not appear in the email.

/** Lowercase and drop everything except letters/digits, so PDF spacing quirks ("SQ L") don't matter. */
export const compact = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");

export function evidenceInResume(evidence, resumeText) {
  const e = compact(evidence);
  if (e.length < 6) return false;
  return compact(resumeText).includes(e);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a keyword (skill/tool) is present in a text. */
export function hasKeyword(text, keyword) {
  const k = compact(keyword);
  if (!k) return false;
  if (k.length <= 2) {
    // Short tokens ("R", "C#", "Go") need word boundaries on the original text.
    return new RegExp(`(^|[^A-Za-z0-9])${escapeRe(String(keyword).trim())}(?![A-Za-z0-9])`, "i").test(text);
  }
  return compact(text).includes(k);
}

export function atsKeywordAlignment(keywords, resumeText) {
  const uniq = [...new Map((keywords || []).filter(Boolean).map((k) => [compact(k), String(k).trim()])).values()];
  const matched = [];
  const missing = [];
  for (const k of uniq) (hasKeyword(resumeText, k) ? matched : missing).push(k);
  return {
    matched,
    missing,
    percent: uniq.length ? Math.round((matched.length / uniq.length) * 100) : null,
  };
}

/** Mark each AI-cited evidence item as verified/unverified against the resume text. */
export function verifyAnalysis(analysis, resumeText) {
  const tag = (items) =>
    (items || []).map((it) => ({ ...it, verified: evidenceInResume(it.evidence, resumeText) }));
  const match = analysis.match;
  const verified = {
    ...analysis,
    match: {
      ...match,
      matchingSkills: tag(match.matchingSkills),
      matchingExperience: tag(match.matchingExperience),
      relevantProjects: tag(match.relevantProjects),
    },
  };
  const all = [
    ...verified.match.matchingSkills,
    ...verified.match.matchingExperience,
    ...verified.match.relevantProjects,
  ];
  verified.evidenceStats = { total: all.length, unverified: all.filter((x) => !x.verified).length };
  return verified;
}

const numberTokens = (s) =>
  [...String(s || "").matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, "").replace(/\.$/, ""));

export function checkEmail({ subject, body, job, resumeText, sender, atsMissing = [] }) {
  const errors = [];
  const warnings = [];
  const text = `${subject || ""}\n${body || ""}`;

  if (!subject?.trim()) errors.push("The subject is empty.");
  if (!body?.trim()) errors.push("The email body is empty.");

  const placeholder = text.match(/\[[A-Za-z][^\]\n]{1,40}\]|\{\{[^}]*\}\}|<(?:NAME|COMPANY|ROLE|TITLE)>/);
  if (placeholder) errors.push(`The email still contains a placeholder: ${placeholder[0]}`);

  const allowedNumbers = new Set([
    ...numberTokens(resumeText),
    ...numberTokens(job?.title),
    ...numberTokens(job?.company),
    ...numberTokens(job?.url),
    ...numberTokens(sender?.phone),
    ...numberTokens(sender?.email),
    ...numberTokens(sender?.links),
  ]);
  const unknown = [...new Set(numberTokens(body).filter((n) => !allowedNumbers.has(n)))];
  if (unknown.length) {
    warnings.push(`These numbers are not in your resume - check they are accurate: ${unknown.join(", ")}`);
  }

  const unsupported = atsMissing.filter((k) => hasKeyword(body || "", k));
  if (unsupported.length) {
    warnings.push(`The email mentions skills that are not in your resume: ${unsupported.join(", ")}`);
  }

  const words = (body || "").trim().split(/\s+/).filter(Boolean).length;
  if (words && words < 80) warnings.push(`The email is short (${words} words).`);
  if (words > 280) warnings.push(`The email is long (${words} words). Recruiters skim; aim for 120-220.`);

  if (job?.title && !hasKeyword(text, job.title)) warnings.push("The email does not mention the job title.");
  if (job?.company && !hasKeyword(text, job.company)) warnings.push("The email does not mention the company name.");

  return { ok: errors.length === 0, errors, warnings, wordCount: words };
}
