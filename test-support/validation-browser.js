import { existsSync } from "node:fs";
import path from "node:path";
import { validationBrowserLaunchOptions } from "../scripts/playwright-validation-options.mjs";

export async function launchTestBrowser(t) {
  const installed = path.resolve(import.meta.dirname, "../data/playwright-browsers");
  if (existsSync(installed)) process.env.PLAYWRIGHT_BROWSERS_PATH ??= installed;
  const { chromium } = await import("playwright");
  const executablePath = process.env.MYDASHBOARD_VALIDATION_BROWSER;
  try {
    return await chromium.launch(validationBrowserLaunchOptions({ headless: true, executablePath }));
  } catch (error) {
    if (executablePath || !error.message.includes("Executable doesn't exist")) throw error;
    t.skip("Install Chromium with npm run setup:validation-browser");
    return null;
  }
}
