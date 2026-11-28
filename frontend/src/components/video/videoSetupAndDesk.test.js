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
