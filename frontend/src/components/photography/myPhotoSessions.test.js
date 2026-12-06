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
  expect(text).toMatch(/paid for on Pixieset, not in this app/);
  expect(feeWords({ applies: false }, "confirmed")).toBe("");
  expect(feeWords(fee({ state: "waived" }), "confirmed")).toBe("No session fee to pay.");
  expect(feeWords(fee(), "canceled")).toBe("");
  expect(feeWords(fee(), "confirmed")).toBe("Session fee $50.00: not paid yet.");
});
