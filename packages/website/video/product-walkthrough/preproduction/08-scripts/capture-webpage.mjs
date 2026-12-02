#!/usr/bin/env node
/**
 * Capture a public web page (for example the official install page) as
 * segmented 1920x1080 screenshots plus one full-page screenshot.
 *
 * Read-only. No clicks that mutate anything; scrolling only.
 *
 * Usage:
 *   node capture-webpage.mjs --url https://example.com/install --out <dir> --prefix install-page --segments 3
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREPRODUCTION = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const valueOf = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const url = valueOf('--url', null);
const outDir = valueOf('--out', path.join(PREPRODUCTION, '05-installation', 'screenshots'));
const prefix = valueOf('--prefix', 'webpage');
const segments = Number.parseInt(valueOf('--segments', '3'), 10);

if (!url) {
  console.error('Missing --url');
  process.exit(2);
}

fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});

const response = await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
await page.evaluate(async () => {
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
});
await page.waitForTimeout(1200);

const results = [];
const shots = Math.max(1, segments);
for (let index = 0; index < shots; index += 1) {
  if (index > 0) {
    await page.evaluate((step) => window.scrollTo({ top: window.innerHeight * step, behavior: 'instant' }), index);
    await page.waitForTimeout(700);
  }
  const file = path.join(outDir, `${prefix}-${String(index + 1).padStart(2, '0')}.png`);
  await page.screenshot({ path: file, type: 'png' });
  results.push({
    file: path.relative(PREPRODUCTION, file).replaceAll('\\', '/'),
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    scroll_index: index,
  });
}

const fullFile = path.join(outDir, `${prefix}-full.png`);
await page.evaluate(() => window.scrollTo(0, 0));
await page.waitForTimeout(400);
await page.screenshot({ path: fullFile, type: 'png', fullPage: true });

const metadata = {
  url,
  captured_at: new Date().toISOString(),
  http_status: response ? response.status() : null,
  title: await page.title(),
  viewport: '1920x1080',
  segments: results,
  full_page: {
    file: path.relative(PREPRODUCTION, fullFile).replaceAll('\\', '/'),
    sha256: crypto.createHash('sha256').update(fs.readFileSync(fullFile)).digest('hex'),
  },
  console_errors: errors.slice(0, 10),
};
fs.writeFileSync(path.join(outDir, `${prefix}.json`), JSON.stringify(metadata, null, 2));

await context.close();
await browser.close();

console.log(`${prefix}: HTTP ${metadata.http_status}, ${results.length} segment(s), "${metadata.title}"`);
if (!response || response.status() >= 400) process.exit(1);
