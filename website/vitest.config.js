import { defineConfig } from "vitest/config";

// Unit tests only; the browser checks in e2e/ run with `npm run test:e2e`.
export default defineConfig({ test: { include: ["tests/**/*.test.js"] } });
