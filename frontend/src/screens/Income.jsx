import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { useConfirm } from "../lib/useConfirm";
import CollapsibleDateGroups from "../components/CollapsibleDateGroups";
import PageHero from "../components/PageHero";
import AdminTabs from "../components/admin/AdminTabs";
import { compressImage } from "../lib/imageCompress";
import Lightbox from "../components/Lightbox";
import { todayISO, localISOFromDate, parseLocalISO } from "../lib/date";
import AccountsReceivableTab from "./AccountsReceivable";
import SalesTaxFilingTab from "./SalesTaxFiling";
import TaxCenterTab from "../components/TaxCenter";
import { FINANCE_TARGET_KEY } from "../components/SalesTaxDueTile";
import BillsTab from "../components/BillsTab";
import BankTab from "../components/BankTab";
import { screenTabFor, clearScreenTab } from "../lib/todayBrain";
import TakePaymentModal from "../components/TakePaymentModal";
import FinancialCorrectionModal from "../components/FinancialCorrectionModal";

function fmt(n) { return `$${(Number(n) || 0).toFixed(2)}`; }
// "2026-10-19" -> "Oct 19" — the sidebar's Best Week tile is narrow; the
// full ISO range ("2026-10-19 → 2026-10-25") wraps into a jagged stack there.
function shortDate(iso) {
  if (!iso) return "";
  const [, m, d] = iso.split("-").map(Number);
  const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${MONTHS[(m || 1) - 1]} ${d || ""}`.trim();
}
function weekRangeLabel(startIso, endIso) {
  if (!startIso || !endIso) return "";
  const startMonth = startIso.slice(5, 7);
  const endMonth = endIso.slice(5, 7);
  if (startMonth === endMonth) {
    return `${shortDate(startIso)}–${Number(endIso.slice(8, 10))}`;
  }
  return `${shortDate(startIso)} – ${shortDate(endIso)}`;
}
function cashAmount(r) { return Number(r?.cash_revenue ?? r?.amount_paid ?? (r?.payment_status === "paid" ? r?.actual_price : 0)) || 0; }
function balanceAmount(r) { return Number(r?.balance_due ?? (r?.payment_status === "paid_partial" ? (Number(r?.actual_price || 0) - Number(r?.amount_paid || 0)) : (r?.payment_status === "unpaid" ? r?.actual_price : 0))) || 0; }

const PAYMENT_STATUSES = [
  { key: "unpaid",       label: "Unpaid",   color: "bg-shAccent/15 text-shAccent" },
  { key: "paid",         label: "Paid",     color: "bg-shPrimary/15 text-shPrimary" },
  { key: "paid_partial", label: "Partial",  color: "bg-amber-500/15 text-amber-300" },
  { key: "comped",       label: "Comped",   color: "bg-shSecondary/15 text-shSecondary" },
  { key: "refunded",     label: "Refunded", color: "bg-red-500/15 text-red-400" },
];

const PAYMENT_METHODS = ["cash", "card", "transfer", "credits", "other"];

export default function Income({ openCreateExpenseOnMount = false, onCreateConsumed = () => {} }) {
  const confirm = useConfirm();
  // Sprint 110di-51 — Top-level tabs. "transactions" is the existing
  // ledger/range/expenses view. "ar" is the new Accounts Receivable
  // (per-client tab / partial-pay summary) view.
  const [tab, setTab] = useState(() => {
    // Step 4C/4D-3 — dashboard chips deep-link here via the sessionStorage
    // handoff convention (see lib/schoolHq.js): "sales_tax" or "tax_center".
    try {
      const stored = sessionStorage.getItem(FINANCE_TARGET_KEY);
      if (stored === "sales_tax" || stored === "tax_center") {
        sessionStorage.removeItem(FINANCE_TARGET_KEY);
        return stored;
      }
    } catch { /* ignore */ }
    return screenTabFor("income") || "transactions";
  });
  useEffect(() => { clearScreenTab("income"); }, []);
  const [summary, setSummary] = useState(null);
  const [yearOverview, setYearOverview] = useState(null);  // persistent This Year card — gross/expenses/net, best month/week, vs last year
  const [unpaidOpen, setUnpaidOpen] = useState(false);
  const [refDate, setRefDate] = useState(todayISO());
  const [rangeSummary, setRangeSummary] = useState(null);
  const [rangePreset, setRangePreset] = useState("month"); // month | quarter | ytd | custom
  const [rangeStart, setRangeStart] = useState("");
  const [rangeEnd, setRangeEnd] = useState("");
  const [rows, setRows] = useState([]);
  const [services, setServices] = useState([]);
  const [dogs, setDogs] = useState([]);
  const [logOpen, setLogOpen] = useState(false);
  const [plBusy, setPlBusy] = useState(false);
  const [plMsg, setPlMsg] = useState("");
  const [filters, setFilters] = useState({ dog_id: "", service_id: "", payment_status: "", status: "" });
  const [showLegacy, setShowLegacy] = useState(false);
  const [groupByDate, setGroupByDate] = useState(true);  // Sprint 110dl — default ON, compact Month → Day
  const [search, setSearch] = useState("");
  const [savingId, setSavingId] = useState(null);
  const [editErr, setEditErr] = useState(""); // ephemeral toast-style error for inline edits
  const [correctionRow, setCorrectionRow] = useState(null);
  // Sprint 110eg-3 — Monthly P&L auto-email status (cron fires on the 1st)
  const [plAutoStatus, setPlAutoStatus] = useState(null);

  // ── Expenses (tracked in the same date range as the Range View above)
  const [expenses, setExpenses] = useState([]);
  const [expCategories, setExpCategories] = useState([]);
  const [expOpen, setExpOpen] = useState(false);
  const [expEditing, setExpEditing] = useState(null);
  // Phase 4 — global "+ New" menu reuses this exact same modal.
  useEffect(() => {
    if (openCreateExpenseOnMount) { setExpEditing(null); setExpOpen(true); onCreateConsumed(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Retail sales (external POS — flows into the same NET total above)
  const [retailSales, setRetailSales] = useState([]);
  const [retailCategories, setRetailCategories] = useState([]);
  const [retailOpen, setRetailOpen] = useState(false);
  // Sprint 110di-61 — Cash-register "Take Payment" modal (standalone).
  const [takePaymentOpen, setTakePaymentOpen] = useState(false);
  const [retailEditing, setRetailEditing] = useState(null);
  const [clients, setClients] = useState([]);

  const loadExpenses = useCallback(async () => {
    if (!rangeStart || !rangeEnd) return;
    try {
      const [{ data }, { data: cats }] = await Promise.all([
        api.get("/expenses", { params: { start_date: rangeStart, end_date: rangeEnd } }),
        api.get("/expenses/categories"),
      ]);
      setExpenses(data || []);
      setExpCategories(cats?.categories || []);
    } catch (e) { console.warn("expenses load failed", e); }
  }, [rangeStart, rangeEnd]);
  useEffect(() => { loadExpenses(); }, [loadExpenses]);

  const loadRetail = useCallback(async () => {
    if (!rangeStart || !rangeEnd) return;
    try {
      const [{ data }, { data: cats }] = await Promise.all([
        api.get("/retail-sales", { params: { start_date: rangeStart, end_date: rangeEnd } }),
        api.get("/retail-sales/categories"),
      ]);
      setRetailSales(data || []);
      setRetailCategories(cats?.categories || []);
    } catch (e) { console.warn("retail load failed", e); }
  }, [rangeStart, rangeEnd]);
  useEffect(() => { loadRetail(); }, [loadRetail]);

  // Clients list (loaded once) — used by the retail-sale modal to optionally tag a sale to a client
  useEffect(() => {
    api.get("/clients/options").then(r => setClients(r.data || [])).catch(()=>{});
  }, []);

  // Sprint 110eg-3 — Surface the monthly P&L auto-email status near the
  // "Email Me" button so the operator can see at-a-glance whether the
  // cron is configured and when the last email went out.
  useEffect(() => {
    api.get("/admin/pl-monthly-status").then(r => setPlAutoStatus(r.data)).catch(()=>{});
  }, []);

  // Persistent "This Year" card — always the current calendar year, no
  // range picker needed; it naturally starts comparing against last year
  // the moment the calendar flips.
  // Also re-pulled after a refund, adjustment, retail or expense change:
  // loaded only once, the monthly Revenue Trend bars and the This Year
  // totals kept the old number until the page was reopened (owner,
  // 2026-11-25: "the refund didn't lower the bar graph").
  const loadYearOverview = useCallback(() => {
    api.get("/transactions/year-overview").then(r => setYearOverview(r.data)).catch(()=>{});
  }, []);
  useEffect(() => { loadYearOverview(); }, [loadYearOverview]);

  const refreshAfterExpenseChange = () => {
    loadExpenses();
    loadYearOverview();
    // re-pull range summary so the Net tile updates
    if (rangeStart && rangeEnd) {
      api.get("/transactions/summary-range", { params: { start_date: rangeStart, end_date: rangeEnd } })
         .then(r => setRangeSummary(r.data))
         .catch(()=>{});
    }
  };

  const refreshAfterRetailChange = () => {
    loadRetail();
    loadYearOverview();
    if (rangeStart && rangeEnd) {
      api.get("/transactions/summary-range", { params: { start_date: rangeStart, end_date: rangeEnd } })
         .then(r => setRangeSummary(r.data))
         .catch(()=>{});
    }
    // weekly tile also needs a refresh so the retail count chip updates
    api.get("/transactions/weekly-summary", { params: { ref_date: refDate } })
       .then(r => setSummary(r.data))
       .catch(()=>{});
  };

  const removeExpense = async (e) => {
    if (!(await confirm({ title: "Remove expense?", body: `"${e.description}" on ${e.date} (${fmt(e.amount)}) will be permanently removed.`, confirmText: "Remove", tone: "danger" }))) return;
    try {
      await api.delete(`/expenses/${e.id}`);
      refreshAfterExpenseChange();
    } catch (err) { setEditErr(`Delete failed: ${err.response?.data?.detail || err.message}`); }
  };

  const removeRetail = async (r) => {
    if (!(await confirm({ title: "Remove retail sale?", body: `"${r.description}" on ${r.date} (${fmt(r.amount)}) will be permanently removed.`, confirmText: "Remove", tone: "danger" }))) return;
    try {
      await api.delete(`/retail-sales/${r.id}`);
      refreshAfterRetailChange();
    } catch (err) { setEditErr(`Delete failed: ${err.response?.data?.detail || err.message}`); }
  };

  const load = useCallback(async () => {
    // The list is the selected period, so an older month is not cut off by the newest-rows limit (audit #23).
    const period = rangeStart && rangeEnd ? { start_date: rangeStart, end_date: rangeEnd } : {};
    const [s, sum, svcs, ds] = await Promise.all([
      api.get("/transactions", { params: { revenue_only: !showLegacy, ...period } }),
      api.get("/transactions/weekly-summary", { params: { ref_date: refDate } }),
      api.get("/services"),
      api.get("/dogs"),
    ]);
    setRows(s.data); setSummary(sum.data); setServices(svcs.data); setDogs(ds.data);
  }, [refDate, showLegacy, rangeStart, rangeEnd]);
  useEffect(() => { load(); }, [load]);

  // Compute preset range start/end (Month / Quarter / YTD anchored to refDate)
  useEffect(() => {
    if (rangePreset === "custom") return;
    const d = parseLocalISO(refDate);
    let s, e;
    if (rangePreset === "month") {
      s = new Date(d.getFullYear(), d.getMonth(), 1);
      e = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    } else if (rangePreset === "quarter") {
      const qStart = Math.floor(d.getMonth() / 3) * 3;
      s = new Date(d.getFullYear(), qStart, 1);
      e = new Date(d.getFullYear(), qStart + 3, 0);
    } else if (rangePreset === "ytd") {
      s = new Date(d.getFullYear(), 0, 1);
      e = d;
    }
    setRangeStart(localISOFromDate(s));
    setRangeEnd(localISOFromDate(e));
  }, [rangePreset, refDate]);

  // Load range summary whenever range changes
  useEffect(() => {
    if (!rangeStart || !rangeEnd) return;
    let cancelled = false;
    api.get("/transactions/summary-range", { params: { start_date: rangeStart, end_date: rangeEnd } })
       .then(r => !cancelled && setRangeSummary(r.data))
       .catch(()=>{});
    return () => { cancelled = true; };
  }, [rangeStart, rangeEnd]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return rows.filter(r => {
      if (filters.dog_id && r.dog_id !== filters.dog_id) return false;
      if (filters.service_id && r.service_id !== filters.service_id) return false;
      if (filters.payment_status && r.payment_status !== filters.payment_status) return false;
      if (filters.status && r.status !== filters.status) return false;
      if (q && !(r.dog_name + " " + r.client_name + " " + (r.service_name||r.service_type||"")).toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, filters, search]);

  const exportCSV = () => {
    const header = ["date", "dog", "client", "service", "type", "actual_price", "cash_revenue", "balance_due", "status", "payment_status", "payment_method", "notes"];
    const lines = [header.join(",")];
    filtered.forEach(r => {
      const row = [
        r.date,
        r.dog_name, r.client_name,
        r.service_name || "",
        r.service_type || "",
        r.actual_price || 0,
        cashAmount(r),
        balanceAmount(r),
        r.status, r.payment_status || "", r.payment_method || "",
        (r.notes || "").replace(/"/g, "'"),
      ].map(v => `"${String(v ?? "")}"`).join(",");
      lines.push(row);
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `income_${todayISO()}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const inlineUpdate = async (r, patch) => {
    setSavingId(r.id);
    try {
      const { data } = await api.put(`/transactions/${r.id}`, patch);
      setRows(rs => rs.map(x => x.id === r.id ? { ...x, ...data } : x));
      const sum = await api.get("/transactions/weekly-summary", { params: { ref_date: refDate } });
      setSummary(sum.data);
      loadYearOverview();
    } catch (e) {
      setEditErr(`Update failed: ${e.response?.data?.detail || e.message}`);
      load();  // pull fresh values to revert local optimistic state
    } finally { setSavingId(null); }
  };

  const removeTxn = async (r) => {
    if (!(await confirm({ title: "Remove transaction?", body: `Transaction for ${r.dog_name} on ${r.date} will be permanently removed from your income log.`, confirmText: "Remove", tone: "danger" }))) return;
    try {
      await api.delete(`/transactions/${r.id}`);
      load();
      loadYearOverview();
    } catch (err) { setEditErr(`Delete failed: ${err.response?.data?.detail || err.message}`); }
  };

  const downloadPL = async () => {
    if (!rangeStart || !rangeEnd) { setPlMsg("Pick a date range first"); return; }
    setPlBusy(true); setPlMsg("");
    try {
      const res = await api.get("/reports/pl/pdf", {
        params: { start_date: rangeStart, end_date: rangeEnd },
        responseType: "blob",
      });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url; a.download = `PL_${rangeStart}_to_${rangeEnd}.pdf`; a.click();
      URL.revokeObjectURL(url);
      setPlMsg("Downloaded");
      setTimeout(()=>setPlMsg(""), 2500);
    } catch (e) {
      setPlMsg(`Download failed: ${e.response?.data?.detail || e.message}`);
    } finally { setPlBusy(false); }
  };

  const emailPL = async () => {
    if (!rangeStart || !rangeEnd) { setPlMsg("Pick a date range first"); return; }
    if (!(await confirm({ title: "Email P&L Report?", body: `Send a Profit & Loss PDF for ${rangeStart} → ${rangeEnd} to your admin notification email.`, confirmText: "Send", tone: "info" }))) return;
    setPlBusy(true); setPlMsg("");
    try {
      const { data } = await api.post("/reports/pl/email-now", null, {
        params: { start_date: rangeStart, end_date: rangeEnd },
      });
      setPlMsg(`Sent to ${data.to} · Net $${(data.net||0).toFixed(2)}`);
      setTimeout(()=>setPlMsg(""), 4000);
    } catch (e) {
      setPlMsg(`Email failed: ${e.response?.data?.detail || e.message}`);
    } finally { setPlBusy(false); }
  };

  return (
    <div className="space-y-6 animate-slide-in sh-finance-workspace" data-testid="income-screen">
      {editErr && (
        <div className="fixed top-4 right-4 z-[70] bg-red-500/95 text-shText px-4 py-2.5 rounded-lg shadow-xl flex items-center gap-2 animate-slide-in" data-testid="income-edit-err">
          <i className="fas fa-exclamation-triangle"/>
          <span className="text-[15px] font-bold">{editErr}</span>
          <button onClick={()=>setEditErr("")} className="ml-2 text-shText/80 hover:text-shText"><i className="fas fa-times"/></button>
        </div>
      )}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <PageHero
          eyebrow={{ icon: "fa-dollar-sign", text: "Money in, money out", color: "text-shPrimary" }}
          title="Income & Services."
          highlight="The cash story."
          subtitle="Weekly tally, transaction log, and quick service entry."
          testid="income-hero"
        />
      </div>
      <AdminTabs
        compact
        testid="income-tabs"
        value={tab}
        onChange={setTab}
        items={[
          { key: "transactions", label: "Transactions", icon: "fa-list", testid: "income-tab-transactions" },
          { key: "bills", label: "Bills", icon: "fa-calendar-check", testid: "income-tab-bills", accent: "orange" },
          { key: "bank", label: "Bank", icon: "fa-building-columns", testid: "income-tab-bank", accent: "orange" },
          { key: "ar", label: "Accounts Receivable", icon: "fa-file-invoice-dollar", testid: "income-tab-ar", accent: "orange" },
          { key: "sales_tax", label: "Sales Tax", icon: "fa-landmark", testid: "income-tab-sales-tax", accent: "orange" },
          { key: "tax_center", label: "Tax Center", icon: "fa-scale-balanced", testid: "income-tab-tax-center", accent: "orange" },
        ]}
      />
      {tab === "ar" ? (
        <AccountsReceivableTab />
      ) : tab === "bills" ? (
        <BillsTab onExpensesChanged={refreshAfterExpenseChange} />
      ) : tab === "bank" ? (
        <BankTab onExpensesChanged={refreshAfterExpenseChange} />
      ) : tab === "sales_tax" ? (
        <SalesTaxFilingTab />
      ) : tab === "tax_center" ? (
        <TaxCenterTab onOpenSalesTax={() => setTab("sales_tax")} />
      ) : (
      <>
      {plMsg && (
        <div className="bg-shSecondary/10 border border-shSecondary/30 text-shSecondary px-4 py-2 rounded text-[14px] font-black uppercase tracking-widest" data-testid="pl-status">
          <i className="fas fa-circle-info mr-2"/>{plMsg} · range {rangeStart} → {rangeEnd}
        </div>
      )}
      {/* Sprint 110eg-3 — Monthly P&L auto-email status indicator. */}
      {plAutoStatus && (
        <div
          className={`px-4 py-2 rounded text-[13px] font-black uppercase tracking-widest flex items-center gap-2 flex-wrap ${
            plAutoStatus.enabled
              ? "bg-shPrimary/10 border border-shPrimary/30 text-shPrimary"
              : "bg-shAccent/10 border border-shAccent/30 text-shAccent"
          }`}
          data-testid="pl-auto-status"
        >
          <i className={`fas ${plAutoStatus.enabled ? "fa-calendar-check" : "fa-triangle-exclamation"}`}/>
          {plAutoStatus.enabled ? (
            <>
              <span>Auto-email · ON</span>
              <span className="text-shTextMuted">·</span>
              <span className="normal-case text-shTextMuted">
                Fires the 1st of each month
                {plAutoStatus.admin_email && <> to <strong className="text-shText">{plAutoStatus.admin_email}</strong></>}
              </span>
              {plAutoStatus.last_sent_at && (
                <>
                  <span className="text-shTextMuted">·</span>
                  <span className="normal-case text-shTextMuted">
                    Last sent <strong className="text-shText">{plAutoStatus.last_sent_at.slice(0,10)}</strong>
                    {plAutoStatus.last_period_key && (
                      <> ({plAutoStatus.last_period_key.replace("pl:","")} · net ${(plAutoStatus.last_net||0).toFixed(2)})</>
                    )}
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="normal-case">Auto-email OFF — set <code>ADMIN_NOTIFICATION_EMAIL</code> and <code>RESEND_API_KEY</code> in backend env to enable.</span>
          )}
        </div>
      )}

      {/* Sidebar + main layout — the persistent glance (This Year, This Week)
          stays visible on the left while the chart and ledger get the room
          they need on the right, instead of one long stacked column. */}
      <div className="flex flex-col xl:flex-row gap-6 items-start" data-testid="income-layout">
      <div className="w-full xl:w-[360px] xl:shrink-0 flex flex-col gap-6" data-testid="income-sidebar">

      {/* This Year — gross/expenses/net */}
      {yearOverview && (
        <div className="bg-[#10151f] border border-shBorder rounded-xl p-5" data-testid="year-overview">
          <p className="text-[12px] font-black uppercase tracking-widest text-shTextMuted mb-3">This Year · {yearOverview.year}</p>
          <div className="divide-y divide-shBorder/60">
            <div className="flex items-baseline justify-between py-2.5">
              <span className="text-[14px] text-shText">Gross</span>
              <span className="text-[16px] font-black text-shPrimary whitespace-nowrap" data-testid="year-gross">{fmt(yearOverview.gross_total)}</span>
            </div>
            <div className="flex items-baseline justify-between py-2.5">
              <span className="text-[14px] text-shTextMuted">Expenses</span>
              <span className="text-[16px] font-black text-red-300 whitespace-nowrap" data-testid="year-expenses">({fmt(yearOverview.expenses_total)})</span>
            </div>
            <div className="flex items-baseline justify-between py-3 border-t-2 border-shBorder mt-1">
              <span className="text-[14px] font-black uppercase tracking-widest text-shText">Net</span>
              <span className={`text-[20px] font-black whitespace-nowrap ${(yearOverview.net_total ?? 0) >= 0 ? "text-shSecondary" : "text-red-400"}`} data-testid="year-net">
                {fmt(yearOverview.net_total)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Best Month / Best Week */}
      {yearOverview && (yearOverview.best_month || yearOverview.best_week) && (
        <div className="bg-[#10151f] border border-shBorder rounded-xl p-5">
          <div className="grid grid-cols-2 gap-4">
            <div data-testid="year-best-month">
              <p className="text-[11px] font-black uppercase tracking-widest text-shTextMuted mb-1"><i className="fas fa-trophy mr-1 text-shPrimary"/>Best Month</p>
              {yearOverview.best_month ? (
                <>
                  <p className="text-shText font-black text-[14px]">{yearOverview.best_month.label}</p>
                  <p className="text-[17px] font-black text-shPrimary">{fmt(yearOverview.best_month.total)}</p>
                </>
              ) : <p className="text-[13px] text-shTextMuted italic">No activity yet</p>}
            </div>
            <div data-testid="year-best-week">
              <p className="text-[11px] font-black uppercase tracking-widest text-shTextMuted mb-1"><i className="fas fa-trophy mr-1 text-shPrimary"/>Best Week</p>
              {yearOverview.best_week ? (
                <>
                  <p className="text-shText font-black text-[14px] whitespace-nowrap" title={`${yearOverview.best_week.week_start} → ${yearOverview.best_week.week_end}`}>
                    {weekRangeLabel(yearOverview.best_week.week_start, yearOverview.best_week.week_end)}
                  </p>
                  <p className="text-[17px] font-black text-shPrimary">{fmt(yearOverview.best_week.total)}</p>
                </>
              ) : <p className="text-[13px] text-shTextMuted italic">No activity yet</p>}
            </div>
          </div>
        </div>
      )}

      {/* vs Last Year */}
      {yearOverview?.prior_year && (
        <div className="bg-[#10151f] border border-shBorder rounded-xl p-5" data-testid="year-vs-last-year">
          <p className="text-[11px] font-black uppercase tracking-widest text-shTextMuted mb-3">
            vs {yearOverview.prior_year.year} (through {shortDate(yearOverview.prior_year.through)})
          </p>
          <div className="divide-y divide-shBorder/60">
            <div className="flex items-baseline justify-between py-2">
              <span className="text-[14px] text-shTextMuted">Gross</span>
              <span className="text-[16px] font-black text-shText whitespace-nowrap">
                {fmt(yearOverview.prior_year.gross_total)}
                {yearOverview.prior_year.gross_change_pct != null && (
                  <span className={`ml-1.5 text-[12px] ${yearOverview.prior_year.gross_change_pct >= 0 ? "text-shSecondary" : "text-red-400"}`}>
                    <i className={`fas fa-arrow-${yearOverview.prior_year.gross_change_pct >= 0 ? "up" : "down"}`}/> {Math.abs(yearOverview.prior_year.gross_change_pct)}%
                  </span>
                )}
              </span>
            </div>
            {/* Spending less than last year is the good direction, so the
                colours are flipped from Gross and Net: down is green. */}
            <div className="flex items-baseline justify-between py-2" data-testid="year-vs-last-year-expenses">
              <span className="text-[14px] text-shTextMuted">Expenses</span>
              <span className="text-[16px] font-black text-shText whitespace-nowrap">
                ({fmt(yearOverview.prior_year.expenses_total)})
                {yearOverview.prior_year.expenses_change_pct != null && (
                  <span className={`ml-1.5 text-[12px] ${yearOverview.prior_year.expenses_change_pct <= 0 ? "text-shSecondary" : "text-red-400"}`}>
                    <i className={`fas fa-arrow-${yearOverview.prior_year.expenses_change_pct >= 0 ? "up" : "down"}`}/> {Math.abs(yearOverview.prior_year.expenses_change_pct)}%
                  </span>
                )}
              </span>
            </div>
            <div className="flex items-baseline justify-between py-2">
              <span className="text-[14px] text-shTextMuted">Net</span>
              <span className="text-[16px] font-black text-shText whitespace-nowrap">
                {fmt(yearOverview.prior_year.net_total)}
                {yearOverview.prior_year.net_change_pct != null && (
                  <span className={`ml-1.5 text-[12px] ${yearOverview.prior_year.net_change_pct >= 0 ? "text-shSecondary" : "text-red-400"}`}>
                    <i className={`fas fa-arrow-${yearOverview.prior_year.net_change_pct >= 0 ? "up" : "down"}`}/> {Math.abs(yearOverview.prior_year.net_change_pct)}%
                  </span>
                )}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Weekly tally tiles */}
      {summary && (
        <div className="bg-[#10151f] border border-shAccent/20 rounded-xl p-5" data-testid="weekly-summary">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-4">
            <div>
              <p className="text-[15px] font-black uppercase tracking-widest text-shTextMuted">This Week (Mon–Sun)</p>
              <p className="text-shText font-black uppercase italic tracking-tight">{summary.week_start} → {summary.week_end}</p>
            </div>
            <div className="flex gap-2 items-center flex-wrap">
              <button onClick={()=>setRefDate(localISOFromDate(new Date(parseLocalISO(refDate).getTime() - 7*86400000)))}
                      className="bg-[var(--sh-card-base)] border border-shBorder px-3 py-1.5 rounded text-shTextMuted text-[14px] font-black hover:border-shSecondary">
                <i className="fas fa-chevron-left"/>
              </button>
              <input type="date" value={refDate} onChange={(e)=>setRefDate(e.target.value)} style={{colorScheme:"dark"}}
                     className="bg-[var(--sh-card-base)] border border-shBorder rounded p-1.5 text-shText text-sm" data-testid="weekly-ref-date" />
              <button onClick={()=>setRefDate(localISOFromDate(new Date(parseLocalISO(refDate).getTime() + 7*86400000)))}
                      className="bg-[var(--sh-card-base)] border border-shBorder px-3 py-1.5 rounded text-shTextMuted text-[14px] font-black hover:border-shSecondary">
                <i className="fas fa-chevron-right"/>
              </button>
              <button onClick={()=>setRefDate(todayISO())}
                      className="bg-[var(--sh-card-base)] border border-shBorder px-3 py-1.5 rounded text-shSecondary text-[14px] font-black uppercase tracking-widest hover:border-shSecondary">
                Today
              </button>
            </div>
          </div>
          <div className="divide-y divide-shBorder/60">
            <div className="flex items-baseline justify-between py-2.5" data-testid="tile-completed">
              <span className="text-[15px] text-shText">Completed</span>
              <span className="flex items-baseline gap-3">
                <span className="text-[12px] text-shTextMuted font-black uppercase tracking-widest">{summary.completed_count} transaction{summary.completed_count===1?"":"s"}</span>
                <span className="text-[17px] font-black text-shPrimary whitespace-nowrap">{fmt(summary.completed_total)}</span>
              </span>
            </div>
            <div className="flex items-baseline justify-between py-2.5">
              <span className="text-[15px] text-shTextMuted">Paid</span>
              <span className="text-[17px] font-black text-shSecondary">{fmt(summary.paid_total)}</span>
            </div>
            <div className="py-2.5">
              <button type="button" onClick={() => setUnpaidOpen(o => !o)} disabled={!summary.unpaid_detail?.length}
                      data-testid="unpaid-tile-toggle"
                      className="w-full flex items-baseline justify-between gap-3 text-left disabled:cursor-default">
                <div>
                  <p className="text-[15px] text-shAccent flex items-center gap-1.5">
                    Unpaid
                    {summary.unpaid_detail?.length > 0 && (
                      <i className={`fas fa-chevron-${unpaidOpen ? "up" : "down"} text-[10px] opacity-70`}/>
                    )}
                  </p>
                  {summary.ar_outstanding_total > 0 && (
                    <p className="text-[12px] text-shTextMuted">excl. {fmt(summary.ar_outstanding_total)} on {summary.ar_outstanding_count} client tab{summary.ar_outstanding_count===1?"":"s"}</p>
                  )}
                </div>
                <span className="text-[17px] font-black text-shAccent whitespace-nowrap">{fmt(summary.unpaid_total)}</span>
              </button>
              {unpaidOpen && summary.unpaid_detail?.length > 0 && (
                <div className="mt-2 space-y-1.5 bg-black/20 rounded-lg p-2.5" data-testid="unpaid-detail-list">
                  {summary.unpaid_detail.map(r => (
                    <div key={r.booking_id} className="flex items-center justify-between gap-2 text-[13px]" data-testid={`unpaid-detail-row-${r.booking_id}`}>
                      <span className="text-shText truncate">
                        {r.dog_name || "—"} <span className="text-shTextMuted">· {r.client_name || "—"}</span>
                        {r.billed_to && r.billed_to !== r.client_name && <span className="text-shTextMuted"> (billed to {r.billed_to})</span>}
                      </span>
                      <span className="text-shAccent font-black whitespace-nowrap">{fmt(r.amount)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-baseline justify-between py-2.5">
              <span className="text-[15px] text-shTextMuted">Booked (upcoming)</span>
              <span className="flex items-baseline gap-3">
                <span className="text-[12px] text-shTextMuted font-black uppercase tracking-widest">{summary.booked_count} session{summary.booked_count===1?"":"s"}</span>
                <span className="text-[17px] font-black text-shTextMuted whitespace-nowrap">{fmt(summary.booked_total)}</span>
              </span>
            </div>
          </div>
          {summary.by_service?.length > 0 && (() => {
            const active = summary.by_service.filter(b => Number(b.total) !== 0 || Number(b.count) !== 0);
            const inactive = summary.by_service.filter(b => !(Number(b.total) !== 0 || Number(b.count) !== 0));
            return (
              <div className="mt-4">
                <div className="grid grid-cols-[1fr_64px_96px] gap-2 text-[12px] font-black uppercase tracking-widest text-shTextMuted pb-1.5">
                  <span>Service</span><span className="text-right">Count</span><span className="text-right">Amount</span>
                </div>
                <div className="divide-y divide-shBorder/60">
                  {active.map(b => (
                    <div key={b.name} className="grid grid-cols-[1fr_64px_96px] gap-2 py-2">
                      <span className="text-[14px] font-black text-shText">{b.name}</span>
                      <span className="text-[14px] text-shTextMuted text-right">{b.count}</span>
                      <span className="text-[14px] font-black text-shText text-right">{fmt(b.total)}</span>
                    </div>
                  ))}
                  {inactive.length > 0 && (
                    <div className="py-2 text-[13px] text-shTextMuted italic">
                      &mdash; {inactive.length} service{inactive.length===1?"":"s"}, no activity this week &mdash;
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* Quick actions — moved down from the page header so the sidebar
          reads as one glanceable command strip (owner request). */}
      <div className="flex flex-col gap-2" data-testid="income-quick-actions">
        <button onClick={()=>setLogOpen(true)} data-testid="income-log-service-btn"
                className="bg-shPrimary text-bgHeader px-4 py-3 rounded-lg text-[13px] font-black uppercase tracking-widest hover:bg-shPrimary/90 transition">
          <i className="fas fa-plus mr-1.5"/>Log Service
        </button>
        <button onClick={()=>{ setRetailEditing(null); setRetailOpen(true); }} data-testid="retail-add-btn"
                className="bg-purple-500/20 text-purple-300 border border-purple-500/40 px-4 py-3 rounded-lg text-[13px] font-black uppercase tracking-widest hover:bg-purple-500/30 transition">
          <i className="fas fa-bag-shopping mr-1.5"/>Log Retail Sale
        </button>
        <button onClick={downloadPL} disabled={plBusy} data-testid="pl-download-btn"
                className="bg-[#10151f] border border-shSecondary/40 text-shSecondary px-4 py-3 rounded-lg text-[13px] font-black uppercase tracking-widest hover:bg-shSecondary/10 disabled:opacity-50 transition">
          <i className={`fas ${plBusy ? "fa-spinner fa-spin" : "fa-file-pdf"} mr-1.5`}/>P&L PDF
        </button>
        <button onClick={emailPL} disabled={plBusy} data-testid="pl-email-btn"
                className="bg-[#10151f] border border-shAccent/40 text-shAccent px-4 py-3 rounded-lg text-[13px] font-black uppercase tracking-widest hover:bg-shAccent/10 disabled:opacity-50 transition">
          <i className="fas fa-envelope mr-1.5"/>Email Me
        </button>
        <button onClick={exportCSV} data-testid="income-export-csv"
                className="bg-[#10151f] border border-shBorder text-gray-200 px-4 py-3 rounded-lg text-[13px] font-black uppercase tracking-widest hover:border-shSecondary transition">
          <i className="fas fa-file-csv mr-1.5"/>Export CSV
        </button>
      </div>

      </div>
      <div className="flex-1 min-w-0 flex flex-col gap-6" data-testid="income-main">

      {/* Revenue Trend — the whole year's shape at a glance, every month a
          bar (quiet ones included), separate from the drill-down range view
          below which is necessarily sparse early in a day/week/month. */}
      {yearOverview?.by_month?.length > 0 && (
        <div className="bg-[#10151f] border border-shAccent/20 rounded-xl p-5" data-testid="revenue-trend">
          <p className="text-[15px] font-black uppercase tracking-widest text-shTextMuted mb-4">Revenue Trend — {yearOverview.year}</p>
          <MonthlyBarChart points={yearOverview.by_month} currentMonth={yearOverview.end_date === todayISO() ? yearOverview.end_date.slice(0, 7) : null} />
        </div>
      )}

      {/* Expense Trend — same heat-map bar chart as Revenue Trend, just fed
          expenses_by_month instead. A hot (red) month here is an expense
          spike worth a second look, not "good performance" like on revenue. */}
      {yearOverview?.expenses_by_month?.length > 0 && (
        <div className="bg-[#10151f] border border-red-500/20 rounded-xl p-5" data-testid="expense-trend">
          <p className="text-[15px] font-black uppercase tracking-widest text-shTextMuted mb-4">Expense Trend — {yearOverview.year}</p>
          <MonthlyBarChart points={yearOverview.expenses_by_month} currentMonth={yearOverview.end_date === todayISO() ? yearOverview.end_date.slice(0, 7) : null} />
        </div>
      )}

      {/* Range view (month / quarter / YTD / custom) */}
      {rangeSummary && (
        <div className="bg-[#10151f] border border-shAccent/20 rounded-xl p-5" data-testid="range-summary">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-4">
            <div>
              <p className="text-[15px] font-black uppercase tracking-widest text-shTextMuted">Longer-Range View</p>
              <p className="text-shText font-black uppercase italic tracking-tight">{rangeStart} → {rangeEnd}</p>
            </div>
            <div className="flex flex-wrap gap-1">
              {["month","quarter","ytd","custom"].map(k => (
                <button key={k} onClick={()=>setRangePreset(k)} data-testid={`range-preset-${k}`}
                        className={`px-3 py-1.5 rounded text-[14px] font-black uppercase tracking-widest ${rangePreset===k?"bg-shSecondary text-shText":"bg-[var(--sh-card-base)] text-shTextMuted border border-shBorder hover:border-shSecondary"}`}>
                  {k === "ytd" ? "YTD" : k}
                </button>
              ))}
            </div>
          </div>
          {rangePreset === "custom" && (
            <div className="flex gap-2 mb-4">
              <input type="date" value={rangeStart} onChange={(e)=>setRangeStart(e.target.value)} style={{colorScheme:"dark"}}
                     className="bg-[var(--sh-card-base)] border border-shBorder rounded p-1.5 text-shText text-sm" />
              <span className="text-shTextMuted self-center">to</span>
              <input type="date" value={rangeEnd} onChange={(e)=>setRangeEnd(e.target.value)} style={{colorScheme:"dark"}}
                     className="bg-[var(--sh-card-base)] border border-shBorder rounded p-1.5 text-shText text-sm" />
            </div>
          )}
          <div className="divide-y divide-shBorder/60 mb-4">
            {/* RH1 — this is BUSINESS revenue: collected Ohio sales tax is a
                pass-through liability and is reported separately, never here. */}
            <div className="flex items-baseline justify-between py-2.5 gap-3">
              <div>
                <p className="text-[15px] text-shText">Business Revenue</p>
                <p className="text-[12px] text-shTextMuted">
                  {Number(rangeSummary.sales_tax_collected || 0) > 0
                    ? `Services · Training · Retail · Packs — excludes ${fmt(rangeSummary.sales_tax_collected)} sales tax collected for Ohio`
                    : "Services · Training · Retail · Packs"}
                </p>
              </div>
              <span className="text-[17px] font-black text-shPrimary whitespace-nowrap">{fmt(rangeSummary.completed_total)}</span>
            </div>
            <div className="flex items-baseline justify-between py-2.5">
              <span className="text-[15px] text-shTextMuted">Expenses <span className="text-[12px]">&middot; {rangeSummary.expense_count || 0} item{rangeSummary.expense_count===1?"":"s"}</span></span>
              <span className="text-[17px] font-black text-red-300 whitespace-nowrap">({fmt(rangeSummary.expenses_total || 0)})</span>
            </div>
            <div className="flex items-baseline justify-between py-2.5">
              <span className="text-[15px] text-shTextMuted">Labor <span className="text-[12px]">&middot; {rangeSummary.labor_burden ? `${fmt(rangeSummary.labor_gross)} + ${fmt(rangeSummary.labor_burden)} taxes` : "no clocked hours"}</span></span>
              <span className="text-[17px] font-black text-shAccent whitespace-nowrap">({fmt(rangeSummary.labor_total || 0)})</span>
            </div>
            <div className="flex items-baseline justify-between py-3 border-t-2 border-shBorder mt-1">
              <span className="text-[16px] font-black uppercase tracking-widest text-shText">Net (after labor)</span>
              <span className={`text-[24px] font-black whitespace-nowrap ${(rangeSummary.net_total ?? 0) >= 0 ? "text-shSecondary" : "text-red-400"}`}>{fmt(rangeSummary.net_total ?? rangeSummary.completed_total)}</span>
            </div>
            <div className="flex items-baseline justify-between py-2">
              <span className="text-[13px] text-shTextMuted">Avg / day (active-day average)</span>
              <span className="text-[14px] font-black text-shTextMuted whitespace-nowrap">{fmt(rangeSummary.completed_total / Math.max(rangeSummary.by_day?.length || 1, 1))}</span>
            </div>
          </div>
          {/* Sprint 110cz — removed Credits Redeemed range-view chip; the
              all-in-one Income tile + breakdown shows the full picture now. */}
          {rangeSummary.by_day?.length > 0 && <DailyBarChart points={rangeSummary.by_day} />}
        </div>
      )}

      {/* Retail Sales (external POS) — date range matches Range View above */}
      <div className="bg-[#10151f] border border-shAccent/20 rounded-xl p-5" data-testid="retail-card">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-4">
          <div>
            <h4 className="text-sm font-black text-purple-300 uppercase tracking-widest"><i className="fas fa-bag-shopping mr-2"/>Retail Sales</h4>
            <p className="text-[14px] text-shTextMuted mt-1">External POS revenue · logged in <span className="text-shTextMuted font-black">{rangeStart} → {rangeEnd}</span> · added to gross above.</p>
          </div>
          <button onClick={()=>{ setRetailEditing(null); setRetailOpen(true); }} data-testid="retail-add-btn-card"
                  className="bg-purple-500/20 text-purple-300 border border-purple-500/40 px-4 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:bg-purple-500/30">
            <i className="fas fa-plus mr-1.5"/>Log Sale
          </button>
          {/* Sprint 110di-61 — Standalone "Take Payment" entry point. */}
          <button onClick={()=>setTakePaymentOpen(true)} data-testid="take-payment-open-btn"
                  className="bg-shPrimary/20 text-shPrimary border border-shPrimary/40 px-4 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:bg-shPrimary/30 ml-2">
            <i className="fas fa-cash-register mr-1.5"/>Take Payment
          </button>
        </div>
        {retailSales.length === 0 ? (
          <div className="text-center py-6 text-shTextMuted text-[15px]">
            <i className="fas fa-bag-shopping text-2xl mb-2 block opacity-40"/>
            No retail sales logged in this range.
          </div>
        ) : (
          <CollapsibleDateGroups
            rows={retailSales}
            getDate={(r) => r.date}
            getAmount={(r) => Number(r.amount) || 0}
            fmtAmount={(n) => fmt(n)}
            compact
            testid="retail-groups"
            emptyText="No retail sales logged in this range."
            renderRow={(r) => (
              <div key={r.id} className="bg-[var(--sh-card-base)]/40 border border-shBorder/40 rounded px-3 py-2 flex items-start gap-3" data-testid={`retail-row-${r.id}`}>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-black text-shText truncate">{r.description}</p>
                  <p className="text-[12px] text-shTextMuted font-black uppercase tracking-widest mt-0.5">
                    {r.category || "—"} · <span className="capitalize">{r.payment_method || "—"}</span>
                    {r.client_name && <> · <span className="text-purple-300">{r.client_name}</span></>}
                  </p>
                </div>
                <span className="text-sm font-black text-purple-300 whitespace-nowrap">+{fmt(r.amount)}</span>
                <div className="flex gap-2 shrink-0">
                  {r.system ? (
                    // The register, a payment or the Shop wrote this: it changes from its own screen.
                    <span className="text-[10px] font-black uppercase tracking-widest text-shTextMuted self-center" data-testid={`retail-system-${r.id}`}>Register / payments</span>
                  ) : (<>
                    <button onClick={()=>{ setRetailEditing(r); setRetailOpen(true); }} className="text-[14px] text-shTextMuted hover:text-shSecondary p-1" data-testid={`retail-edit-${r.id}`}><i className="fas fa-pen"/></button>
                    <button onClick={()=>removeRetail(r)} className="text-[14px] text-shTextMuted hover:text-red-400 p-1" data-testid={`retail-delete-${r.id}`}><i className="fas fa-trash"/></button>
                  </>)}
                </div>
              </div>
            )}
          />
        )}
      </div>

      {retailOpen && (
        <RetailSaleModal sale={retailEditing}
                         categories={retailCategories}
                         clients={clients}
                         onClose={()=>{ setRetailOpen(false); setRetailEditing(null); }}
                         onSaved={()=>{ setRetailOpen(false); setRetailEditing(null); refreshAfterRetailChange(); }}
                         onError={(msg)=>setEditErr(msg)} />
      )}

      {/* Expenses (date range matches Range View above) */}
      <div className="bg-[#10151f] border border-shBorder rounded-xl p-5" data-testid="expenses-card">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-4">
          <div>
            <h4 className="text-sm font-black text-red-300 uppercase tracking-widest"><i className="fas fa-receipt mr-2"/>Expenses</h4>
            <p className="text-[14px] text-shTextMuted mt-1">Logged in <span className="text-shTextMuted font-black">{rangeStart} → {rangeEnd}</span> · subtracted from gross to show NET above.</p>
          </div>
          <button onClick={()=>{ setExpEditing(null); setExpOpen(true); }} data-testid="expense-add-btn"
                  className="bg-red-500/20 text-red-300 border border-red-500/40 px-4 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:bg-red-500/30">
            <i className="fas fa-plus mr-1.5"/>Add Expense
          </button>
        </div>
        {expenses.length === 0 ? (
          <div className="text-center py-6 text-shTextMuted text-[15px]">
            <i className="fas fa-receipt text-2xl mb-2 block opacity-40"/>
            No expenses logged in this range.
          </div>
        ) : (
          <CollapsibleDateGroups
            rows={expenses}
            getDate={(e) => e.date}
            getAmount={(e) => -Math.abs(Number(e.amount) || 0)}
            fmtAmount={(n) => n === 0 ? "—" : `${n < 0 ? "−" : ""}${fmt(Math.abs(n))}`}
            compact
            testid="expenses-groups"
            emptyText="No expenses logged in this range."
            renderRow={(e) => (
              <div key={e.id} className="bg-[var(--sh-card-base)]/40 border border-shBorder/40 rounded px-3 py-2 flex items-start gap-3" data-testid={`expense-row-${e.id}`}>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-black text-shText truncate flex items-center gap-2">
                    {e.description}
                    {e.receipt_image && (
                      <span className="inline-flex items-center gap-1 bg-shPrimary/15 text-shPrimary px-1.5 py-0.5 rounded text-[10px] uppercase tracking-widest font-black" title="Receipt attached">
                        <i className="fas fa-paperclip"/>RCPT
                      </span>
                    )}
                  </p>
                  <p className="text-[12px] text-shTextMuted font-black uppercase tracking-widest mt-0.5">
                    {e.category || "—"} · <span className="capitalize">{e.payment_method || "—"}</span>
                  </p>
                </div>
                <span className="text-sm font-black text-red-300 whitespace-nowrap">−{fmt(e.amount)}</span>
                <div className="flex gap-2 shrink-0">
                  <button onClick={()=>{ setExpEditing(e); setExpOpen(true); }} className="text-[14px] text-shTextMuted hover:text-shSecondary p-1" data-testid={`expense-edit-${e.id}`}><i className="fas fa-pen"/></button>
                  <button onClick={()=>removeExpense(e)} className="text-[14px] text-shTextMuted hover:text-red-400 p-1" data-testid={`expense-delete-${e.id}`}><i className="fas fa-trash"/></button>
                </div>
              </div>
            )}
          />
        )}
      </div>

      {expOpen && (
        <ExpenseModal expense={expEditing}
                      categories={expCategories}
                      onClose={()=>{ setExpOpen(false); setExpEditing(null); }}
                      onSaved={()=>{ setExpOpen(false); setExpEditing(null); refreshAfterExpenseChange(); }}
                      onError={(msg)=>setEditErr(msg)} />
      )}

      {/* Filters */}
      <div className="flex flex-wrap gap-2 items-center">
        <input value={search} onChange={(e)=>setSearch(e.target.value)} placeholder="Search dog, client, service…" data-testid="income-search"
               className="flex-1 min-w-[180px] bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
        <select value={filters.dog_id} onChange={(e)=>setFilters({...filters, dog_id: e.target.value})}
                className="bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
          <option value="">All dogs</option>
          {dogs.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select value={filters.service_id} onChange={(e)=>setFilters({...filters, service_id: e.target.value})}
                className="bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
          <option value="">All services</option>
          {services.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select value={filters.payment_status} onChange={(e)=>setFilters({...filters, payment_status: e.target.value})}
                className="bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
          <option value="">All payment</option>
          {PAYMENT_STATUSES.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
        </select>
        <select value={filters.status} onChange={(e)=>setFilters({...filters, status: e.target.value})}
                className="bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
          <option value="">All status</option>
          <option value="pending">Pending</option>
          <option value="approved">Approved</option>
          <option value="completed">Completed</option>
        </select>
        <label className="flex items-center gap-2 text-[14px] font-black uppercase tracking-widest text-shTextMuted cursor-pointer hover:text-shSecondary">
          <input type="checkbox" checked={showLegacy} onChange={(e)=>setShowLegacy(e.target.checked)} data-testid="show-legacy-toggle"
                 className="w-4 h-4 accent-shSecondary" />
          Include unpriced
        </label>
        <label className="flex items-center gap-2 text-[14px] font-black uppercase tracking-widest text-shTextMuted cursor-pointer hover:text-shPrimary">
          <input type="checkbox" checked={groupByDate} onChange={(e)=>setGroupByDate(e.target.checked)} data-testid="group-by-date-toggle"
                 className="w-4 h-4 accent-shPrimary" />
          <i className="fas fa-layer-group"/> Group by date
        </label>
      </div>

      {/* Spreadsheet table OR grouped-by-date view */}
      {groupByDate ? (
        <div className="bg-[#10151f] border border-shBorder rounded-xl p-4" data-testid="income-grouped">
          <CollapsibleDateGroups
            rows={filtered}
            getDate={(r) => r.date}
            getAmount={(r) => cashAmount(r)}
            fmtAmount={(n) => fmt(n)}
            compact
            testid="income-groups"
            emptyText="No transactions match these filters."
            renderRow={(r) => {
              const ps = PAYMENT_STATUSES.find(p => p.key === r.payment_status);
              return (
                <div key={r.id} className="bg-[var(--sh-card-base)]/40 border border-shBorder/40 rounded px-3 py-2 flex items-start gap-3" data-testid={`income-grouped-row-${r.id}`}>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-black text-shText truncate">{r.dog_name} <span className="text-shTextMuted font-normal">· {r.client_name}</span></p>
                    <p className="text-[12px] text-shTextMuted font-black uppercase tracking-widest mt-0.5">
                      {r.service_name || r.service_type || "—"} · <span className="capitalize">{r.payment_method || "—"}</span>
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="flex items-center justify-end gap-2">
                      {ps && <span className={`text-[12px] font-black uppercase tracking-widest px-2 py-0.5 rounded ${ps.color}`}>{ps.label}</span>}
                      <span className="text-sm font-black text-shPrimary whitespace-nowrap">{fmt(cashAmount(r))}</span>
                    </div>
                    {Number(r.financial_refund_total || 0) > 0 && (
                      <p className="text-[11px] text-shTextMuted font-black uppercase tracking-widest mt-1">
                        refunded {fmt(r.financial_refund_total)}
                      </p>
                    )}
                    {r.financial_locked && (
                      <button onClick={()=>setCorrectionRow(r)} className="text-shAccent hover:text-shText mt-1" title="Adjust locked financial record">
                        <i className="fas fa-shield-halved mr-1"/><span className="text-[11px] uppercase tracking-widest font-black">Adjust</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            }}
          />
        </div>
      ) : (
      <div className="bg-[#10151f] border border-shBorder rounded-xl overflow-hidden" data-testid="income-table">
        <div className="overflow-x-auto">
          <table className="w-full text-[15px]">
            <thead className="bg-[var(--sh-card-base)] border-b border-shBorder text-[13px] font-black uppercase tracking-widest text-shTextMuted">
              <tr>
                <th className="px-3 py-2 text-left">Date</th>
                <th className="px-3 py-2 text-left">Dog · Client</th>
                <th className="px-3 py-2 text-left">Service</th>
                <th className="px-3 py-2 text-right">Charged / Cash</th>
                <th className="px-3 py-2 text-center">Status</th>
                <th className="px-3 py-2 text-center">Payment</th>
                <th className="px-3 py-2 text-center">Method</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr><td colSpan="8" className="text-center text-shTextMuted text-[14px] uppercase font-black tracking-widest py-10">No transactions match these filters.</td></tr>
              )}
              {filtered.map(r => {
                const ps = PAYMENT_STATUSES.find(p => p.key === r.payment_status);
                return (
                  <tr key={r.id} className="border-b border-shBorder/40 hover:bg-[var(--sh-card-base)]/50" data-testid={`txn-row-${r.id}`}>
                    <td className="px-3 py-2 text-shTextMuted">{r.date}</td>
                    <td className="px-3 py-2">
                      <p className="text-shText font-black">{r.dog_name}</p>
                      <p className="text-[13px] text-shTextMuted">{r.client_name}</p>
                    </td>
                    <td className="px-3 py-2">
                      <select value={r.service_id || ""} disabled={!!r.financial_locked} onChange={(e)=>{ if (e.target.value) inlineUpdate(r, { service_id: e.target.value }); }}
                              title={r.financial_locked ? "Locked after checkout" : "Change service"}
                              className="bg-[var(--sh-card-base)] border border-shBorder rounded p-1 text-[14px] text-shTextMuted max-w-[150px] disabled:opacity-60 disabled:cursor-not-allowed">
                        <option value="" disabled>— select service —</option>
                        {services.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                      {!r.service_id && r.service_type && (
                        <p className="text-[12px] text-shTextMuted mt-0.5 uppercase">legacy · {r.service_type}</p>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <input type="number" step="0.01" defaultValue={r.actual_price || 0} disabled={!!r.financial_locked}
                             title={r.financial_locked ? "Locked after checkout — use Adjust" : "Edit price"}
                             onBlur={(e)=>{
                               const v = parseFloat(e.target.value) || 0;
                               if (v !== (r.actual_price || 0)) inlineUpdate(r, { actual_price: v });
                             }}
                             data-testid={`txn-price-${r.id}`}
                             className="w-20 bg-[var(--sh-card-base)] border border-shBorder rounded p-1 text-right text-shPrimary font-black text-[15px] disabled:opacity-60 disabled:cursor-not-allowed" />
                      <p className="text-[11px] text-shTextMuted font-black uppercase tracking-widest mt-1">
                        cash {fmt(cashAmount(r))}{balanceAmount(r) > 0 ? ` · due ${fmt(balanceAmount(r))}` : ""}{Number(r.financial_refund_total || 0) > 0 ? ` · refunded ${fmt(r.financial_refund_total)}` : ""}
                      </p>
                    </td>
                    <td className="px-3 py-2 text-center">
                      <span className={`text-[13px] font-black uppercase tracking-widest px-2 py-0.5 rounded ${r.status==="completed"?"bg-shPrimary/15 text-shPrimary":r.status==="approved"?"bg-shSecondary/15 text-shSecondary":"bg-shAccent/15 text-shAccent"}`}>{r.status}</span>
                    </td>
                    <td className="px-3 py-2 text-center">
                      <select value={r.payment_status || ""} disabled={!!r.financial_locked} onChange={(e)=>inlineUpdate(r, { payment_status: e.target.value })}
                              data-testid={`txn-payment-${r.id}`}
                              className={`text-[13px] font-black uppercase tracking-widest rounded px-2 py-0.5 ${ps?.color || "bg-[var(--sh-card-base)] text-shTextMuted"} border border-shBorder disabled:opacity-60 disabled:cursor-not-allowed`}>
                        <option value="">— set —</option>
                        {PAYMENT_STATUSES.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2 text-center">
                      <select value={r.payment_method || ""} disabled={!!r.financial_locked} onChange={(e)=>inlineUpdate(r, { payment_method: e.target.value })}
                              className="bg-[var(--sh-card-base)] border border-shBorder rounded p-1 text-[14px] text-shTextMuted disabled:opacity-60 disabled:cursor-not-allowed">
                        <option value="">—</option>
                        {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2 text-right">
                      {savingId === r.id ? <i className="fas fa-spinner fa-spin text-shTextMuted text-[14px]"/> : r.financial_locked ? (
                        <button onClick={()=>setCorrectionRow(r)} className="text-shAccent hover:text-shText px-2" title="Adjust locked financial record">
                          <i className="fas fa-shield-halved mr-1"/><span className="text-[11px] uppercase tracking-widest font-black">Adjust</span>
                        </button>
                      ) : (
                        <button onClick={()=>removeTxn(r)} className="text-shTextMuted hover:text-red-400 px-2" title="Remove transaction">
                          <i className="fas fa-trash text-[14px]"/>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {filtered.length > 0 && (
              <tfoot className="bg-[var(--sh-card-base)] border-t border-shBorder">
                <tr>
                  <td colSpan="3" className="px-3 py-2 text-[13px] font-black uppercase tracking-widest text-shTextMuted">{filtered.length} rows</td>
                  <td className="px-3 py-2 text-right text-shPrimary font-black text-[15px]">
                    {fmt(filtered.reduce((sum, r) => sum + cashAmount(r), 0))}
                  </td>
                  <td colSpan="4"></td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>
      )}

      </div>
      </div>

      {logOpen && <LogServiceModal onClose={()=>setLogOpen(false)} onSaved={() => { load(); loadYearOverview(); }} dogs={dogs} services={services} />}
      {takePaymentOpen && (
        <TakePaymentModal onClose={()=>setTakePaymentOpen(false)}
                          onSuccess={()=>{ setTakePaymentOpen(false); refreshAfterRetailChange(); }} />
      )}
      {correctionRow && (
        <FinancialCorrectionModal
          booking={correctionRow}
          onClose={()=>setCorrectionRow(null)}
          onSaved={()=>{ setCorrectionRow(null); load(); refreshAfterRetailChange(); }}
        />
      )}
      </>
      )}
    </div>
  );
}

// Heat-map coloring: light blue (lowest in the set) grading smoothly up
// through cyan/green/yellow/orange to bright red (highest). Zero-value bars
// stay a neutral "no data" grey rather than joining the cold end of the
// scale — a quiet month isn't the "coldest" dollar amount, it's no amount.
export function heatColor(value, min, max) {
  if (!(value > 0)) return null;
  const t = max === min ? 1 : (value - min) / (max - min); // 0 (coldest) → 1 (hottest)
  const hue = 215 - t * 215; // 215° light blue → 0° red
  const sat = 85;
  const light = 58 - t * 8; // slightly deeper toward the red end for contrast
  return `hsl(${hue}, ${sat}%, ${light}%)`;
}

export function heatRange(points, valueOf) {
  const vals = points.map(valueOf).filter((v) => v > 0);
  if (!vals.length) return { min: 0, max: 0 };
  return { min: Math.min(...vals), max: Math.max(...vals) };
}

function DailyBarChart({ points }) {
  if (!points || points.length === 0) return null;
  const max = Math.max(...points.map(p => p.total), 1);
  const peakIdx = points.reduce((best, p, i) => p.total > points[best].total ? i : best, 0);
  const { min: heatMin, max: heatMax } = heatRange(points, (p) => p.total);
  return (
    <div className="bg-[#10151f] border border-shBorder rounded-lg p-4" data-testid="daily-bar-chart">
      {/* justify-center + a per-bar max-width keep a sparse range (e.g. two
          days into a fresh month) from stretching into one giant block —
          bars only grow to fill the row once there are enough of them. */}
      <div className="flex items-end justify-center gap-[3px] h-56 overflow-x-auto pt-6">
        {points.map((p, i) => {
          const h = Math.max((p.total / max) * 100, 2);
          const isPeak = i === peakIdx && p.total > 0;
          const color = heatColor(p.total, heatMin, heatMax);
          return (
            <div key={p.date} className="flex-1 max-w-[44px] min-w-[6px] h-full flex flex-col justify-end items-center group relative" title={`${p.date} · $${p.total.toFixed(2)}`}>
              {isPeak && (
                <span className="absolute -top-5 text-[11px] font-black text-shPrimary whitespace-nowrap">{fmt(p.total)}</span>
              )}
              <div
                className="w-full transition rounded-t-md"
                style={{ height: `${h}%`, background: color || "#1c2430" }}
              />
            </div>
          );
        })}
      </div>
      <div className="flex justify-between mt-3 pt-3 border-t border-shBorder/60 text-[12px] text-shTextMuted font-black uppercase tracking-widest">
        <span>{points[0]?.date}</span>
        <span>{points.length} days w/ revenue</span>
        <span>{points[points.length - 1]?.date}</span>
      </div>
    </div>
  );
}

// The year's shape at a glance — one bar per month (quiet months included
// as $0, never dropped), every bar labeled since there are at most 12.
// "$1,550" — a compact dollar label with no cents, for a narrow bar column
// where fmt()'s full "$1550.00" would crowd 11-12 of these in a row.
function compactFmt(n) { return `$${Math.round(Number(n) || 0).toLocaleString()}`; }

export function MonthlyBarChart({ points, currentMonth }) {
  if (!points || points.length === 0) return null;
  const max = Math.max(...points.map(p => p.total), 1);
  const { min: heatMin, max: heatMax } = heatRange(points, (p) => p.total);
  return (
    <div data-testid="monthly-bar-chart">
      <div className="flex items-end justify-center gap-3 h-56 pt-7">
        {points.map((p) => {
          const h = Math.max((p.total / max) * 100, 2);
          const isCurrent = p.month === currentMonth;
          const color = heatColor(p.total, heatMin, heatMax);
          const labelColor = isCurrent ? "text-shSecondary" : "text-shTextMuted";
          return (
            <div key={p.month} className="flex-1 max-w-[64px] h-full flex flex-col justify-end items-center group relative" title={`${p.label} · $${p.total.toFixed(2)}`}>
              <span className={`absolute -top-5 text-[10px] font-black whitespace-nowrap ${labelColor}`}>{compactFmt(p.total)}</span>
              {/* Current month keeps a ring so "today" stays findable even
                  when its heat color blends in with a neighboring bar. */}
              <div
                className={`w-full transition rounded-t-md ${isCurrent ? "ring-2 ring-shSecondary ring-inset" : ""}`}
                style={{ height: `${h}%`, background: color || "#1c2430" }}
              />
            </div>
          );
        })}
      </div>
      <div className="flex justify-center gap-3 mt-3 pt-3 border-t border-shBorder/60">
        {points.map(p => (
          <span key={p.month} className={`flex-1 max-w-[64px] text-center text-[12px] font-black uppercase tracking-widest ${p.month === currentMonth ? "text-shSecondary" : "text-shTextMuted"}`}>{p.label}</span>
        ))}
      </div>
    </div>
  );
}

function LogServiceModal({ onClose, onSaved, dogs, services }) {
  const [form, setForm] = useState({
    dog_id: dogs[0]?.id || "",
    service_id: services[0]?.id || "",
    date: todayISO(),
    actual_price: services[0]?.base_price || 0,
    notes: "",
    status: "completed",
    payment_status: "paid",
    payment_method: "cash",
  });
  const [dogQuery, setDogQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const dogResults = dogQuery.trim()
    ? dogs.filter(d => (d.name + " " + (d.breed||"")).toLowerCase().includes(dogQuery.toLowerCase())).slice(0, 8)
    : [];

  const onServiceChange = (sid) => {
    const svc = services.find(s => s.id === sid);
    setForm({ ...form, service_id: sid, actual_price: svc?.base_price || 0 });
  };

  const save = async () => {
    setBusy(true); setErr("");
    try {
      await api.post("/transactions", form);
      onSaved?.();
      onClose?.();
    } catch (e) {
      setErr(e.response?.data?.detail || "Save failed");
    } finally { setBusy(false); }
  };

  const selectedDog = dogs.find(d => d.id === form.dog_id);

  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl w-full max-w-lg p-6 shadow-2xl" onClick={(e)=>e.stopPropagation()} data-testid="log-service-modal">
        <h4 className="text-lg font-black text-shText uppercase italic tracking-tight mb-4">Log a Service</h4>
        <div className="space-y-3">
          <div>
            <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Dog</label>
            <div className="relative">
              <input value={dogQuery || selectedDog?.name || ""} onChange={(e)=>{setDogQuery(e.target.value); setForm({...form, dog_id: ""});}}
                     placeholder="Type to search…" data-testid="log-dog-search"
                     className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
              {dogResults.length > 0 && (
                <div className="absolute z-10 mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded shadow-2xl max-h-48 overflow-y-auto">
                  {dogResults.map(d => (
                    <button key={d.id} onClick={()=>{setForm({...form, dog_id: d.id}); setDogQuery("");}}
                            data-testid={`log-dog-pick-${d.id}`}
                            className="w-full text-left px-3 py-2 hover:bg-shSurfaceRaised text-shText text-[15px]">
                      <span className="font-black">{d.name}</span> <span className="text-shTextMuted text-[13px]">· {d.breed || "Unknown"}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div>
            <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Service</label>
            <select value={form.service_id} onChange={(e)=>onServiceChange(e.target.value)} data-testid="log-service-select"
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
              {services.filter(s => !s.photo_special_only && !s.video_session_only).map(s => <option key={s.id} value={s.id}>{s.name} · ${s.base_price?.toFixed(2)}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Price (override)</label>
              <input type="number" step="0.01" value={form.actual_price} onChange={(e)=>setForm({...form, actual_price: parseFloat(e.target.value) || 0})}
                     data-testid="log-price-input"
                     className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shPrimary font-black text-sm" />
            </div>
            <div>
              <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Date</label>
              <input type="date" value={form.date} onChange={(e)=>setForm({...form, date: e.target.value})}
                     className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" style={{colorScheme:"dark"}} />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Status</label>
              <select value={form.status} onChange={(e)=>setForm({...form, status: e.target.value})}
                      className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                <option value="completed">Completed</option>
                <option value="approved">Approved (upcoming)</option>
                <option value="pending">Pending</option>
              </select>
            </div>
            <div>
              <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Payment</label>
              <select value={form.payment_status} onChange={(e)=>setForm({...form, payment_status: e.target.value})}
                      className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                {PAYMENT_STATUSES.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
              </select>
            </div>
            <div>
              <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Method</label>
              <select value={form.payment_method} onChange={(e)=>setForm({...form, payment_method: e.target.value})}
                      className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Notes</label>
            <textarea value={form.notes} onChange={(e)=>setForm({...form, notes: e.target.value})} rows={2}
                      className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
          </div>
          {err && <p className="text-red-400 text-[15px]">{err}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button onClick={onClose} className="text-shTextMuted px-4 py-2 font-black uppercase text-[15px] tracking-widest">Cancel</button>
            <button onClick={save} disabled={busy || !form.dog_id || !form.service_id} data-testid="log-save-btn"
                    className="bg-shPrimary text-black px-6 py-2 rounded font-black text-[15px] uppercase tracking-widest hover:bg-shPrimary/80 disabled:opacity-50">
              {busy ? "Saving…" : "Log Service"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}



function ExpenseModal({ expense, categories, onClose, onSaved, onError }) {
  const isEdit = !!expense;
  const [form, setForm] = useState({
    date: expense?.date || todayISO(),
    description: expense?.description || "",
    amount: expense?.amount ?? "",
    category: expense?.category || "",
    payment_method: expense?.payment_method || "card",
    notes: expense?.notes || "",
    receipt_image: expense?.receipt_image || "",
    receipt_filename: expense?.receipt_filename || "",
  });
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);

  // Sprint 110ap — upload a photo or PDF receipt. Images get client-side
  // compressed to ~800kB so the JSON payload stays under typical 2MB limits.
  // PDFs are passed through as data URLs up to ~2MB (we warn beyond that).
  const onReceiptFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      if (file.type.startsWith("image/")) {
        const compressed = await compressImage(file, { maxWidth: 1400, maxHeight: 1800, quality: 0.78 });
        setForm(s => ({ ...s, receipt_image: compressed, receipt_filename: file.name }));
      } else if (file.type === "application/pdf") {
        if (file.size > 2_500_000) {
          onError && onError("PDF is over 2.5 MB — please compress before uploading.");
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          setForm(s => ({ ...s, receipt_image: reader.result, receipt_filename: file.name }));
        };
        reader.readAsDataURL(file);
      } else {
        onError && onError("Receipt must be an image (PNG/JPG) or a PDF.");
      }
    } catch (err) {
      onError && onError(`Receipt upload failed: ${err.message}`);
    } finally {
      setUploading(false);
      // Reset the input so re-selecting the same file fires onChange again
      e.target.value = "";
    }
  };

  const removeReceipt = () => setForm(s => ({ ...s, receipt_image: "", receipt_filename: "" }));

  const isPdf = (form.receipt_image || "").startsWith("data:application/pdf");
  const [previewOpen, setPreviewOpen] = useState(false);

  const save = async () => {
    if (!form.description.trim()) { onError && onError("Description is required"); return; }
    if (form.amount === "" || isNaN(Number(form.amount)) || Number(form.amount) <= 0) {
      onError && onError("Amount must be greater than zero"); return;
    }
    setBusy(true);
    try {
      const body = {
        date: form.date,
        description: form.description.trim(),
        amount: Number(form.amount),
        category: (form.category || "").trim(),
        notes: (form.notes || "").trim(),
        payment_method: form.payment_method,
        vendor: form.vendor || "",
        tax_deductible: !!form.tax_deductible,
        from_cash_drawer: !!form.from_cash_drawer,
        receipt_image: form.receipt_image || "",
        receipt_filename: form.receipt_filename || "",
      };
      if (isEdit) await api.put(`/expenses/${expense.id}`, body);
      else await api.post("/expenses", body);
      onSaved && onSaved();
    } catch (e) {
      onError && onError(`Save failed: ${e.response?.data?.detail || e.message}`);
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-4" onClick={onClose} data-testid="expense-modal">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl max-w-md w-full p-6 space-y-4" onClick={(e)=>e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <h3 className="text-lg font-black text-shText uppercase italic tracking-tight">
            <i className="fas fa-receipt text-red-300 mr-2"/>{isEdit ? "Edit Expense" : "Add Expense"}
          </h3>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText"><i className="fas fa-times"/></button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Date</label>
            <input type="date" value={form.date} onChange={(e)=>setForm({...form, date:e.target.value})} style={{colorScheme:"dark"}}
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
          </div>
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Amount (USD)</label>
            <input type="number" step="0.01" min="0" value={form.amount} onChange={(e)=>setForm({...form, amount:e.target.value})}
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="expense-amount" />
          </div>
        </div>

        <div>
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">What was it</label>
          <input type="text" value={form.description} onChange={(e)=>setForm({...form, description:e.target.value})}
                 placeholder="e.g., 40lb kibble bag, vet supplies, paper towels"
                 className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="expense-description" />
        </div>

        <div>
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Vendor / store</label>
          <input type="text" value={form.vendor || ""} onChange={(e)=>setForm({...form, vendor:e.target.value})}
                 placeholder="e.g., Tractor Supply, Walmart, Chewy"
                 className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="expense-vendor" />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Category</label>
            <input type="text" value={form.category} onChange={(e)=>setForm({...form, category:e.target.value})}
                   list="expense-categories" placeholder="e.g., Food, Supplies, Utilities"
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="expense-category" />
            <datalist id="expense-categories">
              {categories.map(c => <option key={c} value={c}/>)}
            </datalist>
          </div>
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Payment method</label>
            <select value={form.payment_method} onChange={(e)=>setForm({...form, payment_method:e.target.value})}
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
              <option value="card">Card</option>
              <option value="cash">Cash</option>
              <option value="venmo">Venmo</option>
              <option value="paypal">PayPal</option>
              <option value="check">Check</option>
              <option value="other">Other</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="flex items-center gap-2 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-[13px] text-shTextMuted">
            <input type="checkbox" checked={!!form.tax_deductible} onChange={(e)=>setForm({...form, tax_deductible:e.target.checked})}/>
            Tax deductible business expense
          </label>
          <label className="flex items-center gap-2 bg-[var(--sh-card-base)] border border-shAccent/40 rounded p-2 text-[13px] text-shTextMuted">
            <input type="checkbox" checked={!!form.from_cash_drawer} onChange={(e)=>setForm({...form, from_cash_drawer:e.target.checked, payment_method: e.target.checked ? "cash" : form.payment_method})}/>
            Paid out of cash drawer
          </label>
        </div>

        <div>
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Notes (optional)</label>
          <textarea value={form.notes} onChange={(e)=>setForm({...form, notes:e.target.value})} rows={2}
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm resize-none" />
        </div>

        {/* Sprint 110ap — receipt photo / PDF upload for IRS-grade audit trail. */}
        <div data-testid="expense-receipt-field">
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">
            <i className="fas fa-receipt text-red-300 mr-1"/>Receipt (optional)
          </label>
          {form.receipt_image ? (
            <div className="mt-2 flex items-center gap-3 bg-[var(--sh-card-base)]/60 border border-shBorder rounded-lg p-3">
              {isPdf ? (
                <a href={form.receipt_image} download={form.receipt_filename || "receipt.pdf"}
                   className="w-16 h-16 grid place-items-center rounded bg-red-500/10 border border-red-500/30 text-red-300 hover:bg-red-500/20"
                   title="Download PDF receipt">
                  <i className="fas fa-file-pdf text-2xl"/>
                </a>
              ) : (
                <button type="button" onClick={()=>setPreviewOpen(true)}
                        className="w-16 h-16 rounded overflow-hidden border border-shBorder hover:border-shPrimary">
                  <img src={form.receipt_image} alt="receipt preview" className="w-full h-full object-cover"/>
                </button>
              )}
              <div className="flex-1 min-w-0">
                <div className="text-[13px] text-shText truncate font-bold">{form.receipt_filename || (isPdf ? "receipt.pdf" : "receipt.jpg")}</div>
                <div className="text-[12px] text-shTextMuted">{isPdf ? "PDF document" : "Tap to view full size"}</div>
              </div>
              <button type="button" onClick={removeReceipt} data-testid="expense-receipt-remove"
                      className="text-[12px] font-black uppercase tracking-widest text-red-400 hover:text-red-300">
                <i className="fas fa-trash mr-1"/>Remove
              </button>
            </div>
          ) : (
            <label className="mt-2 flex items-center gap-3 bg-[var(--sh-card-base)]/40 border border-dashed border-shBorder rounded-lg p-4 cursor-pointer hover:border-shPrimary/60 transition" data-testid="expense-receipt-uploader">
              <div className="w-12 h-12 grid place-items-center rounded bg-shPrimary/10 text-shPrimary">
                <i className={`fas ${uploading ? "fa-spinner fa-spin" : "fa-camera"} text-xl`}/>
              </div>
              <div className="flex-1">
                <div className="text-[14px] font-black text-shText">{uploading ? "Uploading…" : "Snap or attach receipt"}</div>
                <div className="text-[12px] text-shTextMuted">JPG/PNG (auto-compressed) or PDF up to 2.5 MB</div>
              </div>
              <input type="file" accept="image/*,application/pdf" capture="environment"
                     onChange={onReceiptFile} className="hidden"
                     data-testid="expense-receipt-input" />
            </label>
          )}
        </div>

        {previewOpen && form.receipt_image && !isPdf && (
          <Lightbox src={form.receipt_image} onClose={()=>setPreviewOpen(false)} />
        )}

        <div className="flex gap-2 justify-end pt-2">
          <button onClick={onClose} className="bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted px-4 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:border-shSecondary">Cancel</button>
          <button onClick={save} disabled={busy} data-testid="expense-save"
                  className="bg-red-500/20 text-red-300 border border-red-500/40 px-5 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:bg-red-500/30 disabled:opacity-50">
            {busy ? "Saving…" : (isEdit ? "Save changes" : "Add expense")}
          </button>
        </div>
      </div>
    </div>
  );
}


function RetailSaleModal({ sale, categories, clients, onClose, onSaved, onError }) {
  const isEdit = !!sale;
  const [form, setForm] = useState({
    date: sale?.date || todayISO(),
    description: sale?.description || "",
    amount: sale?.amount ?? "",
    category: sale?.category || "",
    payment_method: sale?.payment_method || "card",
    notes: sale?.notes || "",
    client_id: sale?.client_id || "",
  });
  const [busy, setBusy] = useState(false);
  // Service income with no sales tax in it (daycare, boarding, training) —
  // e.g. a month's takings from before the app was in use. Without this the
  // form treats every amount as merchandise and carves sales tax out of it.
  // An existing sale opens the way it was saved.
  const [noTax, setNoTax] = useState(isEdit ? !Number(sale?.tax_amount) : false);
  const [clientQuery, setClientQuery] = useState("");
  // Sprint 110di-61 — Partial-pay toggle (cash-basis, option 1c).
  // Only meaningful when a client is selected (no tab without a client).
  const [payMode, setPayMode] = useState("full"); // "full" | "partial"
  const [amountPaid, setAmountPaid] = useState("");

  const selectedClient = clients?.find(c => c.id === form.client_id);
  const clientResults = clientQuery.trim()
    ? (clients || []).filter(c => (c.name + " " + (c.email || "")).toLowerCase().includes(clientQuery.toLowerCase())).slice(0, 8)
    : [];

  const save = async () => {
    if (!form.description.trim()) { onError && onError("Description is required"); return; }
    if (form.amount === "" || isNaN(Number(form.amount)) || Number(form.amount) <= 0) {
      onError && onError("Amount must be greater than zero"); return;
    }
    setBusy(true);
    try {
      const body = {
        date: form.date,
        description: form.description.trim(),
        amount: Number(form.amount),
        category: (form.category || "").trim(),
        notes: (form.notes || "").trim(),
        payment_method: form.payment_method,
        client_id: form.client_id || null,
        apply_tax: !noTax,
      };
      // Sprint 110di-61 — Partial pay (requires a linked client).
      if (form.client_id && payMode === "partial" && amountPaid !== "") {
        body.amount_paid = Number(amountPaid);
      }
      if (isEdit) await api.put(`/retail-sales/${sale.id}`, body);
      else await api.post("/retail-sales", body);
      onSaved && onSaved();
    } catch (e) {
      onError && onError(`Save failed: ${e.response?.data?.detail || e.message}`);
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-4" onClick={onClose} data-testid="retail-modal">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-xl max-w-md w-full p-6 space-y-4" onClick={(e)=>e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <h3 className="text-lg font-black text-shText uppercase italic tracking-tight">
            <i className="fas fa-bag-shopping text-purple-300 mr-2"/>{isEdit ? "Edit Retail Sale" : "Log Retail Sale"}
          </h3>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText" data-testid="retail-modal-close"><i className="fas fa-times"/></button>
        </div>

        <p className="text-[13px] text-shTextMuted leading-relaxed">
          Manually log a sale from your external POS so it counts toward your Income totals and the monthly P&amp;L PDF.
        </p>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Date</label>
            <input type="date" value={form.date} onChange={(e)=>setForm({...form, date:e.target.value})} style={{colorScheme:"dark"}}
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="retail-date" />
          </div>
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Amount (USD)</label>
            <input type="number" step="0.01" min="0" value={form.amount} onChange={(e)=>setForm({...form, amount:e.target.value})}
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-purple-300 font-black text-sm" data-testid="retail-amount" />
          </div>
        </div>

        <div>
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">What did you sell</label>
          <input type="text" value={form.description} onChange={(e)=>setForm({...form, description:e.target.value})}
                 placeholder="e.g., 40lb kibble bag, retractable leash, chew toy"
                 className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="retail-description" />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Category</label>
            <input type="text" value={form.category} onChange={(e)=>setForm({...form, category:e.target.value})}
                   list="retail-categories" placeholder="e.g., Food, Treats, Toys, Gear"
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="retail-category" />
            <datalist id="retail-categories">
              {categories.map(c => <option key={c} value={c}/>)}
            </datalist>
          </div>
          <div>
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Payment method</label>
            <select value={form.payment_method} onChange={(e)=>setForm({...form, payment_method:e.target.value})}
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" data-testid="retail-payment-method">
              <option value="card">Card</option>
              <option value="cash">Cash</option>
              <option value="venmo">Venmo</option>
              <option value="paypal">PayPal</option>
              <option value="check">Check</option>
              <option value="credits">Credits</option>
              <option value="other">Other</option>
            </select>
          </div>
        </div>

        <div>
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Tag to client (optional)</label>
          <div className="relative">
            {form.client_id ? (
              <div className="w-full mt-1 bg-[var(--sh-card-base)] border border-purple-500/40 rounded p-2 flex items-center gap-2" data-testid="retail-client-selected">
                <i className="fas fa-user text-purple-300 text-[12px]"/>
                <span className="text-shText text-sm font-black flex-1">{selectedClient?.name || "Unknown"}</span>
                <button onClick={()=>{ setForm({...form, client_id:""}); setClientQuery(""); }} className="text-shTextMuted hover:text-red-400 text-[12px]" data-testid="retail-client-clear">
                  <i className="fas fa-times"/>
                </button>
              </div>
            ) : (
              <>
                <input value={clientQuery} onChange={(e)=>setClientQuery(e.target.value)}
                       placeholder="Type to search clients…" data-testid="retail-client-search"
                       className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                {clientResults.length > 0 && (
                  <div className="absolute z-10 mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded shadow-2xl max-h-48 overflow-y-auto">
                    {clientResults.map(c => (
                      <button key={c.id} onClick={()=>{ setForm({...form, client_id:c.id}); setClientQuery(""); }}
                              data-testid={`retail-client-pick-${c.id}`}
                              className="w-full text-left px-3 py-2 hover:bg-shSurfaceRaised text-shText text-[15px]">
                        <span className="font-black">{c.name}</span> <span className="text-shTextMuted text-[13px]">· {c.email || "—"}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        <div>
          <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black">Notes (optional)</label>
          <textarea value={form.notes} onChange={(e)=>setForm({...form, notes:e.target.value})} rows={2}
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm resize-none" data-testid="retail-notes" />
        </div>

        <label className="flex items-start gap-2 text-[14px] text-shText" data-testid="retail-no-tax-label">
          <input type="checkbox" className="mt-1" checked={noTax} onChange={(e)=>setNoTax(e.target.checked)} data-testid="retail-no-tax" />
          <span>
            No sales tax — this is service income
            <span className="block text-[12px] text-shTextMuted mt-0.5">
              Tick for daycare, boarding or training money (for example a month's income from before you used the app).
              Leave unticked for merchandise: the amount is then treated as including sales tax.
            </span>
          </span>
        </label>

        {/* Sprint 110di-61 — Partial-pay toggle. Only available when a
            client is selected (tab requires a client to attach to). */}
        {form.client_id && !isEdit && Number(form.amount) > 0 && (
          <div className="border-t border-shBorder pt-3">
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black block mb-2">
              <i className="fas fa-cash-register mr-1 text-shPrimary"/>How much is the client paying today?
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={()=>{ setPayMode("full"); setAmountPaid(""); }}
                      data-testid="retail-pay-full"
                      className={`p-2 rounded border-2 text-left transition ${payMode==="full" ? "border-shPrimary bg-shPrimary/15 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shPrimary/50"}`}>
                <div className="text-[12px] font-black uppercase tracking-widest"><i className="fas fa-check-circle mr-1"/>Paid in full</div>
              </button>
              <button type="button" onClick={()=>setPayMode("partial")}
                      data-testid="retail-pay-partial"
                      className={`p-2 rounded border-2 text-left transition ${payMode==="partial" ? "border-shAccent bg-shAccent/15 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shAccent/50"}`}>
                <div className="text-[12px] font-black uppercase tracking-widest"><i className="fas fa-file-invoice-dollar mr-1"/>Partial / on tab</div>
              </button>
            </div>
            {payMode === "partial" && (
              <div className="mt-2 grid grid-cols-3 gap-3 items-end bg-shAccent/5 border border-shAccent/30 rounded p-3" data-testid="retail-partial-block">
                <div>
                  <p className="text-[10px] uppercase tracking-widest text-shTextMuted font-black">Total</p>
                  <p className="text-xl font-black text-shText mt-1">${Number(form.amount).toFixed(2)}</p>
                </div>
                <div>
                  <label className="text-[10px] uppercase tracking-widest text-shAccent font-black block">Paying today</label>
                  <input type="number" step="0.01" min="0" value={amountPaid}
                         onChange={(e)=>setAmountPaid(e.target.value)}
                         data-testid="retail-amount-paid" placeholder="$0.00"
                         className="w-full mt-1 bg-[var(--sh-card-base)] border-2 border-shAccent/60 rounded p-2 text-shText text-lg font-black focus:border-shAccent focus:outline-none"/>
                </div>
                <div>
                  <p className="text-[10px] uppercase tracking-widest text-shTextMuted font-black">On tab</p>
                  <p className="text-xl font-black mt-1">
                    <span className={amountPaid === "" ? "text-shTextMuted" : (Number(amountPaid) < Number(form.amount) ? "text-shAccent" : (Number(amountPaid) > Number(form.amount) ? "text-shPrimary" : "text-shTextMuted"))}>
                      {amountPaid === "" ? `+$${Number(form.amount).toFixed(2)}` : Number(amountPaid) < Number(form.amount) ? `+$${(Number(form.amount) - Number(amountPaid)).toFixed(2)}` : Number(amountPaid) > Number(form.amount) ? `−$${(Number(amountPaid) - Number(form.amount)).toFixed(2)}` : "$0.00"}
                    </span>
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex gap-2 justify-end pt-2">
          <button onClick={onClose} className="bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted px-4 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:border-shSecondary">Cancel</button>
          <button onClick={save} disabled={busy} data-testid="retail-save"
                  className="bg-purple-500/20 text-purple-300 border border-purple-500/40 px-5 py-2 rounded text-[14px] font-black uppercase tracking-widest hover:bg-purple-500/30 disabled:opacity-50">
            {busy ? "Saving…" : (isEdit ? "Save changes" : "Log sale")}
          </button>
        </div>
      </div>
    </div>
  );
}
