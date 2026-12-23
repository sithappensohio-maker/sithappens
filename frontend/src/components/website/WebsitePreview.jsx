import { API_BASE } from "../../lib/api";
import { photoSrc } from "../../lib/websiteAdmin";

/* A close-enough picture of the finished page, drawn from the server's
 * rendered payload (the same one the public website receives), in the
 * website's own colours. Placeholders are already filled in, so the owner
 * sees "$30", not "{{daycare_price}}". */

const C = { bg: "#1B1510", surface: "#2A2119", bronze: "#D5A35C", gold: "#E9C389", ivory: "#F3EADB", muted: "#C4B49E", line: "#4a392b" };
const serif = { fontFamily: "Georgia, 'Times New Roman', serif" };

function Buttons({ buttons }) {
  if (!buttons?.length) return null;
  return (
    <div className="flex flex-wrap gap-2 mt-3">
      {buttons.map((b, i) => (
        <span key={i} title={b.action ? `Opens the ${b.action.replace("_", " ")} form` : b.href}
              className="px-3 py-2 rounded text-[12px] font-bold"
              style={b.style === "secondary" ? { border: `1px solid ${C.bronze}`, color: C.ivory } : { background: C.gold, color: "#211812" }}>
          {b.label || "(no label)"}
        </span>
      ))}
    </div>
  );
}

function Img({ image, className = "" }) {
  if (!image) return null;
  return <img src={photoSrc(API_BASE, image.id, "card")} alt={image.decorative ? "" : image.alt} className={`rounded object-cover ${className}`} />;
}

function Paras({ text }) {
  if (!text) return null;
  return text.split(/\n{2,}/).map((p, i) => <p key={i} className="text-[13px] leading-relaxed mb-2 whitespace-pre-line" style={{ color: C.muted }}>{p}</p>);
}

function Section({ s }) {
  return (
    <section className="py-5 border-t" style={{ borderColor: C.line }} data-testid={`website-preview-section-${s.id}`}>
      {s.eyebrow && <p className="text-[10px] font-bold uppercase tracking-[0.15em] mb-1" style={{ color: C.bronze }}>{s.eyebrow}</p>}
      {s.heading && <h3 className="text-[20px] mb-2" style={{ ...serif, color: C.ivory }}>{s.heading}</h3>}
      {s.type === "image_text" ? (
        <div className="grid grid-cols-2 gap-3 items-start"><Img image={s.image} className="w-full aspect-[4/3]" /><div><Paras text={s.body} /></div></div>
      ) : <Paras text={s.body} />}
      {s.pricing && (
        <div className="rounded p-3 mt-1" style={{ background: C.surface, border: `1px solid ${C.line}` }}>
          {s.pricing.available ? (
            <>
              <p className="text-[28px] font-bold" style={{ color: C.ivory }}>{s.pricing.headline_price}<span className="text-[13px] font-normal" style={{ color: C.muted }}> {s.pricing.headline_unit}</span></p>
              <ul className="mt-2 space-y-1">{s.pricing.rows.map((r, i) => <li key={i} className="flex justify-between text-[12px]" style={{ color: C.muted }}><span>{r.label}</span><b style={{ color: C.ivory }}>{r.price} {r.unit}</b></li>)}</ul>
            </>
          ) : <p className="text-[12px] text-amber-300">No {s.pricing.service} price found in Services. Visitors won't see a price here.</p>}
        </div>
      )}
      {s.hours && (
        <ul className="text-[13px] space-y-1">{s.hours.lines.map((l) => <li key={l.days} style={{ color: C.muted }}><b style={{ color: C.ivory }}>{l.days}:</b> {l.hours}</li>)}
          {s.hours.note && <li style={{ color: C.muted }}>{s.hours.note}</li>}</ul>
      )}
      {s.contact && <p className="text-[13px]" style={{ color: C.muted }}>{s.contact.phone} · {s.contact.email}<br />{s.contact.address}</p>}
      {(s.type === "training_programs" || s.type === "photography_services") && (
        <p className="text-[12px] italic" style={{ color: C.muted }}>{s.type === "training_programs" ? "Your public training programs" : "Your photography session types"} appear here.</p>
      )}
      {(s.type === "meet_greet_form" || s.type === "contact_form") && (
        <div className="rounded p-3 text-[12px] italic" style={{ background: C.surface, color: C.muted }}>{s.type === "meet_greet_form" ? "Meet & greet request form" : "Contact form"}</div>
      )}
      {s.items?.length > 0 && (
        s.type === "faq" ? (
          <dl className="space-y-2">{s.items.map((it, i) => <div key={i}><dt className="text-[13px] font-bold" style={{ color: C.ivory }}>{it.title}</dt><dd className="text-[12px]" style={{ color: C.muted }}>{it.body}</dd></div>)}</dl>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">{s.items.map((it, i) => (
            <div key={i} className="rounded p-2" style={{ background: C.surface, border: `1px solid ${C.line}` }}>
              {s.type === "steps" && <span className="text-[11px] font-bold" style={{ color: C.bronze }}>{i + 1}</span>}
              <p className="text-[13px] font-bold" style={{ color: C.ivory }}>{it.title}</p>
              <p className="text-[12px]" style={{ color: C.muted }}>{it.body}</p>
            </div>))}</div>
        )
      )}
      {s.images?.length > 0 && <div className="grid grid-cols-3 gap-2">{s.images.map((im) => <Img key={im.id} image={im} className="w-full aspect-square" />)}</div>}
      <Buttons buttons={s.buttons} />
    </section>
  );
}

export default function WebsitePreview({ page, error, loading }) {
  if (error) return <p className="text-[13px] text-red-300 bg-red-500/10 rounded p-3" role="alert" data-testid="website-preview-error">{error}</p>;
  if (!page) return <p className="text-[13px] text-shTextMuted">{loading ? "Building preview…" : "No preview yet."}</p>;
  return (
    <div className="rounded-lg overflow-hidden" style={{ background: C.bg, color: C.ivory }} data-testid="website-preview">
      <div className="px-4 py-2 text-[11px] flex justify-between" style={{ background: "#211812", color: C.muted }}>
        <span className="truncate" title={page.title}>{page.title}</span>
        {page.noindex && <span className="text-amber-300 font-bold shrink-0 ml-2">Hidden from search</span>}
      </div>
      {page.banners?.map((b) => <p key={b.id} className="px-4 py-2 text-[12px]" style={{ background: C.bronze, color: "#211812" }}>{b.message}</p>)}
      <div className="p-4">
        <div className="grid grid-cols-1 sm:grid-cols-[1.1fr_.9fr] gap-4 items-center pb-4">
          <div>
            {page.hero.eyebrow && <p className="text-[10px] font-bold uppercase tracking-[0.15em] mb-1" style={{ color: C.gold }}>{page.hero.eyebrow}</p>}
            <h2 className="text-[26px] leading-tight mb-2" style={{ ...serif, color: C.ivory }} data-testid="website-preview-heading">{page.hero.heading}</h2>
            <Paras text={page.hero.lede} />
            <Buttons buttons={page.hero.buttons} />
            {page.hero.note && <p className="text-[11px] mt-2" style={{ color: C.muted }}>{page.hero.note}</p>}
          </div>
          <Img image={page.hero.image} className="w-full aspect-[4/3]" />
        </div>
        {page.sections.map((s) => <Section key={s.id} s={s} />)}
      </div>
      <div className="px-4 py-3 text-[11px] border-t" style={{ borderColor: C.line, color: C.muted }}>
        <b style={{ color: C.ivory }}>Google result:</b> <span style={{ color: "#8ab4f8" }}>{page.title}</span><br />{page.description}
      </div>
    </div>
  );
}
