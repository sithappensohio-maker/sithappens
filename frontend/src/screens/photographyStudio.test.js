/* The Photography Studio workspace.
 *
 * Mounted with the server faked. What these pin:
 *   - the workspace has a real address and a menu entry gated on the
 *     photography-sessions permission;
 *   - the overview shows the server's numbers and opens the list behind them;
 *   - the tabs a person may not use are not there (money, settings);
 *   - a session's page keeps the FEE and the PHOTOS apart: taking the fee
 *     and advancing the photos are different buttons that send different things;
 *   - the pay and waive buttons only appear for someone allowed to use them;
 *   - a session type and a Pixieset order are sent in the shape the server takes.
 */
import fs from "fs";
import path from "path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import PhotographyStudio from "./PhotographyStudio";
import { eventWords } from "../components/photography/StudioSessionPage";
import { adminPathForTab, parseAdminLocation } from "../lib/adminRoutes";
import { blankSessionType, orderTotals, sessionTypeBody, whoCanBook, whoCanBookFields } from "../lib/photoStudio";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../lib/theme", () => ({ useTheme: () => ({ branding: {} }), useFeature: () => true, usePortalSurface: () => "staff" }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => jest.fn(async () => true), usePromptDialog: () => mockPrompt }));
jest.mock("../lib/useStripeTerminalCharge", () => ({ useStripeTerminalCharge: () => ({ charge: null, start: jest.fn(), cancel: jest.fn(), reset: jest.fn() }) }));
jest.mock("../lib/imageCompress", () => ({ compressImage: jest.fn(async () => "data:image/jpeg;base64,COVER") }));
jest.mock("../lib/registerBus", () => ({ emitRegisterChanged: jest.fn() }));
jest.mock("../lib/posAgent", () => ({ openDrawer: jest.fn(() => Promise.resolve()), printReceipt: jest.fn(() => Promise.resolve()) }));

const mockPrompt = jest.fn(async () => "Reshoot after a camera fault");
const { api } = require("../lib/api");

global.IS_REACT_ACT_ENVIRONMENT = true;

const row = (over = {}) => ({ session_key: "b-1", booking_id: "b-1", date: "2031-05-05", time: "10:00", duration_minutes: 30,
  service_name: "Standard Studio Portrait", pets: [{ dog_name: "Bella" }], clients: [{ client_name: "Sarah Jones" }],
  status: "confirmed", status_label: "Confirmed", stage: "", next_stage: "in_progress", next_stage_label: "Photography in progress",
  deliver_by: "2031-05-19", deliver_by_set: false, overdue: false, gallery_count: 0, fee_state: "unpaid", fee_price: 50, holding: false, ...over });
const OVERVIEW = { today: "2031-05-05", today_sessions: [row()], upcoming_sessions: [], upcoming_days: 30, dashboard_url: "https://galleries.pixieset.com/",
  counts: { today: 1, upcoming: 3, unpaid_fees: 1, awaiting_editing: 2, awaiting_gallery: 1, overdue_galleries: 0, completed_this_month: 4 },
  unpaid_fees_total: 50, money: { session_income: 150, pixieset_income: 90 } };
const detail = (over = {}) => ({ ...row(), checklist: [{ key: "lights", label: "Lights set up", done: false }], notes: "", timeline: [], galleries: [],
  questionnaire: { answered: true, answers: { temperament: "Shy at first" }, marketing_consent: { given: false } },
  fee: { applies: true, state: "unpaid", price: 50, pets: 1, pay_when: "at_session", owed_back: 0, paid_how: "" }, ...over });

let session;
const calls = (fn, url) => fn.mock.calls.filter((c) => c[0] === url);

beforeEach(() => {
  session = detail();
  [api.get, api.post, api.put, api.delete].forEach((m) => m.mockReset());
  mockPrompt.mockClear();
  api.get.mockImplementation((url) => {
    if (url === "/admin/photography/overview") return Promise.resolve({ data: OVERVIEW });
    if (url === "/admin/photography/sessions/production") return Promise.resolve({ data: { awaiting_editing: [row({ status: "editing", status_label: "Editing" })], awaiting_gallery: [], overdue: [] } });
    if (url === "/admin/photography/sessions/b-1") return Promise.resolve({ data: session });
    if (url.startsWith("/admin/photography/sessions?")) return Promise.resolve({ data: { sessions: [row(), row({ session_key: "b-2", booking_id: "b-2", status: "canceled", status_label: "Canceled" })] } });
    if (url === "/photography/questionnaire") return Promise.resolve({ data: { questions: [{ key: "temperament", label: "Temperament?", kind: "text" }] } });
    if (url === "/services") return Promise.resolve({ data: [
      { id: "s1", name: "Standard Studio Portrait", service_type: "photography", base_price: 50, duration_minutes: 30, active: true, photo: { max_pets: 2 },
        session_fee: { base_price: 50, included_pets: 1, max_pets: 2, extra_pet_fee: 15, pay_when: "online" } },
      { id: "s2", name: "Portrait Session", service_type: "photography", photo_special_only: true },
      { id: "s3", name: "Daycare", service_type: "daycare" }] });
    if (url === "/admin/photography/sales") return Promise.resolve({ data: { sales: [], counted_from: "", totals: { count: 0, gross: 0, income: 0, net_proceeds: 0, paid_out: 0, awaiting_payout: 0, costs: 0, fees: 0, refunds: 0, not_counted_count: 0 } } });
    if (url === "/admin/photography/settings") return Promise.resolve({ data: { dashboard_url: "https://galleries.pixieset.com/", gallery_domains: ["pixieset.com"], default_delivery_days: 14, checklist: ["Lights set up"] } });
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url === "/admin/photography/sessions/b-1/stage") return Promise.resolve({ data: detail({ status: "in_progress", status_label: "Photography in progress", stage: "in_progress" }) });
    return Promise.resolve({ data: {} });
  });
  api.put.mockResolvedValue({ data: {} });
});

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const type = async (id, value) => {
  const el = q(id);
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};

async function open(perms) {
  const allowed = new Set(perms);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const onNewSession = jest.fn();
  await act(async () => { root.render(<PhotographyStudio can={(p) => allowed.has(p)} onNewSession={onNewSession} onOpenCalendar={jest.fn()} />); });
  await flush();
  return { onNewSession, close: () => { act(() => root.unmount()); host.remove(); } };
}
const ALL = ["photo_sessions", "photo_galleries", "photo_finance", "photo_settings", "take_payments", "pricing"];

test("the workspace has an address and a menu entry gated on the sessions permission", () => {
  expect(adminPathForTab("photo_studio")).toBe("/admin/photography");
  expect(parseAdminLocation("/admin/photography").tab).toBe("photo_studio");
  const app = fs.readFileSync(path.join(__dirname, "..", "App.js"), "utf8");
  expect(app).toMatch(/\{ id: "photo_studio", label: "Photography", icon: "fa-[a-z-]+", perm: "photo_sessions", feature: "photography" \}/);
  expect(app).toMatch(/tab === "photo_studio" && navAllowed\("photo_studio"\) && <PhotographyStudio can=\{can\}/);
  expect(app).toMatch(/label: "Schedule", ids: \[[^\]]*"photo_studio"/);
});

test("the overview shows the server's numbers and its shortcuts", async () => {
  const { onNewSession, close } = await open(ALL);
  expect(q("photo-tile-today").textContent).toContain("1");
  expect(q("photo-tile-unpaid").textContent).toContain("$50.00 to collect");
  expect(q("photo-tile-editing").textContent).toContain("2");
  expect(q("photo-tile-money").textContent).toContain("$240.00");
  expect(q("photo-studio-pixieset").getAttribute("href")).toBe("https://galleries.pixieset.com/");
  expect(q("photo-studio-pixieset").getAttribute("target")).toBe("_blank");   // opened, never embedded
  await click("photo-studio-new-session");
  expect(onNewSession).toHaveBeenCalled();
  expect(q("photo-studio-today-list").textContent).toContain("Bella");
  await click("photo-tile-editing");
  expect(q("photo-production-editing-list").textContent).toContain("Editing");
  close();
});

test("someone who only runs sessions sees no money, no session types and no settings", async () => {
  const { close } = await open(["photo_sessions"]);
  expect(q("photo-studio-tab-sessions")).not.toBeNull();
  ["photo-studio-tab-types", "photo-studio-tab-sales", "photo-studio-tab-settings", "photo-studio-manage-types", "photo-studio-tab-galleries"].forEach((id) => expect(q(id)).toBeNull());
  await click("photo-session-row-b-1");
  expect(q("photo-session-fee").textContent).toContain("$50.00");
  expect(q("photo-session-take-payment")).toBeNull();   // no take-payments permission
  expect(q("photo-session-waive")).toBeNull();          // no pricing permission
  expect(q("photo-session-advance")).not.toBeNull();
  close();
});

test("the Galleries tab is for those who may add galleries, and opens the list of galleries with no session", async () => {
  api.get.mockImplementation((url) => (url === "/admin/photography/client-galleries"
    ? Promise.resolve({ data: { galleries: [], shootproof: { ready: false, for_sale: false, price_sheet_name: "" } } })
    : Promise.resolve({ data: OVERVIEW })));
  const { close } = await open(["photo_sessions", "photo_galleries"]);
  await click("photo-studio-tab-galleries");
  expect(calls(api.get, "/admin/photography/client-galleries")).toHaveLength(1);
  expect(q("photo-client-gallery-add").textContent).toMatch(/photos taken before this app, or with no booking here/);
  expect(q("photo-client-gallery-list").textContent).toMatch(/No galleries have been added this way yet/);
  close();
});

test("a session's page keeps the fee and the photos apart", async () => {
  const { close } = await open(ALL);
  await click("photo-studio-tab-sessions");
  expect(q("photo-studio-sessions-list").textContent).not.toContain("Canceled");   // "Booked" hides cancelled ones
  await click("photo-session-row-b-1");
  expect(q("photo-session-status").textContent).toBe("Confirmed");
  expect(q("photo-session-fee-badge").textContent).toBe("Fee unpaid");
  expect(q("photo-session-questionnaire").textContent).toContain("Shy at first");
  expect(q("photo-session-consent").textContent).toContain("no consent given");

  // Advancing the photos sends a stage, and nothing about money.
  await click("photo-session-advance");
  expect(calls(api.post, "/admin/photography/sessions/b-1/stage")[0][1]).toEqual({ stage: "in_progress" });
  expect(q("photo-session-status").textContent).toBe("Photography in progress");
  expect(q("photo-session-fee-badge").textContent).toBe("Fee unpaid");   // still unpaid: a different thing

  // Taking the fee goes to the fee's own address, with how they paid.
  await click("photo-session-take-payment");
  expect(q("video-take-payment-about").parentElement.textContent).toContain("does not include digital images or prints");
  await type("video-take-payment-method", "check");
  await click("video-take-payment-save");
  expect(calls(api.post, "/admin/photography/sessions/b-1/fee/pay")[0][1]).toEqual({ method: "check", tendered_amount: null });
  expect(calls(api.post, "/admin/video-sessions/b-1/pay")).toHaveLength(0);

  // Waiving asks why and sends the reason.
  await click("photo-session-waive");
  expect(mockPrompt).toHaveBeenCalled();
  expect(calls(api.post, "/admin/photography/sessions/b-1/fee/waive")[0][1]).toEqual({ reason: "Reshoot after a camera fault" });
  close();
});

test("a cancelled session offers no payment and no status change, only money still to hand back", async () => {
  session = detail({ status: "canceled", status_label: "Canceled", next_stage: null,
    fee: { applies: true, state: "paid", price: 50, pets: 1, owed_back: 50, paid_how: "cash", refund_state: "manual" } });
  const { close } = await open(ALL);
  await click("photo-session-row-b-1");
  expect(q("photo-session-advance")).toBeNull();
  expect(q("photo-session-take-payment")).toBeNull();
  expect(q("photo-session-owed-back").textContent).toContain("$50.00 still has to be handed back");
  expect(q("photo-session-give-back")).not.toBeNull();
  close();
});

test("session types list only real photography services and save in the server's shape", async () => {
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");
  expect(q("photo-type-s1").textContent).toContain("$50.00 · +$15.00 each extra pet");
  expect(q("photo-type-s2")).toBeNull();   // the Photo Specials' hidden Portrait Session is not a session type
  expect(q("photo-type-s3")).toBeNull();
  await click("photo-type-new");
  expect(q("photo-type-save").disabled).toBe(true);
  await type("photo-type-name", "Puppy Portraits");
  await type("photo-type-price", "65");
  await type("photo-type-max-pets", "3");
  await type("photo-type-pay-when", "at_session");
  await type("photo-type-from", "2031-12-01");      // a seasonal session: offered for these days only
  await type("photo-type-until", "2031-12-20");
  await click("photo-type-save");
  const body = calls(api.post, "/services")[0][1];
  expect(body).toMatchObject({ name: "Puppy Portraits", base_price: 65, service_type: "photography", duration_minutes: 30 });
  expect(body.photo).toMatchObject({ max_pets: 3, included_pets: 1, pay_when: "at_session", visibility: "public", gallery_delivery_days: null,
    available_from: "2031-12-01", available_until: "2031-12-20" });
  close();
});

test("a session type's cancel and move settings are sent, with a plain summary of what they do", async () => {
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");
  await click("photo-type-new");
  // Starting values are how every type always behaved.
  expect(q("photo-type-change-words").textContent).toMatch(/always refunded in full/);
  expect(q("photo-type-change-words").textContent).toMatch(/can't move it online/);
  await type("photo-type-name", "The Sit Pretty Session");
  await type("photo-type-late-refund", "50");
  await type("photo-type-moves", "1");
  expect(q("photo-type-change-words").textContent).toMatch(/Cancelled 24 hours or more ahead: refunded in full\. Cancelled later than that: 50% is refunded and 50% is kept\./);
  expect(q("photo-type-change-words").textContent).toMatch(/can move it online once, up to 24 hours before it starts/);
  await click("photo-type-save");
  expect(calls(api.post, "/services")[0][1].photo).toMatchObject({ change_notice_hours: 24, late_cancel_refund_pct: 50, client_moves_included: 1 });
  // A type saved before these settings existed is sent the old behaviour, never a blank.
  expect(sessionTypeBody({ ...blankSessionType(), name: "Old", photo: { max_pets: 2 } }).photo)
    .toMatchObject({ change_notice_hours: 24, late_cancel_refund_pct: 100, client_moves_included: 0 });
  close();
});

test("a session type is deleted from its card, and the server's refusal is shown as it wrote it", async () => {
  const { toast } = require("sonner");
  toast.success.mockClear(); toast.error.mockClear();
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");
  expect(q("photo-type-delete-s2")).toBeNull();   // only the listed session types get a button

  // Deleted: one call, a plain confirmation, and the list is read again.
  api.delete.mockResolvedValue({ data: { ok: true } });
  await click("photo-type-delete-s1");
  expect(api.delete.mock.calls).toEqual([["/services/s1"]]);
  expect(toast.success).toHaveBeenCalledWith('"Standard Studio Portrait" deleted.');
  expect(calls(api.get, "/services")).toHaveLength(2);

  // Still booked: the server says no, in its own words. It is not asked again with "anyway".
  api.delete.mockReset();
  const refusal = '2 sessions of "Standard Studio Portrait" are still booked (the earliest is Mon, May 5, 2031).';
  api.delete.mockRejectedValue({ response: { status: 409, data: { detail: refusal, detail_object: { code: "photo_type_in_use", message: refusal } } } });
  await click("photo-type-delete-s1");
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalledWith(refusal, expect.anything());
  expect(q("photo-type-s1")).not.toBeNull();

  // Some clients have their own price on it: asked once more, then deleted for real.
  api.delete.mockReset();
  api.delete.mockRejectedValueOnce({ response: { status: 409, data: { detail: '1 client have an active client-specific price on "Standard Studio Portrait". Pass force=true to proceed anyway.' } } })
    .mockResolvedValue({ data: { ok: true } });
  toast.success.mockClear();
  await click("photo-type-delete-s1");
  expect(api.delete.mock.calls).toEqual([["/services/s1"], ["/services/s1", { params: { force: true } }]]);
  expect(toast.success).toHaveBeenCalledTimes(1);
  close();
});

const pickFile = async (id) => {
  const input = q(id);
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "cover.jpg", { type: "image/jpeg" })] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
};

test("a session type's cover picture is sent after the type itself, and a failed picture says the type was saved", async () => {
  const { toast } = require("sonner");
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");
  // An existing type: the picture goes to that type once its own save has worked.
  await click("photo-type-edit-s1");
  expect(q("photo-type-cover-preview")).toBeNull();
  await pickFile("photo-type-cover");
  expect(q("photo-type-cover-preview").getAttribute("src")).toBe("data:image/jpeg;base64,COVER");
  await click("photo-type-save");
  expect(calls(api.put, "/services/s1")).toHaveLength(1);
  expect(calls(api.post, "/admin/photography/services/s1/cover")).toEqual([["/admin/photography/services/s1/cover", { data: "data:image/jpeg;base64,COVER" }]]);
  expect(api.put.mock.invocationCallOrder[0]).toBeLessThan(api.post.mock.invocationCallOrder[api.post.mock.calls.length - 1]);

  // A new type gets its id from the server first; the picture failing does not hide that the type was saved.
  api.post.mockImplementation((url) => (url === "/services" ? Promise.resolve({ data: { id: "new-1" } })
    : Promise.reject({ response: { data: { detail: "That file is not a readable image." } } })));
  await click("photo-type-new");
  await type("photo-type-name", "Birthday Portraits");
  await pickFile("photo-type-cover");
  await click("photo-type-cover-remove");
  expect(q("photo-type-cover-preview")).toBeNull();
  await pickFile("photo-type-cover");
  await click("photo-type-save");
  expect(calls(api.post, "/admin/photography/services/new-1/cover")).toHaveLength(1);
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/session type was saved, but its cover picture was not: That file is not a readable image/));
  close();
});

// A press on the whole-picture picker, as if the picture were 200 x 100 on screen.
const pressCover = async (clientX, clientY) => {
  const el = q("photo-type-cover-focus");
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100 });
  await act(async () => { el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX, clientY })); });
  await flush();
};
const dotAt = () => [q("photo-type-cover-focus-dot").style.left, q("photo-type-cover-focus-dot").style.top];

test("the part of a new cover to keep in view is chosen on the picture and sent with it", async () => {
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");
  await click("photo-type-edit-s1");
  expect(q("photo-type-cover-focus")).toBeNull();   // no picture, nothing to choose on
  await pickFile("photo-type-cover");

  // A new picture starts from the middle, and the card preview shows that.
  expect(dotAt()).toEqual(["50%", "50%"]);
  expect(q("photo-type-cover-preview").style.objectPosition).toBe("");
  expect(q("photo-type-cover-focus-reset")).toBeNull();

  await pressCover(40, 80);
  expect(dotAt()).toEqual(["20%", "80%"]);
  expect(q("photo-type-cover-preview").style.objectPosition).toBe("20% 80%");

  // Back to the middle, then a spot again: what is sent is what is showing at Save.
  await click("photo-type-cover-focus-reset");
  expect(dotAt()).toEqual(["50%", "50%"]);
  await pressCover(150, 10);
  await click("photo-type-save");
  expect(calls(api.post, "/admin/photography/services/s1/cover")).toEqual([
    ["/admin/photography/services/s1/cover", { data: "data:image/jpeg;base64,COVER", focus_x: 75, focus_y: 10 }]]);
  expect(calls(api.put, "/admin/photography/services/s1/cover/focus")).toHaveLength(0);   // one call, not two
  close();
});

test("the spot on a cover already saved is changed on its own, and only when it really changed", async () => {
  const made = URL.createObjectURL, freed = URL.revokeObjectURL;
  URL.createObjectURL = jest.fn(() => "blob:saved-cover");
  URL.revokeObjectURL = jest.fn();
  const base = api.get.getMockImplementation();
  api.get.mockImplementation((url, ...rest) => {
    if (url === "/services") return Promise.resolve({ data: [{ id: "s1", name: "Standard Studio Portrait", service_type: "photography", base_price: 50,
      duration_minutes: 30, active: true, photo: { max_pets: 2 }, photo_cover_id: "c0ffee00-1", photo_cover_focus: { x: 30, y: 60 } }] });
    if (url === "/admin/photography/services/s1/cover") return Promise.resolve({ data: new Blob(["x"]) });
    return base(url, ...rest);
  });
  try {
    const { close } = await open(ALL);
    await click("photo-studio-tab-types");

    // Opens on the saved spot. Saving without touching it sends nothing about the picture.
    await click("photo-type-edit-s1");
    expect(q("photo-type-cover-preview").getAttribute("src")).toBe("blob:saved-cover");
    expect(dotAt()).toEqual(["30%", "60%"]);
    await click("photo-type-save");
    expect(calls(api.put, "/services/s1")).toHaveLength(1);
    expect(calls(api.put, "/admin/photography/services/s1/cover/focus")).toHaveLength(0);
    expect(calls(api.post, "/admin/photography/services/s1/cover")).toHaveLength(0);

    // A new spot on the same picture: the spot alone is sent, the picture is not uploaded again.
    await click("photo-type-edit-s1");
    await pressCover(100, 25);
    await click("photo-type-save");
    expect(calls(api.put, "/admin/photography/services/s1/cover/focus")).toEqual([["/admin/photography/services/s1/cover/focus", { x: 50, y: 25 }]]);
    expect(calls(api.post, "/admin/photography/services/s1/cover")).toHaveLength(0);

    // A new picture forgets the old picture's spot.
    await click("photo-type-edit-s1");
    expect(dotAt()).toEqual(["30%", "60%"]);
    await pickFile("photo-type-cover");
    expect(dotAt()).toEqual(["50%", "50%"]);
    await click("photo-type-save");
    expect(calls(api.post, "/admin/photography/services/s1/cover")).toEqual([["/admin/photography/services/s1/cover", { data: "data:image/jpeg;base64,COVER" }]]);
    close();
  } finally {
    URL.createObjectURL = made;
    URL.revokeObjectURL = freed;
  }
});

test("a session type's group, place and who may book it are set on the form and sent with it", async () => {
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");
  await click("photo-type-edit-s1");
  // A type saved before groups existed opens on Studio Portraits, first place, open to everyone.
  expect([q("photo-type-category").value, q("photo-type-order").value, q("photo-type-visibility").value]).toEqual(["studio", "0", "public"]);
  expect([...q("photo-type-category").options].map((o) => o.textContent)).toEqual(["Studio Portraits", "Outdoor & Action", "Special Memories"]);
  await type("photo-type-category", "special_memories");
  await type("photo-type-order", "30");
  await type("photo-type-visibility", "graduates");
  expect(q("photo-type-listing").parentElement.textContent).toMatch(/only for a dog that has completed a training program/);
  await click("photo-type-save");
  const sent = calls(api.put, "/services/s1")[0][1].photo;
  expect([sent.category, sent.display_order, sent.visibility, sent.eligibility]).toEqual(["special_memories", 30, "public", "training_graduates"]);

  // "Staff only" and "graduates only" are one question on the form: choosing one un-chooses the other.
  await click("photo-type-edit-s1");
  await type("photo-type-visibility", "graduates");
  await type("photo-type-visibility", "private");
  await click("photo-type-save");
  const again = calls(api.put, "/services/s1")[1][1].photo;
  expect([again.visibility, again.eligibility]).toEqual(["private", "anyone"]);
  close();

  expect(whoCanBook({ visibility: "private", eligibility: "training_graduates" })).toBe("private");
  expect(whoCanBook({ eligibility: "training_graduates" })).toBe("graduates");
  expect(whoCanBook({})).toBe("public");
  expect(whoCanBookFields("graduates")).toEqual({ visibility: "public", eligibility: "training_graduates" });
  // A group the server does not have is never sent: it places the type by its kind instead.
  const odd = blankSessionType(); odd.name = "X"; odd.photo.category = "made_up"; odd.photo.display_order = "5000";
  expect([sessionTypeBody(odd).photo.category, sessionTypeBody(odd).photo.display_order]).toEqual([null, 999]);
});

test("session types are listed under their groups, and the standard ones are added only when asked", async () => {
  const { toast } = require("sonner");
  toast.success.mockClear();
  const base = api.get.getMockImplementation();
  const svc = (id, name, photo_category, photo_display_order, base_price, photo = {}) => ({ id, name, service_type: "photography", base_price, duration_minutes: 30,
    active: true, photo_category, photo_display_order, photo, session_fee: { base_price, included_pets: 1, max_pets: 1, extra_pet_fee: 0, pay_when: "online" } });
  let catalog = { missing: 2, types: [
    { name: "The Top Dog Experience", base_price: 90, duration_minutes: 60, extra_pet_fee: 20, category: "studio", category_label: "Studio Portraits", have: false },
    { name: "The Graduate", base_price: 25, duration_minutes: 15, extra_pet_fee: 0, category: "special_memories", category_label: "Special Memories", have: false },
    { name: "Paws in the Wild", base_price: 100, duration_minutes: 60, extra_pet_fee: 20, category: "outdoor_action", category_label: "Outdoor & Action", have: true }] };
  api.get.mockImplementation((url, ...rest) => {
    if (url === "/admin/photography/catalog") return Promise.resolve({ data: catalog });
    if (url === "/services") return Promise.resolve({ data: [
      svc("g1", "The Graduate", "special_memories", 30, 25, { eligibility: "training_graduates" }), svc("w1", "Paws in the Wild", "outdoor_action", 10, 100),
      svc("s2", "Second in studio", "studio", 20, 40), svc("s1", "Standard Studio Portrait", "studio", 0, 50)] });
    return base(url, ...rest);
  });
  const { close } = await open(ALL);
  await click("photo-studio-tab-types");

  const groups = [...document.querySelectorAll('[data-testid^="photo-type-group-"]')];
  expect(groups.map((g) => g.dataset.testid)).toEqual(["photo-type-group-studio", "photo-type-group-outdoor_action", "photo-type-group-special_memories"]);
  expect([...groups[0].querySelectorAll('[data-testid^="photo-type-edit-"]')].map((b) => b.dataset.testid)).toEqual(["photo-type-edit-s1", "photo-type-edit-s2"]);
  expect(q("photo-type-g1").textContent).toMatch(/Training graduates only/);
  expect(q("photo-type-w1").textContent).not.toMatch(/Training graduates only/);

  // Only the ones the studio does not have are offered, with what each one is.
  const offered = [...document.querySelectorAll('[data-testid="photo-standard-missing"]')].map((li) => li.textContent);
  expect(offered).toEqual(["The Top Dog Experience · $90.00 · 60 min · +$20.00 each extra pet · Studio Portraits", "The Graduate · $25.00 · 15 min · Special Memories"]);
  expect(calls(api.post, "/admin/photography/catalog")).toHaveLength(0);   // nothing is added until asked

  api.post.mockImplementation((url) => {
    if (url === "/admin/photography/catalog") { catalog = { missing: 0, added: ["The Top Dog Experience", "The Graduate"], types: catalog.types.map((t) => ({ ...t, have: true })) }; return Promise.resolve({ data: catalog }); }
    return Promise.resolve({ data: {} });
  });
  await click("photo-standard-add");
  expect(calls(api.post, "/admin/photography/catalog")).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledWith("Added: The Top Dog Experience, The Graduate.");
  expect(q("photo-standard-types")).toBeNull();            // nothing left to add, so the offer goes away
  expect(calls(api.get, "/services")).toHaveLength(2);      // and the list is read again
  close();
});

test("staff pay a session with the customer's photo session credit, and a session type says whether it takes one", async () => {
  const { toast } = require("sonner");
  toast.success.mockClear();
  session = detail({ fee: { applies: true, state: "unpaid", price: 65, full_price: 65, pets: 2, pay_when: "at_session", owed_back: 0, paid_how: "", credit_value: 0,
    use_credit: { available: 3, covers: 50, remaining: 15 } } });
  const { close } = await open(ALL);
  await click("photo-studio-tab-sessions");
  await click("photo-session-row-b-1");
  expect(q("photo-session-use-credit").textContent).toMatch(/Use a session credit \(3 left\)/);
  expect(q("photo-session-credit")).toBeNull();

  // After it is used the session is read again: the credit's share and what is left to pay.
  api.post.mockImplementation((url) => {
    if (url === "/admin/photography/sessions/b-1/fee/credit") {
      session = detail({ fee: { applies: true, state: "unpaid", price: 15, full_price: 65, pets: 2, pay_when: "at_session", owed_back: 0, paid_how: "", credit_value: 50, use_credit: null } });
    }
    return Promise.resolve({ data: {} });
  });
  await click("photo-session-use-credit");
  expect(calls(api.post, "/admin/photography/sessions/b-1/fee/credit")).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledWith("Credit used. $15.00 still to pay.");
  expect(q("photo-session-credit").textContent).toMatch(/1 photo session credit used: it pays \$50\.00, and \$15\.00 is still to pay\./);
  expect(q("photo-session-fee").textContent).toMatch(/\$65\.00 for 2 pets/);
  expect(q("photo-session-use-credit")).toBeNull();          // one credit a session
  expect(q("photo-session-take-payment")).not.toBeNull();     // the rest is taken the usual way
  close();

  // Someone who may not take payments is not offered it.
  session = detail({ fee: { applies: true, state: "unpaid", price: 50, pets: 1, pay_when: "at_session", owed_back: 0, paid_how: "", use_credit: { available: 1, covers: 50, remaining: 0 } } });
  const second = await open(["photo_sessions"]);
  await click("photo-studio-tab-sessions");
  await click("photo-session-row-b-1");
  expect(q("photo-session-use-credit")).toBeNull();
  second.close();

  // The session type's setting is off until ticked, and is sent with the type.
  const third = await open(ALL);
  await click("photo-studio-tab-types");
  await click("photo-type-edit-s1");
  expect(q("photo-type-accepts-credit").checked).toBe(false);
  await click("photo-type-accepts-credit");
  await click("photo-type-save");
  expect(calls(api.put, "/services/s1").pop()[1].photo.accepts_credit).toBe(true);
  third.close();
  expect(eventWords({ kind: "fee_paid_credit", detail: { credits: 1 } })).toEqual(["Paid with a photo session credit", ""]);
  expect(eventWords({ kind: "fee_credit_used", detail: { remaining: 15 } })).toEqual(["Photo session credit used", ": $15.00 still to pay for the extra pets"]);
  expect(eventWords({ kind: "fee_credit_returned", detail: { why: "The session was cancelled" } })).toEqual(["Photo session credit given back", ": The session was cancelled"]);
});

test("coming back from ShootProof's sign-in says how it went, opens Settings and tidies the address", async () => {
  const { toast } = require("sonner");
  toast.success.mockClear(); toast.error.mockClear();
  const base = api.get.getMockImplementation();
  api.get.mockImplementation((url, ...rest) => (url === "/admin/photography/shootproof"
    ? Promise.resolve({ data: { configured: true, connected: true, account: "studio@example.test", brand: { id: "500", name: "Sit Happens Photography" }, brands: [] } })
    : base(url, ...rest)));
  window.history.pushState({}, "", "/admin/photography?shootproof=connected");
  let studio = await open(ALL);
  expect(toast.success).toHaveBeenCalledWith("ShootProof connected.");
  expect(q("photo-studio-section-settings")).not.toBeNull();          // Settings is open, where the result shows
  expect(q("shootproof-connected").textContent).toMatch(/Connected as studio@example\.test/);
  expect(window.location.search).toBe("");                             // a refresh must not say it again
  studio.close();

  window.history.pushState({}, "", "/admin/photography?shootproof=failed&why=You%20didn%27t%20allow%20it%20on%20ShootProof%27s%20screen%2C%20so%20nothing%20was%20connected.");
  studio = await open(ALL);
  expect(toast.error).toHaveBeenCalledWith("You didn't allow it on ShootProof's screen, so nothing was connected.", expect.anything());
  expect(window.location.search).toBe("");
  studio.close();

  // Opened the ordinary way: it starts on the Overview and says nothing.
  toast.success.mockClear(); toast.error.mockClear();
  studio = await open(ALL);
  expect(q("photo-studio-section-overview")).not.toBeNull();
  expect(toast.success).not.toHaveBeenCalled();
  studio.close();
});

test("the shapes sent for a session type and the sums shown for an order", () => {
  const form = blankSessionType();
  form.name = "  Studio  "; form.photo.included_pets = 5; form.photo.max_pets = 2; form.photo.gallery_delivery_days = "10";
  const body = sessionTypeBody(form, { capacity_per_slot: 1, color: "#123456" });
  expect(body.name).toBe("Studio");
  expect(body.photo.included_pets).toBe(2);   // never more than the session takes
  expect(body.photo.gallery_delivery_days).toBe(10);
  expect([body.photo.available_from, body.photo.available_until]).toEqual([null, null]);   // offered all year unless dates are set
  expect(body.color).toBe("#123456");
  expect(orderTotals({ gross: 120, discounts: 20, sales_tax: 7.25, costs: 30, fees: 4.5, refunds: 10 }))
    .toEqual({ income: 90, customer_paid: 107.25, net_proceeds: 62.75 });   // the same sums as the server
});

test("a gallery order says which site it was placed on: ShootProof for a new one, its own for one already recorded", async () => {
  const { gallerySiteName, GALLERY_SITES } = require("../lib/photoStudio");
  expect(GALLERY_SITES.map(([key]) => key)).toEqual(["shootproof", "pixieset"]);
  expect(gallerySiteName("https://studio.shootproof.com/")).toBe("ShootProof");
  expect(gallerySiteName("https://sithappens.shootproof.com/gallery/1")).toBe("ShootProof");
  expect(gallerySiteName("https://galleries.pixieset.com/")).toBe("Pixieset");
  expect(gallerySiteName("https://gallery.yourstudio.com/")).toBe("your gallery site");
  expect(gallerySiteName("https://notshootproof.com/")).toBe("your gallery site");   // a look-alike address is not ShootProof
  expect(gallerySiteName("")).toBe("your gallery site");

  const { close } = await open(ALL);
  // The Overview's shortcut is named after where it really goes (this studio's is still its Pixieset one).
  expect(q("photo-studio-pixieset").textContent).toMatch(/Open Pixieset/);
  expect(q("photo-studio-tab-sales").textContent).toMatch(/Gallery Sales/);
  await click("photo-studio-tab-sales");
  expect(q("photo-studio-sales").textContent).toMatch(/Gallery sales/);
  await click("photo-order-new");
  expect(q("photo-order-editor").textContent).toMatch(/Record a gallery order/);
  expect(q("photo-order-site").value).toBe("shootproof");
  await type("photo-order-ref", "SP-2001");
  await type("photo-order-gross", "80");
  await click("photo-order-save");
  expect(calls(api.post, "/admin/photography/sales")[0][1]).toMatchObject({ order_ref: "SP-2001", gross: 80, provider: "shootproof" });
  close();
});

test("a Pixieset order is recorded with its parts as numbers", async () => {
  const { close } = await open(ALL);
  await click("photo-studio-tab-sales");
  await click("photo-order-new");
  await type("photo-order-ref", "PX-1001");
  await type("photo-order-gross", "120");
  await type("photo-order-discounts", "20");
  expect(q("photo-order-totals").textContent).toContain("$100.00");
  await click("photo-order-save");
  expect(calls(api.post, "/admin/photography/sales")[0][1]).toMatchObject({ order_ref: "PX-1001", gross: 120, discounts: 20, sales_tax: 0, refunds: 0, paid_out_on: null });
  close();
});

test("ShootProof orders: brought in by a button, said when they last came in, tagged, and tax ShootProof didn't send is flagged", async () => {
  const { toast } = require("sonner");
  const SALE = { id: "s1", order_ref: "90001", order_date: "2031-05-03", customer_name: "Sarah Jones", client_name: "", gross: 55, income: 50, net_proceeds: 53.5,
    counts_as_income: true, source: "shootproof", tax_owed_by_you: 1.35 };
  const TOTALS = { count: 1, gross: 55, income: 50, net_proceeds: 53.5, paid_out: 0, awaiting_payout: 53.5, costs: 0, fees: 0, refunds: 0, not_counted_count: 0, tax_owed_by_you: 1.35 };
  let sync = { connected: true, ran_at: "2031-05-05T14:00:00Z", ok: true, added: 1 };
  api.get.mockImplementation((url) => (url === "/admin/photography/sales"
    ? Promise.resolve({ data: { sales: [SALE], counted_from: "", totals: TOTALS, shootproof_sync: sync } })
    : Promise.resolve({ data: OVERVIEW })));
  api.post.mockResolvedValue({ data: { ok: true, added: 2, updated: 1, cancelled: 0, unchanged: 4 } });
  const { close } = await open(ALL);
  await click("photo-studio-tab-sales");
  expect(q("photo-sales-shootproof").textContent).toMatch(/come in by themselves every few hours/);
  expect(q("photo-sales-shootproof-last").textContent).toMatch(/Last brought in/);
  expect(q("photo-sales-shootproof").textContent).toMatch(/Lab costs and fees aren't in ShootProof's orders: add them with Edit/);
  expect(q("photo-order-from-shootproof-s1")).not.toBeNull();
  expect(q("photo-sales-tax-owed").textContent).toMatch(/did not send \$1\.35 of sales tax/);

  await click("photo-sales-bring-in");
  expect(calls(api.post, "/admin/photography/sales/shootproof")).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledWith("2 new orders from ShootProof, 1 brought up to date.");
  expect(calls(api.get, "/admin/photography/sales").length).toBeGreaterThanOrEqual(2);   // the list is read again

  // A run that failed says so; not connected, there is no button at all.
  sync = { connected: true, ran_at: "2031-05-05T14:00:00Z", ok: false, error: "ShootProof couldn't be reached (ConnectError)." };
  close();
  const second = await open(ALL);
  await click("photo-studio-tab-sales");
  expect(q("photo-sales-shootproof-error").textContent).toMatch(/couldn't be reached/);
  second.close();
  sync = { connected: false };
  const third = await open(ALL);
  await click("photo-studio-tab-sales");
  expect(q("photo-sales-bring-in")).toBeNull();
  third.close();
});
