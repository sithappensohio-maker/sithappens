// Seed a disposable test database and start the app's backend for the
// website's browser checks (Playwright's webServer runs this).
//
// Database: sit_happens_test_e2e_website (the seed refuses any name without
// "test" and drops it clean first). Email sending is switched off.
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "..", "..", "backend");
const port = process.env.E2E_BACKEND_PORT || "8031";
const dbName = process.env.E2E_WEBSITE_DB || "sit_happens_test_e2e_website";
const python = process.env.E2E_PYTHON || (process.platform === "win32" ? "python" : "python3");
const env = {
  ...process.env,
  SIT_HAPPENS_TEST_DB_NAME: dbName, DB_NAME: dbName, SCHEDULER_ENABLED: "0", PYTHONUTF8: "1", PYTHONUNBUFFERED: "1",
  RESEND_API_KEY: "", ADMIN_NOTIFICATION_EMAIL: "", SENDER_EMAIL: "",
  WEBSITE_INTERNAL_TOKEN: process.env.WEBSITE_INTERNAL_TOKEN || "e2e-website-token-not-secret",
};

const seed = spawnSync(python, ["e2e_website_seed.py"], { cwd: backendDir, env, encoding: "utf8" });
if (!/E2E_WEBSITE_SEED_OK/.test(seed.stdout || "")) {
  process.stderr.write(seed.stdout || "");
  process.stderr.write(seed.stderr || "");
  console.error("[website-e2e] seed failed");
  process.exit(1);
}
console.log(`[website-e2e] seeded ${dbName}; backend on :${port}`);

const server = spawn(python, ["-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", port],
  { cwd: backendDir, env, stdio: ["ignore", "inherit", "inherit"] });
const stop = () => { try { server.kill(); } catch { /* ignore */ } };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", stop);
server.on("exit", (code) => process.exit(code ?? 0));
