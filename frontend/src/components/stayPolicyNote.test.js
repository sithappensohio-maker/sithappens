/* The boarding booking form warns about a late pickup BEFORE the client
 * confirms. Three tiers, the same ones checkout bills: free until the free
 * pickup time (+ grace), a late-pickup charge up to the extra-night time, and
 * one more night of boarding after that. Mounted, not source-pinned.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import StayPolicyNote from "./StayPolicyNote";

jest.mock("../lib/api", () => ({ api: { get: jest.fn() } }));
const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BOARDING = {
  free_pickup_time: "12:00", checkout_time: "19:00", grace_minutes: 15,
  late_pickup_mode: "full_daycare_day", late_pickup_flat_fee: 0, daycare_day_price: 35, nightly_price: 55,
  lines: ["Boarding is billed per night ($55.00/night)."],
};

let container; let root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

let mounts = 0;
const warningAt = async (pickupTime, boarding = BOARDING) => {
  api.get.mockResolvedValue({ data: { boarding, daycare: { lines: [] } } });
  mounts += 1;   // a fresh mount each time: the note reads the policy once, when it mounts
  await act(async () => { root.render(<StayPolicyNote key={mounts} serviceType="boarding" pickupTime={pickupTime} testid="note" />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container.querySelector('[data-testid="note-late-warning"]')?.textContent || null;
};

test("a pickup by the free pickup time, or inside the grace minutes, shows no warning", async () => {
  expect(await warningAt("11:30")).toBeNull();
  expect(await warningAt("12:15")).toBeNull();
});

test("a pickup between the two times warns of the late-pickup charge", async () => {
  const text = await warningAt("15:00");
  expect(text).toContain("3:00 PM");
  expect(text).toContain("12:00 PM");
  expect(text).toContain("$35.00 per dog");
  expect(text).not.toContain("night");
  expect(await warningAt("19:00")).toContain("$35.00 per dog");   // exactly the later time is still the fee, not a night
});

test("a pickup after the later time warns of one more night, not a daycare fee", async () => {
  const text = await warningAt("20:00");
  expect(text).toContain("8:00 PM");
  expect(text).toContain("7:00 PM");
  expect(text).toContain("one more night");
  expect(text).toContain("$55.00 per dog");
  expect(text).not.toContain("$35.00");
});

test("half-day and flat-fee modes show their own amount, and no charge shows no warning", async () => {
  expect(await warningAt("15:00", { ...BOARDING, late_pickup_mode: "half_daycare_day" })).toContain("$17.50 per dog");
  expect(await warningAt("15:00", { ...BOARDING, late_pickup_mode: "flat_fee", late_pickup_flat_fee: 20 })).toContain("$20.00 per dog");
  expect(await warningAt("15:00", { ...BOARDING, late_pickup_mode: "none" })).toBeNull();
  // "No charge" between the times still bills a night after the later one.
  expect(await warningAt("20:00", { ...BOARDING, late_pickup_mode: "none" })).toContain("one more night");
});
