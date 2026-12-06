/* A confirmation asked from inside a window has to be seen.
 *
 * The confirm and prompt dialogs (lib/useConfirm) used to sit at z-[80], while
 * many windows sit higher (Photo Specials' at z-[120]). A question asked from
 * one of those opened BEHIND it: "Mark no-show?" and "Email the gallery?"
 * looked like buttons that did nothing. This pins the dialogs above every
 * window in the app, including any window added later.
 */
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..");
const Z = /z-\[(\d+)\]/g;

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : files(full);
    return /\.jsx?$/.test(e.name) && !/\.test\.js$/.test(e.name) ? [full] : [];
  });
}

test("the confirm and prompt dialogs sit above every window in the app", () => {
  const own = path.join(__dirname, "useConfirm.jsx");
  const dialogs = [...fs.readFileSync(own, "utf8").matchAll(Z)].map((m) => Number(m[1]));
  expect(dialogs).toHaveLength(2);                       // the confirm dialog and the prompt dialog

  // Every layer any other screen uses. 9999 is the few full-screen takeovers
  // (the install guide, the tutorial overlay), which never ask a question from underneath.
  const windows = files(SRC).filter((f) => f !== own)
    .flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(Z)].map((m) => Number(m[1])))
    .filter((z) => z < 9999);
  const tallest = Math.max(...windows);
  expect(tallest).toBeGreaterThanOrEqual(120);           // the scan really found the app's windows
  for (const z of dialogs) expect(z).toBeGreaterThan(tallest);
});
