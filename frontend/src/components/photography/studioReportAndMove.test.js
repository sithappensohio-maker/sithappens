/* The studio's report, and moving a session to another time.
 *
 * Mounted with the server faked. What these pin:
 *   - the report asks for this month first and shows the server's numbers as
 *     they are; a quick range asks again with that range;
 *   - money and the "to check" lists are only drawn when the server sent
 *     them (someone who may not see photography money gets neither);
 *   - a gallery with no order recorded opens its session; the CSV holds what
 *     the screen holds and never lets a name run as a spreadsheet formula;
 *   - a failed read says so and can be tried again;
 *   - "Move to another time" is only offered for a session that can move, to
 *     someone allowed to; it sends one request with the day and time picked,
 *     and what staff are told afterwards is what the server recorded about
 *     the email (sent, in the queue, or none);
 *   - the history never calls a queued email "sent".
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import StudioReport from "./StudioReport";
import StudioSessionPage, { eventWords, movedWords } from "./StudioSessionPage";
import { reportCsv, reportRanges } from "../../lib/photoReport";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => (typeof e === "string" ? e : ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/theme", () => ({ useTheme: () => ({ branding: {} }), useFeature: () => true, usePortalSurface: () => "staff" }));
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => jest.fn(async () => true), usePromptDialog: () => jest.fn() }));
jest.mock("../../lib/imageCompress", () => ({ compressImage: jest.fn(async () => "data:image/jpeg;base64,AAAA") }));
jest.mock("../../lib/date", () => ({ ...jest.requireActual("../../lib/date"), todayISO: () => "2031-05-20" }));
jest.mock("../../lib/csvImport", () => ({ downloadCsv: jest.fn() }));

const { api } = require("../../lib/api");
const { toast } = require("sonner");
const { downloadCsv } = require("../../lib/csvImport");

global.IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const type = async (id, value) => {
  const el = q(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};

let host, root;
async function mount(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(node); });
  await flush();
}
afterEach(() => { act(() => root.unmount()); host.remove(); });
beforeEach(() => {
  [api.get, api.post, api.put, api.delete, toast.success, toast.error, downloadCsv].forEach((m) => m.mockReset());
});

// ───────────────────────────────────────────── the report

const PIXIESET = { count: 2, gross: 300, discounts: 20, sales_tax: 12, costs: 40, fees: 8, refunds: 0, income: 280, customer_paid: 292,
  net_proceeds: 244, paid_out: 144, awaiting_payout: 100, income_not_counted: 0, not_counted_count: 0 };
const REPORT = {
  start: "2031-05-01", end: "2031-05-20", today: "2031-05-20", with_money: true,
  sessions: { booked: 7, upcoming: 2, unmarked: 1, photographed: 3, canceled: 1, no_show: 0 },
  galleries: { delivered: 2, on_time: 1, late: 1, waiting: 1, overdue: 1, average_days: 18 },
  by_type: [{ name: "Standard Studio Portrait", sessions: 6, photographed: 3, canceled: 1, no_show: 0, fee_income: 115 },
    { name: "=Mini, with a comma", sessions: 1, photographed: 0, canceled: 0, no_show: 0, fee_income: 30 }],
  by_month: [{ month: "2031-05", sessions: 7, photographed: 3, canceled: 1, no_show: 0, fee_income: 145, pixieset_income: 280, income: 425 }],
  money: { income: 425, fees: { taken: 195, given_back: 50, net: 145, sessions_paid: 4, by_method: [{ method: "Cash", amount: 130 }, { method: "Online", amount: 65 }] },
    unpaid: { count: 1, amount: 50 }, waived: { count: 1, amount: 50 }, pixieset: PIXIESET, pixieset_counted_from: "" },
  to_check: { galleries_delivered: 2, galleries_without_order_count: 1,
    galleries_without_order: [{ gallery_id: "g9", booking_id: "b-9", session_date: "2031-05-03", client_name: "Sam Smith", pets: "Cooper",
      gallery_title: "Cooper's photos", delivered_on: "2031-05-12", expires_on: null, published: true }],
    unlinked_orders_count: 1, unlinked_orders: [{ id: "o2", order_ref: "PX-1002", order_date: "2031-05-05", customer_name: "Walk In", income: 100 }] },
};
const EVENTS = {
  counts: { orders: 3, waiting_photos: 1, to_send: 1, sent: 1, refunded: 1, prints_pending: 1 },
  by_event: [{ kind: "Event", name: "Trunk or Treat", date: "2031-05-13", orders: 1, sent: 0, income: -10 },
    { kind: "Photo Special", name: "=Santa Paws", date: "2031-05-03", orders: 2, sent: 1, income: 90 }],
};
const WITH_EVENTS = {
  ...REPORT, event_photos: { ...EVENTS, counts: { ...EVENTS.counts, average_days_to_send: 3 } },
  galleries: { ...REPORT.galleries, added_directly: { delivered: 2, drafts: 1 } },
  by_month: [{ ...REPORT.by_month[0], event_income: 80, income: 505 }],
  money: { ...REPORT.money, income: 505, events: { taken: 110, given_back: 30, net: 80, sales_tax: 5.4 } },
};
const plain = (from = REPORT) => {
  const { money: _m, to_check: _c, ...rest } = from;
  const strip = ({ fee_income: _f, pixieset_income: _p, event_income: _e, income: _i, ...row }) => row;
  return { ...rest, with_money: false, by_type: from.by_type.map(strip), by_month: from.by_month.map(strip),
    ...(from.event_photos ? { event_photos: { ...from.event_photos, by_event: from.event_photos.by_event.map(strip) } } : {}) };
};

test("the report asks for this month and shows the server's numbers; a quick range asks again", async () => {
  api.get.mockResolvedValue({ data: REPORT });
  const onOpen = jest.fn(), onGo = jest.fn();
  await mount(<StudioReport onOpen={onOpen} onGo={onGo} />);
  expect(api.get).toHaveBeenCalledWith("/admin/photography/report", { params: { start: "2031-05-01", end: "2031-05-31" } });   // the whole month, so what is still to come counts
  expect(q("photo-report-range-month").getAttribute("aria-pressed")).toBe("true");
  expect(q("photo-report-booked").textContent).toMatch(/7/);
  expect(q("photo-report-photographed").textContent).toMatch(/3/);
  expect(q("photo-report-unmarked").textContent).toMatch(/1 session's day has passed/);
  expect(q("photo-report-gallery-rows").textContent).toMatch(/Average wait.*18 days$/);
  expect(q("photo-report-gallery-rows").textContent).toMatch(/1 past the due date/);
  expect(q("photo-report-income").textContent).toMatch(/\$425\.00/);
  expect(q("photo-report-fee-rows").textContent).toMatch(/Taken\$195\.00/);
  expect(q("photo-report-fee-rows").textContent).toMatch(/· Cash\$130\.00/);
  expect(q("photo-report-fee-rows").textContent).toMatch(/Kept\$145\.00/);
  expect(q("photo-report-pixieset-rows").textContent).toMatch(/Net proceeds to you\$244\.00/);
  expect(q("photo-report-pixieset-rows").textContent).toMatch(/Awaiting payout\$100\.00/);
  expect(q("photo-report-pixieset-rows").textContent).toMatch(/Paid out by the gallery site\$144\.00.*Never added to your income or your tax tracker/);
  expect(q("photo-report-basis").textContent).toMatch(/Money is counted on the day it was paid/);
  expect(q("photo-report-type-table").textContent).toMatch(/Standard Studio Portrait6310\$115\.00/);

  // To check: the gallery opens its session; the order list points at Pixieset Sales.
  await click("photo-report-check-gallery-g9");
  expect(onOpen).toHaveBeenCalledWith("b-9");
  expect(q("photo-report-check-orders").textContent).toMatch(/Order PX-1002 · Walk In/);
  await click("photo-report-open-sales");
  expect(onGo).toHaveBeenCalledWith("sales");

  await click("photo-report-range-last_month");
  expect(api.get).toHaveBeenLastCalledWith("/admin/photography/report", { params: { start: "2031-04-01", end: "2031-04-30" } });

  await click("photo-report-csv");
  const [name, text] = downloadCsv.mock.calls[0];
  expect(name).toBe("photography-report-2031-05-01-to-2031-05-20.csv");
  expect(text).toBe(reportCsv(REPORT));
});

test("someone who may not see photography money is shown the work and no money", async () => {
  api.get.mockResolvedValue({ data: plain() });
  await mount(<StudioReport />);
  expect(q("photo-report-booked").textContent).toMatch(/7/);
  expect(q("photo-report-money")).toBeNull();
  expect(q("photo-report-check")).toBeNull();
  expect(q("photo-report-type-table").textContent).not.toMatch(/\$/);
  expect(q("photo-report-basis").textContent).not.toMatch(/Money/);
  expect(reportCsv(plain())).not.toMatch(/\$|income|Pixieset/i);
});

test("a report that could not be read says so and can be tried again", async () => {
  api.get.mockRejectedValueOnce({ response: { data: { detail: "Please look at a year or less at a time." } } });
  await mount(<StudioReport />);
  expect(q("photo-report-error").textContent).toMatch(/a year or less/);
  expect(q("photo-report-csv")).toBeNull();
  api.get.mockResolvedValue({ data: REPORT });
  await act(async () => { q("photo-report-error").querySelector("button").click(); });
  await flush();
  expect(q("photo-report-error")).toBeNull();
  expect(q("photo-report-booked").textContent).toMatch(/7/);
});

test("the CSV holds what the screen holds, and a name can never run as a formula", () => {
  const text = reportCsv(REPORT);
  expect(text).toMatch(/^Photography report,2031-05-01 to 2031-05-20\n/);
  expect(text).toMatch(/\nBooked,7\n/);
  expect(text).toMatch(/\nTotal photography income,425\.00\n/);
  expect(text).toMatch(/\nFees still unpaid,1,50\.00\n/);
  expect(text).toMatch(/\nGallery net proceeds,244\.00\n/);
  expect(text).not.toMatch(/Pixieset/);   // the report's own words name no gallery site
  expect(text).toMatch(/\n"'=Mini, with a comma",1,0,0,0,30\.00\n/);
  expect(text).toMatch(/\n2031-05-12,Sam Smith,Cooper,2031-05-03,Cooper's photos\n/);
  expect(text).toMatch(/\n2031-05-05,PX-1002,Walk In,100\.00\n/);
  expect(text).not.toMatch(/pixieset\.com/);
});

test("the quick ranges start and end where they say", () => {
  const by = Object.fromEntries(reportRanges("2031-03-15").map((r) => [r.key, [r.start, r.end]]));
  expect(by.month).toEqual(["2031-03-01", "2031-03-31"]);
  expect(by.last_month).toEqual(["2031-02-01", "2031-02-28"]);
  expect(by.year).toEqual(["2031-01-01", "2031-12-31"]);
  expect(reportRanges("2032-02-10")[0]).toMatchObject({ start: "2032-02-01", end: "2032-02-29" });   // a leap February
  expect(by["12m"]).toEqual(["2030-03-16", "2031-03-15"]);
  expect(reportRanges("2031-01-10").find((r) => r.key === "last_month")).toMatchObject({ start: "2030-12-01", end: "2030-12-31" });
});

// ───────────────────────────────────────────── moving a session

const SESSION = {
  session_key: "b-1", booking_id: "b-1", date: "2031-06-03", time: "10:00", duration_minutes: 30, service_id: "s1",
  service_name: "Standard Studio Portrait", status: "confirmed", status_label: "Confirmed", stage: "", next_stage: "in_progress",
  next_stage_label: "Photography in progress", holding: false, rescheduled: false, deliver_by: "2031-06-13", deliver_by_set: false,
  pets: [{ booking_id: "b-1", dog_name: "Biscuit", status: "approved" }, { booking_id: "b-2", dog_name: "Clover", status: "approved" }],
  clients: [{ client_id: "c1", client_name: "Robin Vale" }], fee: { applies: false, state: "none" }, galleries: [],
  questionnaire: { answers: {}, marketing_consent: {}, answered: false }, checklist: [], notes: "", timeline: [],
};
const MOVED = { ...SESSION, date: "2031-06-05", time: "13:00", rescheduled: true, rescheduled_from: "2031-06-03",
  timeline: [{ at: "2031-05-20T15:00:00Z", by_name: "Pat Owner", kind: "session_move_emailed", detail: { to: "Robin Vale", waiting: false } },
    { at: "2031-05-20T15:00:00Z", by_name: "Pat Owner", kind: "session_moved", detail: { from_date: "2031-06-03", from_time: "10:00", date: "2031-06-05", time: "13:00" } }] };

function serve(session) {
  api.get.mockImplementation((url) => {
    if (url === "/admin/photography/sessions/b-1") return Promise.resolve({ data: session });
    if (url === "/photography/questionnaire") return Promise.resolve({ data: { questions: [] } });
    if (url === "/bookings/time-slots") return Promise.resolve({ data: { closed: false, slots: [{ time: "13:00", available: true }, { time: "13:30", available: false }, { time: "14:00", available: true }] } });
    return Promise.resolve({ data: {} });
  });
}
const all = () => true;

test("a session is moved with one request, and staff are told what happened to the email", async () => {
  serve(SESSION);
  api.post.mockResolvedValue({ data: MOVED });
  const onChanged = jest.fn();
  await mount(<StudioSessionPage bookingId="b-1" can={all} onClose={() => {}} onChanged={onChanged} />);
  expect(q("photo-session-move")).toBeNull();
  await click("photo-session-move-open");
  expect(q("photo-session-move").textContent).toMatch(/All 2 pets move together/);
  expect(q("photo-session-move-save").disabled).toBe(true);          // still its own day and time
  await type("photo-session-move-day", "2031-06-05");
  expect(api.get).toHaveBeenLastCalledWith("/bookings/time-slots", { params: { date_str: "2031-06-05", service_type: "photography", service_id: "s1" } });
  expect(q("photo-session-move-slot-13:30")).toBeNull();              // only free times are offered
  await click("photo-session-move-slot-13:00");
  await click("photo-session-move-save");
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith("/admin/photography/sessions/b-1/move", { date: "2031-06-05", time: "13:00" });
  expect(toast.success).toHaveBeenCalledWith("Session moved. The customer was emailed.");
  expect(onChanged).toHaveBeenCalled();
  expect(q("photo-session-move")).toBeNull();
  expect(q("photo-session-summary").textContent).toMatch(/Rescheduled from/);
  expect(q("photo-session-timeline").textContent).toMatch(/New-time email sent: Robin Vale/);
  expect(q("photo-session-timeline").textContent).toMatch(/Moved: .*10:00 AM to .*1:00 PM/);
});

test("a refused move shows the server's words and keeps the form open", async () => {
  serve(SESSION);
  api.post.mockRejectedValue({ response: { data: { detail: "Standard Studio Portrait is full at 2:00 PM. Please pick another time." } } });
  await mount(<StudioSessionPage bookingId="b-1" can={all} onClose={() => {}} />);
  await click("photo-session-move-open");
  await click("photo-session-move-slot-14:00");
  await click("photo-session-move-save");
  expect(toast.error).toHaveBeenCalledWith("Standard Studio Portrait is full at 2:00 PM. Please pick another time.");
  expect(q("photo-session-move")).not.toBeNull();
  await click("photo-session-move-cancel");
  expect(q("photo-session-move")).toBeNull();
});

test("Move is only offered for a session that can move, to someone allowed to", async () => {
  for (const [session, can] of [
    [{ ...SESSION, status: "editing", status_label: "Editing" }, all],
    [{ ...SESSION, status: "canceled", status_label: "Canceled" }, all],
    [{ ...SESSION, holding: true }, all],
    [SESSION, (key) => key !== "booking_edit"],
  ]) {
    serve(session);
    await mount(<StudioSessionPage bookingId="b-1" can={can} onClose={() => {}} />);
    expect(q("photo-session-page")).not.toBeNull();
    expect(q("photo-session-move-open")).toBeNull();
    act(() => root.unmount()); host.remove();
  }
  serve(SESSION);
  await mount(<StudioSessionPage bookingId="b-1" can={all} onClose={() => {}} />);
  expect(q("photo-session-move-open")).not.toBeNull();
});

test("the words after a move, and in the history, follow what the server recorded", () => {
  expect(movedWords(MOVED)).toBe("Session moved. The customer was emailed.");
  expect(movedWords({ timeline: [{ kind: "session_move_emailed", detail: { waiting: true } }, { kind: "session_moved" }] })).toMatch(/in the queue/);
  // Moved again with no email this time: the older "emailed" line does not speak for this move.
  expect(movedWords({ timeline: [{ kind: "session_moved" }, { kind: "session_move_emailed", detail: {} }] })).toBe("Session moved. No email was sent to the customer.");
  expect(eventWords({ kind: "session_confirmation_emailed", detail: { to: "Robin Vale", waiting: true } })).toEqual(["Booking confirmation put in the queue", ": Robin Vale"]);
  expect(eventWords({ kind: "session_reminder_emailed", detail: { to: "Robin Vale" } })[0]).toBe("Reminder sent");
  expect(eventWords({ kind: "session_cancellation_emailed", detail: {} })).toEqual(["Cancellation email sent", ""]);
  expect(eventWords({ kind: "fee_paid", detail: { amount: 50 } })).toEqual(["Fee paid", ": $50.00"]);
  expect(eventWords({ kind: "stage", detail: { to: "editing" } })).toEqual(["Status changed", ": Editing"]);
});


// ───────────────────────────────────────────── Photo Special and event photo orders, in the same report

test("event photo orders are in the report: their counts, each event, and their money in the one total", async () => {
  api.get.mockResolvedValue({ data: WITH_EVENTS });
  await mount(<StudioReport />);
  expect(q("photo-report-event-orders").textContent).toMatch(/3/);
  expect(q("photo-report-event-waiting").textContent).toMatch(/1/);
  expect(q("photo-report-event-prints").textContent).toMatch(/Prints to finish/);
  const table = q("photo-report-event-table").textContent;
  expect(table).toMatch(/Trunk or TreatEvent.*10\$-10\.00/);              // newest event first; a refund-only month can be negative
  expect(table).toMatch(/=Santa PawsPhoto Special.*21\$90\.00/);
  expect(q("photo-report-income").textContent).toMatch(/\$505\.00/);
  expect(q("photo-report-event-income").textContent).toMatch(/\$80\.00/);
  expect(q("photo-report-event-rows").textContent).toMatch(/Taken.*\$110\.00Given back/);
  // The gallery-site block says what it holds, so a desk sale's absence from it isn't a surprise.
  expect(q("photo-report-pixieset-note").textContent).toMatch(/Photo packages sold at the desk are under Event photos/);
  expect(q("photo-report-event-rows").textContent).toMatch(/Sales tax collected.*Not counted as income\.\$5\.40/);
  expect(q("photo-report-month-table").textContent).toMatch(/\$80\.00\$505\.00/);

  // The Galleries section counts every gallery, not only studio sessions'.
  expect(q("photo-report-galleries").textContent).toMatch(/studio sessions, event photo orders and the Galleries tab/);
  expect(q("photo-report-gallery-event-rows").textContent).toMatch(/Photos sent to the customer1Still to send1Average wait.*3 days/);
  expect(q("photo-report-gallery-direct-rows").textContent).toMatch(/Delivered in this period2Added in this period, still a draft1/);

  const text = reportCsv(WITH_EVENTS);
  expect(text).toMatch(/\nOrders paid,3\n/);
  expect(text).toMatch(/\n'=Santa Paws,Photo Special,2031-05-03,2,1,90\.00\n/);   // never run as a formula
  expect(text).toMatch(/\nEvent photos kept,80\.00\n/);
  expect(text).toMatch(/\n2031-05,7,3,1,0,145\.00,280\.00,80\.00,505\.00\n/);
});

test("someone who may not see money sees the event photo orders without any money", async () => {
  api.get.mockResolvedValue({ data: plain(WITH_EVENTS) });
  await mount(<StudioReport />);
  expect(q("photo-report-event-orders").textContent).toMatch(/3/);
  expect(q("photo-report-event-table").textContent).not.toMatch(/\$/);
  expect(q("photo-report-event-income")).toBeNull();
  expect(reportCsv(plain(WITH_EVENTS))).not.toMatch(/\$|income/i);
});

test("a period with no event photo orders says so", async () => {
  api.get.mockResolvedValue({ data: { ...WITH_EVENTS, event_photos: { counts: EVENTS.counts, by_event: [] } } });
  await mount(<StudioReport />);
  expect(q("photo-report-event-none").textContent).toMatch(/No event photo orders in this period/);
});
