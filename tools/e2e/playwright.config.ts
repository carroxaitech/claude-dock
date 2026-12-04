import { defineConfig, devices } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..", "..");
const ROOT = resolve(SRC, "..");
const BROWSERS = join(ROOT, "tmp", "ms-playwright");
const SHOTS = join(ROOT, "tmp", "e2e", "shots");

mkdirSync(BROWSERS, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS;

export default defineConfig({
  testDir: HERE,
  testMatch: /.*\.e2e\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  globalSetup: join(HERE, "global-setup.ts"),
  reporter: [["list"]],
  use: {
    ...devices["Pixel 7"],
    locale: "zh-CN",
    screenshot: "only-on-failure",
    trace: "off",
    video: "off",
  },
  // 默认仅 Chromium；WebKit 需手动 PLAYWRIGHT_BROWSERS_PATH=... npx playwright install webkit 后设 CD_E2E_WEBKIT=1
  projects: process.env.CD_E2E_WEBKIT === "1"
    ? [
        { name: "chromium", use: { ...devices["Pixel 7"] } },
        { name: "webkit", use: { ...devices["iPhone 13"] } },
      ]
    : [{ name: "chromium", use: { ...devices["Pixel 7"] } }],
});
