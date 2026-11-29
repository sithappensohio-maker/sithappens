/* Gaps closed 2026-11-28, on the screens staff use:
 *
 *   - Setup → "A Meet link for each session": the Connect Google button, in
 *     each of the states the server can be in;
 *   - Setup → how long client videos are kept;
 *   - Schedule a session → free, or paid for at the desk right now;
 *   - the video viewer → "Save a copy" for staff.
 *
 * Mounted, same harness as portalVideoSessions.test.js.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import VideoSettingsModal from "./VideoSettingsModal";
import VideoScheduleModal from "./VideoScheduleModal";
import VideoClipModal from "./VideoClipModal";
import { refundToast } from "../../lib/videoSessions";

jest.mock("../../lib/api", () => ({
  API_BASE: "/api",
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/leavePage", () => ({ leaveTo: jest.fn() }));
jest.mock("../../lib/posAgent", () => ({ openDrawer: jest.fn(() => Promise.resolve()), printReceipt: jest.fn() }));
const mockConfirm = jest.fn();
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => mockConfirm }));

const { api } = require("../../lib/api");
const { toast } = require("sonner");
const { leaveTo } = require("../../lib/leavePage");
const { openDrawer } = require("../../lib/posAgent");

global.IS_REACT_ACT_ENVIRONMENT = true;

const HOURS = Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((d) => [d, { open: "10:00", close: "16:00", closed: false }]));
const MEET = { configured: true, connected: false, needs_reconnect: false, account: "", last_error: "",
               redirect_uri: "https://app.example.test/api/video-sessions/meet/callback" };
const settings = (meet = {}, extra = {}) => ({
  enabled: true, join_url: "https://meet.example.com/room", min_lead_hours: 12, max_advance_days: 60, hours: HOURS,
  price: 50, duration_minutes: 60, clip_keep_days: 30, clip_keep_choices: [30, 90, 180, 365], open_to_clients: true,
  meet: { ...MEET, ...meet }, ...extra,
});

let root, host, saved;
const q = (testid) => document.body.querySelector(`[data-testid="${testid}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const setValue = async (el, value) => {
  const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
  await flush();
};

async function mount(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(node); });
  await flush();
}

beforeEach(() => {
  saved = settings();
  mockConfirm.mockReset();
  leaveTo.mockReset();
  openDrawer.mockClear();
  toast.success.mockClear();
  toast.error.mockClear();
  for (const m of [api.get, api.post, api.put, api.delete]) m.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/admin/video-sessions/settings") return Promise.resolve({ data: saved });
    if (url === "/clients/options") return Promise.resolve({ data: [{ id: "c-1", name: "Robin Vale" }] });
    if (url === "/dogs/options") return Promise.resolve({ data: [{ id: "d-1", name: "Biscuit", owner_id: "c-1" }] });
    if (url === "/video-sessions/slots") return Promise.resolve({ data: { date: "2031-05-05", closed: false, duration_minutes: 60,
                                                                           slots: [{ time: "10:00", available: true }] } });
    return Promise.resolve({ data: {} });
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

// ───────────── Setup: a Meet link for each session

test("before the server is set up, Setup shows the steps and the exact address Google needs", async () => {
  saved = settings({ configured: false });
  await mount(<VideoSettingsModal />);
  expect(q("video-meet-not-configured").textContent).toMatch(/Google Meet REST API/);
  expect(q("video-meet-not-configured").textContent).toMatch(/GOOGLE_MEET_CLIENT_ID/);
  expect(q("video-meet-redirect").textContent).toBe("https://app.example.test/api/video-sessions/meet/callback");
  expect(q("video-meet-connect")).toBeNull();
});

test("Connect Google sends the owner to Google's own page, once", async () => {
  await mount(<VideoSettingsModal />);
  api.post.mockResolvedValue({ data: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc" } });
  await act(async () => { q("video-meet-connect").click(); q("video-meet-connect").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/meet/connect"]]);
  expect(leaveTo).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?state=abc");
});

test("a login that isn't the owner's is told why, and can try again", async () => {
  await mount(<VideoSettingsModal />);
  api.post.mockRejectedValueOnce({ response: { data: { detail: "Only the owner's login can connect or disconnect Google." } } });
  await act(async () => { q("video-meet-connect").click(); });
  await flush();
  expect(toast.error).toHaveBeenCalledWith("Only the owner's login can connect or disconnect Google.");
  expect(leaveTo).not.toHaveBeenCalled();
  expect(q("video-meet-connect").disabled).toBe(false);
});

test("once connected it says which account, the saved link becomes the backup, and it can be disconnected", async () => {
  saved = settings({ connected: true, account: "trainer@example.com" });
  await mount(<VideoSettingsModal />);
  expect(q("video-meet-connected").textContent).toMatch(/Connected as trainer@example\.com/);
  expect(document.body.querySelector('label[for="video-settings-link"]').textContent).toBe("Backup call link");
  expect(q("video-settings-link-note").textContent).toMatch(/Used only if Google can't make a session its own link/);

  mockConfirm.mockResolvedValueOnce(false);
  await act(async () => { q("video-meet-disconnect").click(); });
  await flush();
  expect(api.post).not.toHaveBeenCalled();
  expect(mockConfirm.mock.calls[0][0].body).toMatch(/already have their own Meet link keep it/);

  mockConfirm.mockResolvedValueOnce(true);
  api.post.mockResolvedValueOnce({ data: settings({ connected: false }) });
  await act(async () => { q("video-meet-disconnect").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/meet/disconnect"]]);
  expect(q("video-meet-connect")).not.toBeNull();
  expect(document.body.querySelector('label[for="video-settings-link"]').textContent).toBe("Call link");
});

test("when Google has stopped working it says why and offers to connect again", async () => {
  saved = settings({ needs_reconnect: true, last_error: "Google stopped accepting this app's access. Connect Google again." });
  await mount(<VideoSettingsModal />);
  expect(q("video-meet-error").textContent).toMatch(/stopped accepting.*new sessions use your\s+saved call link/);
  expect(q("video-meet-connect").textContent).toMatch(/Connect Google again/);
});

test("how long client videos are kept is the owner's choice and is saved with the rest", async () => {
  await mount(<VideoSettingsModal />);
  expect([...q("video-settings-keep").options].map((o) => o.textContent))
    .toEqual(["30 days after the session", "90 days after the session", "180 days after the session", "1 year after the session"]);
  await setValue(q("video-settings-keep"), "180");
  api.put.mockResolvedValueOnce({ data: settings({}, { clip_keep_days: 180 }) });
  await act(async () => { q("video-settings-save").click(); });
  await flush();
  expect(api.put.mock.calls[0][0]).toBe("/admin/video-sessions/settings");
  expect(api.put.mock.calls[0][1].clip_keep_days).toBe(180);
  expect(api.put.mock.calls[0][1]).not.toHaveProperty("meet");    // the connection is never part of a save
});

// ───────────── Schedule a session: free, or paid at the desk

async function openSchedule(props) {
  await mount(<VideoScheduleModal price={50} presetClientId="c-1" presetDogId="d-1" {...props} />);
  await setValue(q("video-schedule-slots-date"), "2031-05-05");
  await act(async () => { q("video-schedule-slots-time-10:00").click(); });
}

test("a login that sets prices and takes payments chooses free or paid now; free is still the start", async () => {
  await openSchedule({ canMakeFree: true, canTakePayments: true });
  expect(q("video-schedule-settle-free").getAttribute("aria-checked")).toBe("true");
  expect(q("video-schedule-free")).not.toBeNull();
  expect(q("video-schedule-paid")).toBeNull();
  expect(q("video-schedule-save").textContent).toMatch(/Book free session/);

  await act(async () => { q("video-schedule-settle-pay").click(); });
  expect(q("video-schedule-free")).toBeNull();
  expect(q("video-schedule-save").textContent).toMatch(/Book and take \$50\.00/);
  expect(q("video-schedule-save").disabled).toBe(true);           // not until they say how it was paid
});

test("paid now sends how it was paid (never an amount), says the change and pops the drawer", async () => {
  const onCreated = jest.fn();
  await openSchedule({ canMakeFree: false, canTakePayments: true, onCreated });
  expect(q("video-schedule-settle-free")).toBeNull();             // only one way for this login: no choice to make
  await setValue(q("video-schedule-pay-method"), "cash");
  expect(q("video-schedule-save").disabled).toBe(true);
  await setValue(q("video-schedule-pay-tendered"), "60");
  api.post.mockResolvedValueOnce({ data: { id: "b-1", date_label: "Mon, May 5, 2031", time: "10:00",
                                           taken: { amount: 50, change: 10, pos_open_drawer_token: "tok-1" } } });
  await act(async () => { q("video-schedule-save").click(); q("video-schedule-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions", {
    client_id: "c-1", dog_id: "d-1", date: "2031-05-05", time: "10:00", notes: "", free: false,
    payment: { method: "cash", tendered_amount: 60 } }]]);
  expect(toast.success).toHaveBeenCalledWith("Video session booked for Mon, May 5, 2031 at 10:00 AM. $50.00 taken. Change to give: $10.00.");
  expect(openDrawer).toHaveBeenCalledWith("tok-1");
  expect(onCreated).toHaveBeenCalledTimes(1);
});

test("a card is recorded, not charged, and the form says so; a check needs no cash count", async () => {
  await openSchedule({ canMakeFree: false, canTakePayments: true });
  await setValue(q("video-schedule-pay-method"), "card");
  expect(q("video-schedule-pay-card-note").textContent).toMatch(/does not charge the card reader/);
  await setValue(q("video-schedule-pay-method"), "check");
  expect(q("video-schedule-pay-tendered")).toBeNull();
  expect(q("video-schedule-save").disabled).toBe(false);
});

test("a login that can do neither is told which permissions it lacks", async () => {
  await mount(<VideoScheduleModal price={50} canMakeFree={false} canTakePayments={false} />);
  expect(q("video-schedule-no-pricing").textContent).toMatch(/pricing.*take payments/);
  expect(q("video-schedule-save").disabled).toBe(true);
});

// ───────────── the video viewer, and what a client is told about their money

test("staff can save a copy of a client's video; a client's own viewer has no such link", async () => {
  const session = { id: "s-1", dog_name: "Biscuit", client_name: "Robin Vale", date_label: "Mon, May 5, 2031", time: "14:30" };
  api.get.mockResolvedValueOnce({ data: { stream_path: "/video-sessions/clip-stream/play", download_path: "/video-sessions/clip-stream/save",
                                          size_bytes: 1024 * 1024, keep_days: 90 } });
  await mount(<VideoClipModal session={session} onClose={() => {}} />);
  expect(q("video-clip-download").getAttribute("href")).toBe("/api/video-sessions/clip-stream/save");
  expect(q("video-clip-keep").textContent).toMatch(/kept here for 90 days after the session/);
  act(() => root.unmount()); host.remove();

  api.get.mockResolvedValueOnce({ data: { stream_path: "/video-sessions/clip-stream/play", size_bytes: 1024 * 1024, keep_days: 90 } });
  await mount(<VideoClipModal session={session} onClose={() => {}} />);
  expect(q("video-clip-player")).not.toBeNull();
  expect(q("video-clip-download")).toBeNull();
});

test("after cancelling, a client is told where their money is", () => {
  expect(refundToast({ state: "sent", amount: 50 }, { client: true })).toMatch(/Your \$50\.00 is on its way back to your card/);
  expect(refundToast({ state: "pending", amount: 50 }, { client: true })).toMatch(/on its way back to your card/);
  expect(refundToast({ state: "manual", amount: 50 }, { client: true })).toBe("Cancelled. We'll refund your $50.00 and be in touch.");
  expect(refundToast(undefined, { client: true })).toBe("Video session cancelled");   // a free one: nothing to say
  expect(refundToast({ state: "manual", amount: 50, in_person: true })).toMatch(/Give back the \$50\.00 they paid in person/);
});

// ───────────── the card reader
//
// The real hook talks to the Register's reader routes and polls Stripe. Here it is a
// stand-in the test drives: `mockReader.set(charge)` is "the reader now says this".
const mockReader = {
  start: jest.fn(), cancel: jest.fn(async () => undefined), reset: jest.fn(), set: null,
};
jest.mock("../../lib/useStripeTerminalCharge", () => ({
  useStripeTerminalCharge: () => {
    const React = require("react");
    const [charge, setCharge] = React.useState(null);
    mockReader.set = setCharge;
    return {
      charge,
      start: (amount) => { mockReader.start(amount); setCharge({ paymentIntentId: null, phase: "waiting", amount }); },
      cancel: async () => { const out = await mockReader.cancel(); if (out !== "already_succeeded") setCharge(null); return out; },
      reset: () => { mockReader.reset(); setCharge(null); },
    };
  },
}));
const VideoTakePaymentModal = require("./VideoTakePaymentModal").default;

const OWES = { id: "s-9", dog_name: "Biscuit", client_name: "Robin Vale", date_label: "Mon, May 5, 2031", time: "10:00", price: 50,
               state: "awaiting_payment" };
const readerSays = async (charge) => { await act(async () => { mockReader.set(charge); }); await flush(); };
const resetReader = () => { mockReader.start.mockClear(); mockReader.cancel.mockReset(); mockReader.cancel.mockResolvedValue(undefined); mockReader.reset.mockClear(); };

test("for the card reader the session is booked first, then handed to the reader", async () => {
  resetReader();
  const onCreated = jest.fn();
  await openSchedule({ canMakeFree: false, canTakePayments: true, onCreated });
  await setValue(q("video-schedule-pay-method"), "stripe_terminal");
  expect(q("video-schedule-pay-reader-note").textContent).toMatch(/booked first, holding its time/);
  expect(q("video-schedule-save").textContent).toMatch(/Book, then charge the card reader/);
  const held = { ...OWES, id: "b-7" };
  api.post.mockResolvedValueOnce({ data: held });
  await act(async () => { q("video-schedule-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions", {
    client_id: "c-1", dog_id: "d-1", date: "2031-05-05", time: "10:00", notes: "", free: false, hold_for_payment: true }]]);
  expect(onCreated).toHaveBeenCalledWith(held, expect.objectContaining({
    chargeReader: true, pay: expect.objectContaining({ method: "stripe_terminal", split: false }) }));
  expect(mockReader.start).not.toHaveBeenCalled();           // no card is touched by the schedule form itself
});

test("the reader is charged for the session's price, and the charge is sent to the server once it goes through", async () => {
  resetReader();
  const onDone = jest.fn();
  await mount(<VideoTakePaymentModal session={OWES} onDone={onDone} onClose={() => {}} />);
  await setValue(q("video-take-payment-method"), "stripe_terminal");
  expect(q("video-take-payment-save")).toBeNull();           // there is nothing to "take": the reader does it
  expect(q("video-take-payment-charge").textContent).toMatch(/Charge \$50\.00 on the reader/);
  await act(async () => { q("video-take-payment-charge").click(); });
  expect(mockReader.start).toHaveBeenCalledWith(50);
  expect(q("video-take-payment-reader-status").textContent).toMatch(/Waiting for the card on the reader/);
  expect(q("video-take-payment-method").disabled).toBe(true); // the way of paying can't change mid-charge
  expect(q("video-take-payment-charge").disabled).toBe(true);
  expect(api.post).not.toHaveBeenCalled();                   // not paid until the card has gone through

  api.post.mockResolvedValueOnce({ data: { taken: { amount: 50, change: null } } });
  await readerSays({ paymentIntentId: "pi_1", phase: "succeeded", amount: 50 });
  await readerSays({ paymentIntentId: "pi_1", phase: "succeeded", amount: 50 });   // the same charge reported again
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/s-9/pay", { method: "stripe_terminal", tendered_amount: null, provider_ref: "pi_1" }]]);
  expect(toast.success).toHaveBeenLastCalledWith("Paid. The session is confirmed.");
  expect(onDone).toHaveBeenCalledTimes(1);
});

test("opened from the schedule form it goes straight to the reader", async () => {
  resetReader();
  await mount(<VideoTakePaymentModal session={OWES} presetMethod="stripe_terminal" autoCharge onClose={() => {}} />);
  expect(q("video-take-payment-method").value).toBe("stripe_terminal");
  expect(mockReader.start.mock.calls).toEqual([[50]]);
});

test("a declined card says nothing was charged and can be tried again", async () => {
  resetReader();
  await mount(<VideoTakePaymentModal session={OWES} presetMethod="stripe_terminal" autoCharge onClose={() => {}} />);
  await readerSays({ paymentIntentId: "pi_2", phase: "error", amount: 50, error: "Your card was declined." });
  expect(q("video-take-payment-reader-status").textContent).toBe("Your card was declined. Nothing was charged.");
  expect(api.post).not.toHaveBeenCalled();
  expect(q("video-take-payment-charge").textContent).toMatch(/Try the reader again/);
  await act(async () => { q("video-take-payment-charge").click(); });
  expect(mockReader.start).toHaveBeenCalledTimes(2);
});

test("if the session can't take a card that went through, what happened to the card stays on screen", async () => {
  resetReader();
  const onDone = jest.fn();
  await mount(<VideoTakePaymentModal session={OWES} presetMethod="stripe_terminal" autoCharge onDone={onDone} onClose={() => {}} />);
  api.post.mockRejectedValueOnce({ response: { data: { detail: "This video session is already paid for (or free). The card charge has been refunded." } } });
  await readerSays({ paymentIntentId: "pi_3", phase: "succeeded", amount: 50 });
  expect(q("video-take-payment-refused").textContent).toMatch(/card went through, but the session couldn't take the payment/);
  expect(q("video-take-payment-refused").textContent).toMatch(/The card charge has been refunded\./);
  expect(onDone).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();                // a toast would vanish; this must not
});

// Sweep finding 10 (2026-11-29): any failure used to drop the charge and offer
// the reader again, though the server only refunds a card it took hold of.
test("a lost connection after the card went through keeps the charge: save again, never charge again", async () => {
  resetReader();
  const onDone = jest.fn();
  await mount(<VideoTakePaymentModal session={OWES} presetMethod="stripe_terminal" autoCharge onDone={onDone} onClose={() => {}} />);
  api.post.mockRejectedValueOnce(new Error("Network Error"));       // no answer at all
  await readerSays({ paymentIntentId: "pi_5", phase: "succeeded", amount: 50 });
  expect(q("video-take-payment-held").textContent).toMatch(/card was charged \$50\.00, but the payment isn't saved yet/);
  expect(q("video-take-payment-held").textContent).toMatch(/has not been refunded/);
  expect(mockReader.reset).not.toHaveBeenCalled();                  // the charge is kept
  expect(q("video-take-payment-charge").disabled).toBe(true);       // the reader is not offered again
  expect(q("video-take-payment-refused")).toBeNull();

  api.post.mockResolvedValueOnce({ data: { taken: { amount: 50, change: null } } });
  await act(async () => { q("video-take-payment-save-again").click(); });
  await flush();
  const pays = api.post.mock.calls.filter(([path]) => path === "/admin/video-sessions/s-9/pay");
  expect(pays.map(([, body]) => body.provider_ref)).toEqual(["pi_5", "pi_5"]);   // the SAME charge, sent again
  expect(onDone).toHaveBeenCalledTimes(1);
});

test("a refusal that never touched the card keeps it, and it can be refunded from here", async () => {
  resetReader();
  await mount(<VideoTakePaymentModal session={OWES} presetMethod="stripe_terminal" autoCharge onClose={() => {}} />);
  api.post.mockRejectedValueOnce({ response: { data: { detail: "Could not verify the card payment: Stripe error." } } });
  await readerSays({ paymentIntentId: "pi_6", phase: "succeeded", amount: 50 });
  expect(q("video-take-payment-held").textContent).toMatch(/Could not verify the card payment/);
  expect(mockReader.reset).not.toHaveBeenCalled();

  api.post.mockResolvedValueOnce({ data: { ok: true, refunded: true } });
  await act(async () => { q("video-take-payment-refund-held").click(); });
  await flush();
  expect(api.post.mock.calls.some(([path]) => path === "/pos/terminal/charges/pi_6/refund-unused")).toBe(true);
  expect(mockReader.reset).toHaveBeenCalledTimes(1);
});

test("closing while the reader is waiting cancels the charge, unless the card had already gone through", async () => {
  resetReader();
  const onClose = jest.fn();
  await mount(<VideoTakePaymentModal session={OWES} presetMethod="stripe_terminal" autoCharge onClose={onClose} />);
  mockReader.cancel.mockResolvedValueOnce("already_succeeded");
  await act(async () => { q("video-take-payment-cancel").click(); });
  await flush();
  expect(mockReader.cancel).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();                    // the card was charged: this must be seen through, not closed

  await readerSays({ paymentIntentId: null, phase: "waiting", amount: 50 });
  await act(async () => { q("video-take-payment-cancel").click(); });
  await flush();
  expect(mockReader.cancel).toHaveBeenCalledTimes(2);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("money is never 'given back' on the reader: the app refunds a reader payment itself", async () => {
  resetReader();
  const paidOnReader = { ...OWES, state: "cancelled", paid_how: "stripe_terminal", owed_back: 50 };
  await mount(<VideoTakePaymentModal session={paidOnReader} mode="give_back" onClose={() => {}} />);
  const offered = [...q("video-take-payment-method").options].map((o) => o.value);
  expect(offered).not.toContain("stripe_terminal");
  expect(offered).toContain("cash");
  expect(q("video-take-payment-method").value).toBe("");     // it doesn't start on a way that isn't offered
  expect(q("video-take-payment-charge")).toBeNull();
});

// ───────────── a split payment, and the receipt

const VideoReceiptModal = require("./VideoReceiptModal").default;
const { printReceipt } = require("../../lib/posAgent");

test("a payment can be split between two ways, and the second gets whatever is left", async () => {
  resetReader();
  const onCreated = jest.fn();
  await openSchedule({ canMakeFree: false, canTakePayments: true, onCreated });
  await setValue(q("video-schedule-pay-method"), "cash");
  await act(async () => { q("video-schedule-pay-split-toggle").click(); });
  expect(q("video-schedule-pay-tendered")).toBeNull();        // in a split the cash part is just its amount
  expect(q("video-schedule-save").disabled).toBe(true);       // not until both halves are said

  await setValue(q("video-schedule-pay-amount"), "50");       // nothing left for a second way
  expect(q("video-schedule-pay-amount-error").textContent).toMatch(/between \$0\.01 and \$49\.99/);
  await setValue(q("video-schedule-pay-amount"), "20");
  expect(document.body.querySelector('label[for="video-schedule-pay-method2"]').textContent).toBe("The rest ($30.00) by");
  expect([...q("video-schedule-pay-method2").options].map((o) => o.value)).not.toContain("cash");   // two different ways
  expect(q("video-schedule-save").disabled).toBe(true);
  await setValue(q("video-schedule-pay-method2"), "check");
  expect(q("video-schedule-pay-split-cash-note").textContent).toMatch(/cash you keep/);

  api.post.mockResolvedValueOnce({ data: { id: "b-2", date_label: "Mon, May 5, 2031", time: "10:00", taken: { amount: 50, change: 0 } } });
  await act(async () => { q("video-schedule-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions", {
    client_id: "c-1", dog_id: "d-1", date: "2031-05-05", time: "10:00", notes: "", free: false,
    payment: { tenders: [{ method: "cash", amount: 20 }, { method: "check", amount: 30 }] } }]]);
  expect(onCreated).toHaveBeenCalledTimes(1);
});

test("turning the split off goes back to one way for the whole price", async () => {
  resetReader();
  await openSchedule({ canMakeFree: false, canTakePayments: true });
  await setValue(q("video-schedule-pay-method"), "check");
  await act(async () => { q("video-schedule-pay-split-toggle").click(); });
  await setValue(q("video-schedule-pay-amount"), "20");
  await setValue(q("video-schedule-pay-method2"), "venmo");
  await act(async () => { q("video-schedule-pay-split-toggle").click(); });
  expect(q("video-schedule-pay-amount")).toBeNull();
  api.post.mockResolvedValueOnce({ data: { id: "b-3", date_label: "Mon, May 5, 2031", time: "10:00", taken: { amount: 50 } } });
  await act(async () => { q("video-schedule-save").click(); });
  await flush();
  expect(api.post.mock.calls[0][1].payment).toEqual({ method: "check", tendered_amount: null });
});

test("a split with the card reader books first and carries the split to the reader step", async () => {
  resetReader();
  const onCreated = jest.fn();
  await openSchedule({ canMakeFree: false, canTakePayments: true, onCreated });
  await setValue(q("video-schedule-pay-method"), "cash");
  await act(async () => { q("video-schedule-pay-split-toggle").click(); });
  await setValue(q("video-schedule-pay-amount"), "20");
  await setValue(q("video-schedule-pay-method2"), "stripe_terminal");
  expect(q("video-schedule-save").textContent).toMatch(/Book, then charge the card reader/);
  api.post.mockResolvedValueOnce({ data: { ...OWES, id: "b-4" } });
  await act(async () => { q("video-schedule-save").click(); });
  await flush();
  expect(api.post.mock.calls[0][1]).toEqual(expect.objectContaining({ hold_for_payment: true }));
  expect(api.post.mock.calls[0][1]).not.toHaveProperty("payment");
  const [, next] = onCreated.mock.calls[0];
  expect(next.pay).toEqual(expect.objectContaining({ split: true, method: "cash", amount: "20", method2: "stripe_terminal" }));
});

test("in a split the reader is charged for its part only, and both parts are sent together", async () => {
  resetReader();
  const split = { split: true, method: "cash", amount: "20", method2: "stripe_terminal" };
  await mount(<VideoTakePaymentModal session={OWES} presetPay={split} autoCharge onClose={() => {}} onDone={() => {}} />);
  expect(mockReader.start.mock.calls).toEqual([[30]]);        // $30 of the $50, not all of it
  expect(q("video-take-payment-reader-status").textContent).toMatch(/\$30\.00/);
  api.post.mockResolvedValueOnce({ data: { taken: { amount: 50 } } });
  await readerSays({ paymentIntentId: "pi_9", phase: "succeeded", amount: 30 });
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/s-9/pay", { tenders: [
    { method: "cash", amount: 20 }, { method: "stripe_terminal", amount: 30, provider_ref: "pi_9" }] }]]);
});

test("a split that isn't finished can't be sent to the reader", async () => {
  resetReader();
  await mount(<VideoTakePaymentModal session={OWES} onClose={() => {}} />);
  await setValue(q("video-take-payment-method"), "stripe_terminal");
  await act(async () => { q("video-take-payment-split-toggle").click(); });
  expect(q("video-take-payment-charge").disabled).toBe(true);
  await act(async () => { q("video-take-payment-charge").click(); });
  expect(mockReader.start).not.toHaveBeenCalled();
});

test("the receipt can be seen, printed on the front-desk printer and emailed", async () => {
  const session = { id: "s-5", receipt_id: "abcd1234-receipt" };
  api.get.mockResolvedValueOnce({ data: {
    kind: "tab_payment", receipt_number: "ABCD1234", date_time: "2031-05-05T14:00:00+00:00", client_name: "Robin Vale", staff_name: "Dee Desk",
    business_name: "Sit Happens", payment_amount: 50, payment_method: "Cash $20.00 + Check $30.00", tendered_amount: 20, change_given: 0,
    line_items: [{ description: "Video Help Session - Biscuit - Mon, May 5, 2031 at 10:00 AM", amount: 50 }, { description: "Refunded", amount: -50 }] } });
  await mount(<VideoReceiptModal session={session} onClose={() => {}} />);
  expect(api.get).toHaveBeenCalledWith("/receipts/tab_payment/abcd1234-receipt");
  expect(q("video-receipt-body").textContent).toMatch(/Receipt #ABCD1234/);
  expect(q("video-receipt-line-0").textContent).toMatch(/Video Help Session - Biscuit.*\$50\.00/);
  expect(q("video-receipt-line-1").textContent).toBe("Refunded-$50.00");
  expect(q("video-receipt-how").textContent).toBe("Payment: Cash $20.00 + Check $30.00");

  api.post.mockResolvedValueOnce({ data: { print_receipt_token: "tok-print" } });
  printReceipt.mockResolvedValueOnce({ ok: true });
  await act(async () => { q("video-receipt-print").click(); });
  await flush();
  expect(api.post.mock.calls[0]).toEqual(["/admin/video-sessions/s-5/receipt/print-token"]);
  expect(printReceipt).toHaveBeenCalledWith("tok-print");     // the printer fetches the receipt itself with this
  expect(toast.success).toHaveBeenLastCalledWith("Sent to the front-desk printer.");

  api.post.mockResolvedValueOnce({ data: { print_receipt_token: "tok-2" } });
  printReceipt.mockResolvedValueOnce({ ok: false, error: "Could not reach the local POS agent" });
  await act(async () => { q("video-receipt-print").click(); });
  await flush();
  expect(toast.error).toHaveBeenLastCalledWith("Could not reach the local POS agent");

  api.post.mockResolvedValueOnce({ data: { ok: true } });
  await act(async () => { q("video-receipt-email").click(); });
  await flush();
  expect(api.post.mock.calls.at(-1)).toEqual(["/receipts/tab_payment/abcd1234-receipt/email", {}]);
  expect(toast.success).toHaveBeenLastCalledWith("Receipt emailed to the client.");
});

test("a receipt set to print by itself is sent to the printer when the payment is taken", async () => {
  resetReader();
  printReceipt.mockClear();
  printReceipt.mockResolvedValue({ ok: true });
  await mount(<VideoTakePaymentModal session={OWES} onClose={() => {}} onDone={() => {}} />);
  await setValue(q("video-take-payment-method"), "check");
  api.post.mockResolvedValueOnce({ data: { taken: { amount: 50, pos_print_receipt_token: "tok-auto" } } });
  await act(async () => { q("video-take-payment-save").click(); });
  await flush();
  expect(printReceipt).toHaveBeenCalledWith("tok-auto");
});
