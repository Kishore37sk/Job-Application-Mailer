import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { config } from "../config.js";

export class ResumeError extends Error {}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function safeFilename(name) {
  const base = path.basename(String(name || "resume.pdf")).replace(/[^\w.\- ()]/g, "_").slice(0, 120);
  return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
}

export async function extractPdf(buffer) {
  if (buffer.length < 5 || buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new ResumeError("The file is not a PDF.");
  }
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer));
  } catch (e) {
    throw new ResumeError(`The PDF could not be opened (it may be corrupted or password-protected): ${e.message}`);
  }
  const { totalPages, text } = await extractText(pdf, { mergePages: true });
  const clean = String(text || "").replace(/ /g, " ").trim();
  if (clean.length < 200) {
    throw new ResumeError(
      "Almost no text could be read from this PDF. It may be a scanned image, which ATS systems cannot read either."
    );
  }
  return { pageCount: totalPages, text: clean };
}

/**
 * Heuristics for text-layer problems an ATS would also hit:
 * letters split by stray spaces ("SQ L", "PyS park") and very long pages.
 */
export function detectTextWarnings(text, pageCount) {
  const warnings = [];
  const splitTokens = new Set();
  const realShortWords =
    /^(I|A|An|To|Of|In|On|At|By|Or|As|Is|It|Be|We|Do|Go|My|No|So|Up|Us|If|Me|He|The|And|For|Our|Its|Not|Can|Has|Was|All|Any|New|Key|Top|Led|Use|Get|Set|Run|Big|Two|Ten|Few|Per|Via|Who|How|Why|Her|His|She|You|Are|But|Did|Had|May|Own|Off|Out|Now|Git|Web|App|Dev|Bot|Map|Cut|Sap|Aws)$/;
  // Capitalised fragment + lowercase continuation, e.g. "R equirements", "Ada ptability".
  for (const m of text.matchAll(/\b([A-Z][a-z]{0,2}) ([a-z]{3,})\b/g)) {
    if (!realShortWords.test(m[1])) splitTokens.add(m[0]);
  }
  // camelCase fragment split, e.g. "PyS park".
  for (const m of text.matchAll(/\b([A-Z][a-z]+[A-Z]) ([a-z]{2,})\b/g)) splitTokens.add(m[0]);
  // Short acronym broken in two, e.g. "SQ L" (but not a name initial like "KUMAR S").
  for (const m of text.matchAll(/\b([A-Z]{2,3}) ([A-Z])\b(?![.\w])/g)) splitTokens.add(m[0]);
  if (splitTokens.size) {
    warnings.push({
      code: "split_words",
      message:
        "Some words are split by stray spaces in the PDF's text layer, so an ATS may not recognize them as keywords. Re-export the PDF from the original document (avoid letter-spacing/kerning effects).",
      examples: [...splitTokens].slice(0, 8),
    });
  }
  if (pageCount > 2) {
    warnings.push({ code: "length", message: `The resume is ${pageCount} pages. 1-2 pages is typical.` });
  }
  return warnings;
}

export async function storeResume(buffer, originalName) {
  if (buffer.length > config.maxResumeBytes) {
    throw new ResumeError(`The resume is larger than ${config.maxResumeBytes / 1048576} MB.`);
  }
  const { pageCount, text } = await extractPdf(buffer);
  const hash = sha256(buffer);
  mkdirSync(config.resumeDir, { recursive: true });
  const filename = safeFilename(originalName);
  // Stored under its hash so a later upload can never overwrite the original bytes.
  const storedPath = path.join(config.resumeDir, `${hash.slice(0, 16)}-${filename}`);
  writeFileSync(storedPath, buffer, { flag: "w" });
  if (sha256(readFileSync(storedPath)) !== hash) throw new ResumeError("The stored resume failed its integrity check.");
  return {
    filename,
    storedPath,
    sha256: hash,
    sizeBytes: buffer.length,
    pageCount,
    text,
    textWarnings: detectTextWarnings(text, pageCount),
  };
}

/** Re-read the stored PDF and confirm it is byte-identical to what was uploaded. */
export function loadVerifiedResumeBytes(resume) {
  let buf;
  try {
    buf = readFileSync(resume.stored_path);
  } catch {
    throw new ResumeError("The stored resume file is missing. Upload it again.");
  }
  if (sha256(buf) !== resume.sha256) throw new ResumeError("The stored resume has changed since upload (hash mismatch).");
  if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new ResumeError("The stored resume is not a valid PDF.");
  return buf;
}

// ---------- experience duration ----------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };

export function parseMonthYear(s, today = new Date()) {
  if (!s) return null;
  const str = String(s).trim().toLowerCase();
  if (/present|current|now|till date|ongoing/.test(str)) return { y: today.getFullYear(), m: today.getMonth() };
  let m = str.match(/([a-z]{3,9})\.?\s*[-/ ]?\s*(\d{4})/);
  if (m && MONTHS[m[1].slice(0, 4)] !== undefined) return { y: +m[2], m: MONTHS[m[1].slice(0, 4)] };
  if (m && MONTHS[m[1].slice(0, 3)] !== undefined) return { y: +m[2], m: MONTHS[m[1].slice(0, 3)] };
  m = str.match(/(\d{1,2})[/-](\d{4})/);
  if (m) return { y: +m[2], m: Math.min(11, Math.max(0, +m[1] - 1)) };
  m = str.match(/(\d{4})/);
  if (m) return { y: +m[1], m: 0 };
  return null;
}

/** Total months of experience from {start,end} ranges, merging overlaps. */
export function experienceMonths(roles, today = new Date()) {
  const ranges = [];
  for (const r of roles || []) {
    const a = parseMonthYear(r.start, today);
    const b = parseMonthYear(r.end || "present", today);
    if (!a || !b) continue;
    const s = a.y * 12 + a.m;
    const e = b.y * 12 + b.m + 1; // inclusive end month
    if (e > s) ranges.push([s, e]);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur = null;
  for (const r of ranges) {
    if (!cur || r[0] > cur[1]) {
      if (cur) total += cur[1] - cur[0];
      cur = [...r];
    } else cur[1] = Math.max(cur[1], r[1]);
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

export function formatMonths(n) {
  const y = Math.floor(n / 12);
  const m = n % 12;
  return [y ? `${y} yr${y > 1 ? "s" : ""}` : "", m ? `${m} mo` : ""].filter(Boolean).join(" ") || "0 mo";
}
