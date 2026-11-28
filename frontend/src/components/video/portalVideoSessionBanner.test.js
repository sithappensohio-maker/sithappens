/* The client's next video session at the TOP of their Home page.
 *
 * Owner's test, 2026-11-28: after booking, the only place the portal showed
 * the session was a card at the bottom of a long Home page, with the Join
 * button greyed out. Mounted, same harness as bookingPayNow.test.js.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import PortalVideoSessionBanner, { nextVideoSession } from "./PortalVideoSessionBanner";

global.IS_REACT_ACT_ENVIRONMENT = true;

const LINK = "https://meet.example.com/room";
const s = (id, state, extra = {}) => ({
  id, state, dog_name: "Biscuit", date_label: "Mon, May 5, 2031", time: "14:30", can_join: false, join_url: "", ...extra,
});

let root, host;
const q = (testid) => host.querySelector(`[data-testid="${testid}"]`);

async function show(sessions, onDetails = () => {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<PortalVideoSessionBanner sessions={sessions} onDetails={onDetails} />); });
}
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("with no live session there is no banner", async () => {
  await show([]);
  expect(q("portal-video-banner")).toBeNull();
  expect(nextVideoSession(undefined)).toBeNull();
  expect(nextVideoSession([s("x", "done"), s("y", "cancelled")])).toBeNull();
});

test("a confirmed session says when it is and opens the call", async () => {
  await show([s("a", "confirmed", { join_url: LINK })]);
  expect(q("portal-video-banner").textContent).toMatch(/Your video session/);
  expect(q("portal-video-banner-when").textContent).toBe("Mon, May 5, 2031 at 2:30 PM");
  expect(q("portal-video-banner-note").textContent).toMatch(/With Biscuit, from home\. Tap Join at your session time/);
  const join = q("portal-video-banner-join");
  expect(join.tagName).toBe("A");
  expect(join.getAttribute("href")).toBe(LINK);
  expect(join.getAttribute("target")).toBe("_blank");
  expect(q("portal-video-banner-details").textContent).toBe("Details");
});

test("when it is time, it says so", async () => {
  await show([s("a", "confirmed", { join_url: LINK, can_join: true })]);
  expect(q("portal-video-banner").textContent).toMatch(/Your video session is starting/);
});

test("with no call link saved it promises one instead of showing a dead button", async () => {
  await show([s("a", "confirmed")]);
  expect(q("portal-video-banner-join")).toBeNull();
  expect(q("portal-video-banner-note").textContent).toMatch(/We'll send you the call link/);
});

test("one that needs the client to act comes first, and its button says what to do", async () => {
  const sessions = [s("ok", "confirmed", { join_url: LINK }), s("owes", "awaiting_payment"), s("missed", "needs_new_time")];
  expect(nextVideoSession(sessions).id).toBe("missed");
  expect(nextVideoSession(sessions.slice(0, 2)).id).toBe("owes");
  expect(nextVideoSession(sessions.slice(0, 1)).id).toBe("ok");

  const onDetails = jest.fn();
  await show(sessions, onDetails);
  expect(q("portal-video-banner-when").textContent).toBe("We missed you on Mon, May 5, 2031 at 2:30 PM");
  expect(q("portal-video-banner-note").textContent).toMatch(/there's no charge/);
  expect(q("portal-video-banner-join")).toBeNull();          // nothing to join until a new time is picked
  expect(q("portal-video-banner-details").textContent).toBe("Pick a new time");
  await act(async () => { q("portal-video-banner-details").click(); });
  expect(onDetails).toHaveBeenCalledTimes(1);
});

test("a session still to pay for says it is not confirmed yet", async () => {
  await show([s("owes", "awaiting_payment")]);
  expect(q("portal-video-banner").textContent).toMatch(/not confirmed yet/);
  expect(q("portal-video-banner-details").textContent).toBe("Finish booking");
  expect(q("portal-video-banner-join")).toBeNull();
});
