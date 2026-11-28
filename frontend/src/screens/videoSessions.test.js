/* Training → Video Sessions (owner request, 2026-11-28): staff's list of video
 * help sessions. Mounted, same harness as components/bookingPayNow.test.js.
 *
 * Pins what the screen must never get wrong: the Start call button opens the
 * saved link, "Session done" is offered only once the day has come and the
 * session is settled, and a finished session offers nothing to press.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import VideoSessions from "./VideoSessions";

jest.mock("../lib/api", () => ({
  API_BASE: "/api",
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
// The real picker is the whole homework template screen; these tests only need "practice was assigned".
jest.mock("../components/HomeworkTemplatePicker", () => ({
  __esModule: true,
  default: ({ dogs, defaultDogId, onAssigned, onClose }) => (
    <button data-testid="mock-picker" data-dog={defaultDogId} data-dogs={dogs.map((d) => d.id).join(",")}
            onClick={() => { onAssigned({ id: "hw-1", title: "Door routine" }); onClose(); }}>assign</button>
  ),
}));
// The real schedule form loads every client and dog; here it only has to show what it was opened with.
jest.mock("../components/video/VideoScheduleModal", () => ({
  __esModule: true,
  default: ({ presetClientId, presetDogId, onCreated }) => (
    <>
      <button data-testid="mock-schedule" data-client={presetClientId} data-dog={presetDogId}
              onClick={() => onCreated({ id: "booked-1" })}>book</button>
      {/* Booked to be paid on the card reader: the form hands the held session back with this note. */}
      <button data-testid="mock-schedule-reader"
              onClick={() => onCreated({ id: "held-1", dog_name: "Biscuit", client_name: "Robin Vale", date_label: "Mon, May 5, 2031",
                                         time: "10:00", price: 50, state: "awaiting_payment" }, { chargeReader: true })}>book for reader</button>
    </>
  ),
}));
const mockReaderStart = jest.fn();
jest.mock("../lib/useStripeTerminalCharge", () => ({
  useStripeTerminalCharge: () => ({ charge: null, start: mockReaderStart, cancel: async () => undefined, reset: () => {} }),
}));
const mockConfirm = jest.fn();
const mockAsk = jest.fn();
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => mockConfirm, usePromptDialog: () => mockAsk }));

const { api } = require("../lib/api");

global.IS_REACT_ACT_ENVIRONMENT = true;

const LINK = "https://meet.example.com/room";
const row = (id, bucket, extra = {}) => ({
  id, bucket, status: "approved", state: "confirmed", free: true, paid: false, price: 50,
  dog_name: "Biscuit", client_name: "Robin Vale", date: "2031-05-05", date_label: "Mon, May 5, 2031", time: "14:30",
  duration_minutes: 60, notes: "", free_reason: "", join_url: LINK, ...extra,
});

let listing, root, host;
const q = (testid) => host.querySelector(`[data-testid="${testid}"]`);
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

async function mount(can = () => true) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<VideoSessions can={can} />); });
  await flush();
}

beforeEach(() => {
  listing = { today: "2031-05-05", join_url: LINK, can_make_free: true, sessions: [] };
  mockConfirm.mockReset();
  mockAsk.mockReset();
  api.get.mockReset();
  api.post.mockReset();
  api.delete.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/admin/video-sessions") return Promise.resolve({ data: listing });
    if (url === "/video-sessions/info") return Promise.resolve({ data: { price: 50, duration_minutes: 60, available: true } });
    return Promise.resolve({ data: [] });
  });
  api.post.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: { ok: true } });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("with no call link saved it says so, and the Start call button is off", async () => {
  listing = { ...listing, join_url: "", sessions: [row("a", "today", { join_url: "" })] };
  await mount();
  expect(q("video-no-link").textContent).toMatch(/can't book or join/);
  expect(q("video-start-a").disabled).toBe(true);
  expect(q("video-start-a").tagName).toBe("BUTTON");
});

test("Start call opens the saved link in a new tab", async () => {
  listing.sessions = [row("a", "today")];
  await mount();
  expect(q("video-no-link")).toBeNull();
  const start = q("video-start-a");
  expect(start.tagName).toBe("A");
  expect(start.getAttribute("href")).toBe(LINK);
  expect(start.getAttribute("target")).toBe("_blank");
  expect(start.getAttribute("rel")).toContain("noopener");
  expect(q("video-row-a").textContent).toContain("2:30 PM");
});

test("Session done is offered for today and for one never wrapped up, not for a future or unpaid one", async () => {
  listing.sessions = [
    row("old", "past"), row("now", "today"), row("later", "upcoming"),
    row("owes", "today", { free: false, state: "awaiting_payment" }),
  ];
  await mount();
  expect(q("video-done-old")).not.toBeNull();
  expect(q("video-done-now")).not.toBeNull();
  expect(q("video-done-later")).toBeNull();
  expect(q("video-done-owes")).toBeNull();
  expect(q("video-settled-owes").textContent).toBe("Awaiting payment");
  expect(q("video-section-past").textContent).toMatch(/Needs wrapping up/);
});

test("Session done asks first, then posts once and reloads", async () => {
  listing.sessions = [row("now", "today")];
  await mount();
  mockConfirm.mockResolvedValueOnce(false);
  await act(async () => { q("video-done-now").click(); });
  await flush();
  expect(api.post).not.toHaveBeenCalled();

  mockConfirm.mockResolvedValueOnce(true);
  const before = api.get.mock.calls.filter((c) => c[0] === "/admin/video-sessions").length;
  await act(async () => { q("video-done-now").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/now/done"]]);
  expect(api.get.mock.calls.filter((c) => c[0] === "/admin/video-sessions").length).toBe(before + 1);
});

test("Cancel goes through the booking's own cancel, with no charge asked for", async () => {
  listing.sessions = [row("later", "upcoming")];
  await mount();
  mockConfirm.mockResolvedValueOnce(true);
  await act(async () => { q("video-cancel-later").click(); });
  await flush();
  expect(mockConfirm.mock.calls[0][0].body).toMatch(/Nothing is charged/);
  expect(api.delete.mock.calls).toEqual([["/bookings/later"]]);
});

test("a finished session has nothing to press", async () => {
  listing.sessions = [row("fin", "finished", { status: "completed", state: "done" })];
  await mount();
  expect(q("video-state-fin").textContent).toBe("Done");
  expect(q("video-start-fin")).toBeNull();
  expect(q("video-done-fin")).toBeNull();
  expect(q("video-cancel-fin")).toBeNull();
});

test("Setup is only offered to someone who manages settings", async () => {
  await mount((perm) => perm !== "settings");
  expect(q("video-open-settings")).toBeNull();
  expect(q("video-open-schedule")).not.toBeNull();
  expect(q("video-empty")).not.toBeNull();
});

test("Client didn't join is offered only once the time has come, and says what will happen", async () => {
  listing.sessions = [
    row("soon", "today", { has_started: false }),
    row("now", "today", { has_started: true, free: false, paid: true, new_times_left: 1 }),
  ];
  await mount();
  expect(q("video-missed-soon")).toBeNull();
  mockConfirm.mockResolvedValueOnce(true);
  await act(async () => { q("video-missed-now").click(); });
  await flush();
  expect(mockConfirm.mock.calls[0][0].body).toMatch(/one new time at no charge/);
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/now/missed"]]);
});

test("one waiting for a new time can be re-timed, settled or overridden, but not started or cancelled", async () => {
  listing.sessions = [row("w", "waiting", { state: "needs_new_time", needs_new_time: true, free: false, paid: true, missed_count: 1 })];
  await mount();
  expect(q("video-section-waiting").textContent).toMatch(/waiting for a new time/);
  expect(q("video-state-w").textContent).toMatch(/needs a new time/);
  expect(q("video-missed-count-w").textContent).toBe("Missed once");
  expect(q("video-start-w")).toBeNull();
  expect(q("video-cancel-w")).toBeNull();
  expect(q("video-move-w")).not.toBeNull();
  expect(q("video-forfeit-w")).not.toBeNull();
  expect(q("video-refund-w")).not.toBeNull();
});

test("an override always asks why and sends the reason", async () => {
  listing.sessions = [row("f", "finished", { status: "cancelled", state: "forfeited", free: false, paid: true, missed_count: 2 })];
  await mount();
  expect(q("video-state-f").textContent).toMatch(/payment kept/);
  mockAsk.mockResolvedValueOnce(null);          // backed out
  await act(async () => { q("video-allow-f").click(); });
  await flush();
  mockAsk.mockResolvedValueOnce("   ");         // no reason given
  await act(async () => { q("video-allow-f").click(); });
  await flush();
  expect(api.post).not.toHaveBeenCalled();
  mockAsk.mockResolvedValueOnce("Their wifi was down");
  await act(async () => { q("video-allow-f").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/f/override", { action: "allow_new_time", reason: "Their wifi was down" }]]);
});

test("overrides are hidden from a login without the pricing permission", async () => {
  listing = { ...listing, can_make_free: false, sessions: [
    row("f", "finished", { status: "cancelled", state: "forfeited", free: false, paid: true }),
    row("w", "waiting", { state: "needs_new_time", needs_new_time: true, free: false, paid: true }),
  ] };
  await mount();
  expect(q("video-allow-f")).toBeNull();
  expect(q("video-forfeit-w")).toBeNull();
  expect(q("video-refund-w")).toBeNull();
  expect(q("video-move-w")).not.toBeNull();   // picking the new time is ordinary booking work
});

test("a clip the client sent can be watched, and is only fetched when opened", async () => {
  listing.sessions = [row("c", "upcoming", { has_clip: true, clip_filename: "barking.mp4" }), row("n", "upcoming")];
  api.get.mockImplementation((url) => {
    if (url === "/admin/video-sessions") return Promise.resolve({ data: listing });
    if (url === "/video-sessions/info") return Promise.resolve({ data: { price: 50, duration_minutes: 60 } });
    if (url === "/video-sessions/c/clip") return Promise.resolve({ data: { id: "m", filename: "barking.mp4", size_bytes: 314572800, stream_path: "/video-sessions/clip-stream/tok.en" } });
    return Promise.resolve({ data: [] });
  });
  await mount();
  expect(q("video-clip-n")).toBeNull();
  expect(api.get.mock.calls.some((c) => c[0] === "/video-sessions/c/clip")).toBe(false);
  await act(async () => { q("video-clip-c").click(); });
  await flush();
  const player = document.body.querySelector('[data-testid="video-clip-player"]');
  // Streamed from the signed link, not downloaded into the page first.
  expect(player.getAttribute("src")).toBe("/api/video-sessions/clip-stream/tok.en");
  expect(document.body.querySelector('[data-testid="video-clip-modal"]').textContent).toMatch(/300 MB/);
});

test("the write-up has a part for the client and a part for staff, and says when it will be sent", async () => {
  listing.sessions = [row("d", "finished", { status: "completed", state: "done" })];
  await mount();
  await act(async () => { q("video-notes-d").click(); });
  await flush();
  const body = (id) => document.body.querySelector(`[data-testid="${id}"]`);
  const type = async (el, text) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  expect(body("video-notes-save").textContent).toBe("Save notes");
  await type(body("video-notes-summary"), "  Practise the door routine.  ");
  await type(body("video-notes-staff"), "Follow up in two weeks");
  expect(body("video-notes-save").textContent).toBe("Save and send to client");
  await act(async () => { body("video-notes-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/d/notes", { summary: "Practise the door routine.", staff_note: "Follow up in two weeks" }]]);
});

test("a saved write-up and assigned practice show on the session", async () => {
  listing.sessions = [row("d", "finished", { status: "completed", state: "done", summary: "Door routine twice a day",
                                             staff_note: "Owner inconsistent", practice: [{ id: "hw-1", title: "Door routine" }] })];
  await mount();
  expect(q("video-writeup-d").textContent).toMatch(/Sent to client: Door routine twice a day/);
  expect(q("video-writeup-d").textContent).toMatch(/Staff note: Owner inconsistent/);
  expect(q("video-practice-d").textContent).toMatch(/Door routine/);
  expect(q("video-notes-d").textContent).toMatch(/Edit notes/);
});

test("practice is assigned with the existing picker, for that dog, and linked to the session", async () => {
  listing.sessions = [row("d", "finished", { status: "completed", state: "done", dog_id: "dog-9" }), row("u", "upcoming")];
  api.get.mockImplementation((url) => {
    if (url === "/admin/video-sessions") return Promise.resolve({ data: listing });
    if (url === "/dogs/options") return Promise.resolve({ data: [{ id: "dog-9", name: "Biscuit" }, { id: "dog-2", name: "Other" }] });
    return Promise.resolve({ data: {} });
  });
  await mount();
  expect(q("video-assign-u")).toBeNull();   // only once the session has happened
  await act(async () => { q("video-assign-d").click(); });
  await flush();
  const picker = document.body.querySelector('[data-testid="mock-picker"]');
  expect(picker.getAttribute("data-dog")).toBe("dog-9");
  expect(picker.getAttribute("data-dogs")).toBe("dog-9");
  await act(async () => { picker.click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/d/homework", { homework_id: "hw-1" }]]);
});

const question = (id, extra = {}) => ({
  id, dog_id: "dog-9", dog_name: "Biscuit", client_id: "c-1", client_name: "Robin Vale", message: "Barks at the door",
  status: "new", open: true, answered: false, reply: "", suggest_session: false, session_id: "", has_clip: false,
  created_at: "2031-05-01T10:00:00+00:00", ...extra,
});

test("questions from clients are listed with the ones still waiting first", async () => {
  listing = { ...listing, questions: [
    question("done", { open: false, answered: true, status: "resolved", reply: "Try a mat routine", replied_by_name: "Pat Owner" }),
    question("wait"),
  ] };
  await mount();
  expect(q("video-empty")).toBeNull();
  const ids = [...host.querySelectorAll('[data-testid^="video-question-state-"]')].map((n) => n.getAttribute("data-testid"));
  expect(ids).toEqual(["video-question-state-wait", "video-question-state-done"]);
  expect(q("video-questions").textContent).toMatch(/1 waiting/);
  expect(q("video-question-state-wait").textContent).toBe("Waiting for an answer");
  expect(q("video-question-reply-done").textContent).toMatch(/Your answer \(Pat Owner\): Try a mat routine/);
  expect(q("video-question-book-done")).toBeNull();      // answered: nothing more to offer but editing the answer
  expect(q("video-question-close-done")).toBeNull();
  expect(q("video-question-answer-done").textContent).toMatch(/Edit answer/);
});

test("an answer is sent with whether it suggests a session", async () => {
  listing = { ...listing, questions: [question("wait")] };
  await mount();
  await act(async () => { q("video-question-answer-wait").click(); });
  await flush();
  const el = (id) => document.body.querySelector(`[data-testid="${id}"]`);
  expect(el("video-reply-question").textContent).toBe("Barks at the door");
  expect(el("video-reply-save").disabled).toBe(true);     // no words yet
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el("video-reply-text"), "  Teach a mat routine.  ");
    el("video-reply-text").dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { el("video-reply-suggest").click(); });
  await act(async () => { el("video-reply-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-questions/wait/reply", { text: "Teach a mat routine.", suggest_session: true }]]);
});

test("booking a free session from a question starts on that client and dog, then marks the question answered", async () => {
  listing = { ...listing, questions: [question("wait")] };
  await mount();
  await act(async () => { q("video-question-book-wait").click(); });
  await flush();
  const form = document.body.querySelector('[data-testid="mock-schedule"]');
  expect(form.getAttribute("data-client")).toBe("c-1");
  expect(form.getAttribute("data-dog")).toBe("dog-9");
  await act(async () => { form.click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-questions/wait/session", { booking_id: "booked-1" }]]);
});

test("closing a question asks first, and its video opens from the question", async () => {
  listing = { ...listing, questions: [question("wait", { has_clip: true })] };
  api.get.mockImplementation((url) => {
    if (url === "/admin/video-sessions") return Promise.resolve({ data: listing });
    if (url === "/video-questions/wait/clip") return Promise.resolve({ data: { id: "m", size_bytes: 1048576, stream_path: "/video-sessions/clip-stream/q.tok" } });
    return Promise.resolve({ data: {} });
  });
  await mount();
  mockConfirm.mockResolvedValueOnce(false);
  await act(async () => { q("video-question-close-wait").click(); });
  await flush();
  expect(api.post).not.toHaveBeenCalled();
  mockConfirm.mockResolvedValueOnce(true);
  await act(async () => { q("video-question-close-wait").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-questions/wait/close"]]);

  await act(async () => { q("video-question-clip-wait").click(); });
  await flush();
  expect(document.body.querySelector('[data-testid="video-clip-player"]').getAttribute("src")).toBe("/api/video-sessions/clip-stream/q.tok");
  expect(document.body.querySelector('[data-testid="video-clip-modal"]').textContent).toMatch(/sent with their question/);
});

// ───────────── gaps closed 2026-11-28: money in person, refunds, Meet links, staff logins

const { toast } = require("sonner");
const body = (testid) => document.body.querySelector(`[data-testid="${testid}"]`);
const setValue = async (el, value) => {
  const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
};

test("with Google connected each session opens its OWN link, and no saved link is needed", async () => {
  listing = { ...listing, join_url: "", own_links: true,
              sessions: [row("a", "today", { join_url: "https://meet.google.com/aaa-bbbb-ccc", own_link: true }),
                         row("b", "today", { join_url: "https://meet.google.com/ddd-eeee-fff", own_link: true })] };
  await mount();
  expect(q("video-no-link")).toBeNull();
  expect(q("video-start-a").getAttribute("href")).toBe("https://meet.google.com/aaa-bbbb-ccc");
  expect(q("video-start-b").getAttribute("href")).toBe("https://meet.google.com/ddd-eeee-fff");
  expect(q("video-own-link-a").textContent).toMatch(/Its own Meet link/);
});

test("when Google stops working the screen says so and what is being used meanwhile", async () => {
  listing = { ...listing, meet: { connected: false, needs_reconnect: true, last_error: "x" }, sessions: [row("a", "today")] };
  await mount();
  expect(q("video-meet-reconnect").textContent).toMatch(/Google needs connecting again.*backup call link/);
});

test("coming back from Google says how it went, once, and opens Setup", async () => {
  window.history.replaceState({}, "", "/admin/training/video?meet=failed&why=You%20didn%27t%20allow%20it");
  await mount();
  expect(toast.error).toHaveBeenCalledWith("You didn't allow it");
  expect(window.location.search).toBe("");
  expect(body("video-settings-modal")).not.toBeNull();
});

test("Cancel says what happens to the money before it is pressed, and how it went after", async () => {
  listing.sessions = [row("card", "upcoming", { free: false, paid: true, paid_how: "online" }),
                      row("cash", "upcoming", { free: false, paid: true, paid_how: "cash" }), row("free", "upcoming")];
  await mount();
  const said = async (id) => {
    mockConfirm.mockResolvedValueOnce(false);
    await act(async () => { q(`video-cancel-${id}`).click(); });
    return mockConfirm.mock.calls.at(-1)[0].body;
  };
  expect(await said("card")).toMatch(/Their \$50\.00 goes back to their card/);
  expect(await said("cash")).toMatch(/paid \$50\.00 in person, so you'll need to give it back/);
  expect(await said("free")).toMatch(/Nothing is charged/);
  expect(q("video-paid-how-card").textContent).toBe("Paid online");
  expect(q("video-paid-how-cash").textContent).toBe("Paid by cash");

  mockConfirm.mockResolvedValueOnce(true);
  api.delete.mockResolvedValueOnce({ data: { ok: true, refund: { state: "sent", amount: 50 } } });
  await act(async () => { q("video-cancel-card").click(); });
  await flush();
  expect(toast.success).toHaveBeenLastCalledWith("Video session cancelled. $50.00 refunded to their card.");
});

test("a refund that needs a person, or is on its way, is said on the session", async () => {
  const gone = { status: "cancelled", state: "cancelled", free: false, paid: true };
  listing.sessions = [row("sent", "finished", { ...gone, refund_state: "sent", refund_amount: 50 }),
                      row("pending", "finished", { ...gone, refund_state: "pending", refund_amount: 50 }),
                      row("manual", "finished", { ...gone, refund_state: "manual", refund_amount: 50 })];
  await mount();
  expect(q("video-money-back-sent").textContent).toBe("Refunded $50.00");
  expect(q("video-money-back-pending").textContent).toMatch(/on its way to their card/);
  expect(q("video-money-back-manual").textContent).toMatch(/still to do in Shop → Online Orders/);
});

test("the owner's Refund sends the money back and says so", async () => {
  listing.sessions = [row("m", "finished", { status: "cancelled", state: "forfeited", free: false, paid: true })];
  await mount();
  mockAsk.mockResolvedValueOnce("Their wifi was down");
  api.post.mockResolvedValueOnce({ data: { refund_state: "sent", refund_amount: 50, owed_back: 0 } });
  await act(async () => { q("video-refund-m").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/m/override", { action: "refund", reason: "Their wifi was down" }]]);
  expect(toast.success).toHaveBeenLastCalledWith("Session closed. $50.00 refunded to their card.");
});

test("one not paid for yet can be paid at the desk by a login that takes payments", async () => {
  const owes = row("owes", "upcoming", { free: false, state: "awaiting_payment", join_url: "" });
  listing.sessions = [owes];
  await mount();
  expect(q("video-take-payment-owes")).toBeNull();           // this login doesn't take payments
  expect(q("video-start-owes")).toBeNull();                  // and there is no call to start until it is paid
  act(() => root.unmount()); host.remove();

  listing = { ...listing, can_take_payments: true, sessions: [owes] };
  await mount();
  await act(async () => { q("video-take-payment-owes").click(); });
  expect(body("video-take-payment-save").disabled).toBe(true);        // nothing chosen yet
  await setValue(body("video-take-payment-method"), "cash");
  await setValue(body("video-take-payment-tendered"), "40");
  expect(body("video-take-payment-change").textContent).toMatch(/\$10\.00 short/);
  expect(body("video-take-payment-save").disabled).toBe(true);
  await setValue(body("video-take-payment-tendered"), "60");
  expect(body("video-take-payment-change").textContent).toBe("Change to give: $10.00");
  api.post.mockResolvedValueOnce({ data: { taken: { amount: 50, change: 10, pos_open_drawer_token: null } } });
  await act(async () => { body("video-take-payment-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/owes/pay", { method: "cash", tendered_amount: 60 }]]);
  expect(toast.success).toHaveBeenLastCalledWith("Paid. The session is confirmed. Change to give: $10.00.");
  expect(body("video-take-payment-modal")).toBeNull();
});

test("a cancelled session paid in person is flagged until the money is given back", async () => {
  listing = { ...listing, can_take_payments: true, sessions: [row("c", "finished", {
    status: "cancelled", state: "cancelled", free: false, paid: true, paid_how: "check", owed_back: 50, refund_state: "manual" })] };
  await mount();
  expect(q("video-owed-back").textContent).toMatch(/1 cancelled session has money to give back.*Robin Vale · \$50\.00/);
  expect(q("video-money-back-c").textContent).toBe("Give back $50.00: they paid in person");
  await act(async () => { q("video-give-back-c").click(); });
  expect(body("video-take-payment-method").value).toBe("check");      // starts on the way they paid
  expect(body("video-take-payment-tendered")).toBeNull();             // nothing to count when giving back
  api.post.mockResolvedValueOnce({ data: { taken: { amount: 50 } } });
  await act(async () => { body("video-take-payment-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/video-sessions/c/money-given-back", { method: "check", tendered_amount: null }]]);
});

test("in the Employee Portal the screen offers only what that login can do on the server", async () => {
  listing.sessions = [row("d", "finished", { status: "completed", state: "done" })];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const can = (key) => key === "booking_edit";               // no clients_view, no settings
  await act(async () => { root.render(<VideoSessions can={can} canAssignPractice={false} />); });
  await flush();
  expect(q("video-notes-d")).not.toBeNull();
  expect(q("video-assign-d")).toBeNull();                    // assigning from a template is an owner-login action
  expect(q("video-open-schedule")).toBeNull();               // the schedule form needs the client list
  expect(q("video-open-settings")).toBeNull();
});

test("a session booked for the card reader goes straight to the reader, for that session", async () => {
  listing = { ...listing, can_take_payments: true };
  mockReaderStart.mockClear();
  await mount();
  await act(async () => { q("video-open-schedule").click(); });
  await act(async () => { q("mock-schedule-reader").click(); });
  await flush();
  expect(body("video-take-payment-about").textContent).toMatch(/Biscuit · Robin Vale, Mon, May 5, 2031 at 10:00 AM/);
  expect(body("video-take-payment-method").value).toBe("stripe_terminal");
  expect(mockReaderStart.mock.calls).toEqual([[50]]);        // the session's price, charged once
  expect(q("mock-schedule")).toBeNull();                     // the schedule form has closed
});

test("a session paid on the reader says its money goes back to that card", async () => {
  listing.sessions = [row("r", "upcoming", { free: false, paid: true, paid_how: "stripe_terminal" })];
  await mount();
  expect(q("video-paid-how-r").textContent).toBe("Paid by card reader");
  mockConfirm.mockResolvedValueOnce(false);
  await act(async () => { q("video-cancel-r").click(); });
  expect(mockConfirm.mock.calls.at(-1)[0].body).toMatch(/Their \$50\.00 goes back to the card they paid with/);
});

test("a session paid at the desk shows each part of a split, has a Receipt, and says when its card payment is disputed", async () => {
  listing.sessions = [
    row("split", "upcoming", { free: false, paid: true, paid_how: "split", receipt_id: "rcpt-1",
                               paid_parts: [{ method: "cash", amount: 20 }, { method: "stripe_terminal", amount: 30 }], dispute_status: "needs_response" }),
    row("lost", "finished", { status: "completed", state: "done", free: false, paid: true, paid_how: "stripe_terminal", receipt_id: "rcpt-2",
                              dispute_status: "lost" }),
    row("online", "upcoming", { free: false, paid: true, paid_how: "online" }),
  ];
  await mount();
  expect(q("video-paid-how-split").textContent).toBe("Paid by cash $20.00 + card reader $30.00");
  expect(q("video-dispute-split").textContent).toBe("Card payment disputed");
  expect(q("video-dispute-lost").textContent).toBe("Card dispute lost");
  expect(q("video-dispute-online")).toBeNull();
  expect(q("video-receipt-online")).toBeNull();               // an online payment's receipt is the Shop order's
  expect(q("video-receipt-lost")).not.toBeNull();             // still there once the session is finished

  api.get.mockImplementation((url) => (url === "/receipts/tab_payment/rcpt-1"
    ? Promise.resolve({ data: { receipt_number: "RCPT0001", payment_amount: 50, payment_method: "Cash $20.00 + Card reader $30.00", line_items: [] } })
    : Promise.resolve({ data: listing })));
  await act(async () => { q("video-receipt-split").click(); });
  await flush();
  expect(body("video-receipt-how").textContent).toBe("Payment: Cash $20.00 + Card reader $30.00");
});
