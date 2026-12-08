/* "My Sessions" on the client's Photography page.
 *
 * Mounted with the server faked. What these pin:
 *   - a card says what the server said: its state, its sentence, its fee;
 *   - Pay asks the server for the amount at that moment and sends that line to
 *     the card page (never a number from the screen), and does nothing when
 *     the server says there is nothing to pay;
 *   - Pay only appears when the server says the card page would take it;
 *   - after the shoot the three progress steps show, with the expected date or
 *     an honest "taking longer", and no Pay;
 *   - the questionnaire saves the answers, and only mentions marketing consent
 *     when the box was actually changed;
 *   - nothing to show renders nothing; a failed load says so;
 *   - the FAQ uses the studio's own numbers and fee wording.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import MyPhotoSessions, { PhotoFaq, feeWords } from "./MyPhotoSessions";
import { sessionBeingPaid, forgetSessionBeingPaid } from "../../lib/photoSessionFee";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/theme", () => ({ useTheme: () => ({ branding: {} }), useFeature: () => true, usePortalSurface: () => "client" }));
jest.mock("../video/VideoBookModal", () => ({ payForVideoSession: jest.fn(async () => {}) }));

const { api } = require("../../lib/api");
const { toast } = require("sonner");
const { payForVideoSession } = require("../video/VideoBookModal");

global.IS_REACT_ACT_ENVIRONMENT = true;

const fee = (over = {}) => ({ applies: true, state: "unpaid", price: 50, pets: 1, pay_when: "online", hold_until: null, refund_state: "",
  pay: { kind: "photo_session", ref_id: "ps:b-1", amount: 50 }, can_pay_online: true, ...over });
const session = (over = {}) => ({ booking_id: "b-1", session_key: "b-1", date: "2031-05-05", time: "10:00", duration_minutes: 30,
  service_name: "Standard Studio Portrait", pets: ["Bella", "Arlo"], when: "upcoming", state: "confirmed", state_label: "Booked",
  state_detail: "You're booked. We'll see you then!", progress: null, gallery_expected_by: null, gallery_running_late: false, gallery_ready: false,
  fee: fee(), location: "Studio B", prep_instructions: "Bring their favourite toy.", cancellation_policy: "Tell us 24 hours ahead.",
  fee_notice: "", questionnaire: { answered: false, can_edit: true }, ...over });
const STUDIO = { gallery_days: 10, fee_notice: "The session fee covers the session. Prints are not included." };
const STEPS = (at) => ({ current: ["photographed", "editing", "gallery"][at], steps: [["photographed", "Photographed"], ["editing", "Being edited"], ["gallery", "Gallery ready"]]
  .map(([key, label], i) => ({ key, label, done: i < at, current: i === at })) });

let list;
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const calls = (fn, url) => fn.mock.calls.filter((c) => c[0] === url);

let host, root;
async function mount(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(node); });
  await flush();
}
afterEach(() => { act(() => root.unmount()); host.remove(); forgetSessionBeingPaid(); });
beforeEach(() => {
  list = { upcoming: [session()], past: [], studio: STUDIO };
  [api.get, api.post, api.put].forEach((m) => m.mockReset());
  [toast.success, toast.error].forEach((m) => m.mockReset());
  payForVideoSession.mockReset();
  payForVideoSession.mockImplementation(async () => {});
  api.get.mockImplementation((url) => {
    if (url === "/portal/photography/sessions") return Promise.resolve({ data: list });
    if (url === "/portal/photography/sessions/b-1/fee") return Promise.resolve({ data: { state: "unpaid", pay: { kind: "photo_session", ref_id: "ps:b-1", amount: 65 } } });
    if (url === "/photography/questionnaire") return Promise.resolve({ data: { questions: [{ key: "temperament", label: "Temperament?", kind: "text" }, { key: "owner_in_photos", label: "In the photos?", kind: "yes_no" }], consent_text: "We may use the photos." } });
    if (url === "/portal/photography/sessions/b-1/questionnaire") return Promise.resolve({ data: { answers: { temperament: "Shy", owner_in_photos: null }, marketing_consent: { given: false } } });
    return Promise.resolve({ data: {} });
  });
  api.put.mockResolvedValue({ data: {} });
});

test("a held session says it isn't booked yet and Pay sends the server's own amount to the card page", async () => {
  list.upcoming = [session({ state: "holding", state_label: "Not booked yet", state_detail: "Your time is being held while you pay.",
    fee: fee({ hold_until: "2031-05-01T19:42:00Z" }) })];
  const onStudio = jest.fn();
  await mount(<MyPhotoSessions onStudio={onStudio} />);
  expect(onStudio).toHaveBeenCalledWith(STUDIO);
  expect(calls(api.get, "/portal/photography/sessions")).toHaveLength(1);     // a new onStudio each render must not reload
  expect(q("my-session-state").textContent).toBe("Not booked yet");
  expect(q("my-session-detail").textContent).toMatch(/being held while you pay/);
  expect(q("my-session-fee").textContent).toMatch(/\$50\.00: not paid yet\. We're holding your time until/);
  expect(q("my-session-b-1").textContent).toMatch(/Bella and Arlo · Studio B/);
  expect(q("my-session-pay").textContent).toMatch(/Pay \$50\.00 to book/);
  expect(q("my-session-manage")).toBeNull();                                   // nothing to change until it is booked

  await click("my-session-pay");
  expect(payForVideoSession).toHaveBeenCalledTimes(1);
  expect(payForVideoSession.mock.calls[0][0]).toEqual({ kind: "photo_session", ref_id: "ps:b-1", amount: 65 });
  expect(sessionBeingPaid()).toBe("b-1");                                      // so the return banner knows which session
});

test("Pay does nothing when the server says it is already paid, and re-reads the list", async () => {
  await mount(<MyPhotoSessions />);
  api.get.mockImplementation((url) => (url === "/portal/photography/sessions/b-1/fee"
    ? Promise.resolve({ data: { state: "paid", pay: null } }) : Promise.resolve({ data: list })));
  await click("my-session-pay");
  expect(payForVideoSession).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledWith("This session is already paid for.");
  expect(sessionBeingPaid()).toBe("");
});

test("a refusal from the card page is shown in the server's words", async () => {
  payForVideoSession.mockRejectedValue({ response: { data: { detail: "That time was held for a few minutes and the hold has run out." } } });
  await mount(<MyPhotoSessions />);
  await click("my-session-pay");
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/hold has run out/));
  expect(sessionBeingPaid()).toBe("");
});

test("a booked session shows what to bring and the policy; pay-at-the-session offers paying now as a choice", async () => {
  const onManage = jest.fn();
  list.upcoming = [session({ fee: fee({ pay_when: "at_session" }) }), session({ booking_id: "b-2", session_key: "b-2", fee: fee({ state: "paid", pay: null, can_pay_online: false }) })];
  await mount(<MyPhotoSessions onManage={onManage} />);
  const [first, paid] = [q("my-session-b-1"), q("my-session-b-2")];
  expect(first.querySelector('[data-testid="my-session-fee"]').textContent).toMatch(/pay when you arrive/);
  expect(first.querySelector('[data-testid="my-session-pay"]').textContent).toMatch(/Pay \$50\.00 now instead/);
  expect(first.querySelector('[data-testid="my-session-prep"]').textContent).toMatch(/favourite toy/);
  expect(first.querySelector('[data-testid="my-session-policy"]').textContent).toMatch(/24 hours ahead/);
  expect(paid.querySelector('[data-testid="my-session-fee"]').textContent).toMatch(/\$50\.00: paid/);
  expect(paid.querySelector('[data-testid="my-session-pay"]')).toBeNull();
  await act(async () => { first.querySelector('[data-testid="my-session-manage"]').click(); });
  expect(onManage).toHaveBeenCalledTimes(1);
});

test("after the shoot: three steps, an expected date or an honest 'taking longer', and no Pay", async () => {
  const past = (over) => session({ when: "past", state: "editing", state_label: "Being edited", state_detail: "We're editing your photos.",
    prep_instructions: "", cancellation_policy: "", questionnaire: { answered: true, can_edit: false }, fee: fee({ state: "paid", pay: null, can_pay_online: false }),
    progress: STEPS(1), ...over });
  list = { upcoming: [], studio: STUDIO, past: [
    past({ gallery_expected_by: "2031-05-19" }),
    past({ booking_id: "b-2", session_key: "b-2", gallery_running_late: true }),
    past({ booking_id: "b-3", session_key: "b-3", state: "gallery_ready", state_label: "Gallery ready", progress: { ...STEPS(2), steps: STEPS(2).steps.map((s) => ({ ...s, done: true })) }, gallery_ready: true }),
    past({ booking_id: "b-4", session_key: "b-4", state: "canceled", state_label: "Cancelled", progress: null, fee: fee({ state: "refunded", refund_state: "sent", refund_amount: 50, pay: null, can_pay_online: false }) })] };
  await mount(<MyPhotoSessions />);
  expect(q("my-sessions-upcoming")).toBeNull();
  const one = q("my-session-b-1");
  expect([...one.querySelectorAll('[data-testid="my-session-progress"] li')].map((li) => li.textContent)).toEqual(["Photographed", "2Being edited", "3Gallery ready"]);
  expect(one.querySelector('[aria-current="step"]').textContent).toMatch(/Being edited/);
  expect(one.querySelector('[data-testid="my-session-expected"]').textContent).toMatch(/ready by/);
  expect(one.querySelector('[data-testid="my-session-pay"]')).toBeNull();
  expect(one.querySelector('[data-testid="my-session-questions"]')).toBeNull();
  expect(q("my-session-b-2").querySelector('[data-testid="my-session-late"]').textContent).toMatch(/a little longer than planned/);
  expect(q("my-session-b-2").querySelector('[data-testid="my-session-expected"]')).toBeNull();
  expect(q("my-session-b-3").querySelector('[data-testid="my-session-state"]').textContent).toBe("Gallery ready");
  // Only three past sessions until asked for more.
  expect(q("my-session-b-4")).toBeNull();
  await click("my-sessions-more");
  expect(q("my-session-b-4").querySelector('[data-testid="my-session-fee"]').textContent).toMatch(/\$50\.00: refunded/);
});

test("the questionnaire saves the answers and only mentions consent when the box changed", async () => {
  await mount(<MyPhotoSessions />);
  expect(q("my-session-questions").textContent).toMatch(/Tell us about your pet/);
  await click("my-session-questions");
  expect(q("my-q-temperament").value).toBe("Shy");
  await click("my-q-owner_in_photos-yes");
  await click("my-q-save");
  expect(api.put.mock.calls).toEqual([["/portal/photography/sessions/b-1/questionnaire", { temperament: "Shy", owner_in_photos: true }]]);
  expect(q("my-session-questionnaire")).toBeNull();
  expect(calls(api.get, "/portal/photography/sessions")).toHaveLength(2);      // the card re-reads "answered"

  await click("my-session-questions");
  await click("my-q-consent");
  await click("my-q-save");
  expect(api.put.mock.calls[1][1]).toEqual({ temperament: "Shy", owner_in_photos: null, marketing_consent: true });
});

test("nothing to show renders nothing; a failed load says so", async () => {
  list = { upcoming: [], past: [], studio: STUDIO };
  await mount(<MyPhotoSessions />);
  expect(host.textContent).toBe("");
  act(() => root.unmount()); host.remove();
  api.get.mockRejectedValue(new Error("offline"));
  await mount(<MyPhotoSessions />);
  expect(q("my-sessions-error").textContent).toMatch(/couldn't load your photography sessions/);
});

test("the FAQ uses the studio's own numbers and fee wording; the fee sentence covers every state", async () => {
  await mount(<PhotoFaq studio={STUDIO} />);
  const text = q("photography-faq").textContent;
  expect(text).toMatch(/Prints are not included/);
  expect(text).toMatch(/within 10 days/);
  expect(text).toMatch(/opens on ShootProof, our gallery partner.*paid for on ShootProof, not in this app/);
  expect(text).toMatch(/delivered before moving to ShootProof still opens where it always did/);   // an older Pixieset gallery is not disowned
  expect(feeWords({ applies: false }, "confirmed")).toBe("");
  expect(feeWords(fee({ state: "waived" }), "confirmed")).toBe("No session fee to pay.");
  expect(feeWords(fee(), "canceled")).toBe("");
  expect(feeWords(fee(), "confirmed")).toBe("Session fee $50.00: not paid yet.");
});

// ───────────────────────── cancelling and moving a booked session

const change = (over = {}) => ({ can_cancel: true, cancel_blocked: "", can_move: true, move_blocked: "", moves_left: 1,
  cancel: { late: false, words: "Your $50.00 session fee is refunded in full.", paid: 50, refund: 50, kept: 0, notice_hours: 24 }, ...over });
const booked = (over = {}) => session({ service_id: "svc-1", fee: fee({ state: "paid", pay: null, can_pay_online: false }), change: change(), ...over });
const setValue = async (id, value) => {
  const el = q(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};

test("cancelling shows what comes back first, and a late cancellation sends the client's agreement", async () => {
  list.upcoming = [booked()];
  await mount(<MyPhotoSessions onManage={jest.fn()} />);
  expect(q("my-session-manage")).toBeNull();                                   // cancelled and moved from here now
  await click("my-session-cancel");
  expect(q("my-session-cancel-money").textContent).toMatch(/\$50\.00 session fee is refunded in full/);
  expect(q("my-session-cancel-confirm").textContent).toBe("Cancel my session");
  await click("my-session-cancel-keep");                                       // changed their mind: nothing is sent
  expect(q("my-session-cancel-modal")).toBeNull();
  expect(api.post).not.toHaveBeenCalled();

  api.post.mockResolvedValueOnce({ data: { message: "Your session is cancelled. $50.00 has been refunded." } });
  await click("my-session-cancel");
  await click("my-session-cancel-confirm");
  expect(api.post).toHaveBeenCalledWith("/portal/photography/sessions/b-1/cancel", { agreed: false });
  expect(toast.success).toHaveBeenCalledWith("Your session is cancelled. $50.00 has been refunded.", expect.anything());
  expect(calls(api.get, "/portal/photography/sessions")).toHaveLength(2);
  act(() => root.unmount()); host.remove();

  // Less notice than its terms ask: the amounts are on the button, and pressing it is the agreement.
  const late = "$25.00 of your $50.00 session fee is refunded and $25.00 is kept, because the session is less than 24 hours away.";
  list.upcoming = [booked({ change: change({ can_move: false, move_blocked: "A session can be moved online until 24 hours before it starts. Message us and we'll help.",
    cancel: { late: true, words: late, paid: 50, refund: 25, kept: 25, notice_hours: 24 } }) })];
  api.post.mockReset();
  await mount(<MyPhotoSessions />);
  expect(q("my-session-move")).toBeNull();
  expect(q("my-session-change-note").textContent).toMatch(/until 24 hours before it starts/);
  await click("my-session-cancel");
  expect(q("my-session-cancel-money").textContent).toBe(late);
  expect(q("my-session-cancel-confirm").textContent).toBe("Cancel and refund $25.00");
  // The terms changed while the window was open: the server says no, and nothing is hidden.
  api.post.mockRejectedValueOnce({ response: { data: { detail: "Your $50.00 session fee is not refunded." } } });
  await click("my-session-cancel-confirm");
  expect(api.post).toHaveBeenCalledWith("/portal/photography/sessions/b-1/cancel", { agreed: true });
  expect(q("my-session-cancel-error").textContent).toBe("Your $50.00 session fee is not refunded.");
  expect(q("my-session-cancel-modal")).not.toBeNull();
  expect(toast.success).toHaveBeenCalledTimes(1);
});

test("moving offers only the open times, leaves its own place out of the count, and sends the new day and time", async () => {
  list.upcoming = [booked()];
  const before = api.get.getMockImplementation();
  api.get.mockImplementation((url, opts) => (url === "/bookings/time-slots"
    ? Promise.resolve({ data: { closed: false, slots: [{ time: "10:00", available: false }, { time: "11:00", available: true }] } })
    : before(url, opts)));
  await mount(<MyPhotoSessions />);
  await click("my-session-move");
  expect(q("my-session-move-left").textContent).toMatch(/includes one move, and this uses it/);
  expect(q("my-session-move-confirm").disabled).toBe(true);
  await setValue("my-session-move-date", "2031-05-07");
  expect(calls(api.get, "/bookings/time-slots")[0][1]).toEqual({ params: { date_str: "2031-05-07", service_type: "photography", service_id: "svc-1", moving_booking_id: "b-1" } });
  expect(q("my-session-move-slot-10:00")).toBeNull();                          // taken: not offered at all
  await click("my-session-move-slot-11:00");
  expect(q("my-session-move-confirm").textContent).toMatch(/^Move to .*11:00 AM/);

  api.post.mockRejectedValueOnce({ response: { data: { detail: "That time isn't free any more. Please pick another one." } } });
  await click("my-session-move-confirm");
  expect(q("my-session-move-error").textContent).toMatch(/isn't free any more/);
  api.post.mockResolvedValueOnce({ data: { ok: true } });
  await click("my-session-move-confirm");
  expect(api.post).toHaveBeenLastCalledWith("/portal/photography/sessions/b-1/move", { date: "2031-05-07", time: "11:00" });
  expect(q("my-session-move-modal")).toBeNull();
  expect(calls(api.get, "/portal/photography/sessions")).toHaveLength(2);
});

test("an older kind of session still goes to My Bookings, and the fee line says what a late cancellation kept", async () => {
  const onManage = jest.fn();
  list.upcoming = [session({ change: { can_cancel: false, cancel_blocked: "", can_move: false, move_blocked: "", moves_left: 0, cancel: null } })];
  await mount(<MyPhotoSessions onManage={onManage} />);
  expect(q("my-session-cancel")).toBeNull();
  await click("my-session-manage");
  expect(onManage).toHaveBeenCalledTimes(1);
  expect(feeWords(fee({ state: "refunded", refund_state: "sent", refund_amount: 25, kept_amount: 25, kept_notice_hours: 24 }), "canceled"))
    .toBe("Session fee: $25.00 refunded, $25.00 kept (cancelled less than 24 hours ahead).");
  expect(feeWords(fee({ state: "paid", refund_state: "kept", refund_amount: 0, kept_amount: 50, kept_notice_hours: 48 }), "canceled"))
    .toBe("Session fee $50.00: not refunded (cancelled less than 48 hours ahead).");
});

test("a photo session credit can pay a session from My Sessions, and the fee line says what happened to it", async () => {
  list.upcoming = [session({ state: "holding", state_label: "Not booked yet", fee: fee({ hold_until: "2031-05-01T19:42:00Z", can_pay_online: true,
    use_credit: { available: 2, covers: 50, remaining: 0 } }) })];
  api.post.mockResolvedValue({ data: { state: "paid", paid_how: "credit", price: 0 } });
  await mount(<MyPhotoSessions />);
  expect(q("my-session-use-credit").textContent).toMatch(/Use a session credit \(2 left\)/);
  await click("my-session-use-credit");
  expect(calls(api.post, "/portal/photography/sessions/b-1/fee/credit")).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledWith("Paid with a photo session credit. You're booked!");
  expect(calls(api.get, "/portal/photography/sessions")).toHaveLength(2);   // the list is read again
  expect(payForVideoSession).not.toHaveBeenCalled();

  // No credit to offer: no button.
  expect(feeWords(fee({ state: "paid", paid_how: "credit", price: 0, credit_value: 50, paid_amount: 0 }), "confirmed")).toBe("Paid with a photo session credit.");
  expect(feeWords(fee({ state: "paid", price: 15, credit_value: 50, paid_amount: 15 }), "confirmed")).toBe("Paid with a photo session credit and $15.00.");
  expect(feeWords(fee({ state: "unpaid", price: 15, credit_value: 50 }), "confirmed")).toBe("1 photo session credit used. $15.00 still to pay for the extra pets.");
  expect(feeWords(fee({ state: "paid", price: 0, credit_value: 0, credit_returned: true, paid_amount: 0 }), "canceled")).toBe("Your photo session credit is back on your account.");
  expect(feeWords(fee({ state: "paid" }), "confirmed")).toBe("Session fee $50.00: paid.");   // an ordinary paid fee reads as it always did
});
