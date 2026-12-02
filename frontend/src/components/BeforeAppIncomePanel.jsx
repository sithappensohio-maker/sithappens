import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";
import { useAuth } from "../lib/auth";
import { parseAmount } from "../lib/format";
import { useConfirm } from "../lib/useConfirm";

/* Settings → Finance → Income Before the App.
 *
 * Business income from the months before the app was used, read off bank,
 * Venmo and PayPal statements. It counts in Finance, the P&L and the Tax
 * Center like any other income, under its own line. Only days before the
 * date you started using the app can be entered, so nothing the app recorded
 * itself is ever touched. Backend: domains/finance/before_app.py. */

const VIA = [["bank", "Bank"], ["venmo", "Venmo"], ["paypal", "PayPal"], ["check", "Check"]];
const viaLabel = (k) => (VIA.find(([v]) => v === k) || [k, k])[1];
const money = (n) => `$${(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthLabel = (ym) => {
  const [y, m] = String(ym).split("-").map(Number);
  return y && m ? new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" }) : ym;
};

const input = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm";
const label = "block text-[12px] font-black uppercase tracking-widest text-shTextMuted";
const ghostBtn = "px-3 py-1.5 rounded border border-shBorder text-[12px] font-black uppercase tracking-widest text-shTextMuted hover:border-shSecondary disabled:opacity-50";
const primaryBtn = "bg-shPrimary text-bgHeader px-4 py-2 rounded text-[13px] font-black uppercase tracking-widest disabled:opacity-50";

export default function BeforeAppIncomePanel() {
  const confirm = useConfirm();
  const canDelete = !!useAuth()?.can?.("delete_records");
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [cutoff, setCutoff] = useState("");
  const [form, setForm] = useState({ date: "", description: "", amount: "", paid_via: "bank" });
  const [openMonth, setOpenMonth] = useState(null);

  const load = useCallback(async () => {
    try {
      const { data: d } = await api.get("/admin/before-app-income");
      setData(d); setCutoff(d.cutoff || ""); setErr("");
    } catch (e) { setErr(formatErr(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn) => {
    setBusy(true); setErr("");
    try { await fn(); await load(); }
    catch (e) { const m = formatErr(e); setErr(m); toast.error(m); }
    finally { setBusy(false); }
  };

  const saveCutoff = () => run(async () => {
    await api.put("/admin/before-app-income/cutoff", { cutoff });
    toast.success("Start date saved");
  });

  const amount = parseAmount(form.amount);
  const ready = form.date && form.description.trim() && amount !== null && amount > 0;
  const add = () => run(async () => {
    await api.post("/admin/before-app-income", { entries: [{ ...form, amount, description: form.description.trim() }] });
    toast.success(`Added ${money(amount)}`);
    setForm({ date: form.date, description: "", amount: "", paid_via: form.paid_via });
  });

  const remove = async (row) => {
    if (!(await confirm({
      title: "Remove this income?",
      body: `${row.description}, ${money(row.amount)} on ${row.date}. It comes out of Finance and the Tax Center.`,
      confirmText: "Remove", tone: "danger",
    }))) return;
    run(async () => { await api.delete(`/admin/before-app-income/${row.id}`); toast.success("Removed"); });
  };

  if (!data) return <p className="text-shTextMuted text-sm">{err || "Loading…"}</p>;
  const entriesFor = (ym) => data.entries.filter((e) => e.date.startsWith(ym));

  return (
    <div className="space-y-5 max-w-3xl" data-testid="before-app-panel">
      <p className="text-[14px] text-shTextMuted">
        Business income from before you started using the app, entered from your bank, Venmo and PayPal statements.
        It counts in Finance, the profit and loss reports and the Tax Center under its own line,
        &ldquo;Income before the app&rdquo;. It is never taxed and never touches the register.
      </p>
      {err && <div className="text-red-300 bg-red-500/10 border border-red-500/30 rounded p-3 text-[14px]" data-testid="before-app-error">{err}</div>}

      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-4 flex flex-wrap items-end gap-3" data-testid="before-app-cutoff">
        <label className={`${label} flex-1 min-w-[12rem]`}>The day you started using the app
          <input type="date" value={cutoff} onChange={(e) => setCutoff(e.target.value)} style={{ colorScheme: "dark" }}
                 className={input} data-testid="before-app-cutoff-input"/>
          <span className="block mt-1 text-[11px] normal-case tracking-normal font-normal">
            Only days before this can be entered here. Everything from this day on is already in the app.
          </span>
        </label>
        <button onClick={saveCutoff} disabled={busy || !cutoff || cutoff === data.cutoff} className={primaryBtn} data-testid="before-app-cutoff-save">Save</button>
      </div>

      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-4" data-testid="before-app-summary">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-shText font-black uppercase tracking-widest text-[13px]">Entered so far</p>
          <p className="text-shPrimary font-black text-lg" data-testid="before-app-total">{money(data.total)}</p>
        </div>
        {data.by_month.length === 0 ? (
          <p className="text-[13px] text-shTextMuted mt-2" data-testid="before-app-empty">Nothing entered yet.</p>
        ) : (
          <div className="mt-2 divide-y divide-shBorder/60">
            {data.by_month.map((m) => (
              <div key={m.month} data-testid={`before-app-month-${m.month}`}>
                <button type="button" onClick={() => setOpenMonth(openMonth === m.month ? null : m.month)}
                        className="w-full flex items-center justify-between py-2 text-left">
                  <span className="text-shText text-[14px]">
                    <i className={`fas fa-chevron-${openMonth === m.month ? "down" : "right"} text-[11px] text-shTextMuted mr-2`}/>
                    {monthLabel(m.month)} <span className="text-shTextMuted">· {m.count} deposit{m.count === 1 ? "" : "s"}</span>
                  </span>
                  <span className="text-shText font-black">{money(m.total)}</span>
                </button>
                {openMonth === m.month && (
                  <div className="pb-2 space-y-1">
                    {entriesFor(m.month).map((row) => (
                      <div key={row.id} className="flex items-center gap-3 text-[13px] pl-6" data-testid={`before-app-row-${row.id}`}>
                        <span className="text-shTextMuted w-24 shrink-0">{row.date}</span>
                        <span className="flex-1 min-w-0 truncate text-shText">{row.description}</span>
                        <span className="text-shTextMuted shrink-0">{viaLabel(row.paid_via)}</span>
                        <span className="text-shText font-bold shrink-0">{money(row.amount)}</span>
                        {canDelete && (
                          <button type="button" onClick={() => remove(row)} disabled={busy} aria-label="Remove"
                                  className="text-red-400 hover:text-red-300 shrink-0" data-testid={`before-app-remove-${row.id}`}>
                            <i className="fas fa-trash text-xs"/>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {data.cutoff && (
        <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-4 space-y-3" data-testid="before-app-add">
          <p className="text-shText font-black uppercase tracking-widest text-[13px]">Add one deposit</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className={label}>Date
              <input type="date" value={form.date} max={data.cutoff} onChange={(e) => setForm({ ...form, date: e.target.value })}
                     style={{ colorScheme: "dark" }} className={input} data-testid="before-app-date"/>
            </label>
            <label className={label}>Amount
              <input type="text" inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })}
                     className={input} data-testid="before-app-amount"/>
            </label>
            <label className={label}>What it was
              <input value={form.description} maxLength={200} onChange={(e) => setForm({ ...form, description: e.target.value })}
                     placeholder="Training payment from J. Smith" className={`${input} normal-case tracking-normal font-normal`} data-testid="before-app-description"/>
            </label>
            <label className={label}>Came in through
              <select value={form.paid_via} onChange={(e) => setForm({ ...form, paid_via: e.target.value })}
                      className={`${input} normal-case tracking-normal font-normal`} data-testid="before-app-via">
                {VIA.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
          </div>
          <button onClick={add} disabled={busy || !ready} className={primaryBtn} data-testid="before-app-add-save">
            {busy ? "Saving…" : amount ? `Add ${money(amount)}` : "Add"}
          </button>
        </div>
      )}
    </div>
  );
}
