"use strict";

// All untrusted text (job descriptions, AI output, emails) is inserted with
// textContent via h(); innerHTML is never used with data.
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (s) => document.querySelector(s);

async function api(path, { method = "GET", body, form } = {}) {
  const opts = { method, headers: { "X-Requested-With": "job-mailer" } };
  if (form) opts.body = form;
  else if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

let STATUS = {};
let selectedId = null;
let current = null;
let pollTimer = null;
let editing = false;

function statusClass(s) {
  if (s === STATUS.SENT) return "ok";
  if ([STATUS.FAILED, STATUS.REJECTED].includes(s)) return "bad";
  if ([STATUS.LOW_RELEVANCE, STATUS.EMAIL_NOT_FOUND, STATUS.NEEDS_JD, STATUS.MANUAL].includes(s)) return "warn";
  return "";
}
const fmtDate = (s) => (s ? new Date(s).toLocaleString() : "");
const fmtSize = (b) => (b > 1048576 ? `${(b / 1048576).toFixed(2)} MB` : `${Math.round(b / 1024)} KB`);

// ---------------- setup + resume ----------------
async function loadStatus() {
  const s = await api("/api/status");
  STATUS = s.statuses;
  const chip = (ok, label) => h("span", { class: `chip ${ok ? "ok" : ""}`, title: ok ? "Ready" : "Not configured" }, `${ok ? "✓" : "✗"} ${label}`);
  $("#setup").replaceChildren(
    chip(s.setup.anthropicKey, "Claude API"),
    chip(s.setup.mcpBuilt, "GSuite MCP"),
    chip(s.setup.gmailCredentials, "Gmail"),
    chip(s.resume?.analyzed, "Resume"),
  );
}

async function loadResume() {
  const { resume } = await api("/api/resume");
  const box = $("#resume-info");
  if (!resume) {
    box.replaceChildren(h("p", { class: "muted" }, "Upload your ATS-friendly resume (PDF). It is stored unchanged and attached as-is."));
    return;
  }
  const p = resume.profile;
  box.replaceChildren(
    h("div", {}, h("strong", {}, resume.filename), " ", h("a", { href: "/api/resume/file", target: "_blank", rel: "noopener" }, "view")),
    h("div", { class: "muted" }, `${resume.pageCount} pages · ${fmtSize(resume.sizeBytes)} · SHA-256 ${resume.sha256.slice(0, 12)}…`),
    p
      ? h("div", { class: "muted" }, `${p.name} · ${resume.experience?.text || "?"} experience · ${p.technicalSkills.length + p.tools.length} skills/tools`)
      : h("div", { class: "msg error" }, "Not analyzed yet. ", h("button", { class: "btn", onclick: reanalyze }, "Analyze")),
    ...(resume.textWarnings || []).map((w) =>
      h("div", { class: "banner warn" }, h("strong", {}, "ATS check: "), w.message, w.examples ? h("div", { class: "muted" }, `e.g. ${w.examples.join(" · ")}`) : null)
    ),
  );
}

async function reanalyze() {
  $("#resume-info").prepend(h("p", {}, h("span", { class: "spinner" }), "Analyzing resume…"));
  try {
    await api("/api/resume/analyze", { method: "POST", body: {} });
  } catch (e) {
    alert(e.message);
  }
  await Promise.all([loadResume(), loadStatus()]);
}

$("#resume-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector("button");
  btn.disabled = true;
  btn.replaceChildren(h("span", { class: "spinner" }), "Uploading and analyzing…");
  try {
    const r = await api("/api/resume", { method: "POST", form: new FormData(ev.target) });
    if (r.aiError) alert(`Resume saved, but AI analysis failed: ${r.aiError}`);
    ev.target.reset();
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload PDF";
    await Promise.all([loadResume(), loadStatus()]);
  }
});

// ---------------- applications list ----------------
async function loadList() {
  const { applications } = await api("/api/applications");
  $("#app-list").replaceChildren(
    ...(applications.length
      ? applications.map((a) =>
          h("li", {},
            h("button", { class: a.id === selectedId ? "active" : "", onclick: () => select(a.id) },
              h("span", { class: "t" }, a.job_title || "Untitled job"),
              h("span", { class: "muted" }, `${a.company || "Unknown company"} `),
              h("span", { class: `pill ${statusClass(a.status)}` }, a.status),
              a.relevance_score != null ? h("span", { class: "muted" }, ` ${a.relevance_score}/100`) : null,
            ))
        )
      : [h("li", { class: "muted" }, "No applications yet.")])
  );
}

$("#job-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const msg = $("#job-msg");
  const body = Object.fromEntries(new FormData(ev.target));
  for (const k of Object.keys(body)) if (!body[k]) delete body[k];
  msg.className = "msg";
  msg.textContent = "Submitting…";
  try {
    const { id } = await api("/api/applications", { method: "POST", body });
    msg.textContent = "";
    ev.target.reset();
    await loadList();
    select(id);
  } catch (e) {
    msg.className = "msg error";
    msg.textContent = e.message;
    if (e.data?.duplicateOf) {
      msg.append(" ", h("a", { href: "#", onclick: (x) => { x.preventDefault(); select(e.data.duplicateOf); } }, "Open it"));
    }
  }
});

// ---------------- detail ----------------
async function select(id) {
  selectedId = id;
  editing = false;
  await refreshDetail();
  loadList();
}

async function refreshDetail() {
  clearTimeout(pollTimer);
  if (!selectedId) return;
  if (editing) return; // never clobber unsaved edits
  const data = await api(`/api/applications/${selectedId}`);
  current = data;
  renderDetail(data);
  if (data.running || data.application.status === STATUS.ANALYZING) {
    pollTimer = setTimeout(async () => {
      await refreshDetail();
      loadList();
    }, 2500);
  }
}

function section(title, ...content) {
  return h("section", {}, h("h3", {}, title), ...content);
}

async function act(fn, btn) {
  if (btn) btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    alert(e.message);
  } finally {
    if (btn) btn.disabled = false;
    editing = false;
    await refreshDetail();
    loadList();
  }
}

function evidenceItem(label, item) {
  return h("li", {}, label,
    h("span", { class: `ev ${item.verified ? "" : "unverified"}` },
      item.verified ? `“${item.evidence}”` : `⚠ evidence not found in resume: “${item.evidence}” (excluded from email)`));
}

function renderMatch(a) {
  const an = a.analysis;
  if (!an) return null;
  const m = an.match;
  const jd = an.jd;
  const cls = m.relevanceScore >= 70 ? "ok" : m.relevanceScore >= 40 ? "warn" : "bad";
  return section("Job-match report",
    h("div", { class: "grid2" },
      h("div", { class: "box" },
        h("div", { class: "row" }, h("span", { class: "score" }, `${m.relevanceScore}`), h("span", { class: "muted" }, "/100 relevance"), h("span", { class: `pill ${cls}` }, m.relevance.replace("_", " "))),
        h("p", {}, m.summary),
        h("dl", { class: "kv" },
          h("dt", {}, "ATS keywords"), h("dd", {}, an.ats?.percent != null ? `${an.ats.percent}% (${an.ats.matched.length}/${an.ats.matched.length + an.ats.missing.length})` : "n/a"),
          h("dt", {}, "Your experience"), h("dd", {}, an.experienceText),
          h("dt", {}, "Required"), h("dd", {}, jd.experienceRequirement?.text || "not stated"),
          h("dt", {}, "Fit"), h("dd", {}, m.experienceFit),
        ),
        an.ats?.missing?.length ? h("p", { class: "muted" }, `Keywords not in resume: ${an.ats.missing.join(", ")}`) : null,
      ),
      h("div", { class: "box" },
        h("strong", {}, "Matching skills"),
        h("ul", { class: "clean" }, m.matchingSkills.map((s) => evidenceItem(s.skill, s))),
      ),
      h("div", { class: "box" },
        h("strong", {}, "Matching experience"),
        h("ul", { class: "clean" }, m.matchingExperience.map((s) => evidenceItem(`${s.requirement} — ${s.role}`, s))),
        h("strong", {}, "Relevant projects"),
        h("ul", { class: "clean" }, m.relevantProjects.length ? m.relevantProjects.map((s) => evidenceItem(`${s.project}: ${s.why}`, s)) : h("li", { class: "muted" }, "None")),
      ),
      h("div", { class: "box" },
        h("strong", {}, "Missing or unmatched"),
        h("ul", { class: "clean" }, m.missingQualifications.length
          ? m.missingQualifications.map((q) => h("li", {}, h("span", { class: `pill ${q.importance === "required" ? "bad" : "warn"}` }, q.importance), " ", q.requirement, h("span", { class: "ev" }, q.note)))
          : h("li", { class: "muted" }, "Nothing significant")),
      ),
    ),
    h("details", {}, h("summary", {}, "Job description and extracted requirements"),
      h("div", { class: "grid2" },
        h("div", {}, h("strong", {}, "Required"), h("ul", { class: "clean" }, jd.requiredQualifications.map((x) => h("li", {}, x))),
          h("strong", {}, "Preferred"), h("ul", { class: "clean" }, jd.preferredSkills.map((x) => h("li", {}, x))),
          h("strong", {}, "Responsibilities"), h("ul", { class: "clean" }, jd.responsibilities.map((x) => h("li", {}, x)))),
        h("div", { class: "jd" }, a.job_description || ""),
      )),
  );
}

function renderRecipient(a, editable) {
  const rec = a.recipient;
  const input = h("input", { type: "email", id: "recipient-input", placeholder: "recruiter@company.com", value: a.recipient_email || "" });
  const careers = h("input", { type: "url", placeholder: "https://company.com/careers", value: a.careers_page_url || "" });
  return section("Recipient",
    a.recipient_email
      ? h("div", { class: "row" }, h("strong", {}, a.recipient_email), h("span", { class: "pill" }, a.recipient_source), rec?.best ? h("span", { class: `pill ${rec.best.confidence === "high" ? "ok" : "warn"}` }, `${rec.best.confidence} confidence`) : null)
      : h("div", { class: "banner warn" }, rec?.reason || "No verified recipient yet.",
          a.application_link ? h("div", {}, "Application link: ", h("a", { href: a.application_link, target: "_blank", rel: "noopener noreferrer" }, a.application_link)) : null),
    rec?.candidates?.length
      ? h("details", { open: !a.recipient_email }, h("summary", {}, `${rec.candidates.length} address(es) checked`),
          rec.candidates.map((c) => h("div", { class: "cand" },
            h("div", { class: "row" }, h("strong", {}, c.email), h("span", { class: "pill" }, c.source.replace("_", " ")), h("span", { class: `pill ${c.verified ? "ok" : "bad"}` }, c.verified ? "verified" : "not verified")),
            c.context ? h("div", { class: "ev" }, `“${c.context}”`) : null,
            h("div", { class: "muted" }, c.notes.join(" · ")),
          )))
      : null,
    rec?.problems?.length ? h("p", { class: "muted" }, rec.problems.join(" ")) : null,
    editable
      ? h("div", { class: "grid2" },
          h("form", { class: "stack", onsubmit: (ev) => { ev.preventDefault(); act(() => api(`/api/applications/${a.id}/recipient`, { method: "PATCH", body: { email: input.value } }), ev.submitter); } },
            h("label", {}, "Change recipient", input), h("button", { class: "btn" }, "Verify and use")),
          h("form", { class: "stack", onsubmit: (ev) => { ev.preventDefault(); act(() => api(`/api/applications/${a.id}/careers-page`, { method: "POST", body: { url: careers.value } }), ev.submitter); } },
            h("label", {}, "Search a careers page", careers), h("button", { class: "btn" }, "Look for emails")),
        )
      : null,
  );
}

function renderEmail(a, editable) {
  if (!a.email_body) return null;
  const checks = a.email_checks || { errors: [], warnings: [] };
  const checkList = h("div", {},
    ...checks.errors.map((e) => h("div", { class: "banner bad" }, "✗ ", e)),
    ...checks.warnings.map((w) => h("div", { class: "banner warn" }, "⚠ ", w)),
    !checks.errors.length && !checks.warnings.length ? h("div", { class: "banner ok" }, "✓ All checks passed (numbers, skills and placeholders verified against your resume)") : null,
  );
  if (editing && editable) {
    const subj = h("input", { value: a.email_subject });
    const body = h("textarea", { rows: 16 });
    body.value = a.email_body;
    return section("Email",
      h("form", { class: "stack", onsubmit: (ev) => { ev.preventDefault(); act(() => api(`/api/applications/${a.id}/email`, { method: "PATCH", body: { subject: subj.value, body: body.value } }), ev.submitter); } },
        h("label", {}, "Subject", subj), h("label", {}, "Body", body),
        h("div", { class: "row" }, h("button", { class: "btn primary" }, "Save changes"), h("button", { type: "button", class: "btn", onclick: () => { editing = false; refreshDetail(); } }, "Cancel"))),
    );
  }
  return section("Email",
    h("dl", { class: "kv" }, h("dt", {}, "To"), h("dd", {}, a.recipient_email || "— not set —"), h("dt", {}, "Subject"), h("dd", {}, a.email_subject)),
    h("pre", { class: "email-preview" }, a.email_body),
    checkList,
  );
}

function renderAttachment(a) {
  return section("Attachment",
    h("dl", { class: "kv" },
      h("dt", {}, "File"), h("dd", {}, a.resume_filename || "—", " ", a.resume_filename ? h("a", { href: "/api/resume/file", target: "_blank", rel: "noopener" }, "view") : null),
      h("dt", {}, "SHA-256"), h("dd", {}, a.resume_sha256 ? `${a.resume_sha256.slice(0, 16)}… (verified again at send time)` : "—"),
    ));
}

function uncertainties(a, data) {
  const out = [];
  if (a.jd_source === "manual") out.push("The job description was pasted manually.");
  if (a.analysis?.evidenceStats?.unverified) out.push(`${a.analysis.evidenceStats.unverified} AI-cited evidence item(s) could not be found in your resume and were excluded.`);
  const req = (a.analysis?.match.missingQualifications || []).filter((q) => q.importance === "required");
  if (req.length) out.push(`${req.length} required qualification(s) are not shown on your resume.`);
  if (a.recipient?.best && a.recipient.best.confidence !== "high") out.push(`Recipient confidence is ${a.recipient.best.confidence}: ${a.recipient.best.notes.join(" ")}`);
  if (data.similarSent?.length) out.push(`You already sent an application for "${a.job_title}" at ${a.company} on ${fmtDate(data.similarSent[0].sent_at)}.`);
  if (!out.length) return null;
  return section("Check before sending", h("ul", { class: "clean" }, out.map((x) => h("li", {}, x))));
}

function renderDetail(data) {
  const a = data.application;
  const S = STATUS;
  const editable = ![S.SENT, S.APPROVED, S.ANALYZING].includes(a.status) && !data.running;
  const canSend = [S.PENDING_REVIEW, S.FAILED].includes(a.status) && a.recipient_email && a.email_body && !data.running && (a.email_checks?.errors?.length || 0) === 0;

  const head = h("div", { class: "head" },
    h("div", {},
      h("h1", {}, a.job_title || "Job post"),
      h("div", { class: "muted" }, [a.company, a.location, a.employment_type].filter(Boolean).join(" · ")),
      h("div", { class: "row" },
        h("a", { href: a.canonical_url, target: "_blank", rel: "noopener noreferrer" }, "LinkedIn post"),
        a.application_link && a.application_link !== a.canonical_url ? h("a", { href: a.application_link, target: "_blank", rel: "noopener noreferrer" }, "Application link") : null),
    ),
    h("span", { class: `pill ${statusClass(a.status)}` }, a.status),
  );

  const banners = [];
  if (data.running || a.status === S.ANALYZING) banners.push(h("div", { class: "banner" }, h("span", { class: "spinner" }), a.status_reason || "Working…"));
  else if (a.status_reason) banners.push(h("div", { class: `banner ${statusClass(a.status)}` }, a.status_reason));
  if (a.last_error && a.status === S.FAILED) banners.push(h("div", { class: "banner bad" }, h("strong", {}, "Error: "), a.last_error));
  if (a.status === S.SENT) {
    banners.push(h("div", { class: "banner ok" },
      `Sent ${fmtDate(a.sent_at)} · Gmail message ${a.gmail_message_id}`,
      a.gmail_thread_id ? h("span", {}, " · ", h("a", { href: `https://mail.google.com/mail/u/0/#sent/${a.gmail_thread_id}`, target: "_blank", rel: "noopener noreferrer" }, "Open in Gmail")) : null));
  }

  let jdForm = null;
  if (a.status === S.NEEDS_JD || (a.status === S.FAILED && !a.analysis)) {
    const t = h("input", { value: a.job_title || "", required: true });
    const c = h("input", { value: a.company || "", required: true });
    const l = h("input", { value: a.location || "" });
    const d = h("textarea", { rows: 10, required: true, placeholder: "Open the job in your browser (signed in to LinkedIn), copy the full description, and paste it here." });
    jdForm = section("Provide the job description",
      h("form", { class: "stack", onsubmit: (ev) => { ev.preventDefault(); act(() => api(`/api/applications/${a.id}/job-description`, { method: "POST", body: { title: t.value, company: c.value, location: l.value, description: d.value } }), ev.submitter); } },
        h("div", { class: "grid2" }, h("label", {}, "Job title", t), h("label", {}, "Company", c)),
        h("label", {}, "Location", l), h("label", {}, "Job description", d),
        h("div", { class: "row" }, h("button", { class: "btn primary" }, "Analyze"),
          a.status === S.FAILED ? h("button", { type: "button", class: "btn", onclick: (ev) => act(() => api(`/api/applications/${a.id}/retry-analysis`, { method: "POST", body: {} }), ev.target) }, "Retry automatically") : null)));
  }

  const decision = a.status === S.LOW_RELEVANCE
    ? h("div", { class: "row" },
        h("button", { class: "btn primary", onclick: (ev) => act(() => api(`/api/applications/${a.id}/proceed`, { method: "POST", body: {} }), ev.target) }, "Proceed anyway"),
        h("button", { class: "btn danger", onclick: (ev) => act(() => api(`/api/applications/${a.id}/reject`, { method: "POST", body: { reason: "Not relevant" } }), ev.target) }, "Skip this job"))
    : null;

  const actions = editable && (a.email_body || a.status === S.EMAIL_NOT_FOUND)
    ? h("div", { class: "actions row" },
        h("button", { class: "btn primary", disabled: !canSend, title: canSend ? "" : "Needs a verified recipient, a draft with no errors, and status Pending Review", onclick: () => confirmSend(a) }, a.status === S.FAILED ? "Retry Send" : "Approve and Send"),
        a.email_body ? h("button", { class: "btn", onclick: () => { editing = true; renderDetail(current); } }, "Edit Email") : null,
        h("button", { class: "btn", onclick: () => $("#recipient-input")?.focus() }, "Change Recipient"),
        a.analysis ? h("button", { class: "btn", onclick: (ev) => { if (confirm("Rewrite the email? Your edits will be replaced.")) act(() => api(`/api/applications/${a.id}/regenerate`, { method: "POST", body: {} }), ev.target); } }, "Regenerate") : null,
        a.status === S.EMAIL_NOT_FOUND ? h("button", { class: "btn", onclick: (ev) => act(() => api(`/api/applications/${a.id}/manual`, { method: "POST", body: {} }), ev.target) }, "Apply via link instead") : null,
        h("button", { class: "btn danger", onclick: (ev) => { if (confirm("Reject this application?")) act(() => api(`/api/applications/${a.id}/reject`, { method: "POST", body: {} }), ev.target); } }, "Reject Application"),
      )
    : null;

  $("#detail").replaceChildren(
    head, ...banners, jdForm, decision,
    renderMatch(a),
    a.analysis ? renderRecipient(a, editable) : null,
    renderEmail(a, editable),
    a.analysis ? renderAttachment(a) : null,
    editable ? uncertainties(a, data) : null,
    actions,
    section("History", h("div", { class: "events" }, data.events.map((e) => h("div", {}, `${fmtDate(e.at)} — ${e.type}${e.detail ? `: ${e.detail}` : ""}`)))),
  );
}

function confirmSend(a) {
  const dlg = $("#confirm-dialog");
  $("#confirm-summary").replaceChildren(
    h("dt", {}, "To"), h("dd", {}, a.recipient_email),
    h("dt", {}, "Subject"), h("dd", {}, a.email_subject),
    h("dt", {}, "Attachment"), h("dd", {}, a.resume_filename),
    h("dt", {}, "Job"), h("dd", {}, `${a.job_title} at ${a.company}`),
  );
  dlg.returnValue = "";
  dlg.showModal();
  dlg.addEventListener("close", function onClose() {
    dlg.removeEventListener("close", onClose);
    if (dlg.returnValue !== "send") return;
    act(async () => {
      await api(`/api/applications/${a.id}/send`, { method: "POST", body: { confirm: true, reviewedAt: a.updated_at, recipient: a.recipient_email } });
    });
  });
}

// ---------------- boot ----------------
(async function boot() {
  await loadStatus();
  await Promise.all([loadResume(), loadList()]);
  setInterval(() => { if (!editing) loadList(); }, 15000);
})();
