import { defineConfig } from "playwright/test";

export default defineConfig({
  testDir: "./test",
  testMatch: "ui.spec.js",
  workers: 2,
  timeout: 30_000,
  use: {
    viewport: { width: 1280, height: 800 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
