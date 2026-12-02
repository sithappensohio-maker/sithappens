import { useEffect, useState } from "react";
import { api, formatErr } from "../lib/api";
import RichTextEditor from "./RichTextEditor";
import { sanitizeHtml } from "../lib/sanitizeHtml";
import { toast } from "sonner";
import { useConfirm } from "../lib/useConfirm";

/**
 * Sprint 110by — Email Designer.
 *
 * Two cards:
 *   1. Branding — logo URL, brand colors, signature, footer text. Applies to
 *      every email Sit Happens sends.
 *   2. Templates — per-email subject + intro body + CTA text overrides, with
 *      a chips-style variable inserter and "Send Test" button.
 */
export default function EmailDesignerPanel() {
  return (
    <div className="space-y-6" data-testid="email-designer-panel">
      <EmailHealthPill />
      <BrandingCard />
      <TemplatesCard />
    </div>
  );
}

// ----------------------------- Health pill -----------------------------

// Sprint 110eg-5 — Live deliverability indicator at the top of the panel.
// Pings `/admin/email-health` which resolves the sender domain's SPF +
// DKIM TXT records and combines them with the most-recent send-error to
// decide green / amber / red. Clicking "Re-check" forces a fresh fetch
// — useful once the operator updates their DNS and wants to confirm.
function EmailHealthPill() {
  const [health, setHealth] = useState(null);
  const [loading, setLoading] = useState(true);
  // Sprint 110el — inline "Send Test" composer on the pill.
  const [testOpen, setTestOpen] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testNote, setTestNote] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [testMsg, setTestMsg] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/admin/email-health");
      setHealth(data);
      if (!testTo) setTestTo(data?.admin_email || "");
    } catch (e) {
      setHealth({ status: "down", message: formatErr(e?.response?.data?.detail) || "Couldn't fetch health" });
    }
    setLoading(false);
  };
  useEffect(() => { load(); }, []);  // eslint-disable-line

  const sendTest = async () => {
    if (!testTo.trim() || !testTo.includes("@")) {
      setTestMsg("Please enter a valid email address.");
      return;
    }
    setTestBusy(true);
    setTestMsg("");
    try {
      const { data } = await api.post("/admin/email-health/test", {
        to: testTo.trim(),
        note: testNote.trim() || undefined,
      });
      if (data?.ok) {
        setTestMsg(`Sent to ${data.sent_to} — check that inbox in a minute.`);
        // Re-fetch health afterwards in case the send updated `last_send_error`.
        setTimeout(load, 800);
      } else {
        setTestMsg(`Send failed · ${data?.reason || "unknown error"}`);
      }
    } catch (e) {
      setTestMsg(formatErr(e?.response?.data?.detail) || "Send test failed.");
    }
    setTestBusy(false);
  };

  if (loading && !health) {
    return (
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl px-4 py-3 text-[12px] text-shTextMuted uppercase tracking-widest font-black">
        Checking deliverability…
      </div>
    );
  }
  if (!health) return null;

  const palette = {
    ok:   { bg: "bg-shPrimary/10",  border: "border-shPrimary/40",  text: "text-shPrimary",  icon: "fa-circle-check",      label: "Healthy" },
    warn: { bg: "bg-shAccent/10", border: "border-shAccent/40", text: "text-shAccent", icon: "fa-triangle-exclamation", label: "Warning" },
    down: { bg: "bg-red-500/10",  border: "border-red-500/40",  text: "text-red-400",  icon: "fa-circle-xmark",      label: "Down" },
    off:  { bg: "bg-shSurfaceRaised/40",  border: "border-shBorder",     text: "text-shTextMuted", icon: "fa-power-off",         label: "Off" },
  }[health.status] || { bg: "bg-shSurfaceRaised/40", border: "border-shBorder", text: "text-shTextMuted", icon: "fa-circle-question", label: "Unknown" };

  return (
    <div className={`border ${palette.border} ${palette.bg} rounded-xl px-4 py-3 flex flex-col gap-3`} data-testid="email-health-pill">
      <div className="flex items-start gap-3">
      <i className={`fas ${palette.icon} ${palette.text} text-xl pt-0.5`}/>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2 flex-wrap">
          <span className={`text-[12px] font-black uppercase tracking-[0.3em] ${palette.text}`}>Email · {palette.label}</span>
          {health.sender_domain && (
            <span className="text-[11px] font-mono text-shTextMuted normal-case">{health.sender_domain}</span>
          )}
        </div>
        <p className="text-[13px] text-shTextMuted mt-1 normal-case leading-snug" data-testid="email-health-message">{health.message}</p>
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] uppercase tracking-widest font-black text-shTextMuted">
          <span className={health.has_api_key ? "text-shPrimary" : "text-red-400"}>
            <i className={`fas ${health.has_api_key ? "fa-check" : "fa-xmark"} mr-1`}/>Resend Key
          </span>
          <span className={health.spf_includes_resend ? "text-shPrimary" : "text-red-400"}>
            <i className={`fas ${health.spf_includes_resend ? "fa-check" : "fa-xmark"} mr-1`}/>SPF
          </span>
          <span className={health.dkim_record_found ? "text-shPrimary" : "text-red-400"}>
            <i className={`fas ${health.dkim_record_found ? "fa-check" : "fa-xmark"} mr-1`}/>DKIM
          </span>
          {health.quiet_hours_active && (
            <span className="text-shAccent">
              <i className="fas fa-moon mr-1"/>Quiet hours
            </span>
          )}
          {health.admin_email && (
            <span className="normal-case text-shTextMuted tracking-normal">Sends to <span className="text-shText font-bold">{health.admin_email}</span></span>
          )}
        </div>
      </div>
      <button
        onClick={load}
        disabled={loading}
        data-testid="email-health-recheck"
        className={`text-[11px] font-black uppercase tracking-widest px-3 py-1.5 rounded border ${palette.border} ${palette.text} hover:bg-[var(--sh-card-base)]/60 disabled:opacity-50`}
      >
        <i className={`fas fa-rotate ${loading ? "fa-spin" : ""} mr-1`}/>Re-check
      </button>
      <button
        onClick={() => setTestOpen(o => !o)}
        data-testid="email-health-toggle-test"
        className="text-[11px] font-black uppercase tracking-widest px-3 py-1.5 rounded border border-shPrimary/40 text-shPrimary hover:bg-shPrimary/10"
      >
        <i className={`fas ${testOpen ? "fa-xmark" : "fa-paper-plane"} mr-1`}/>{testOpen ? "Close" : "Send test"}
      </button>
    </div>
    {testOpen && (
      <div className="border-t border-shBorder mt-1 pt-3 flex flex-col gap-2" data-testid="email-health-test-composer">
        <p className="text-[11px] uppercase tracking-widest font-black text-shTextMuted normal-case tracking-normal">
          Send a one-off diagnostic email to any address — useful for spot-checking that your sender domain is actually delivering.
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="email"
            value={testTo}
            onChange={e => setTestTo(e.target.value)}
            placeholder="recipient@example.com"
            data-testid="email-health-test-to"
            className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded-lg px-3 py-2 text-[14px] text-shText focus:border-shSecondary/60 outline-none"
          />
          <button
            onClick={sendTest}
            disabled={testBusy}
            data-testid="email-health-test-send"
            className="bg-shPrimary text-bgBase font-black text-[12px] uppercase tracking-widest px-4 py-2 rounded-lg hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {testBusy ? <><i className="fas fa-spinner fa-spin mr-1"/>Sending…</> : <><i className="fas fa-paper-plane mr-1"/>Send</>}
          </button>
        </div>
        <input
          type="text"
          value={testNote}
          onChange={e => setTestNote(e.target.value)}
          placeholder="Optional note to include in the test email (e.g. 'staff onboarding check')"
          data-testid="email-health-test-note"
          className="bg-[var(--sh-card-base)] border border-shBorder rounded-lg px-3 py-2 text-[13px] text-shText focus:border-shSecondary/60 outline-none"
        />
        {testMsg && (
          <p
            data-testid="email-health-test-msg"
            className={`text-[12px] font-bold normal-case ${
              testMsg.startsWith("Sent to") ? "text-shPrimary" : "text-red-400"
            }`}
          >
            <i className={`fas ${testMsg.startsWith("Sent to") ? "fa-circle-check" : "fa-circle-xmark"} mr-1`}/>
            {testMsg}
          </p>
        )}
      </div>
    )}
    </div>
  );
}

// ----------------------------- Branding -----------------------------

const DEFAULT_BRAND = {
  brand_name: "Sit Happens",
  brand_green: "#8cc63f",
  brand_blue: "#00a9e0",
  brand_dark: "#0f172a",
  logo_url: "",
  signature_html: "",
  footer_html: "Sit Happens Dog Training · Daycare · Boarding<br/>You're receiving this because of activity on your Sit Happens account.",
  // Sprint 110cq — Report-card email "Loved your day?" footer knobs.
  google_review_url: "",
  report_card_share_message: "",
};

function BrandingCard() {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    api.get("/admin/email-settings")
      .then(r => setDraft({ ...DEFAULT_BRAND, ...r.data }))
      .catch(() => setDraft({ ...DEFAULT_BRAND }));
  }, []);

  if (!draft) return <div className="text-shTextMuted text-sm">Loading branding…</div>;

  const save = async () => {
    setSaving(true);
    setMsg("");
    try {
      await api.put("/admin/email-settings", draft);
      setMsg("Saved");
      setTimeout(() => setMsg(""), 2200);
    } catch (e) {
      setMsg(formatErr(e.response?.data?.detail) || "Save failed");
    }
    setSaving(false);
  };

  const update = (k, v) => setDraft({ ...draft, [k]: v });

  return (
    <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-5 shadow-xl" data-testid="email-branding-card">
      <div className="flex items-baseline justify-between mb-4">
        <div>
          <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shSecondary mb-1">
            <i className="fas fa-brush mr-1.5"/>Global Branding
          </p>
          <h3 className="text-xl font-black text-shText">Email Look & Feel</h3>
          <p className="text-xs text-shTextMuted mt-1">Applied automatically to every email Sit Happens sends.</p>
        </div>
        {msg && (
          <span className={`text-[11px] font-black uppercase tracking-widest px-2.5 py-1 rounded ${msg === "Saved" ? "bg-shPrimary/15 text-shPrimary border border-shPrimary/30" : "bg-red-500/15 text-red-400 border border-red-500/30"}`}>
            {msg === "Saved" && <i className="fas fa-check mr-1"/>}{msg}
          </span>
        )}
      </div>

      <div className="grid md:grid-cols-2 gap-4">
        <Field label="Brand name (appears in the header eyebrow)"
               value={draft.brand_name}
               onChange={v => update("brand_name", v)}
               testId="brand-name"/>
        <Field label="Logo URL (publicly hosted PNG — leave blank to hide)"
               value={draft.logo_url}
               onChange={v => update("logo_url", v)}
               testId="logo-url"
               placeholder="https://yoursite.com/logo.png"/>
        <ColorField label="Accent green (eyebrow + numbers)"
                    value={draft.brand_green}
                    onChange={v => update("brand_green", v)}
                    testId="brand-green"/>
        <ColorField label="Button blue (CTA buttons)"
                    value={draft.brand_blue}
                    onChange={v => update("brand_blue", v)}
                    testId="brand-blue"/>
        <ColorField label="Header dark (top banner)"
                    value={draft.brand_dark}
                    onChange={v => update("brand_dark", v)}
                    testId="brand-dark"/>
      </div>

      <div className="mt-4">
        <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-2">
          Signature
        </label>
        <p className="text-[11px] text-shTextMuted mb-2">Appears above the footer of every email. Type your name, contact info, anything you&apos;d normally write at the bottom of an email.</p>
        <RichTextEditor
          value={draft.signature_html}
          onChange={v => update("signature_html", v)}
          testId="signature-html"
          rows={4}
          placeholder="— Jamie · Sit Happens · (555) 555-5555"
        />
      </div>

      <div className="mt-4">
        <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-2">
          Footer text
        </label>
        <p className="text-[11px] text-shTextMuted mb-2">Small fine-print text at the very bottom of every email.</p>
        <RichTextEditor
          value={draft.footer_html}
          onChange={v => update("footer_html", v)}
          testId="footer-html"
          rows={3}
          placeholder="Sit Happens · Dog Training · Daycare · Boarding"
        />
      </div>

      <BrandPreview draft={draft}/>

      {/* Sprint 110cq — Share/review knobs that drive the report-card email footer */}
      <div className="mt-6 border-t border-shBorder/70 pt-5 space-y-4">
        <div>
          <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shAccent mb-1">
            <i className="fas fa-share-nodes mr-1.5"/>Report-card email footer
          </p>
          <p className="text-xs text-shTextMuted">Auto-attached to every check-out email — boarding/daycare clients are at peak gratitude when they open it, so this is your highest-converting moment for reviews + referrals.</p>
        </div>
        {/* The Google review link has one home, Settings → Review Links; the same link is
            used by the staff Request Review button and this email. */}
        <p className="text-[12px] text-shTextMuted" data-testid="google-review-url-pointer">
          <i className="fas fa-star text-shAccent mr-1.5"/>
          The &ldquo;Leave a review&rdquo; button in this email uses your Google review link from
          Settings → Marketing &amp; Branding → Review Links. Leave that blank to hide the button.
        </p>
        <div>
          <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-1">
            Pre-filled share message
          </label>
          <p className="text-[11px] text-shTextMuted mb-1">Shown when clients tap &ldquo;Share on Facebook&rdquo; or &ldquo;Share on X&rdquo;. Leave blank for the default (&ldquo;My dog had the best day at &lt;brand&gt;! 🐾&rdquo;).</p>
          <input value={draft.report_card_share_message || ""}
                 onChange={(e) => update("report_card_share_message", e.target.value)}
                 data-testid="report-card-share-message"
                 placeholder="My pup had the best day at Sit Happens! 🐾"
                 className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded px-3 py-2 text-shText text-sm"/>
        </div>
      </div>

      <div className="mt-5 flex gap-2">
        <button
          onClick={save}
          disabled={saving}
          data-testid="save-branding"
          className="bg-shSecondary hover:bg-shSecondary/80 text-shText px-5 py-2 rounded font-black text-[13px] uppercase tracking-widest shadow disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save Branding"}
        </button>
        <button
          onClick={() => setDraft({ ...DEFAULT_BRAND })}
          data-testid="reset-branding"
          className="bg-shSurfaceRaised hover:bg-[var(--sh-card-base)] text-shTextMuted px-5 py-2 rounded font-black text-[13px] uppercase tracking-widest"
        >
          Reset to Defaults
        </button>
      </div>
    </div>
  );
}

function BrandPreview({ draft }) {
  return (
    <div className="mt-5">
      <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shTextMuted mb-2">Live Preview</p>
      <div className="bg-gray-100 rounded-lg p-4">
        <div className="max-w-[480px] mx-auto bg-white rounded-lg overflow-hidden shadow-lg" style={{ fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" }}>
          <div style={{ background: draft.brand_dark, padding: "20px 26px" }}>
            {draft.logo_url && (
              <img src={draft.logo_url} alt="" style={{ maxHeight: 40, maxWidth: 180, marginBottom: 8, display: "block" }}/>
            )}
            <p style={{ margin: 0, color: draft.brand_green, fontSize: 10, fontWeight: 900, textTransform: "uppercase", letterSpacing: "0.25em" }}>{draft.brand_name}</p>
            <h1 style={{ margin: "4px 0 0 0", color: "#fff", fontSize: 18, fontWeight: 900 }}>Sample email subject</h1>
          </div>
          <div style={{ padding: "20px 26px", color: "#334155", fontSize: 13, lineHeight: 1.5 }}>
            <p style={{ margin: "0 0 14px 0" }}>This is a preview of how your branded emails will look to clients.</p>
            <a href="#preview" style={{ display: "inline-block", background: draft.brand_blue, color: "#fff", textDecoration: "none", padding: "10px 20px", borderRadius: 6, fontWeight: 800, textTransform: "uppercase", letterSpacing: "0.08em", fontSize: 11 }}>Sample CTA</a>
            {draft.signature_html && (
              <div style={{ marginTop: 16, color: "#334155", fontSize: 13 }}
                   dangerouslySetInnerHTML={{ __html: sanitizeHtml(draft.signature_html) }}/>
            )}
          </div>
          <div style={{ padding: "14px 26px", background: "#f8fafc", borderTop: "1px solid #e2e8f0", color: "#94a3b8", fontSize: 10 }}
               dangerouslySetInnerHTML={{ __html: sanitizeHtml(draft.footer_html) }}/>
        </div>
      </div>
    </div>
  );
}

// ----------------------------- Templates list -----------------------------

function TemplatesCard() {
  const confirm = useConfirm();
  const [rows, setRows] = useState([]);
  const [editing, setEditing] = useState(null);
  const [filter, setFilter] = useState("all");
  const [createOpen, setCreateOpen] = useState(false); // Sprint 110di-62

  const load = () => {
    api.get("/admin/email-templates")
      .then(r => setRows(r.data))
      .catch(e => console.error(e));
  };
  useEffect(() => { load(); }, []);

  const filtered = filter === "all" ? rows : (filter === "custom"
    ? rows.filter(r => r.kind === "custom")
    : rows.filter(r => r.audience === filter || r.category === filter));

  const handleDelete = async (slug, name) => {
    if (!(await confirm({ title: `Delete ${name}?`, body: "Any product bound to this template will be unbound.", confirmText: "Delete template", tone: "danger" }))) return;
    try {
      await api.delete(`/admin/email-templates/custom/${slug}`);
      load();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Delete failed");
    }
  };

  return (
    <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-5 shadow-xl" data-testid="email-templates-card">
      <div className="flex flex-wrap items-baseline justify-between mb-3 gap-3">
        <div>
          <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shPrimary mb-1">
            <i className="fas fa-envelope mr-1.5"/>Per-email customization
          </p>
          <h3 className="text-xl font-black text-shText">Email Templates</h3>
          <p className="text-xs text-shTextMuted mt-1">Edit the subject, intro body, and CTA for each email Sit Happens sends. Variables like <code className="bg-shSurfaceRaised px-1 rounded text-shSecondary">{`{{first_name}}`}</code> are replaced automatically.</p>
        </div>
        <div className="flex gap-1 items-center flex-wrap">
          {[
            { id: "all", label: "All" },
            { id: "client", label: "To Clients" },
            { id: "admin", label: "To You" },
            { id: "custom", label: "Custom" },
          ].map(f => (
            <button key={f.id} onClick={() => setFilter(f.id)} data-testid={`template-filter-${f.id}`}
              className={`px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest ${filter === f.id ? "bg-shSecondary text-shText" : "bg-shSurfaceRaised text-shTextMuted hover:text-shText"}`}>
              {f.label}
            </button>
          ))}
          <button onClick={() => setCreateOpen(true)} data-testid="template-create-btn"
            className="ml-2 px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest bg-shPrimary text-bgHeader hover:bg-shPrimary/80">
            <i className="fas fa-plus mr-1"/>Create Custom
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {filtered.map(t => (
          <div key={t.slug} data-testid={`template-row-${t.slug}`}
               className="w-full bg-[var(--sh-card-base)] hover:bg-shSurfaceRaised border border-shBorder hover:border-shSecondary/50 rounded-lg px-4 py-3 transition flex items-center justify-between gap-4">
            <button onClick={() => setEditing(t.slug)} className="min-w-0 flex-1 text-left">
              <div className="flex items-center gap-2 mb-0.5">
                <span className="text-sm font-black text-shText truncate">{t.name}</span>
                {t.kind === "custom" && (
                  <span className="text-[9px] font-black uppercase tracking-widest bg-purple-500/15 text-purple-300 border border-purple-500/30 rounded px-1.5 py-0.5">
                    Custom
                  </span>
                )}
                {t.is_customized && t.kind !== "custom" && (
                  <span className="text-[9px] font-black uppercase tracking-widest bg-shPrimary/15 text-shPrimary border border-shPrimary/30 rounded px-1.5 py-0.5">
                    Customized
                  </span>
                )}
                <span className={`text-[9px] font-black uppercase tracking-widest rounded px-1.5 py-0.5 ${t.audience === "client" ? "bg-shSecondary/15 text-shSecondary border border-shSecondary/30" : "bg-shAccent/15 text-shAccent border border-shAccent/30"}`}>
                  {t.audience === "client" ? "To Client" : "To You"}
                </span>
              </div>
              <div className="text-xs text-shTextMuted truncate">{t.description}</div>
            </button>
            {t.kind === "custom" ? (
              <button onClick={() => handleDelete(t.slug, t.name)} data-testid={`template-delete-${t.slug}`}
                      className="text-red-400 hover:text-red-300 px-2"><i className="fas fa-trash"/></button>
            ) : (
              <i className="fas fa-chevron-right text-shTextMuted"/>
            )}
          </div>
        ))}
        {filtered.length === 0 && (
          <div className="text-center text-shTextMuted text-sm py-6">No templates in this category.</div>
        )}
      </div>

      {editing && (<TemplateEditorModal slug={editing} onClose={() => { setEditing(null); load(); }} />)}
      {createOpen && (<CreateCustomTemplateModal onClose={() => setCreateOpen(false)} onCreated={() => { setCreateOpen(false); load(); }} />)}
    </div>
  );
}

function CreateCustomTemplateModal({ onClose, onCreated }) {
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [introHtml, setIntroHtml] = useState("");
  const [audience, setAudience] = useState("client");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // Sprint 110di-63 — live preview + send-test
  const [preview, setPreview] = useState(null);   // { subject, html } | null
  const [previewBusy, setPreviewBusy] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testMsg, setTestMsg] = useState("");
  const [testBusy, setTestBusy] = useState(false);

  const canPreview = subject.trim() && introHtml.trim();

  const loadPreview = async () => {
    if (!canPreview) { setErr("Add a subject and body first to preview."); return; }
    setPreviewBusy(true); setErr("");
    try {
      const { data } = await api.post("/admin/email-templates/test-preview", {
        subject, intro_html: introHtml, mode: "render",
      });
      if (data?.ok) setPreview({ subject: data.subject, html: data.html });
      else setErr(data?.reason || "Preview failed");
    } catch (e) {
      setErr(e?.response?.data?.detail || "Preview failed");
    }
    setPreviewBusy(false);
  };

  const sendTest = async () => {
    if (!canPreview) { setErr("Add a subject and body first to send a test."); return; }
    if (!testTo.trim() || !testTo.includes("@")) { setTestMsg("Enter a valid recipient email."); return; }
    setTestBusy(true); setTestMsg("");
    try {
      const { data } = await api.post("/admin/email-templates/test-preview", {
        subject, intro_html: introHtml, mode: "send", to_email: testTo.trim(),
      });
      if (data?.ok) setTestMsg(`Sent to ${data.sent_to} — check that inbox.`);
      else setTestMsg(`Send failed · ${data?.reason || "unknown error"}`);
    } catch (e) {
      setTestMsg(e?.response?.data?.detail || "Send test failed");
    }
    setTestBusy(false);
  };

  const submit = async () => {
    setBusy(true); setErr("");
    try {
      await api.post("/admin/email-templates/custom", {
        name, subject, intro_html: introHtml, audience,
      });
      onCreated();
    } catch (e) {
      setErr(e?.response?.data?.detail || "Create failed");
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4"
         onMouseDown={(e)=>{ if (e.target===e.currentTarget) onClose(); }}
         data-testid="template-create-modal">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl w-full max-w-3xl p-6 shadow-2xl max-h-[calc(var(--app-height)_-_2rem)] overflow-y-auto">
        <h3 className="text-xl font-black text-shText uppercase tracking-tight mb-1">
          <i className="fas fa-envelope-open-text text-shPrimary mr-2"/>Create Custom Template
        </h3>
        <p className="text-[13px] text-shTextMuted mb-4">
          Build a custom email template that can be assigned to fire when a program or pack is sold.
        </p>
        <label className="text-[11px] uppercase tracking-widest font-black text-shTextMuted">Template name</label>
        <input value={name} onChange={(e)=>setName(e.target.value)}
               data-testid="template-create-name" placeholder="Welcome to Puppy Basics"
               className="w-full mt-1 mb-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
        <label className="text-[11px] uppercase tracking-widest font-black text-shTextMuted">Audience</label>
        <select value={audience} onChange={(e)=>setAudience(e.target.value)} data-testid="template-create-audience"
                className="w-full mt-1 mb-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
          <option value="client">To Client</option>
          <option value="admin">To Admin</option>
          <option value="staff">To Staff</option>
        </select>
        <label className="text-[11px] uppercase tracking-widest font-black text-shTextMuted">Subject line</label>
        <input value={subject} onChange={(e)=>{setSubject(e.target.value); setPreview(null);}}
               data-testid="template-create-subject" placeholder="Welcome to {{program_name}}, {{first_name}}!"
               className="w-full mt-1 mb-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
        <label className="text-[11px] uppercase tracking-widest font-black text-shTextMuted">
          Body (HTML allowed · use <code className="text-shSecondary">{`{{first_name}}`}</code>, <code className="text-shSecondary">{`{{program_name}}`}</code>, <code className="text-shSecondary">{`{{pack_name}}`}</code>, <code className="text-shSecondary">{`{{dog_name}}`}</code>)
        </label>
        <textarea value={introHtml} onChange={(e)=>{setIntroHtml(e.target.value); setPreview(null);}} rows={8}
                  data-testid="template-create-body"
                  placeholder="<p>Hi {{first_name}} — welcome to {{program_name}}! Here is what to expect in the coming weeks...</p>"
                  className="w-full mt-1 mb-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm font-mono"/>

        {/* Sprint 110di-63 — Preview + Send Test */}
        <div className="border-t border-shBorder/70 mt-2 pt-4 mb-3">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shPrimary">
              <i className="fas fa-eye mr-1.5"/>Preview &amp; Test
            </p>
            <button onClick={loadPreview} disabled={!canPreview || previewBusy}
                    data-testid="template-create-preview-btn"
                    className="bg-shSecondary/15 text-shSecondary border border-shSecondary/40 px-3 py-1.5 rounded font-black text-[11px] uppercase tracking-widest disabled:opacity-50 hover:bg-shSecondary/25">
              {previewBusy ? <><i className="fas fa-spinner fa-spin mr-1"/>Rendering…</> : <><i className="fas fa-magnifying-glass mr-1"/>Render preview</>}
            </button>
          </div>
          {preview && (
            <div className="border border-shBorder rounded-lg overflow-hidden mb-3" data-testid="template-create-preview">
              <div className="bg-[var(--sh-card-base)] px-3 py-2 border-b border-shBorder">
                <p className="text-[10px] font-black uppercase tracking-widest text-shTextMuted">Rendered subject</p>
                <p className="text-sm text-shText font-bold truncate" data-testid="template-create-preview-subject">{preview.subject}</p>
              </div>
              <div className="bg-gray-100 max-h-[280px] overflow-y-auto p-2">
                <iframe title="email-preview" srcDoc={preview.html} sandbox=""
                        className="w-full bg-white" style={{height: 260, border: 0}}/>
              </div>
              <p className="text-[10px] text-shTextMuted px-3 py-2 normal-case">
                Variables substituted with sample values · <code className="text-shSecondary">first_name=Alex</code>, <code className="text-shSecondary">program_name=Puppy Basics</code>, <code className="text-shSecondary">pack_name=10-Day Daycare Pack</code>, <code className="text-shSecondary">dog_name=Buddy</code>.
              </p>
            </div>
          )}
          <div className="flex flex-col sm:flex-row gap-2">
            <input type="email" value={testTo} onChange={(e)=>setTestTo(e.target.value)}
                   placeholder="Send test to (your inbox)…"
                   data-testid="template-create-test-to"
                   className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
            <button onClick={sendTest} disabled={!canPreview || testBusy}
                    data-testid="template-create-test-send"
                    className="bg-shPrimary text-bgHeader px-4 py-2 rounded font-black text-[12px] uppercase tracking-widest disabled:opacity-50 hover:bg-shPrimary/80">
              {testBusy ? <><i className="fas fa-spinner fa-spin mr-1"/>Sending…</> : <><i className="fas fa-paper-plane mr-1"/>Send test</>}
            </button>
          </div>
          {testMsg && (
            <p data-testid="template-create-test-msg"
               className={`text-[12px] mt-2 font-bold ${testMsg.startsWith("Sent to") ? "text-shPrimary" : "text-red-400"}`}>
              <i className={`fas ${testMsg.startsWith("Sent to") ? "fa-circle-check" : "fa-circle-xmark"} mr-1`}/>{testMsg}
            </p>
          )}
        </div>

        {err && <p className="text-red-400 text-[13px] mb-3">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="text-shTextMuted px-4 py-2 font-black uppercase text-[13px] tracking-widest">Cancel</button>
          <button onClick={submit} disabled={busy || !name.trim() || !subject.trim() || !introHtml.trim()}
                  data-testid="template-create-submit"
                  className="bg-shPrimary text-bgHeader px-6 py-2 rounded font-black uppercase text-[13px] tracking-widest disabled:opacity-50">
            {busy ? "Creating…" : "Create template"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ----------------------------- Template editor modal -----------------------------

function TemplateEditorModal({ slug, onClose }) {
  const confirm = useConfirm();
  const [tpl, setTpl] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [testTo, setTestTo] = useState("");

  useEffect(() => {
    api.get(`/admin/email-templates/${slug}`)
      .then(r => {
        setTpl(r.data);
        setDraft({
          subject: r.data.override?.subject ?? "",
          title: r.data.override?.title ?? "",
          intro_html: r.data.override?.intro_html ?? "",
          cta_text: r.data.override?.cta_text ?? "",
          signoff_html: r.data.override?.signoff_html ?? "",
        });
      })
      .catch(e => setMsg(formatErr(e.response?.data?.detail) || "Load failed"));
  }, [slug]);

  if (!tpl || !draft) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
        <div className="text-shText text-sm">Loading…</div>
      </div>
    );
  }

  const save = async () => {
    setBusy(true);
    setMsg("");
    try {
      // Treat empty strings as "no override" — clients want to fall back to
      // the default, not literally send an empty subject.
      const payload = {};
      for (const k of ["subject", "title", "intro_html", "cta_text", "signoff_html"]) {
        if ((draft[k] ?? "").trim() !== "") payload[k] = draft[k];
        else payload[k] = "";  // explicit empty signals "use default"
      }
      await api.put(`/admin/email-templates/${slug}`, payload);
      setMsg("Saved");
      setTimeout(() => setMsg(""), 1500);
    } catch (e) {
      setMsg(formatErr(e.response?.data?.detail) || "Save failed");
    }
    setBusy(false);
  };

  const reset = async () => {
    if (!(await confirm({ title: "Reset this template?", body: "Your custom text will be removed and the Sit Happens default will be restored.", confirmText: "Reset to default", tone: "warning" }))) return;
    setBusy(true);
    try {
      await api.post(`/admin/email-templates/${slug}/reset`);
      setDraft({ subject: "", title: "", intro_html: "", cta_text: "", signoff_html: "" });
      setMsg("Reset to default");
      setTimeout(() => setMsg(""), 1500);
    } catch (e) {
      setMsg(formatErr(e.response?.data?.detail) || "Reset failed");
    }
    setBusy(false);
  };

  const sendTest = async () => {
    setBusy(true);
    setMsg("");
    try {
      // Save first so the test uses the current draft
      await api.put(`/admin/email-templates/${slug}`, draft);
      const r = await api.post(`/admin/email-templates/${slug}/test`,
                               testTo.trim() ? { to_email: testTo.trim() } : {});
      if (r.data?.ok) {
        setMsg(`Test sent to ${r.data.sent_to}`);
        setTimeout(() => setMsg(""), 4000);
      } else {
        // Sprint 110eg-4 — surface why the send failed so the operator
        // can debug (typically a Resend domain-verification gap).
        const reason = r.data?.reason || "Send failed — check backend log";
        setMsg(`Send to ${r.data?.sent_to || "?"} failed · ${reason}`);
      }
    } catch (e) {
      setMsg(formatErr(e.response?.data?.detail) || "Send test failed");
    }
    setBusy(false);
  };

  const effectiveSubject = draft.subject || tpl.defaults.subject;
  const effectiveIntro = draft.intro_html || tpl.defaults.intro_html;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div
        className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl shadow-2xl max-w-3xl w-full max-h-[calc(var(--app-height)_-_2rem)] overflow-y-auto"
        onClick={e => e.stopPropagation()}
        data-testid={`template-editor-${slug}`}
      >
        <div className="sticky top-0 bg-[var(--sh-card-base)] border-b border-shBorder px-6 py-4 flex items-baseline justify-between z-10">
          <div>
            <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shSecondary mb-0.5">
              <i className="fas fa-envelope mr-1.5"/>Editing template
            </p>
            <h2 className="text-xl font-black text-shText">{tpl.name}</h2>
            <p className="text-xs text-shTextMuted mt-1">{tpl.description}</p>
          </div>
          <button onClick={onClose} data-testid="close-template-editor"
                  className="text-shTextMuted hover:text-shText text-2xl leading-none">
            ×
          </button>
        </div>

        <div className="px-6 py-5 space-y-5">
          {msg && (
            <div className={`text-[12px] font-black uppercase tracking-widest p-2 rounded ${msg.startsWith("Saved") || msg.startsWith("Test sent") || msg.startsWith("Reset") ? "bg-shPrimary/15 text-shPrimary" : "bg-red-500/15 text-red-400"}`}>
              {msg}
            </div>
          )}

          <Field
            label={`Subject  ·  default: "${tpl.defaults.subject}"`}
            value={draft.subject}
            onChange={v => setDraft({ ...draft, subject: v })}
            testId="tpl-subject"
            placeholder="Leave blank to use default"
          />

          <Field
            label={`Header title  ·  default: "${tpl.defaults.title}"`}
            value={draft.title}
            onChange={v => setDraft({ ...draft, title: v })}
            testId="tpl-title"
            placeholder="Leave blank to use default"
          />

          <div>
            <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-2">
              Email body
            </label>
            <p className="text-[11px] text-shTextMuted mb-2">
              The main message. Use the toolbar to bold/italicize, add lists, or insert links. Click a variable chip to drop in the client&apos;s name, dog name, etc.
            </p>
            <RichTextEditor
              value={draft.intro_html}
              onChange={v => setDraft({ ...draft, intro_html: v })}
              testId="tpl-intro"
              rows={6}
              placeholder={tpl.defaults.intro_html || "Type your message…"}
              variables={tpl.variables || []}
            />
          </div>

          <Field
            label={`Button text  ·  default: "${tpl.defaults.cta_text || '(no button)'}"`}
            value={draft.cta_text}
            onChange={v => setDraft({ ...draft, cta_text: v })}
            testId="tpl-cta"
            placeholder="Leave blank to use default"
          />

          <div>
            <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-2">
              Sign-off (optional)
            </label>
            <p className="text-[11px] text-shTextMuted mb-2">Extra text below the data rows — like &ldquo;Need help? Reply to this email anytime.&rdquo; Leave blank to skip.</p>
            <RichTextEditor
              value={draft.signoff_html}
              onChange={v => setDraft({ ...draft, signoff_html: v })}
              testId="tpl-signoff"
              rows={3}
              placeholder="Need help? Reply to this email anytime."
            />
          </div>

          <EmailPreview tpl={tpl} subject={effectiveSubject} intro={effectiveIntro} cta={draft.cta_text || tpl.defaults.cta_text}/>

          <div className="border-t border-shBorder pt-4">
            <p className="text-[11px] font-black uppercase tracking-[0.3em] text-shPrimary mb-2">
              <i className="fas fa-paper-plane mr-1.5"/>Send a test
            </p>
            <div className="flex gap-2">
              <input
                type="email"
                value={testTo}
                onChange={e => setTestTo(e.target.value)}
                placeholder="Recipient (blank = your admin email)"
                data-testid="tpl-test-to"
                className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded px-3 py-2 text-sm text-shText"
              />
              <button
                onClick={sendTest}
                disabled={busy}
                data-testid="tpl-send-test"
                className="bg-shPrimary hover:bg-shPrimary/80 text-bgDark px-4 py-2 rounded font-black text-[12px] uppercase tracking-widest disabled:opacity-50"
              >
                Send Test
              </button>
            </div>
          </div>
        </div>

        <div className="sticky bottom-0 bg-[var(--sh-card-base)] border-t border-shBorder px-6 py-3 flex justify-between gap-2 z-10">
          <button
            onClick={reset}
            disabled={busy || !tpl.is_customized}
            data-testid="tpl-reset"
            className="bg-shSurfaceRaised hover:bg-red-500/20 text-red-400 disabled:text-gray-600 disabled:hover:bg-shSurfaceRaised px-4 py-2 rounded font-black text-[12px] uppercase tracking-widest"
          >
            Reset to Default
          </button>
          <div className="flex gap-2">
            <button
              onClick={onClose}
              data-testid="tpl-cancel"
              className="bg-shSurfaceRaised hover:bg-[var(--sh-card-base)] text-shTextMuted px-4 py-2 rounded font-black text-[12px] uppercase tracking-widest"
            >
              Close
            </button>
            <button
              onClick={save}
              disabled={busy}
              data-testid="tpl-save"
              className="bg-shSecondary hover:bg-shSecondary/80 text-shText px-5 py-2 rounded font-black text-[12px] uppercase tracking-widest disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save Changes"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function EmailPreview({ subject, intro, cta }) {
  return (
    <div className="border border-shBorder rounded-lg overflow-hidden">
      <div className="bg-shSurfaceRaised px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-shTextMuted">
        <i className="fas fa-eye mr-1.5"/>Preview
      </div>
      <div className="bg-gray-100 p-4">
        <div className="max-w-[480px] mx-auto bg-white rounded-lg overflow-hidden shadow">
          <div className="bg-bgDark px-5 py-3" style={{ background: "#0f172a" }}>
            <p className="text-[10px]" style={{ color: "#8cc63f", letterSpacing: "0.25em", textTransform: "uppercase", fontWeight: 900, margin: 0 }}>Sit Happens</p>
            <h1 style={{ color: "#fff", margin: "4px 0 0 0", fontWeight: 900, fontSize: 17 }}>{subject || "(no subject)"}</h1>
          </div>
          <div style={{ padding: "16px 20px", color: "#334155", fontSize: 13, lineHeight: 1.5 }}>
            <div dangerouslySetInnerHTML={{ __html: sanitizeHtml(intro || "<em>(empty intro)</em>") }}/>
            {cta && (
              <a href="#preview" style={{ display: "inline-block", marginTop: 12, background: "#00a9e0", color: "#fff", textDecoration: "none", padding: "8px 16px", borderRadius: 4, fontWeight: 800, textTransform: "uppercase", letterSpacing: "0.08em", fontSize: 10 }}>{cta}</a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ----------------------------- Shared inputs -----------------------------

function Field({ label, value, onChange, testId, placeholder, type = "text" }) {
  return (
    <div>
      <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-1">{label}</label>
      <input
        type={type}
        value={value || ""}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder || ""}
        data-testid={testId}
        className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded px-3 py-2 text-sm text-shText"
      />
    </div>
  );
}

function ColorField({ label, value, onChange, testId }) {
  return (
    <div>
      <label className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-1">{label}</label>
      <div className="flex gap-2">
        <input
          type="color"
          value={value || "#000000"}
          onChange={e => onChange(e.target.value)}
          data-testid={`${testId}-picker`}
          className="h-10 w-14 bg-[var(--sh-card-base)] border border-shBorder rounded cursor-pointer"
        />
        <input
          type="text"
          value={value || ""}
          onChange={e => onChange(e.target.value)}
          data-testid={testId}
          className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded px-3 py-2 text-sm text-shText font-mono uppercase"
        />
      </div>
    </div>
  );
}
