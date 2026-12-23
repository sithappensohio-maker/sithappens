import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, API_BASE, formatErr } from "../../lib/api";
import { compressImage } from "../../lib/imageCompress";
import { useConfirm } from "../../lib/useConfirm";
import { photoSrc } from "../../lib/websiteAdmin";
import PremiumButton from "../premium/PremiumButton";
import StatusBadge from "../premium/StatusBadge";
import { INPUT, LABEL } from "./WebsiteFields";

/* The website's photo library. Every photo needs a description for people
 * using screen readers (or is marked decorative). The server stores resized
 * WEBP copies; camera location data is dropped when it re-encodes. */

function PhotoCard({ p, onSaved, onDeleted }) {
  const [alt, setAlt] = useState(p.alt || "");
  const [decorative, setDecorative] = useState(!!p.decorative);
  const [saving, setSaving] = useState(false);
  const confirm = useConfirm();
  const changed = alt !== (p.alt || "") || decorative !== !!p.decorative;
  const save = async () => {
    setSaving(true);
    try { onSaved((await api.patch(`/admin/website/photos/${p.id}`, { alt, decorative })).data); toast.success("Photo updated"); }
    catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Couldn't save."); }
    setSaving(false);
  };
  const remove = async () => {
    if (!(await confirm({ title: "Delete this photo?", tone: "danger", confirmText: "Delete", body: "It is removed from the website photo library." }))) return;
    try { await api.delete(`/admin/website/photos/${p.id}`); onDeleted(p.id); }
    catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Couldn't delete."); }
  };
  return (
    <li className="border border-shBorder rounded-lg overflow-hidden" data-testid={`website-photo-${p.id}`}>
      <img src={photoSrc(API_BASE, p.id, "card")} alt={p.alt || ""} className="w-full aspect-[4/3] object-cover" loading="lazy" />
      <div className="p-2 space-y-2">
        <p className="text-[11px] text-shTextMuted truncate" title={p.filename}>{p.filename}</p>
        <div className="flex flex-wrap gap-1">
          {(p.used_on || []).length ? p.used_on.map((u) => <StatusBadge key={u} tone="success">{u}</StatusBadge>) : <StatusBadge tone="info">Not used</StatusBadge>}
        </div>
        <label className={LABEL} htmlFor={`alt-${p.id}`}>Description</label>
        <textarea id={`alt-${p.id}`} rows={2} maxLength={250} value={alt} disabled={decorative} onChange={(e) => setAlt(e.target.value)}
                  className={INPUT} data-testid={`website-photo-alt-${p.id}`} />
        <label className="flex items-center gap-2 text-[12px] text-shText min-h-[32px]">
          <input type="checkbox" checked={decorative} onChange={(e) => setDecorative(e.target.checked)} />Decorative only
        </label>
        <div className="flex justify-between gap-2">
          <PremiumButton variant="ghost" type="button" onClick={remove} data-testid={`website-photo-delete-${p.id}`}><i className="fas fa-trash" />Delete</PremiumButton>
          <PremiumButton variant="secondary" type="button" onClick={save} disabled={!changed || saving} data-testid={`website-photo-save-${p.id}`}>Save</PremiumButton>
        </div>
      </div>
    </li>
  );
}

export default function WebsitePhotos() {
  const [photos, setPhotos] = useState(null);
  const [err, setErr] = useState("");
  const [file, setFile] = useState(null);
  const [alt, setAlt] = useState("");
  const [decorative, setDecorative] = useState(false);
  const [uploading, setUploading] = useState(false);
  const input = useRef(null);

  const load = useCallback(() => {
    api.get("/admin/website/photos").then((r) => setPhotos(r.data?.photos || []))
      .catch((e) => setErr(formatErr(e.response?.data?.detail) || "Couldn't load photos."));
  }, []);
  useEffect(() => { load(); }, [load]);

  const upload = async (e) => {
    e.preventDefault();
    if (!file) return;
    setUploading(true); setErr("");
    try {
      const data = await compressImage(file, { maxWidth: 2400, maxHeight: 2400, quality: 0.86 });
      const r = await api.post("/admin/website/photos", { data, filename: file.name.slice(0, 140), alt, decorative });
      setPhotos((list) => [r.data, ...(list || [])]);
      setFile(null); setAlt(""); setDecorative(false);
      if (input.current) input.current.value = "";
      toast.success("Photo added");
    } catch (e2) {
      const m = formatErr(e2.response?.data?.detail) || "Couldn't upload.";
      setErr(m); toast.error(m);
    }
    setUploading(false);
  };

  return (
    <div className="space-y-4" data-testid="website-photos">
      <form onSubmit={upload} className="border border-shBorder rounded-lg p-3 grid grid-cols-1 md:grid-cols-[1fr_1.4fr_auto] gap-3 items-end">
        <div>
          <label htmlFor="ws-photo-file" className={LABEL}>Photo (JPEG, PNG or WEBP)</label>
          <input id="ws-photo-file" ref={input} type="file" accept="image/jpeg,image/png,image/webp"
                 onChange={(e) => setFile(e.target.files?.[0] || null)} className="text-[13px] text-shText" data-testid="website-photo-file" />
        </div>
        <div>
          <label htmlFor="ws-photo-alt" className={LABEL}>Describe the photo</label>
          <input id="ws-photo-alt" value={alt} maxLength={250} disabled={decorative} onChange={(e) => setAlt(e.target.value)} className={INPUT}
                 placeholder="A golden retriever playing tug in the daycare yard" data-testid="website-photo-new-alt" />
          <label className="flex items-center gap-2 text-[12px] text-shText mt-1">
            <input type="checkbox" checked={decorative} onChange={(e) => setDecorative(e.target.checked)} />Decorative only (no description needed)
          </label>
        </div>
        <PremiumButton type="submit" disabled={!file || uploading || (!decorative && alt.trim().length < 5)} data-testid="website-photo-upload">
          <i className="fas fa-upload" />{uploading ? "Uploading…" : "Add photo"}
        </PremiumButton>
      </form>
      <p className="text-[12px] text-shTextMuted">Use your own photos of dogs at Sit Happens, and make sure their owners are happy for them to be on the website.</p>
      {err && <p className="text-[13px] text-red-300" role="alert">{err}</p>}
      {!photos ? <p className="text-shTextMuted text-[13px]">Loading…</p>
        : photos.length === 0 ? <p className="text-shTextMuted text-[13px]">No photos yet.</p>
          : (
            <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {photos.map((p) => (
                <PhotoCard key={p.id} p={p}
                           onSaved={(next) => setPhotos((list) => list.map((x) => (x.id === p.id ? { ...x, ...next } : x)))}
                           onDeleted={(id) => setPhotos((list) => list.filter((x) => x.id !== id))} />
              ))}
            </ul>
          )}
    </div>
  );
}
