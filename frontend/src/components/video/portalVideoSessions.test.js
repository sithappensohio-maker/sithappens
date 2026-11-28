/* The client's Video Help Session card (owner request, 2026-11-28). Mounted,
 * same harness as components/bookingPayNow.test.js.
 *
 * Pins: nothing is shown unless video sessions are offered or the client has
 * one; Join only works around the session's time; a booking is saved BEFORE
 * the card page opens and the payment names that booking, not a price.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import PortalVideoSessions from "./PortalVideoSessions";

jest.mock("../../lib/api", () => ({
  API_BASE: "/api",
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => (typeof e === "string" ? e : ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/leavePage", () => ({ leaveTo: jest.fn() }));
jest.mock("../../lib/date", () => ({ todayISO: () => "2031-05-01", addDaysISO: () => "2031-06-30" }));
const mockConfirm = jest.fn();
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => mockConfirm }));

const { api } = require("../../lib/api");
const { leaveTo } = require("../../lib/leavePage");

global.IS_REACT_ACT_ENVIRONMENT = true;

const INFO = { available: true, price: 50, duration_minutes: 60, max_advance_days: 60, clip_max_bytes: 1024 * 1024 * 1024 };
const LINK = "https://meet.example.com/room";
const session = (id, extra = {}) => ({
  id, state: "confirmed", paid: true, free: false, price: 50, dog_name: "Biscuit", date: "2031-05-05",
  date_label: "Mon, May 5, 2031", time: "14:30", duration_minutes: 60, can_join: false, join_url: "", ...extra,
});
const GRID = { date: "2031-05-05", closed: false, duration_minutes: 60, slots: [{ time: "10:00", available: true }, { time: "10:30", available: false }] };
const DOGS = [{ id: "d-1", name: "Biscuit" }];

let info, mine, past, asked, root, host, bookReply, checkoutReply;
const q = (testid) => document.body.querySelector(`[data-testid="${testid}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const posts = (url) => api.post.mock.calls.filter((c) => c[0] === url);

async function mount(dogs = DOGS) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<PortalVideoSessions dogs={dogs} />); });
  await flush();
}

beforeEach(() => {
  info = INFO;
  mine = [];
  past = [];
  asked = [];
  bookReply = () => Promise.resolve({ data: { ...session("b-1", { state: "awaiting_payment", paid: false }), pay: { kind: "video_session", ref_id: "vs:b-1", amount: 50 } } });
  checkoutReply = () => Promise.resolve({ data: { url: "https://checkout.stripe.com/pay/abc", order_id: "o-1" } });
  mockConfirm.mockReset();
  leaveTo.mockReset();
  api.get.mockReset();
  api.post.mockReset();
  api.put.mockReset();
  api.put.mockResolvedValue({ data: { ok: true } });
  api.delete.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/video-sessions/info") return Promise.resolve({ data: info });
    if (url === "/portal/video-sessions") return Promise.resolve({ data: { sessions: mine, past, questions: asked } });
    if (url === "/video-sessions/slots") return Promise.resolve({ data: GRID });
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url === "/portal/video-sessions") return bookReply();
    if (url === "/shop/checkout") return checkoutReply();
    if (url === "/portal/video-sessions/s-1/clip/uploads") return Promise.resolve({ data: { upload_id: "up1", chunk_bytes: 8 * 1024 * 1024 } });
    if (url === "/portal/video-questions") return Promise.resolve({ data: { id: "q-1", dog_name: "Biscuit", open: true } });
    if (url === "/portal/video-questions/q-1/clip/uploads") return Promise.resolve({ data: { upload_id: "upq", chunk_bytes: 8 * 1024 * 1024 } });
    return Promise.resolve({ data: {} });
  });
  api.delete.mockResolvedValue({ data: { ok: true } });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("it stays hidden when video sessions are not offered and the client has none", async () => {
  info = { ...INFO, available: false };
  await mount();
  expect(q("portal-video-sessions")).toBeNull();
});

test("a client with a session still sees it after booking is turned off, without a Book button", async () => {
  info = { ...INFO, available: false };
  mine = [session("s-1")];
  await mount();
  expect(q("portal-video-row-s-1")).not.toBeNull();
  expect(q("portal-video-book")).toBeNull();
});

test("Join opens the call link as soon as the session is confirmed, not only at its time", async () => {
  // Owner's test, 2026-11-28: the email had the link but the portal's Join stayed
  // greyed out until half an hour before, so the portal seemed to have no meeting info.
  mine = [session("days-away", { join_url: LINK }), session("now", { can_join: true, join_url: LINK }), session("no-link")];
  await mount();
  for (const id of ["days-away", "now"]) {
    const join = q(`portal-video-join-${id}`);
    expect(join.tagName).toBe("A");
    expect(join.getAttribute("href")).toBe(LINK);
    expect(join.getAttribute("target")).toBe("_blank");
  }
  expect(q("portal-video-status-days-away").textContent).toMatch(/Tap Join at your session time/);
  expect(q("portal-video-status-now").textContent).toMatch(/It's time/);
  // Only when the business has no link saved is there nothing to open.
  expect(q("portal-video-join-no-link").disabled).toBe(true);
  expect(q("portal-video-status-no-link").textContent).toMatch(/We'll send you the call link/);
});

test("the card reports the client's live sessions, for the banner at the top of Home", async () => {
  mine = [session("s-1", { join_url: LINK })];
  const onSessions = jest.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<PortalVideoSessions dogs={DOGS} onSessions={onSessions} />); });
  await flush();
  expect(onSessions).toHaveBeenCalledWith(mine);
});

test("one waiting to be paid says so and its Pay button pays for THAT booking", async () => {
  mine = [session("s-1", { state: "awaiting_payment", paid: false, pay: { kind: "video_session", ref_id: "vs:s-1", amount: 50 } })];
  await mount();
  expect(q("portal-video-status-s-1").textContent).toMatch(/Not confirmed yet: \$50\.00 to pay/);
  expect(q("portal-video-join-s-1")).toBeNull();
  await act(async () => { q("portal-video-pay-s-1").click(); });
  await flush();
  const sent = posts("/shop/checkout")[0][1];
  expect(sent.items).toEqual([{ kind: "video_session", ref_id: "vs:s-1", quantity: 1 }]);
  expect(sent.idempotency_key).toBeTruthy();
  expect(leaveTo).toHaveBeenCalledWith("https://checkout.stripe.com/pay/abc");
});

async function fillAndSubmit() {
  await act(async () => { q("portal-video-book").click(); });
  await flush();
  const date = q("video-book-slots-date");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(date, "2031-05-05");
    date.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
  expect(q("video-book-slots-time-10:30").disabled).toBe(true);
  await act(async () => { q("video-book-slots-time-10:00").click(); });
  await flush();
  await act(async () => { q("video-book-submit").click(); });
  await flush();
}

test("booking saves the session first, then opens the card page for that booking", async () => {
  await mount();
  await fillAndSubmit();
  expect(posts("/portal/video-sessions")[0][1]).toEqual({ dog_id: "d-1", date: "2031-05-05", time: "10:00", notes: "" });
  expect(posts("/shop/checkout")[0][1].items).toEqual([{ kind: "video_session", ref_id: "vs:b-1", quantity: 1 }]);
  expect(leaveTo).toHaveBeenCalledWith("https://checkout.stripe.com/pay/abc");
  // The order of the two calls is the point: never a payment without a booking to confirm.
  const order = api.post.mock.calls.map((c) => c[0]);
  expect(order.indexOf("/portal/video-sessions")).toBeLessThan(order.indexOf("/shop/checkout"));
});

test("if the card page can't open, a second press pays for the same booking instead of booking twice", async () => {
  checkoutReply = () => Promise.reject({ response: { status: 502, data: { detail: "The card page is busy." } } });
  await mount();
  await fillAndSubmit();
  expect(q("video-book-error").textContent).toMatch(/card page is busy/);
  expect(leaveTo).not.toHaveBeenCalled();
  checkoutReply = () => Promise.resolve({ data: { url: "https://checkout.stripe.com/pay/abc" } });
  await act(async () => { q("video-book-submit").click(); });
  await flush();
  expect(posts("/portal/video-sessions")).toHaveLength(1);
  const [first, second] = posts("/shop/checkout").map((c) => c[1]);
  expect(second.items).toEqual(first.items);
  expect(second.idempotency_key).toBe(first.idempotency_key);
  expect(leaveTo).toHaveBeenCalledTimes(1);
});

test("a time that was just taken sends the client back to pick another", async () => {
  bookReply = () => Promise.reject({ response: { status: 409, data: { detail: "10:00 AM has just been taken." } } });
  await mount();
  await fillAndSubmit();
  expect(q("video-book-error").textContent).toMatch(/just been taken/);
  expect(posts("/shop/checkout")).toHaveLength(0);
  expect(q("video-book-submit").disabled).toBe(true); // no time picked any more
});

test("cancelling asks first and says a paid one is refunded", async () => {
  mine = [session("s-1")];
  await mount();
  mockConfirm.mockResolvedValueOnce(false);
  await act(async () => { q("portal-video-cancel-s-1").click(); });
  await flush();
  expect(api.delete).not.toHaveBeenCalled();
  expect(mockConfirm.mock.calls[0][0].body).toMatch(/refund your payment/);
  mockConfirm.mockResolvedValueOnce(true);
  await act(async () => { q("portal-video-cancel-s-1").click(); });
  await flush();
  expect(api.delete.mock.calls).toEqual([["/bookings/s-1"]]);
});

test("a missed session asks for a new time at no charge, and nothing else", async () => {
  mine = [session("m", { state: "needs_new_time", needs_new_time: true, can_move: true, missed_count: 1 })];
  await mount();
  expect(q("portal-video-status-m").textContent).toMatch(/no charge/);
  expect(q("portal-video-join-m")).toBeNull();
  expect(q("portal-video-cancel-m")).toBeNull();
  expect(q("portal-video-move-m")).toBeNull();
  await act(async () => { q("portal-video-newtime-m").click(); });
  await flush();
  expect(q("video-move-intro").textContent).toMatch(/was missed. There is no charge/);
  const date = q("video-move-slots-date");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(date, "2031-05-05");
    date.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
  await act(async () => { q("video-move-slots-time-10:00").click(); });
  api.post.mockResolvedValueOnce({ data: session("m", { date_label: "Mon, May 5, 2031", time: "10:00" }) });
  await act(async () => { q("video-move-save").click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/portal/video-sessions/m/move", { date: "2031-05-05", time: "10:00" }]]);
  expect(posts("/shop/checkout")).toHaveLength(0);
});

test("Move is offered only while the server says there is enough notice", async () => {
  mine = [session("far", { can_move: true }), session("near", { can_move: false })];
  await mount();
  expect(q("portal-video-move-far")).not.toBeNull();
  expect(q("portal-video-move-near")).toBeNull();
});

const pickFile = async (testid, file) => {
  const input = q(testid);
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  for (let i = 0; i < 4; i++) await flush();
};
const MB = 1024 * 1024;
const video = (sizeMb, type = "video/mp4", name = "barking.mp4") => {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: sizeMb * MB });
  f.slice = (from, to) => ({ size: to - from });
  return f;
};

test("a client adds ONE video of a few minutes, and it goes up in pieces behind one progress bar", async () => {
  mine = [session("s-1")];
  await mount();
  expect(q("portal-video-clip-s-1").textContent).toMatch(/a few minutes at most \(up to 1\.0 GB\)/);

  let release;
  api.put.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ data: { ok: true } }); }));
  await pickFile("portal-video-clip-input-s-1", video(20));     // 20 MB: three 8 MB pieces
  expect(q("portal-video-clip-progress-s-1").textContent).toMatch(/Uploading… 0%/);
  expect(q("portal-video-clip-input-s-1")).toBeNull();           // no second file while one is going up
  await act(async () => { release(); });
  for (let i = 0; i < 6; i++) await flush();

  expect(posts("/portal/video-sessions/s-1/clip/uploads")[0][1]).toEqual({ filename: "barking.mp4", size_bytes: 20 * MB, mime: "video/mp4" });
  expect(api.put.mock.calls.map((c) => c[0])).toEqual([
    "/portal/video-sessions/s-1/clip/uploads/up1/chunks/0",
    `/portal/video-sessions/s-1/clip/uploads/up1/chunks/${8 * MB}`,
    `/portal/video-sessions/s-1/clip/uploads/up1/chunks/${16 * MB}`,
  ]);
  expect(posts("/portal/video-sessions/s-1/clip/uploads/up1/finish")).toHaveLength(1);
  expect(q("portal-video-clip-progress-s-1")).toBeNull();        // done: the picker is back
});

test("a file that isn't a video, or is over the limit, is refused before anything is sent", async () => {
  mine = [session("s-1")];
  await mount();
  await pickFile("portal-video-clip-input-s-1", video(1500));                                   // 1.5 GB
  await pickFile("portal-video-clip-input-s-1", new File(["x"], "notes.pdf", { type: "application/pdf" }));
  expect(posts("/portal/video-sessions/s-1/clip/uploads")).toHaveLength(0);
  expect(api.put).not.toHaveBeenCalled();
});

test("an upload can be stopped, and nothing is added", async () => {
  mine = [session("s-1")];
  await mount();
  let release;
  api.put.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ data: { ok: true } }); }));
  await pickFile("portal-video-clip-input-s-1", video(30));
  await act(async () => { q("portal-video-clip-stop-s-1").click(); });
  await act(async () => { release(); });
  for (let i = 0; i < 6; i++) await flush();
  expect(api.put).toHaveBeenCalledTimes(1);
  expect(posts("/portal/video-sessions/s-1/clip/uploads/up1/finish")).toHaveLength(0);
  expect(api.delete.mock.calls).toEqual([["/portal/video-sessions/s-1/clip/uploads/up1"]]);
});

test("an attached video is named with its size and can be removed; a session still to pay for has no video box", async () => {
  mine = [session("s-1", { has_clip: true, clip_filename: "barking.mp4", clip_size_bytes: 314572800 }),
          session("s-2", { state: "awaiting_payment", paid: false, pay: { kind: "video_session", ref_id: "vs:s-2", amount: 50 } })];
  await mount();
  expect(q("portal-video-clip-s-1").textContent).toMatch(/Video attached: barking.mp4 \(300 MB\)/);
  expect(q("portal-video-clip-s-2")).toBeNull();
  await act(async () => { q("portal-video-clip-remove-s-1").click(); });
  await flush();
  expect(api.delete.mock.calls).toEqual([["/portal/video-sessions/s-1/clip"]]);
});

test("finished sessions show what the trainer wrote and the practice, and Book another starts on that dog", async () => {
  past = [session("p-1", { state: "done", dog_id: "d-2", dog_name: "Waffles", summary: "Door routine twice a day",
                           practice: [{ id: "hw-1", title: "Door routine" }] }),
          session("p-2", { state: "done", dog_id: "d-1", summary: "" })];
  await mount([{ id: "d-1", name: "Biscuit" }, { id: "d-2", name: "Waffles" }]);
  expect(q("portal-video-past-p-1").textContent).toMatch(/From your trainer: Door routine twice a day/);
  expect(q("portal-video-past-p-1").textContent).toMatch(/Practice to do: Door routine/);
  expect(q("portal-video-past-p-2").textContent).toMatch(/hasn't written this one up yet/);
  await act(async () => { q("portal-video-again-p-1").click(); });
  await flush();
  expect(q("video-book-dog").value).toBe("d-2");
});

test("with booking turned off, past sessions still show but offer no Book another", async () => {
  info = { ...INFO, available: false };
  past = [session("p-1", { state: "done", summary: "Notes" })];
  await mount();
  expect(q("portal-video-past-p-1")).not.toBeNull();
  expect(q("portal-video-again-p-1")).toBeNull();
});

const typeInto = async (testid, text) => {
  const el = q(testid);
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const PROBLEM = "He barks and lunges at the door every time the bell rings.";
const aQuestion = (id, extra = {}) => ({
  id, dog_id: "d-1", dog_name: "Biscuit", message: PROBLEM, open: true, answered: false, reply: "", suggest_session: false,
  session: null, has_clip: false, created_at: "2031-05-01T10:00:00+00:00", ...extra,
});

test("I need help sends a question about the dog, and needs more than a word or two", async () => {
  await mount();
  await act(async () => { q("portal-video-ask").click(); });
  await flush();
  await typeInto("video-question-message", "help");
  expect(q("video-question-send").disabled).toBe(true);
  await typeInto("video-question-message", `  ${PROBLEM}  `);
  await act(async () => { q("video-question-send").click(); });
  await flush();
  expect(posts("/portal/video-questions")).toEqual([["/portal/video-questions", { dog_id: "d-1", message: PROBLEM }]]);
  expect(api.put).not.toHaveBeenCalled();          // no video picked: nothing uploaded
  expect(q("video-question-modal")).toBeNull();    // sent: the form closes
});

test("a video picked with the question goes up after the question is saved, to that question", async () => {
  await mount();
  await act(async () => { q("portal-video-ask").click(); });
  await flush();
  await typeInto("video-question-message", PROBLEM);
  await pickFile("video-question-file-input", video(10, "video/quicktime", "doorbell.mov"));
  expect(q("video-question-file").textContent).toMatch(/doorbell.mov \(10 MB\)/);
  await act(async () => { q("video-question-send").click(); });
  for (let i = 0; i < 6; i++) await flush();
  const order = api.post.mock.calls.map((c) => c[0]);
  expect(order.indexOf("/portal/video-questions")).toBeLessThan(order.indexOf("/portal/video-questions/q-1/clip/uploads"));
  expect(api.put.mock.calls.map((c) => c[0])).toEqual([
    "/portal/video-questions/q-1/clip/uploads/upq/chunks/0",
    `/portal/video-questions/q-1/clip/uploads/upq/chunks/${8 * MB}`,
  ]);
  expect(posts("/portal/video-questions/q-1/clip/uploads/upq/finish")).toHaveLength(1);
  expect(q("video-question-modal")).toBeNull();
});

test("if the video fails, the question is still sent and the video can be tried again without asking twice", async () => {
  api.put.mockRejectedValue({ response: { status: 409, data: { detail: "This changed while the video was uploading." } } });
  await mount();
  await act(async () => { q("portal-video-ask").click(); });
  await flush();
  await typeInto("video-question-message", PROBLEM);
  await pickFile("video-question-file-input", video(10));
  await act(async () => { q("video-question-send").click(); });
  for (let i = 0; i < 6; i++) await flush();
  expect(q("video-question-sent")).not.toBeNull();
  expect(q("video-question-error").textContent).toMatch(/Your question was sent, but the video didn't finish/);
  expect(q("video-question-send").textContent).toMatch(/Try the video again/);
  api.put.mockResolvedValue({ data: { ok: true } });
  await act(async () => { q("video-question-send").click(); });
  for (let i = 0; i < 6; i++) await flush();
  expect(posts("/portal/video-questions")).toHaveLength(1);    // asked once
  expect(q("video-question-modal")).toBeNull();
});

test("a file over the limit is refused in the question form before anything is sent", async () => {
  await mount();
  await act(async () => { q("portal-video-ask").click(); });
  await flush();
  await pickFile("video-question-file-input", video(1500));
  expect(q("video-question-file-error").textContent).toMatch(/most we can take is 1\.0 GB/);
  expect(q("video-question-file")).toBeNull();
});

test("the client sees where each question stands", async () => {
  asked = [
    aQuestion("waiting"),
    aQuestion("answered", { open: false, answered: true, reply: "Teach a mat routine.", suggest_session: true }),
    aQuestion("booked", { open: false, answered: true, session: { id: "b-9", date_label: "Mon, May 5, 2031", time_label: "2:30 PM" } }),
    aQuestion("closed", { open: false }),
  ];
  await mount();
  expect(q("portal-video-question-status-waiting").textContent).toMatch(/We've got it/);
  expect(q("portal-video-question-status-answered").textContent).toMatch(/Our answer: Teach a mat routine\./);
  expect(q("portal-video-question-status-booked").textContent).toMatch(/We booked you a video session for Mon, May 5, 2031 at 2:30 PM/);
  expect(q("portal-video-question-status-closed").textContent).toMatch(/followed up with you about this one directly/);
  expect(q("portal-video-question-book-waiting")).toBeNull();
  await act(async () => { q("portal-video-question-book-answered").click(); });   // the answer suggested a session
  await flush();
  expect(q("video-book-dog").value).toBe("d-1");
});

test("a video can be added to a question that is still waiting, but not to an answered one", async () => {
  // Was a gap: a client who thought of the video afterwards had to ask again.
  asked = [aQuestion("q-1"), aQuestion("has", { has_clip: true, clip_filename: "door.mov" }),
           aQuestion("answered", { open: false, answered: true, reply: "Teach a mat routine." })];
  await mount();
  expect(q("portal-video-clip-input-question-answered")).toBeNull();
  expect(q("portal-video-question-has").textContent).toMatch(/Replace video/);
  expect(q("portal-video-question-q-1").textContent).toMatch(/Add a video/);

  await pickFile("portal-video-clip-input-question-q-1", video(10, "video/quicktime", "doorbell.mov"));
  for (let i = 0; i < 6; i++) await flush();
  expect(posts("/portal/video-questions/q-1/clip/uploads")[0][1]).toEqual({ filename: "doorbell.mov", size_bytes: 10 * MB, mime: "video/quicktime" });
  expect(api.put.mock.calls.map((c) => c[0])).toEqual([
    "/portal/video-questions/q-1/clip/uploads/upq/chunks/0",
    `/portal/video-questions/q-1/clip/uploads/upq/chunks/${8 * MB}`,
  ]);
  expect(posts("/portal/video-questions/q-1/clip/uploads/upq/finish")).toHaveLength(1);
  expect(posts("/portal/video-questions")).toHaveLength(0);       // the question is not asked again
});

test("questions still show after booking is turned off, but nothing new can be asked", async () => {
  info = { ...INFO, available: false };
  asked = [aQuestion("answered", { open: false, answered: true, reply: "Teach a mat routine.", suggest_session: true })];
  await mount();
  expect(q("portal-video-question-answered")).not.toBeNull();
  expect(q("portal-video-ask")).toBeNull();
  expect(q("portal-video-question-book-answered")).toBeNull();
});
