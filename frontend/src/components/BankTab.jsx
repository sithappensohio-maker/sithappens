import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";
import { useAuth } from "../lib/auth";
import { parseAmount } from "../lib/format";
import { useConfirm } from "../lib/useConfirm";
import { dayLabel } from "./PaydayCard";

/* Finance → Bank: bring in bank and card transactions by uploading a CSV
 * (Relay) or pasting rows copied from a web page (Stripe), then sort each one.
 * Business, or the business part of a Split, becomes a normal expense
 * (domains/finance/bank.py). Nothing dated before the start date comes in,
 * and a row already brought in is skipped. */

const money = (n) => `$${Math.abs(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const input = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm";
const fieldLabel = "block text-[12px] font-black uppercase tracking-widest text-shTextMuted";
const ghostBtn = "px-3 py-2 rounded border border-shBorder text-[12px] font-black uppercase tracking-widest text-shTextMuted hover:border-shPrimary disabled:opacity-50";
const primaryBtn = "bg-shPrimary text-bgHeader px-4 py-2 rounded text-[13px] font-black uppercase tracking-widest disabled:opacity-50";
const DEFAULT_ACCOUNTS = ["Relay", "Stripe"];

export const DECISION_LABEL = {
  unreviewed: "To sort", business: "Business", split: "Split", personal: "Personal",
  transfer: "Transfer", already_counted: "Already counted", other_income: "Other income",
};
const DECISION_TONE = {
  business: "bg-shPrimary/15 text-shPrimary border-shPrimary/40",
  split: "bg-amber-500/15 text-amber-300 border-amber-400/40",
  personal: "bg-shSecondary/15 text-shSecondary border-shSecondary/40",
  other_income: "bg-shPrimary/15 text-shPrimary border-shPrimary/40",
};
const MAP_FIELDS = [
  ["date", "Date", true], ["payee", "Payee / who", true], ["amount", "Amount", false],
  ["debit", "Money out (if separate)", false], ["credit", "Money in (if separate)", false],
  ["description", "Description", false], ["status", "Status", false], ["reference", "Card / reference", false],
  ["balance", "Balance", false],
];

/** The text a rule looks for, from a payee: "AMAZON MARKETPLACE/SEATTLE/USA" → "amazon marketplace",
 *  "WALMART #1234" → "walmart". */
export function matchTextFor(payee) {
  return String(payee || "").split("/")[0].replace(/[#*]?\s*\d[\d\s-]*$/, "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
}

/** What a sorted row says about itself, e.g. "Business · Supplies" or "Split · $40.00 business, $14.59 personal". */
export function decisionText(t) {
  const label = DECISION_LABEL[t.status] || t.status;
  if (t.status === "business") return `${label}${t.category ? ` · ${t.category}` : ""}`;
  if (t.status === "split") return `${label} · ${money(t.business_amount)} business (${t.category}), ${money(t.personal_amount)} personal`;
  return label;
}

function Uploader({ accounts, onDone }) {
  const fileRef = useRef(null);
  const [account, setAccount] = useState(accounts[0] || "Relay");
  const [newAccount, setNewAccount] = useState("");
  const [text, setText] = useState("");
  const [filename, setFilename] = useState("");
  const [preview, setPreview] = useState(null);
  const [mapping, setMapping] = useState(null);   // the owner's column choice, once they change one
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const acct = account === "__new" ? newAccount.trim() : account;

  const check = async (body) => {
    setBusy("check"); setErr("");
    try {
      const { data } = await api.post("/admin/bank/preview", body);
      setPreview(data);
      if (!body.mapping) setMapping(null);
    } catch (e) { setErr(formatErr(e)); setPreview(null); }
    finally { setBusy(""); }
  };
  const base = () => ({ account: acct, text, filename, ...(mapping ? { mapping } : {}) });

  const pickFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { setText(String(reader.result || "")); setFilename(f.name); setPreview(null); setMapping(null); };
    reader.readAsText(f);
  };

  const setCol = (field) => (e) => {
    const next = { ...(mapping || preview.mapping) };
    if (e.target.value === "") delete next[field]; else next[field] = Number(e.target.value);
    setMapping(next);
    check({ account: acct, text, filename, mapping: next });
  };

  const bringIn = async () => {
    setBusy("import"); setErr("");
    try {
      const { data } = await api.post("/admin/bank/import", base());
      const c = data.counts;
      toast.success(c.new ? `Brought in ${c.new} transaction${c.new === 1 ? "" : "s"} from ${acct}` : "Nothing new to bring in");
      setText(""); setFilename(""); setPreview(null); setMapping(null);
      if (fileRef.current) fileRef.current.value = "";
      onDone?.();
    } catch (e) { setErr(formatErr(e)); toast.error(formatErr(e)); }
    finally { setBusy(""); }
  };

  const c = preview?.counts;
  const cols = preview?.header || [];
  const used = mapping || preview?.mapping || {};
  return (
    <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-4 space-y-3" data-testid="bank-uploader">
      <h4 className="text-shText font-black uppercase italic">Bring in transactions</h4>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className={fieldLabel}>Account
          <select value={account} onChange={(e) => { setAccount(e.target.value); setPreview(null); }} className={`${input} mt-1 normal-case tracking-normal font-normal`} data-testid="bank-account">
            {[...new Set([...accounts, ...DEFAULT_ACCOUNTS])].map((a) => <option key={a} value={a}>{a}</option>)}
            <option value="__new">Another account…</option>
          </select>
        </label>
        {account === "__new" && (
          <label className={fieldLabel}>Account name
            <input value={newAccount} onChange={(e) => setNewAccount(e.target.value)} maxLength={40} placeholder="e.g. Chase checking" className={`${input} mt-1 normal-case tracking-normal font-normal`} data-testid="bank-account-new"/>
          </label>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" onChange={pickFile} className="text-[13px] text-shTextMuted" data-testid="bank-file"/>
        {filename && <span className="text-[12px] text-shTextMuted">{filename}</span>}
      </div>
      <label className={fieldLabel}>…or paste rows (copy the table from a web page, header row included)
        <textarea value={filename ? "" : text} disabled={!!filename} onChange={(e) => { setText(e.target.value); setPreview(null); setMapping(null); }} rows={4}
                  placeholder="Amount  Status  Type  Description  Balance  Created" className={`${input} mt-1 font-mono text-[12px] normal-case tracking-normal font-normal`} data-testid="bank-paste"/>
      </label>
      {filename && <button onClick={() => { setFilename(""); setText(""); setPreview(null); if (fileRef.current) fileRef.current.value = ""; }} className={ghostBtn}>Clear file</button>}
      {err && <div className="text-red-300 bg-red-500/10 border border-red-500/30 rounded p-3 text-[14px]" data-testid="bank-upload-error">{err}</div>}
      <div className="flex flex-wrap gap-2">
        <button onClick={() => check({ account: acct, text, filename })} disabled={!text.trim() || !acct || !!busy} className={ghostBtn} data-testid="bank-check">
          {busy === "check" ? "Reading…" : "Check it"}
        </button>
        {preview?.ready && c && (
          <button onClick={bringIn} disabled={!c.new || !!busy} className={primaryBtn} data-testid="bank-import">
            {busy === "import" ? "Bringing in…" : c.new ? `Bring in ${c.new}` : "Nothing new"}
          </button>
        )}
      </div>

      {preview && (
        <div className="space-y-2" data-testid="bank-preview">
          {!preview.ready && (
            <p className="text-amber-300 text-[13px]" data-testid="bank-needs-mapping">
              The app couldn't tell which columns hold the date, the payee and the amount. Pick them below. It remembers your choice for files laid out like this one.
            </p>
          )}
          {c && (
            <p className="text-[13px] text-shTextMuted" data-testid="bank-preview-counts">
              <b className="text-shText">{c.new} new</b>
              {c.already_in > 0 && ` · ${c.already_in} already brought in`}
              {c.before_start > 0 && ` · ${c.before_start} before ${dayLabel(preview.start_date)} (skipped)`}
              {c.pending > 0 && ` · ${c.pending} still pending (bring them in once they've posted)`}
              {c.unreadable > 0 && ` · ${c.unreadable} it couldn't read`}
            </p>
          )}
          <details open={!preview.ready}>
            <summary className="text-[12px] text-shTextMuted cursor-pointer">Columns</summary>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-2">
              {MAP_FIELDS.map(([f, l, req]) => (
                <label key={f} className={fieldLabel}>{l}{req ? " *" : ""}
                  <select value={used[f] ?? ""} onChange={setCol(f)} className={`${input} mt-1 normal-case tracking-normal font-normal`} data-testid={`bank-map-${f}`}>
                    <option value="">—</option>
                    {cols.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                  </select>
                </label>
              ))}
            </div>
          </details>
          {preview.ready && preview.sample?.length > 0 && (
            <div className="text-[12px] text-shTextMuted space-y-0.5" data-testid="bank-preview-sample">
              {preview.sample.map((r) => (
                <div key={r.line} className="flex gap-2">
                  <span className="w-24 shrink-0">{r.date || "?"}</span>
                  <span className="flex-1 truncate text-shText">{r.payee}</span>
                  <span className={r.amount < 0 ? "text-red-300" : "text-shPrimary"}>{r.amount == null ? "?" : `${r.amount < 0 ? "−" : "+"}${money(r.amount)}`}</span>
                  {r.problem && <span className="w-24 shrink-0 text-amber-300">{r.problem === "before_start" ? "too early" : r.problem}</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SortForm({ txn, categories, busy, onSave, onCancel, mode }) {
  const [category, setCategory] = useState("");
  const [business, setBusiness] = useState("");
  const [note, setNote] = useState("");
  const spent = Math.abs(txn.amount);
  const part = parseAmount(business);
  const splitOk = part !== null && part > 0 && part < spent;
  const ready = category && (mode === "business" || splitOk);
  return (
    <div className="mt-3 space-y-2 border-t border-shBorder pt-3" data-testid={`bank-sort-form-${txn.id}`}>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <label className={fieldLabel}>Expense category
          <select value={category} onChange={(e) => setCategory(e.target.value)} className={`${input} mt-1 normal-case tracking-normal font-normal`} data-testid={`bank-category-${txn.id}`}>
            <option value="">Pick one…</option>
            {categories.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        {mode === "split" && (
          <label className={fieldLabel}>Business part of {money(spent)}
            <input type="text" inputMode="decimal" value={business} onChange={(e) => setBusiness(e.target.value)} className={`${input} mt-1`} data-testid={`bank-split-amount-${txn.id}`}/>
            {splitOk && <span className="block mt-1 text-[12px] normal-case tracking-normal font-normal text-shTextMuted">{money(spent - part)} personal (owner's draw)</span>}
            {business.trim() && !splitOk && <span className="block mt-1 text-[12px] normal-case tracking-normal font-normal text-red-300">More than $0 and less than {money(spent)}</span>}
          </label>
        )}
        <label className={fieldLabel}>Note (optional)
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} className={`${input} mt-1 normal-case tracking-normal font-normal`} data-testid={`bank-note-${txn.id}`}/>
        </label>
      </div>
      <div className="flex gap-2">
        <button disabled={!ready || busy} onClick={() => onSave({ decision: mode, category, note, ...(mode === "split" ? { business_amount: part } : {}) })} className={primaryBtn} data-testid={`bank-sort-save-${txn.id}`}>
          {busy ? "Saving…" : mode === "split" ? "Save split" : "Save as business"}
        </button>
        <button onClick={onCancel} className={ghostBtn}>Cancel</button>
      </div>
    </div>
  );
}

/** "Remember": tick it, and the next sort of this row also saves a rule that sorts every row
 *  whose payee contains the text the same way, now and in future uploads. */
function RememberBox({ t, value, onChange }) {
  const on = value !== undefined;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-shTextMuted" data-testid={`bank-remember-${t.id}`}>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? matchTextFor(t.payee || t.description) : undefined)} data-testid={`bank-remember-tick-${t.id}`}/>
        {on ? "Always sort payees containing" : "Always sort this payee the way I pick"}
      </label>
      {on && (<>
        <input value={value} onChange={(e) => onChange(e.target.value)} maxLength={80}
               className="bg-[var(--sh-card-base)] border border-shBorder rounded px-2 py-1 text-shText text-[13px] w-48" data-testid={`bank-remember-text-${t.id}`}/>
        <span>the way I pick (not for splits)</span>
      </>)}
    </div>
  );
}

export default function BankTab({ onExpensesChanged }) {
  const confirm = useConfirm();
  const canDelete = !!useAuth()?.can?.("delete_records");
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState("unreviewed");
  const [account, setAccount] = useState("");
  const [categories, setCategories] = useState([]);
  const [open, setOpen] = useState(null);   // {id, mode: "business" | "split"}
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [showUpload, setShowUpload] = useState(false);
  const [remember, setRemember] = useState({});   // txn id → the text its rule will look for (ticked "Remember")
  const [rules, setRules] = useState([]);
  const [summary, setSummary] = useState(null);   // this year's owner's draw, contributions, other income

  const load = useCallback(async () => {
    try {
      const params = { ...(filter !== "all" ? { status: filter } : {}), ...(account ? { account } : {}) };
      const { data: d } = await api.get("/admin/bank/transactions", { params });
      setData(d); setErr("");
      api.get("/admin/bank/rules").then((r) => setRules(r.data?.rules || [])).catch(() => {});
      api.get("/admin/bank/summary").then((r) => setSummary(r.data || null)).catch(() => {});
    } catch (e) { setErr(formatErr(e)); }
  }, [filter, account]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.get("/expenses/categories").then((r) => setCategories(r.data?.categories || [])).catch(() => {}); }, []);

  const act = async (key, fn) => {
    setBusy(key); setErr("");
    try { await fn(); await load(); }
    catch (e) {
      const msg = formatErr(e);
      if (e?.response?.status === 409) await load();
      setErr(msg); toast.error(msg);
    } finally { setBusy(""); }
  };

  const decide = (t, body) => act(`d-${t.id}`, async () => {
    const rememberText = !body.match_key && body.decision !== "split" ? (remember[t.id] || "").trim() : "";
    const { data: d } = await api.post(`/admin/bank/transactions/${t.id}/decide`, { ...body, ...(rememberText ? { remember: rememberText } : {}) });
    setOpen(null);
    setRemember(({ [t.id]: _gone, ...rest }) => rest);
    if (rememberText) {
      toast.success(d?.rule_applied ? `Rule saved. Also sorted ${d.rule_applied} more like it.` : `Rule saved for "${rememberText}"`);
    }
    if (body.decision === "business" || body.decision === "split" || d?.rule_applied) onExpensesChanged?.();
  });

  const removeRule = async (rule) => {
    if (!(await confirm({
      title: "Delete this rule?", body: `${rule.label}. Transactions it already sorted stay sorted.`,
      confirmText: "Delete rule", tone: "danger",
    }))) return;
    act(`r-${rule.id}`, () => api.delete(`/admin/bank/rules/${rule.id}`));
  };

  const undo = async (t) => {
    if (t.expense_id && !(await confirm({
      title: `Undo ${t.payee || "this transaction"}?`,
      body: `Removes the ${money(t.business_amount)} expense it added and puts it back in To sort.`,
      confirmText: "Undo", tone: "danger",
    }))) return;
    if ((t.match_key || "").startsWith("bank:") && !(await confirm({
      title: "Undo this transfer?",
      body: "The other half of the transfer, in your other account, goes back to To sort too.",
      confirmText: "Undo both", tone: "danger",
    }))) return;
    act(`u-${t.id}`, async () => {
      await api.post(`/admin/bank/transactions/${t.id}/undo`);
      if (t.expense_id) onExpensesChanged?.();
    });
  };

  const removeImport = async (imp) => {
    if (!(await confirm({
      title: `Take back the ${imp.account} upload?`,
      body: `Removes the transactions that upload brought in${imp.filename ? ` (${imp.filename})` : ""}. Only works while none of them has been sorted.`,
      confirmText: "Take back upload", tone: "danger",
    }))) return;
    act(`i-${imp.id}`, async () => {
      const { data: d } = await api.delete(`/admin/bank/imports/${imp.id}`);
      toast.success(`Removed ${d.removed} transaction${d.removed === 1 ? "" : "s"}`);
    });
  };

  const rows = data?.transactions || [];
  const accounts = data?.accounts || [];
  const chip = (key, label) => (
    <button key={key} onClick={() => setFilter(key)} data-testid={`bank-filter-${key}`}
            className={`px-3 py-1 rounded-full border text-[12px] font-black uppercase tracking-widest ${filter === key ? "border-shPrimary text-shPrimary" : "border-shBorder text-shTextMuted"}`}>
      {label}
    </button>
  );

  return (
    <div className="space-y-4" data-testid="bank-tab">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-shText font-black uppercase italic text-lg"><i className="fas fa-building-columns text-shPrimary mr-2"/>Bank</h3>
          {data && (
            <p className="text-[13px] text-shTextMuted" data-testid="bank-summary">
              {data.unreviewed ? <b className="text-shAccent">{data.unreviewed} to sort</b> : "All sorted"} · transactions from {dayLabel(data.start_date)} on
            </p>
          )}
          {summary && (summary.owner_draw || summary.owner_contributions || summary.other_income) ? (
            <p className="text-[13px] text-shTextMuted" data-testid="bank-year-summary">
              {summary.start_date.slice(0, 4)} so far: owner's draw {money(summary.owner_draw)} · contributions {money(summary.owner_contributions)} · other income {money(summary.other_income)}
              <span className="block text-[12px]">Not business expenses or sales, so they don't change profit. They show on the P&amp;L and Year in Review for your accountant.</span>
            </p>
          ) : null}
        </div>
        <button onClick={() => setShowUpload((v) => !v)} className={primaryBtn} data-testid="bank-upload-toggle">
          <i className={`fas ${showUpload ? "fa-xmark" : "fa-upload"} mr-1`}/>{showUpload ? "Close" : "Upload or paste"}
        </button>
      </div>

      {showUpload && <Uploader accounts={accounts} onDone={() => { setFilter("unreviewed"); load(); }}/>}

      {err && <div className="text-red-300 bg-red-500/10 border border-red-500/30 rounded p-3 text-[14px]" data-testid="bank-error">{err}</div>}

      <div className="flex flex-wrap items-center gap-2">
        {chip("unreviewed", "To sort")}{chip("reviewed", "Sorted")}{chip("all", "All")}
        {accounts.length > 1 && (
          <select value={account} onChange={(e) => setAccount(e.target.value)} className="bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="bank-account-filter">
            <option value="">All accounts</option>
            {accounts.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        )}
      </div>

      {data === null ? (
        !err && <p className="text-shTextMuted text-[14px]">Loading…</p>
      ) : rows.length === 0 ? (
        <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-5 text-[14px] text-shTextMuted" data-testid="bank-empty">
          {filter === "unreviewed" && accounts.length
            ? "Nothing to sort. Upload a newer file to bring in more."
            : "No transactions yet. Upload a CSV from Relay, or copy the activity table from Stripe and paste it."}
        </div>
      ) : (
        <div className="space-y-2" data-testid="bank-list">
          {rows.map((t) => {
            const out = t.amount < 0;
            const sorting = open?.id === t.id;
            const b = busy === `d-${t.id}`;
            return (
              <div key={t.id} className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-4" data-testid={`bank-row-${t.id}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-shText font-black break-words">{t.payee || t.description || "Transaction"}</p>
                    <p className="text-[12px] text-shTextMuted break-words">
                      {[dayLabel(t.date), t.account, t.reference, t.type].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <p className={`font-black text-lg shrink-0 ${out ? "text-shText" : "text-shPrimary"}`}>{out ? "−" : "+"}{money(t.amount)}</p>
                </div>
                {t.status === "unreviewed" ? (
                  sorting ? (
                    <>
                      <SortForm txn={t} mode={open.mode} categories={categories} busy={b} onSave={(body) => decide(t, body)} onCancel={() => setOpen(null)}/>
                      {open.mode === "business" && <RememberBox t={t} value={remember[t.id]} onChange={(v) => setRemember((m) => ({ ...m, [t.id]: v }))}/>}
                    </>
                  ) : (<>
                    {t.suggestion && (
                      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-shPrimary/40 bg-shPrimary/10 p-2 text-[13px]" data-testid={`bank-suggestion-${t.id}`}>
                        <span className="text-shText"><i className="fas fa-link text-shPrimary mr-1"/>Looks like: {t.suggestion.label}</span>
                        <button disabled={b} onClick={() => decide(t, { decision: t.suggestion.decision, ...(t.suggestion.match_key ? { match_key: t.suggestion.match_key } : {}) })}
                                className={`${primaryBtn} py-1`} data-testid={`bank-accept-${t.id}`}>
                          Yes, {DECISION_LABEL[t.suggestion.decision]}
                        </button>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-2 mt-3">
                      {out ? (<>
                        <button onClick={() => setOpen({ id: t.id, mode: "business" })} className={primaryBtn} data-testid={`bank-business-${t.id}`}>Business</button>
                        <button onClick={() => setOpen({ id: t.id, mode: "split" })} className={ghostBtn} data-testid={`bank-split-${t.id}`}>Split</button>
                        <button disabled={b} onClick={() => decide(t, { decision: "personal" })} className={ghostBtn} data-testid={`bank-personal-${t.id}`}>Personal</button>
                        <button disabled={b} onClick={() => decide(t, { decision: "transfer" })} className={ghostBtn} data-testid={`bank-transfer-${t.id}`}>Transfer</button>
                        <button disabled={b} onClick={() => decide(t, { decision: "already_counted" })} className={ghostBtn} data-testid={`bank-counted-${t.id}`}>Already counted</button>
                      </>) : (<>
                        <button disabled={b} onClick={() => decide(t, { decision: "already_counted" })} className={primaryBtn} data-testid={`bank-counted-${t.id}`}>Already counted</button>
                        <button disabled={b} onClick={() => decide(t, { decision: "transfer" })} className={ghostBtn} data-testid={`bank-transfer-${t.id}`}>Transfer</button>
                        <button disabled={b} onClick={() => decide(t, { decision: "personal" })} className={ghostBtn} data-testid={`bank-personal-${t.id}`}>Personal</button>
                        <button disabled={b} onClick={() => decide(t, { decision: "other_income" })} className={ghostBtn} data-testid={`bank-other-income-${t.id}`}>Other income</button>
                      </>)}
                    </div>
                    <RememberBox t={t} value={remember[t.id]} onChange={(v) => setRemember((m) => ({ ...m, [t.id]: v }))}/>
                  </>)
                ) : (
                  <div className="flex flex-wrap items-center gap-2 mt-2 text-[12px]">
                    <span className={`px-2 py-0.5 rounded border font-black uppercase tracking-widest text-[11px] ${DECISION_TONE[t.status] || "bg-[var(--sh-card-base)] text-shTextMuted border-shBorder"}`} data-testid={`bank-decision-${t.id}`}>
                      {decisionText(t)}
                    </span>
                    {t.rule_label && <span className="text-shTextMuted break-words" data-testid={`bank-rule-${t.id}`}><i className="fas fa-wand-magic-sparkles mr-1"/>{t.rule_label}</span>}
                    {t.match_label && <span className="text-shTextMuted break-words" data-testid={`bank-match-${t.id}`}><i className="fas fa-link mr-1"/>{t.match_label}</span>}
                    {t.note && <span className="text-shTextMuted break-words">{t.note}</span>}
                    {canDelete && (
                      <button onClick={() => undo(t)} disabled={busy === `u-${t.id}`} className={`${ghostBtn} py-1`} data-testid={`bank-undo-${t.id}`}>Undo</button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {rules.length > 0 && (
        <details className="text-[13px] text-shTextMuted" data-testid="bank-rules">
          <summary className="cursor-pointer">Rules ({rules.length})</summary>
          <div className="mt-2 space-y-1">
            {rules.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center gap-2" data-testid={`bank-rule-row-${r.id}`}>
                <span className="text-shText">{r.label}</span>
                <span>· money {r.direction === "out" ? "going out" : "coming in"}{r.account ? ` · ${r.account}` : ""}</span>
                <button onClick={() => removeRule(r)} disabled={busy === `r-${r.id}`} className={`${ghostBtn} py-1 hover:border-red-400 hover:text-red-300`} data-testid={`bank-rule-delete-${r.id}`}>Delete</button>
              </div>
            ))}
          </div>
        </details>
      )}

      {canDelete && data?.imports?.length > 0 && (
        <details className="text-[13px] text-shTextMuted" data-testid="bank-imports">
          <summary className="cursor-pointer">Recent uploads</summary>
          <div className="mt-2 space-y-1">
            {data.imports.map((imp) => (
              <div key={imp.id} className="flex flex-wrap items-center gap-2">
                <span>{dayLabel(imp.created_at.slice(0, 10))} · {imp.account}{imp.filename ? ` · ${imp.filename}` : ""} · {imp.counts?.new ?? 0} brought in</span>
                <button onClick={() => removeImport(imp)} disabled={busy === `i-${imp.id}`} className={`${ghostBtn} py-1 hover:border-red-400 hover:text-red-300`} data-testid={`bank-import-remove-${imp.id}`}>Take back</button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
