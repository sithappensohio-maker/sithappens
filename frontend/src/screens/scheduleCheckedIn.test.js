/**
 * Checked-in dogs look different from dogs still expected (owner request
 * 2026-12-04). The server colors a here-now booking yellow with dark text and
 * flags it `checked_in`; the calendar adds a ✓, a family card shows as here
 * when any of its dogs is, and the phone dot gets a yellow ring (a solid
 * yellow dot is a bill). Mounted, with FullCalendar replaced by a stub.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";

let mockCal = {};
jest.mock("@fullcalendar/react", () => {
  const React = require("react");
  return { __esModule: true, default: React.forwardRef((props, _ref) => { mockCal = props; return null; }) };
});
jest.mock("@fullcalendar/daygrid", () => ({}));
jest.mock("@fullcalendar/list", () => ({}));
jest.mock("@fullcalendar/interaction", () => ({}));
jest.mock("../lib/api", () => ({ api: { get: jest.fn(), put: jest.fn(), post: jest.fn() }, formatErr: () => "" }));
jest.mock("../lib/useLiveRefresh", () => ({ useLiveRefresh: () => {} }));
jest.mock("../components/PageHero", () => () => null);
jest.mock("../components/BookingDetailModal", () => () => null);
jest.mock("../components/AdminBookingModal", () => () => null);

const { api } = require("../lib/api");
const Schedule = require("./Schedule").default;
global.IS_REACT_ACT_ENVIRONMENT = true;

const HERE = { backgroundColor: "#facc15", borderColor: "#facc15", textColor: "#111827" };
const GREEN = { backgroundColor: "#8cc63f", borderColor: "#8cc63f" };
const day = { start: "2026-12-04", end: "2026-12-05" };
const EVENTS = [
  { id: "tj", title: "TJ (daycare)", ...day, ...HERE, extendedProps: { service_type: "daycare", dog_name: "TJ", checked_in: true } },
  { id: "bo", title: "Bo (daycare)", ...day, ...GREEN, extendedProps: { service_type: "daycare", dog_name: "Bo", checked_in: false } },
  { id: "creed", title: "Creed (daycare)", ...day, ...GREEN, extendedProps: { service_type: "daycare", dog_name: "Creed", group_id: "g", checked_in: false } },
  { id: "zoey", title: "Zoey (daycare)", ...day, ...HERE, extendedProps: { service_type: "daycare", dog_name: "Zoey", group_id: "g", checked_in: true } },
];

let container; let root;
beforeEach(() => {
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  api.get.mockReset();
  api.get.mockImplementation((url) => Promise.resolve({ data: url === "/events" ? EVENTS : [] }));
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const flush = () => act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
const ev = (id) => mockCal.events.find((e) => e.id === id);

const renderCard = (e) => {
  const host = document.createElement("div");
  const r = createRoot(host);
  act(() => r.render(mockCal.eventContent({ event: e, timeText: "", view: { type: "dayGridMonth" } })));
  const html = host.innerHTML; act(() => r.unmount()); return html;
};

test("a checked-in dog's card is yellow with a ✓; a dog still expected keeps its service color", async () => {
  act(() => root.render(<Schedule />)); await flush();
  expect(ev("tj")).toMatchObject(HERE);
  expect(ev("bo")).toMatchObject(GREEN);
  expect(renderCard(ev("tj"))).toContain('data-testid="schedule-event-here-tj"');
  expect(renderCard(ev("bo"))).not.toContain("schedule-event-here");
});

test("a family card shows as here when any of its dogs is checked in", async () => {
  act(() => root.render(<Schedule />)); await flush();
  const fam = ev("creed");                          // the merged card takes the first dog's id
  expect(fam.title).toBe("Creed + Zoey (daycare)");
  expect(fam).toMatchObject(HERE);
  expect(fam.extendedProps.checked_in).toBe(true);
});

test("on a phone, a checked-in dot keeps its service color with a yellow ring", async () => {
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  act(() => root.render(<Schedule />)); await flush();
  const here = mockCal.eventContent({ event: ev("tj") }).html;
  const expected = mockCal.eventContent({ event: ev("bo") }).html;
  expect(here).toContain("background:#8cc63f;box-shadow:0 0 0 2px #facc15");
  expect(expected).not.toContain("box-shadow");
});
