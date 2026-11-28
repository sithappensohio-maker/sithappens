/**
 * Employee Portal → Video (gap closed 2026-11-28).
 *
 * Video Sessions was only in the owner's shell, so a trainer or front-desk
 * login had no way to start a call or mark a session done — although the
 * server already let any staff login with `booking_edit` do both. The tab
 * mounts the SAME VideoSessions screen the owner has, gated by that same
 * permission.
 *
 * Mounted, following employeePortalWalkInAndRegister.test.js. VideoSessions
 * itself is covered in videoSessions.test.js; here it only has to show what
 * it was given.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatErr: (x) => String(x || ""),
}));
jest.mock("../lib/auth", () => ({ useAuth: jest.fn() }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => async () => true, ConfirmProvider: ({ children }) => children }));
jest.mock("./Staff", () => ({ RegisterTab: () => <div data-testid="mock-register-tab" /> }));
jest.mock("./Pipeline", () => ({ __esModule: true, default: () => <div data-testid="mock-pipeline" /> }));
jest.mock("./VideoSessions", () => ({
  __esModule: true,
  default: ({ can, canAssignPractice }) => (
    <div data-testid="mock-video-sessions" data-assign={String(canAssignPractice)}
         data-settings={String(can("settings"))} data-booking-edit={String(can("booking_edit"))} />
  ),
}));

const { api } = require("../lib/api");
const { useAuth } = require("../lib/auth");
const EmployeePortal = require("./EmployeePortal").default;

global.IS_REACT_ACT_ENVIRONMENT = true;

let container, root;
const $ = (id) => container.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const mockAuth = (perms) => {
  const grant = new Set(perms);
  useAuth.mockReturnValue({
    user: { name: "Tam Trainer", email: "tam@example.com", role: "employee" },
    logout: jest.fn(),
    can: (key) => grant.has(key),
  });
};

async function mount() {
  await act(async () => { root.render(<EmployeePortal />); });
  await flush();
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.history.replaceState({}, "", "/");
  api.get.mockReset();
  api.post.mockReset();
  api.get.mockImplementation(() => Promise.resolve({ data: {} }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState({}, "", "/");
});

test("an employee who runs bookings gets the Video tab, with the owner's own screen", async () => {
  mockAuth(["booking_edit"]);
  await mount();
  expect($("mock-video-sessions")).toBeNull();                // lands on Clock, as always
  await act(async () => { $("emp-tab-video").click(); });
  await flush();
  const screen = $("mock-video-sessions");
  expect(screen).not.toBeNull();
  expect(screen.dataset.bookingEdit).toBe("true");            // it is handed this login's own permissions…
  expect(screen.dataset.settings).toBe("false");              // …so Setup stays the owner's
  expect(screen.dataset.assign).toBe("false");                // assigning practice is an owner-login action on the server
});

test("an employee who doesn't run bookings never sees the Video tab", async () => {
  mockAuth(["manage_training_sessions", "clients_view"]);
  await mount();
  expect($("emp-tab-video")).toBeNull();
  expect($("emp-tab-training")).not.toBeNull();               // their other tabs are untouched
});

test("the Video Sessions address opens straight on the Video tab", async () => {
  window.history.replaceState({}, "", "/admin/training/video");
  mockAuth(["booking_edit", "manage_training_sessions"]);
  await mount();
  expect($("mock-video-sessions")).not.toBeNull();
  expect($("emp-training")).toBeNull();
});

test("the Training address still opens Training, and losing the permission leaves Video", async () => {
  window.history.replaceState({}, "", "/admin/training");
  mockAuth(["booking_edit", "manage_training_sessions"]);
  await mount();
  expect($("emp-training")).not.toBeNull();
  await act(async () => { $("emp-tab-video").click(); });
  await flush();
  expect($("mock-video-sessions")).not.toBeNull();

  mockAuth(["manage_training_sessions"]);                      // the 60-second permissions refresh took booking_edit away
  await act(async () => { root.render(<EmployeePortal />); });
  await flush();
  expect($("mock-video-sessions")).toBeNull();
  expect($("emp-tab-video")).toBeNull();
});
