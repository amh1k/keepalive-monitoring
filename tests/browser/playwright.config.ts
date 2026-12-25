import { defineConfig, devices } from "@playwright/test";
import { BASE_URL, LOCAL } from "./env.ts";

export default defineConfig({
  testDir: ".",
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "../../playwright-report" }]] : "list",
  outputDir: "../../test-results",
  globalSetup: "./global-setup.ts",
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  // Locally the built web app is served by vite preview; against production nothing is started.
  webServer: LOCAL
    ? {
        command: "npm run preview -w @keepalive/web",
        url: BASE_URL,
        cwd: "../..",
        reuseExistingServer: !process.env.CI,
      }
    : undefined,
});
