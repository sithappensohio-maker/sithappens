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
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
const mockConfirm = jest.fn();
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => mockConfirm }));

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
