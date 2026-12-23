import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { useConfirm } from "../../lib/useConfirm";
import { SECTION_LIMIT, SECTION_TYPES, SEO_LIMITS, blankSection, move, pageTexts, unknownTokens } from "../../lib/websiteAdmin";
import PremiumButton from "../premium/PremiumButton";
import StatusBadge from "../premium/StatusBadge";
import WebsitePreview from "./WebsitePreview";
import { ButtonsEditor, Field, IconBtn, INPUT, ItemsEditor, LABEL, PhotoPicker } from "./WebsiteFields";

/* One page of the public website: edit the draft, see it rendered with
 * today's real prices and hours, save, publish, or go back to an earlier
 * version. The draft is private until Publish. */

function SectionEditor({ s, index, count, onChange, onMove, onRemove }) {
  const meta = SECTION_TYPES[s.type] || { label: s.type, fields: [] };
  const has = (f) => meta.fields.includes(f);
  const set = (patch) => onChange({ ...s, ...patch });
  const id = `ws-${s.id}`;
  const [open, setOpen] = useState(index === 0);
  return (
    <div className={`border rounded-lg ${s.hidden ? "border-dashed border-shBorder opacity-70" : "border-shBorder"}`} data-testid={`website-section-${s.id}`}>
      <div className="flex items-center gap-2 p-2">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
                className="flex-1 min-w-0 text-left flex items-center gap-2 min-h-[44px]" data-testid={`website-section-toggle-${s.id}`}>
          <i className={`fas ${meta.icon} text-shSecondary w-5`} />
          <span className="min-w-0">
            <span className="block text-[13px] font-black text-shText truncate">{s.heading || meta.label}</span>
            <span className="block text-[11px] text-shTextMuted">{meta.label}{s.hidden ? " · hidden" : ""}</span>
          </span>
        </button>
        <IconBtn icon="fa-arrow-up" label="Move section up" disabled={index === 0} onClick={() => onMove(-1)} testid={`website-section-up-${s.id}`} />
        <IconBtn icon="fa-arrow-down" label="Move section down" disabled={index === count - 1} onClick={() => onMove(1)} />
        <IconBtn icon={s.hidden ? "fa-eye-slash" : "fa-eye"} label={s.hidden ? "Show section" : "Hide section"} onClick={() => set({ hidden: !s.hidden })} testid={`website-section-hide-${s.id}`} />
        <IconBtn icon="fa-trash" label="Remove section" onClick={onRemove} testid={`website-section-remove-${s.id}`} />
      </div>
      {open && (
        <div className="p-3 pt-0 space-y-3">
          {meta.live && <p className="text-[12px] text-shTextMuted bg-shSurfaceRaised rounded p-2"><i className="fas fa-link mr-1 text-shSecondary" />{meta.live}</p>}
          {has("service") && (
            <div>
              <label htmlFor={`${id}-service`} className={LABEL}>Which prices</label>
              <select id={`${id}-service`} className={INPUT} value={s.service || "daycare"} onChange={(e) => set({ service: e.target.value })}>
                <option value="daycare">Daycare</option><option value="boarding">Boarding</option>
              </select>
            </div>
          )}
          {has("eyebrow") && <Field id={`${id}-eyebrow`} label="Small label above the heading" value={s.eyebrow} max={80} onChange={(v) => set({ eyebrow: v })} />}
          {has("heading") && <Field id={`${id}-heading`} label="Heading" value={s.heading} max={160} onChange={(v) => set({ heading: v })} testid={`website-section-heading-${s.id}`} />}
          {has("body") && <Field id={`${id}-body`} label="Text" value={s.body} max={4000} multiline rows={4} onChange={(v) => set({ body: v })} hint="Leave a blank line between paragraphs." />}
          {has("items") && <ItemsEditor idPrefix={id} items={s.items} labels={meta.itemLabels || ["Card", "Text"]} onChange={(items) => set({ items })} testid={`website-items-${s.id}`} />}
          {has("image_id") && <PhotoPicker value={s.image_id} onChange={(image_id) => set({ image_id })} testid={`website-photo-${s.id}`} />}
          {has("image_ids") && <PhotoPicker multiple values={s.image_ids} onChange={(image_ids) => set({ image_ids })} testid={`website-photos-${s.id}`} />}
          {has("buttons") && <ButtonsEditor idPrefix={id} buttons={s.buttons} onChange={(buttons) => set({ buttons })} testid={`website-buttons-${s.id}`} />}
        </div>
      )}
    </div>
  );
}

function Versions({ pageKey, onRestored, refreshKey }) {
  const [rows, setRows] = useState(null);
  const confirm = useConfirm();
  useEffect(() => {
    api.get(`/admin/website/pages/${pageKey}/versions`).then((r) => setRows(r.data?.versions || [])).catch(() => setRows([]));
  }, [pageKey, refreshKey]);
  const restore = async (v) => {
    if (!(await confirm({ title: `Load version ${v.version} into the draft?`, tone: "warning", confirmText: "Load into draft",
                          body: "Your current draft is replaced. Nothing changes on the website until you publish." }))) return;
    try {
      const r = await api.post(`/admin/website/pages/${pageKey}/versions/${v.version}/restore`);
      toast.success(`Version ${v.version} loaded into the draft`);
      onRestored(r.data.revision);
    } catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Couldn't load that version."); }
  };
  if (!rows) return <p className="text-[12px] text-shTextMuted">Loading…</p>;
  if (!rows.length) return <p className="text-[12px] text-shTextMuted">Nothing published yet. The website shows the starter copy.</p>;
  return (
    <ul className="divide-y divide-shBorder" data-testid="website-versions">
      {rows.map((v) => (
        <li key={v.version} className="flex items-center justify-between gap-2 py-2 text-[13px]">
          <span className="min-w-0">
            <b className="text-shText">Version {v.version}</b>
            <span className="text-shTextMuted"> · {new Date(v.published_at).toLocaleString()}{v.published_by_name ? ` · ${v.published_by_name}` : ""}</span>
            {v.note && <span className="block text-[12px] text-shTextMuted truncate">{v.note}</span>}
          </span>
          <PremiumButton variant="secondary" type="button" onClick={() => restore(v)} data-testid={`website-restore-${v.version}`}>Load</PremiumButton>
        </li>
      ))}
    </ul>
  );
}

export default function WebsitePageEditor({ pageKey, tokens = {}, onBack, onChanged }) {
  const [doc, setDoc] = useState(null);
  const [content, setContent] = useState(null);
  const [revision, setRevision] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [preview, setPreview] = useState(null);
  const [previewErr, setPreviewErr] = useState("");
  const [addType, setAddType] = useState("text");
  const [versionsKey, setVersionsKey] = useState(0);
  const confirm = useConfirm();
  const timer = useRef(null);

  const load = useCallback(async () => {
    setErr("");
    try {
      const r = await api.get(`/admin/website/pages/${pageKey}`);
      setDoc(r.data); setContent(r.data.draft); setRevision(r.data.revision || 0);
      setPreview(r.data.preview); setPreviewErr(""); setDirty(false);
    } catch (e) { setErr(formatErr(e.response?.data?.detail) || "Couldn't load this page."); }
  }, [pageKey]);
  useEffect(() => { load(); }, [load]);

  // Re-render the preview a moment after typing stops, through the server's
  // own renderer so it matches what publishing produces.
  useEffect(() => {
    if (!dirty || !content) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      try {
        const r = await api.post(`/admin/website/pages/${pageKey}/preview`, { content });
        setPreview(r.data); setPreviewErr("");
      } catch (e) { setPreviewErr(formatErr(e.response?.data?.detail) || "This content can't be shown yet."); }
    }, 700);
    return () => clearTimeout(timer.current);
  }, [content, dirty, pageKey]);

  const edit = (next) => { setContent(next); setDirty(true); };
  const setHero = (patch) => edit({ ...content, hero: { ...content.hero, ...patch } });
  const setSeo = (patch) => edit({ ...content, seo: { ...content.seo, ...patch } });
  const setSections = (sections) => edit({ ...content, sections });

  const badTokens = content ? unknownTokens(pageTexts(content).join(" "), tokens) : [];

  const saveDraft = async () => {
    setBusy("save"); setErr("");
    try {
      const r = await api.put(`/admin/website/pages/${pageKey}/draft`, { content, base_revision: revision });
      setRevision(r.data.revision); setDirty(false);
      setDoc((d) => ({ ...d, has_unpublished_changes: r.data.has_unpublished_changes }));
      toast.success("Draft saved. The website hasn't changed yet.");
      onChanged?.();
      return r.data.revision;
    } catch (e) {
      const m = formatErr(e.response?.data?.detail) || "Couldn't save.";
      setErr(m); toast.error(m);
      return null;
    } finally { setBusy(""); }
  };

  const publish = async () => {
    if (!(await confirm({ title: "Publish this page?", tone: "info", confirmText: "Publish",
                          body: "Visitors will see these changes within about a minute." }))) return;
    let rev = revision;
    if (dirty) { rev = await saveDraft(); if (rev == null) return; }
    setBusy("publish"); setErr("");
    try {
      const r = await api.post(`/admin/website/pages/${pageKey}/publish`, { base_revision: rev });
      toast.success(`Published (version ${r.data.published_version})`);
      setVersionsKey((n) => n + 1);
      await load();
      onChanged?.();
    } catch (e) {
      const m = formatErr(e.response?.data?.detail) || "Couldn't publish.";
      setErr(m); toast.error(m);
    } finally { setBusy(""); }
  };

  const discard = async () => {
    if (!(await confirm({ title: "Discard the draft?", tone: "danger", confirmText: "Discard",
                          body: "The editor goes back to what is live on the website now." }))) return;
    try {
      await api.post(`/admin/website/pages/${pageKey}/discard-draft`);
      await load(); onChanged?.();
    } catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Couldn't discard."); }
  };

  if (err && !doc) return <p className="text-red-300 text-[13px]" role="alert">{err}</p>;
  if (!content) return <p className="text-shTextMuted text-[13px]">Loading…</p>;
  const hero = content.hero;
  const seo = content.seo || {};

  return (
    <div className="space-y-4" data-testid={`website-page-editor-${pageKey}`}>
      <div className="flex flex-wrap items-center gap-2 justify-between">
        <button type="button" onClick={onBack} className="text-[12px] font-black uppercase tracking-widest text-shSecondary min-h-[44px]" data-testid="website-back">
          <i className="fas fa-arrow-left mr-1" />All pages
        </button>
        <div className="flex flex-wrap items-center gap-2">
          {dirty ? <StatusBadge tone="warning">Unsaved</StatusBadge>
            : doc?.has_unpublished_changes ? <StatusBadge tone="warning">Draft not published</StatusBadge>
              : <StatusBadge tone="success">Matches the website</StatusBadge>}
          {doc?.has_unpublished_changes && !dirty && (
            <PremiumButton variant="ghost" type="button" onClick={discard} data-testid="website-discard">Discard draft</PremiumButton>
          )}
          <PremiumButton variant="secondary" type="button" onClick={saveDraft} disabled={!dirty || !!busy} data-testid="website-save-draft">
            {busy === "save" ? "Saving…" : "Save draft"}
          </PremiumButton>
          <PremiumButton type="button" onClick={publish} disabled={!!busy || badTokens.length > 0 || (!dirty && !doc?.has_unpublished_changes && !doc?.seeded)}
                         data-testid="website-publish">
            <i className="fas fa-rocket" />{busy === "publish" ? "Publishing…" : "Publish"}
          </PremiumButton>
        </div>
      </div>

      {err && <p className="text-[13px] text-red-300 bg-red-500/10 rounded p-3 font-bold" role="alert" data-testid="website-error">{err}</p>}
      {badTokens.length > 0 && (
        <p className="text-[13px] text-amber-200 bg-amber-500/10 rounded p-3" role="alert" data-testid="website-bad-tokens">
          Unknown placeholder: {badTokens.map((t) => `{{${t}}}`).join(", ")}. Check the spelling against the list below.
        </p>
      )}
      {preview?.missing_facts?.length > 0 && (
        <p className="text-[13px] text-amber-200 bg-amber-500/10 rounded p-3" data-testid="website-missing-facts">
          Some facts are blank on this page ({preview.missing_facts.join(", ")}). Set them in Services or Settings, or reword the text.
        </p>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 items-start">
        <div className="space-y-4 min-w-0">
          <section className="border border-shBorder rounded-lg p-3 space-y-3" aria-labelledby="ws-hero-title">
            <h3 id="ws-hero-title" className="text-[13px] font-black uppercase tracking-widest text-shText">Top of the page</h3>
            <Field id="ws-hero-eyebrow" label="Small label" value={hero.eyebrow} max={80} onChange={(v) => setHero({ eyebrow: v })} />
            <Field id="ws-hero-heading" label="Main heading" value={hero.heading} max={160} onChange={(v) => setHero({ heading: v })} testid="website-hero-heading" />
            <Field id="ws-hero-lede" label="Introduction" value={hero.lede} max={600} multiline onChange={(v) => setHero({ lede: v })} testid="website-hero-lede" />
            <PhotoPicker value={hero.image_id} onChange={(image_id) => setHero({ image_id })} testid="website-hero-photo" />
            <ButtonsEditor idPrefix="ws-hero" buttons={hero.buttons} onChange={(buttons) => setHero({ buttons })} testid="website-hero-buttons" />
            <Field id="ws-hero-note" label="Small note under the buttons" value={hero.note} max={200} onChange={(v) => setHero({ note: v })} />
          </section>

          <section className="space-y-2" aria-labelledby="ws-sections-title">
            <h3 id="ws-sections-title" className="text-[13px] font-black uppercase tracking-widest text-shText">Sections</h3>
            {content.sections.map((s, i) => (
              <SectionEditor key={s.id} s={s} index={i} count={content.sections.length}
                             onChange={(next) => setSections(content.sections.map((x, n) => (n === i ? next : x)))}
                             onMove={(d) => setSections(move(content.sections, i, d))}
                             onRemove={async () => {
                               if (await confirm({ title: "Remove this section?", confirmText: "Remove", tone: "danger",
                                                   body: "You can get it back by loading an earlier version, or by discarding the draft." })) {
                                 setSections(content.sections.filter((_, n) => n !== i));
                               }
                             }} />
            ))}
            {content.sections.length < SECTION_LIMIT && (
              <div className="flex flex-wrap gap-2 items-end">
                <div className="flex-1 min-w-[200px]">
                  <label htmlFor="ws-add-type" className={LABEL}>Add a section</label>
                  <select id="ws-add-type" className={INPUT} value={addType} onChange={(e) => setAddType(e.target.value)} data-testid="website-add-type">
                    {Object.entries(SECTION_TYPES).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
                  </select>
                </div>
                <PremiumButton variant="secondary" type="button" data-testid="website-add-section"
                               onClick={() => setSections([...content.sections, blankSection(addType, content.sections)])}>
                  <i className="fas fa-plus" />Add
                </PremiumButton>
              </div>
            )}
          </section>

          <section className="border border-shBorder rounded-lg p-3 space-y-3" aria-labelledby="ws-seo-title">
            <h3 id="ws-seo-title" className="text-[13px] font-black uppercase tracking-widest text-shText">Search results &amp; sharing</h3>
            <Field id="ws-seo-title-in" label="Page title" value={seo.title} max={90} recommended={SEO_LIMITS.title} onChange={(v) => setSeo({ title: v })}
                   hint="Shown in the browser tab and as the Google headline." testid="website-seo-title" />
            <Field id="ws-seo-desc" label="Description" value={seo.description} max={240} recommended={SEO_LIMITS.description} multiline rows={2}
                   onChange={(v) => setSeo({ description: v })} hint="The sentence under the headline in Google." testid="website-seo-description" />
            <PhotoPicker value={seo.og_image_id} onChange={(og_image_id) => setSeo({ og_image_id })} testid="website-seo-photo" />
            <label className="flex items-center gap-2 text-[13px] text-shText min-h-[44px]">
              <input type="checkbox" checked={!!seo.noindex} onChange={(e) => setSeo({ noindex: e.target.checked })} data-testid="website-seo-noindex" />
              Keep this page out of search engines
            </label>
          </section>

          <details className="border border-shBorder rounded-lg p-3">
            <summary className="text-[13px] font-black uppercase tracking-widest text-shText cursor-pointer min-h-[32px]">Placeholders you can use</summary>
            <p className="text-[12px] text-shTextMuted my-2">Type these in any text and the website fills in today's value, so a price is never typed twice.</p>
            <table className="w-full text-[12px]" data-testid="website-tokens"><tbody>
              {Object.entries(tokens).map(([k, v]) => (
                <tr key={k} className="border-t border-shBorder">
                  <td className="py-1 pr-2 font-mono text-shSecondary">{`{{${k}}}`}</td>
                  <td className="py-1 text-shText">{v || <span className="text-amber-300">(blank)</span>}</td>
                </tr>
              ))}
            </tbody></table>
          </details>

          <details className="border border-shBorder rounded-lg p-3">
            <summary className="text-[13px] font-black uppercase tracking-widest text-shText cursor-pointer min-h-[32px]">Published versions</summary>
            <div className="mt-2"><Versions pageKey={pageKey} refreshKey={versionsKey}
                                            onRestored={() => { load(); onChanged?.(); }} /></div>
          </details>
        </div>

        <div className="xl:sticky xl:top-4 min-w-0">
          <p className={LABEL}>Preview{dirty ? " (unsaved)" : ""}</p>
          <WebsitePreview page={preview} error={previewErr} />
        </div>
      </div>
    </div>
  );
}
