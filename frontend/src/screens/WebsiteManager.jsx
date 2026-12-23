import { useCallback, useEffect, useState } from "react";
import { api, formatErr } from "../lib/api";
import { statusOf } from "../lib/websiteAdmin";
import AdminPageHeader from "../components/admin/AdminPageHeader";
import AdminTabs from "../components/admin/AdminTabs";
import AdminSection from "../components/admin/AdminSection";
import PremiumButton from "../components/premium/PremiumButton";
import StatusBadge from "../components/premium/StatusBadge";
import WebsitePageEditor from "../components/website/WebsitePageEditor";
import WebsitePhotos from "../components/website/WebsitePhotos";
import WebsiteBanners from "../components/website/WebsiteBanners";
import WebsiteSettings from "../components/website/WebsiteSettings";

/**
 * Admin → Website: the public marketing site (sithappensohiodogtraining.com).
 *
 *   Pages     the words, photos and buttons on each page; draft → publish
 *   Photos    the website photo library (alt text required)
 *   Banners   dated announcements across the top of the site
 *   Settings  address, launch switch, search verification, old-address redirects
 *
 * Prices, hours and contact details are deliberately NOT edited here: the
 * "What the website shows" card reads them live from Services and Settings
 * (the same values bookings use) and links to where they are changed.
 */

function Facts({ facts, can, onOpenSettings }) {
  if (!facts) return null;
  const link = (section, label) => (can("settings")
    ? <button type="button" onClick={() => onOpenSettings(section)} className="text-[11px] font-black uppercase tracking-widest text-shSecondary" data-testid={`website-facts-edit-${section}`}>{label}</button>
    : <span className="text-[11px] text-shTextMuted">Owner can change in Settings</span>);
  const row = (label, value, action) => (
    <div className="flex items-start justify-between gap-3 py-2 border-t border-shBorder first:border-t-0">
      <div className="min-w-0"><p className="text-[11px] font-black uppercase tracking-widest text-shTextMuted">{label}</p>
        <p className="text-[14px] text-shText">{value || <span className="text-amber-300">Not set</span>}</p></div>
      <div className="shrink-0 pt-1">{action}</div>
    </div>
  );
  const d = facts.daycare || {};
  const b = facts.boarding || {};
  return (
    <AdminSection title="What the website shows" icon="fa-circle-check" testid="website-facts"
                  description="Read live from the app. Change them where bookings use them and the website follows.">
      {row("Daycare", [d.full_day_display && `${d.full_day_display} / day`, d.half_day_display && `${d.half_day_display} half day`].filter(Boolean).join(" · "), link("services", "Services"))}
      {row("Boarding", b.nightly_display && `${b.nightly_display} / night`, link("services", "Services"))}
      {row("Additional dog", facts.additional_dog_discount ? `${facts.additional_dog_discount} off` : [d.additional_dog_discount && `Daycare ${d.additional_dog_discount.display} off`, b.additional_dog_discount && `Boarding ${b.additional_dog_discount.display} off`].filter(Boolean).join(" · "), link("rules", "Discounts"))}
      {row("Hours", facts.hours_summary, link("hours", "Hours"))}
      {row("Phone · address", [facts.phone, facts.address].filter(Boolean).join(" · "), link("public_site", "Contact details"))}
    </AdminSection>
  );
}

function PageList({ pages, onOpen }) {
  return (
    <ul className="grid grid-cols-1 md:grid-cols-2 gap-3" data-testid="website-page-list">
      {pages.map((p) => {
        const st = statusOf(p);
        return (
          <li key={p.key}>
            <button type="button" onClick={() => onOpen(p.key)} data-testid={`website-open-${p.key}`}
                    className="w-full text-left border border-shBorder rounded-lg p-3 hover:border-shPrimary/50 min-h-[72px]">
              <span className="flex items-center justify-between gap-2">
                <span className="text-[15px] font-black text-shText">{p.label}</span>
                <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
              </span>
              <span className="block text-[12px] text-shTextMuted mt-1">{p.path}
                {p.published_at && ` · published ${new Date(p.published_at).toLocaleDateString()}`}</span>
              {p.missing_facts?.length > 0 && <span className="block text-[12px] text-amber-300 mt-1">Blank: {p.missing_facts.join(", ")}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export default function WebsiteManager({ can = () => false, onOpenSettings = () => {} }) {
  const [section, setSection] = useState("pages");
  const [openPage, setOpenPage] = useState(null);
  const [overview, setOverview] = useState(null);
  const [err, setErr] = useState("");

  const load = useCallback(() => {
    api.get("/admin/website/overview").then((r) => { setOverview(r.data); setErr(""); })
      .catch((e) => setErr(formatErr(e.response?.data?.detail) || "Couldn't load the website."));
  }, []);
  useEffect(() => { load(); }, [load]);

  const tabs = [
    { key: "pages", label: "Pages", icon: "fa-file-lines", accent: "lime", testid: "website-tab-pages" },
    { key: "photos", label: "Photos", icon: "fa-images", accent: "orange", testid: "website-tab-photos" },
    { key: "banners", label: "Banners", icon: "fa-bullhorn", accent: "cyan", testid: "website-tab-banners" },
    { key: "settings", label: "Settings", icon: "fa-sliders", accent: "purple", testid: "website-tab-settings" },
  ];
  const cfg = overview?.config;

  return (
    <div className="space-y-4" data-testid="website-manager">
      <AdminPageHeader icon="fa-globe" title="Website" testid="website-header"
                       description="The public website at sithappensohiodogtraining.com: pages, photos, banners and search settings."
                       action={cfg && (
                         <PremiumButton variant="secondary" as="a" href={cfg.canonical_base_url} target="_blank" rel="noopener noreferrer">
                           Open website <i className="fas fa-arrow-up-right-from-square" />
                         </PremiumButton>)} />
      {cfg?.site_noindex && (
        <p className="text-[13px] text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg p-3" data-testid="website-noindex-warning">
          <i className="fas fa-eye-slash mr-2" />Search engines are asked not to list the website yet. Turn this off in Settings on launch day.
        </p>
      )}
      {err && <p className="text-[13px] text-red-300" role="alert">{err}</p>}
      <AdminTabs items={tabs} value={section} onChange={(k) => { setSection(k); setOpenPage(null); }} testid="website-tabs" />
      <div data-testid={`website-section-${section}`}>
        {section === "pages" && (openPage
          ? <WebsitePageEditor pageKey={openPage} tokens={overview?.tokens || {}} onBack={() => { setOpenPage(null); load(); }} onChanged={load} />
          : (
            <div className="grid grid-cols-1 xl:grid-cols-[1.4fr_1fr] gap-4 items-start">
              {overview ? <PageList pages={overview.pages} onOpen={setOpenPage} /> : <p className="text-shTextMuted text-[13px]">Loading…</p>}
              <Facts facts={overview?.facts} can={can} onOpenSettings={onOpenSettings} />
            </div>
          ))}
        {section === "photos" && <WebsitePhotos />}
        {section === "banners" && <WebsiteBanners pages={overview?.pages || []} />}
        {section === "settings" && <WebsiteSettings onSaved={load} />}
      </div>
    </div>
  );
}
