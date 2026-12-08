/* Booking a photography session that has a session fee.
 *
 * Mounted (not source-pinned): the screen is driven the way a client drives
 * it, with the server faked. What these pin:
 *   - the fee shown follows the pets picked, and a session takes no more pets
 *     than it allows;
 *   - "pay online to book": the booking is saved, the answers are saved, the
 *     fee comes from the server, and only then does the card page open;
 *   - marketing consent is sent only when the box is ticked;
 *   - a second press never books twice;
 *   - the "not included" notice is on the review step, before paying;
 *   - an unsigned agreement is signed inside the flow;
 *   - "pay at the session" finishes here, with nothing charged;
 *   - a refused booking says why, and a lost time sends them back to pick one.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import PhotoSessionBooking from "./PhotoSessionBooking";
import { feeSummary, sessionBeingPaid, sessionFeeFor } from "../../lib/photoSessionFee";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/leavePage", () => ({ leaveTo: jest.fn() }));

const { api } = require("../../lib/api");
const { leaveTo } = require("../../lib/leavePage");

global.IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => { Element.prototype.scrollIntoView = jest.fn(); });

const NOTICE = "The session fee covers your studio session. Digital images, prints and other products are not included.";
const fee = (over = {}) => ({ base_price: 50, included_pets: 1, max_pets: 2, extra_pet_fee: 15, pay_when: "online", notice: NOTICE,
  cancellation_policy: "Cancel up to 24 hours before for a full refund.", location: "Studio A", ...over });
const service = (over = {}) => ({ id: "svc-photo", name: "Standard Studio Portrait", service_type: "photography", base_price: 50,
  duration_minutes: 30, booking_flow: {}, payment: { detail: "Nothing to pay now. The session fee is paid when you arrive." },
  session_fee: fee(over) });
const DOGS = [{ id: "d1", name: "Bella" }, { id: "d2", name: "Arlo" }, { id: "d3", name: "Coco" }];
const QUESTIONS = { questions: [{ key: "temperament", label: "How would you describe your pet?", kind: "text" },
  { key: "owner_in_photos", label: "Would you like to be in some photographs?", kind: "yes_no" }],
  consent_text: "Sit Happens may use photographs from this session in its marketing. This is optional." };

let agreements, owed, bookingReply;
const calls = (fn, url) => fn.mock.calls.filter((c) => c[0] === url);

beforeEach(() => {
  agreements = [];
  owed = { state: "unpaid", price: 50, pay_when: "online", pay: { kind: "photo_session", ref_id: "ps:b-1", amount: 50 } };
  bookingReply = () => Promise.resolve({ data: { id: "b-1", status: "approved" } });
  window.sessionStorage.clear();
  [api.get, api.post, api.put, leaveTo].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => {
    if (url === "/photography/questionnaire") return Promise.resolve({ data: QUESTIONS });
    if (url === "/portal/agreements") return Promise.resolve({ data: { agreements } });
    if (url === "/bookings/time-slots") return Promise.resolve({ data: { closed: false, slots: [{ time: "10:00", available: true }, { time: "10:30", available: false }] } });
    if (url === "/portal/photography/sessions/b-1/fee") return Promise.resolve({ data: owed });
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url === "/bookings") return bookingReply();
    if (url === "/bookings/group") return Promise.resolve({ data: { group_id: "g-1", bookings: [{ id: "b-1", status: "approved" }, { id: "b-2", status: "approved" }] } });
    if (url === "/shop/checkout") return Promise.resolve({ data: { url: "https://checkout.stripe.com/pay/abc" } });
    return Promise.resolve({ data: {} });
  });
  api.put.mockResolvedValue({ data: {} });
});

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const type = async (id, value) => {
  const el = q(id);
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};

async function open(svc = service(), dogs = DOGS, props = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<PhotoSessionBooking service={svc} dogs={dogs} onClose={jest.fn()} {...props} />); });
  await flush();
  return () => { act(() => root.unmount()); host.remove(); };
}

async function toReview(pets = ["d1"]) {
  for (const id of pets) await click(`photo-book-pet-${id}`);
  await click("photo-book-next");
  await type("photo-book-date", "2031-05-05");
  await click("photo-book-slot-10:00");
  await click("photo-book-next");
}

test("the fee rule: the price covers the included pets and each extra pet adds its fee", () => {
  const svc = service({ included_pets: 2, max_pets: 4 });
  expect([1, 2, 3, 4].map((n) => sessionFeeFor(svc, n))).toEqual([50, 50, 65, 80]);
  expect(feeSummary(svc)).toBe("$50.00 · +$15.00 each extra pet");
  expect(feeSummary(service({ max_pets: 1 }))).toBe("$50.00");
  expect(sessionFeeFor({ id: "plain", base_price: 80 }, 2)).toBeNull();
});

test("the fee follows the pets picked and a session takes no more pets than it allows", async () => {
  const close = await open();
  expect(q("photo-book-step").textContent).toBe("Step 1 of 4 · Who is coming");
  expect(q("photo-book-next").disabled).toBe(true);
  await click("photo-book-pet-d1");
  expect(q("photo-book-fee").textContent).toBe("Session fee: $50.00");
  await click("photo-book-pet-d2");
  expect(q("photo-book-fee").textContent).toBe("Session fee: $65.00");
  expect(q("photo-book-pet-d3").disabled).toBe(true);
  expect(q("photo-book-pet-limit").textContent).toContain("up to 2 pets");
  close();
});

test("pay online to book: booked, answers saved, fee from the server, then the card page, once", async () => {
  const close = await open();
  await toReview();
  await type("photo-q-temperament", "Shy at first");
  await click("photo-q-owner_in_photos-yes");
  await click("photo-book-next");

  expect(q("photo-book-step").textContent).toBe("Step 4 of 4 · Review");
  expect(q("photo-book-fee-notice").textContent).toContain("not included");
  expect(q("photo-book-policy").textContent).toContain("24 hours");
  expect(q("photo-book-total").textContent).toBe("$50.00");
  expect(q("photo-book-confirm").textContent).toBe("Book & pay $50.00");
  expect(api.post).not.toHaveBeenCalled();   // nothing is saved until they confirm

  await click("photo-book-confirm");
  expect(calls(api.post, "/bookings")[0][1]).toEqual({ date: "2031-05-05", service_type: "photography", service_id: "svc-photo", time: "10:00", dog_id: "d1" });
  const saved = calls(api.put, "/portal/photography/sessions/b-1/questionnaire")[0][1];
  expect(saved).toEqual({ temperament: "Shy at first", owner_in_photos: true });   // no consent key: the box was never ticked
  expect(calls(api.post, "/shop/checkout")[0][1].items).toEqual([{ kind: "photo_session", ref_id: "ps:b-1", quantity: 1 }]);
  expect(leaveTo).toHaveBeenCalledWith("https://checkout.stripe.com/pay/abc");
  expect(sessionBeingPaid()).toBe("b-1");   // so the Photography page can say how the payment went

  // A second press while the card page is opening books nothing more.
  await click("photo-book-confirm");
  expect(calls(api.post, "/bookings")).toHaveLength(1);
  close();
});

test("consent is sent only when ticked, and several pets go as one group", async () => {
  const close = await open();
  await toReview(["d1", "d2"]);
  await click("photo-book-consent-box");
  await click("photo-book-next");
  expect(q("photo-book-total").textContent).toBe("$65.00");
  await click("photo-book-confirm");
  expect(calls(api.post, "/bookings/group")[0][1].dogs).toEqual([{ dog_id: "d1" }, { dog_id: "d2" }]);
  expect(calls(api.post, "/bookings")).toHaveLength(0);
  expect(calls(api.put, "/portal/photography/sessions/b-1/questionnaire")[0][1]).toEqual({ marketing_consent: true });
  close();
});

test("an unsigned agreement is read and signed inside the flow before the review", async () => {
  agreements = [{ id: "a1", title: "Photography Agreement", body: "The studio owns the copyright.", required: true, signed: false,
    scope_type: "service_type", scope_value: "photography" },
    { id: "a2", title: "Training Agreement", body: "x", required: true, signed: false, scope_type: "service_type", scope_value: "training" }];
  const close = await open();
  await toReview();
  await click("photo-book-next");
  expect(q("photo-book-step").textContent).toBe("Step 4 of 5 · Agreement");
  expect(q("photo-book-agreement-a1").textContent).toContain("The studio owns the copyright.");
  expect(q("photo-book-agreement-a2")).toBeNull();   // another service's agreement is not asked for here
  expect(q("photo-book-sign").disabled).toBe(true);
  await type("photo-book-sign-name", "Sarah Jones");
  await click("photo-book-sign");
  expect(calls(api.post, "/portal/agreements/a1/sign")[0][1]).toEqual({ typed_name: "Sarah Jones" });
  expect(q("photo-book-step").textContent).toBe("Step 4 of 4 · Review");
  close();
});

test("pay at the session finishes here and charges nothing", async () => {
  owed = { state: "unpaid", price: 50, pay_when: "at_session", pay: { kind: "photo_session", ref_id: "ps:b-1", amount: 50 } };
  bookingReply = () => Promise.resolve({ data: { id: "b-1", status: "pending" } });
  const close = await open(service({ pay_when: "at_session" }));
  await toReview();
  await click("photo-book-next");
  expect(q("photo-book-confirm").textContent).toBe("Confirm booking");
  expect(q("photo-book-payment-line").textContent).toContain("paid when you arrive");
  await click("photo-book-confirm");
  expect(calls(api.post, "/shop/checkout")).toHaveLength(0);
  expect(leaveTo).not.toHaveBeenCalled();
  expect(q("photo-book-done").textContent).toContain("Request sent");
  expect(q("photo-book-done").textContent).toContain("$50.00 session fee is paid when you arrive");
  close();
});

test("a refused booking says why, and a time that was just taken sends them back to pick another", async () => {
  bookingReply = () => Promise.reject({ response: { status: 409, data: { capacity: { code: "capacity_full", action: "pick_time",
    display_message: "10:00 AM is already taken on Mon, May 5, 2031. Please pick another time." } } } });
  const onFixBlock = jest.fn();
  const close = await open(service(), DOGS, { onFixBlock, fixActions: ["sign_waiver"] });
  await toReview();
  await click("photo-book-next");
  await click("photo-book-confirm");
  expect(q("photo-book-error-message").textContent).toContain("already taken");
  expect(leaveTo).not.toHaveBeenCalled();
  await click("photo-book-error-fix");
  expect(q("photo-book-step").textContent).toBe("Step 2 of 4 · Day & time");
  expect(q("photo-book-next").disabled).toBe(true);   // the lost time is cleared: they must pick again

  // A refusal this screen can't fix itself is handed to the portal.
  bookingReply = () => Promise.reject({ response: { status: 400, data: { detail: "Please sign our waiver before booking.",
    block: { code: "waiver_unsigned", action: "sign_waiver" } } } });
  await click("photo-book-slot-10:00");
  await click("photo-book-next");
  await click("photo-book-next");
  await click("photo-book-confirm");
  await click("photo-book-error-fix");
  expect(onFixBlock).toHaveBeenCalledWith("sign_waiver", { code: "waiver_unsigned", action: "sign_waiver" });
  close();
});

test("a seasonal session type only lets a client pick a day inside its dates, and says when it is offered", async () => {
  const close = await open(service({ available_from: "2031-12-01", available_until: "2031-12-20", available_words: "Mon, Dec 1 to Sat, Dec 20" }));
  await click("photo-book-pet-d1");
  await click("photo-book-next");
  expect(q("photo-book-date").getAttribute("min")).toBe("2031-12-01");
  expect(q("photo-book-date").getAttribute("max")).toBe("2031-12-20");
  expect(q("photo-book-season").textContent).toBe("This session is offered Mon, Dec 1 to Sat, Dec 20.");
  close();
  // One that is offered all year says nothing and starts today.
  const again = await open();
  await click("photo-book-pet-d1");
  await click("photo-book-next");
  expect(q("photo-book-season")).toBeNull();
  expect(q("photo-book-date").getAttribute("max")).toBeNull();
  again();
});

// ───────────────────────────── a prepaid photo session credit

test("a client with a photo session credit books with it: no card page, and the credit is used once", async () => {
  // The server offers the credit on the held session, and using it settles the fee.
  owed = { ...owed, use_credit: { available: 3, covers: 50, remaining: 0 } };
  api.post.mockImplementation((url) => {
    if (url === "/bookings") return bookingReply();
    if (url === "/portal/photography/sessions/b-1/fee/credit") return Promise.resolve({ data: { state: "paid", paid_how: "credit", price: 0, pay: null, use_credit: null } });
    return Promise.resolve({ data: {} });
  });
  const close = await open({ ...service({ accepts_credit: true, credit_covers: 50 }), photo_session_credits: 3 }, [DOGS[0]]);
  await toReview([]);
  await click("photo-book-next");   // the questions step
  expect(q("photo-book-use-credit").checked).toBe(true);
  expect(q("photo-book-credit").textContent).toMatch(/Use 1 of my 3 photo session credits/);
  expect(q("photo-book-credit").textContent).toMatch(/If you cancel, the credit goes back/);
  expect(q("photo-book-due").textContent).toBe("$0.00");
  expect(q("photo-book-confirm").textContent).toBe("Book with my credit");
  expect(q("photo-book-payment-line").textContent).toMatch(/Nothing to pay by card/);

  await click("photo-book-confirm");
  expect(calls(api.post, "/portal/photography/sessions/b-1/fee/credit")).toHaveLength(1);
  expect(calls(api.post, "/shop/checkout")).toHaveLength(0);
  expect(leaveTo).not.toHaveBeenCalled();
  expect(q("photo-book-done").textContent).toMatch(/You're booked!.*Paid with a photo session credit\./);
  close();
});

test("with an extra pet the credit pays the session and the card page is opened for the rest only", async () => {
  owed = { state: "unpaid", price: 65, pay_when: "online", pay: { kind: "photo_session", ref_id: "ps:g-1", amount: 65 }, use_credit: { available: 1, covers: 50, remaining: 15 } };
  const rest = { state: "unpaid", price: 15, pay_when: "online", pay: { kind: "photo_session", ref_id: "ps:g-1", amount: 15 }, use_credit: null };
  api.post.mockImplementation((url) => {
    if (url === "/bookings/group") return Promise.resolve({ data: { group_id: "g-1", bookings: [{ id: "b-1", status: "approved" }, { id: "b-2", status: "approved" }] } });
    if (url === "/portal/photography/sessions/b-1/fee/credit") return Promise.resolve({ data: rest });
    if (url === "/shop/checkout") return Promise.resolve({ data: { url: "https://checkout.stripe.com/pay/abc" } });
    return Promise.resolve({ data: {} });
  });
  const close = await open({ ...service({ accepts_credit: true, credit_covers: 50 }), photo_session_credits: 1 });
  await toReview(["d1", "d2"]);
  await click("photo-book-next");
  expect(q("photo-book-total").textContent).toBe("$65.00");
  expect(q("photo-book-due").textContent).toBe("$15.00");
  expect(q("photo-book-credit").textContent).toMatch(/\$15\.00 for the extra pets is paid by card/);
  expect(q("photo-book-confirm").textContent).toBe("Book & pay $15.00");
  await click("photo-book-confirm");
  expect(calls(api.post, "/portal/photography/sessions/b-1/fee/credit")).toHaveLength(1);
  const sentToShop = calls(api.post, "/shop/checkout")[0][1];
  expect(sentToShop.items).toEqual([{ kind: "photo_session", ref_id: "ps:g-1", quantity: 1 }]);   // the server prices the line: $15
  close();
});

test("unticking the credit pays by card as before, and no credit is offered to someone with none", async () => {
  owed = { ...owed, use_credit: { available: 2, covers: 50, remaining: 0 } };
  let close = await open({ ...service({ accepts_credit: true, credit_covers: 50 }), photo_session_credits: 2 }, [DOGS[0]]);
  await toReview([]);
  await click("photo-book-next");
  await click("photo-book-use-credit");
  expect(q("photo-book-due")).toBeNull();
  expect(q("photo-book-confirm").textContent).toBe("Book & pay $50.00");
  await click("photo-book-confirm");
  expect(calls(api.post, "/portal/photography/sessions/b-1/fee/credit")).toHaveLength(0);
  expect(calls(api.post, "/shop/checkout")).toHaveLength(1);
  close();

  // No credits, or a session type that takes none: the box is not there at all.
  close = await open({ ...service({ accepts_credit: true, credit_covers: 50 }), photo_session_credits: 0 }, [DOGS[0]]);
  await toReview([]);
  await click("photo-book-next");
  expect(q("photo-book-credit")).toBeNull();
  close();
  close = await open({ ...service(), photo_session_credits: 5 }, [DOGS[0]]);
  await toReview([]);
  await click("photo-book-next");
  expect(q("photo-book-credit")).toBeNull();
  close();
});
