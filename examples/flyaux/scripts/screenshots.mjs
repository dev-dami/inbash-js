// Full-page screenshots of the search page after results render.
//   node scripts/screenshots.mjs [baseUrl]    (default http://localhost:3000)
// Playwright is not a dependency of this example: set PLAYWRIGHT to its module
// path (for example the one `npx --no-install playwright` uses) if `playwright`
// does not resolve. Writes screenshots/<width>-<theme>.png (gitignored).
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright");
const base = process.argv[2] ?? "http://localhost:3000";
const out = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(out, { recursive: true });

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
for (const [w, h] of [[1440, 900], [390, 844]]) {
  for (const theme of ["light", "dark"]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, deviceScaleFactor: w < 500 ? 2 : 1 });
    const page = await ctx.newPage();
    await page.goto(`${base}/?from=LHR&to=JFK&date=2026-12-20&cur=GBP`, { waitUntil: "networkidle" });
    await page.locator(".fare").first().waitFor();
    await page.waitForTimeout(700); // flap flip settles
    const file = `${out}${w}-${theme}.png`;
    await page.screenshot({ path: file, fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    console.log(file, overflow > 0 ? `horizontal overflow ${overflow}px` : "no overflow");
    await ctx.close();
  }
}
await browser.close();
