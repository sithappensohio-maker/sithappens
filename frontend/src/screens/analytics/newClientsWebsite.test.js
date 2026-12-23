/* Analytics → New Clients: the "Through the website" card (backend
 * domains/growth/report.py → `website`). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import NewClientsTab from "./NewClientsTab";

jest.mock("../../lib/api", () => ({ api: { get: jest.fn() } }));
const { api } = require("../../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const REPORT = {
  days: 90, totals: { new: 3, booked: 2, visited: 1 }, channels: [], partners: [],
  inquiries: { total: 1, booked: 0, by_channel: [] }, events: { guests: 0, by_heard_from: [] },
  website: { new: 2, booked: 1, visited: 0, inquiries: 1,
    pages: [{ key: "/dog-daycare", label: "/dog-daycare", new: 2, booked: 1, visited: 0 }] },
};

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<NewClientsTab />); });
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
  return { host, close: () => { act(() => root.unmount()); host.remove(); } };
}

test("the report shows new clients from the website, by the page they started on", async () => {
  api.get.mockResolvedValue({ data: REPORT });
  const { host, close } = await mount();
  const card = host.querySelector('[data-testid="new-clients-website"]');
  expect(card.textContent).toContain("Through the website (2 new · 1 booked · 1 inquiries)");
  expect(host.querySelector('[data-testid="new-clients-website-page-/dog-daycare"]').textContent).toContain("50%");
  close();
});

test("an older server without the section still renders the report", async () => {
  const { website, ...older } = REPORT;
  api.get.mockResolvedValue({ data: older });
  const { host, close } = await mount();
  expect(host.querySelector('[data-testid="new-clients-website"]')).toBeNull();
  expect(host.querySelector('[data-testid="new-clients-channels"]')).not.toBeNull();
  close();
});
