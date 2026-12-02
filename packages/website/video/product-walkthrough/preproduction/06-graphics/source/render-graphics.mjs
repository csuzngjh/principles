#!/usr/bin/env node
/**
 * Render every graphics source (HTML or SVG) to a 1920x1080 PNG.
 *
 * A tiny static server is used instead of file:// so local @font-face files
 * load exactly as they would on the site. Playwright is a repository dev
 * dependency; no new package is added.
 *
 * Usage:
 *   node render-graphics.mjs [--only chapter] [--html-only|--svg-only]
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREPRODUCTION = path.resolve(HERE, '..', '..');
// `--zh` switches to the Chinese-only delivery set; the bilingual set stays the
// default so existing commands keep their behaviour.
const zhMode = process.argv.slice(2).includes('--zh');
const GRAPHICS = zhMode ? path.join(PREPRODUCTION, '06-graphics', 'zh') : path.join(PREPRODUCTION, '06-graphics');
const HTML_DIR = path.join(GRAPHICS, 'html');
const SVG_DIR = path.join(GRAPHICS, 'svg');
const OUT_DIR = path.join(GRAPHICS, 'rendered');
const REPORT = path.join(GRAPHICS, 'rendered', 'render-report.json');
const GRAPHICS_REL = path.relative(PREPRODUCTION, GRAPHICS).replaceAll('\\', '/');

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const htmlOnly = args.includes('--html-only');
const svgOnly = args.includes('--svg-only');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  const filePath = path.join(PREPRODUCTION, path.normalize(urlPath).replace(/^([/\\])+/, ''));
  if (!filePath.startsWith(PREPRODUCTION)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream' });
    res.end(data);
  });
});

const port = await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

fs.mkdirSync(OUT_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on('console', (message) => {
  if (message.type() === 'error') console.warn(`[page] ${message.text()}`);
});

const jobs = [];
if (!svgOnly) {
  for (const file of fs.readdirSync(HTML_DIR).filter((name) => name.endsWith('.html')).sort()) {
    jobs.push({ kind: 'html', name: file, url: `http://127.0.0.1:${port}/${GRAPHICS_REL}/html/${file}` });
  }
}
if (!htmlOnly) {
  for (const file of fs.readdirSync(SVG_DIR).filter((name) => name.endsWith('.svg')).sort()) {
    jobs.push({ kind: 'svg', name: file, url: `http://127.0.0.1:${port}/${GRAPHICS_REL}/svg/${file}` });
  }
}

// Brand lockups live with the brand assets, not with the video graphics, but
// they still need a deterministic raster preview.
const BRAND_DIR = path.join(PREPRODUCTION, '01-brand', 'logo');
for (const file of ['logo-lockup-dark.svg', 'logo-lockup-light.svg']) {
  const full = path.join(BRAND_DIR, file);
  if (!fs.existsSync(full)) continue;
  jobs.push({
    kind: 'svg',
    name: file,
    url: `http://127.0.0.1:${port}/01-brand/logo/${file}`,
    targetDir: path.join(BRAND_DIR, 'rendered'),
    width: 1600,
    height: 400,
  });
}

const rendered = [];
const htmlBases = new Set(
  fs.existsSync(HTML_DIR)
    ? fs.readdirSync(HTML_DIR).filter((name) => name.endsWith('.html')).map((name) => name.replace(/\.html$/i, ''))
    : [],
);
for (const job of jobs) {
  if (only && !job.name.includes(only)) continue;
  const base = job.name.replace(/\.(html|svg)$/i, '');
  // HTML is the canonical render for paired sources; SVG renders are parity
  // checks in rendered/svg-verify. Architecture SVGs have no HTML twin and
  // therefore render as canonical assets.
  const targetDir = job.targetDir ?? (job.kind === 'svg' && htmlBases.has(base)
    ? path.join(OUT_DIR, 'svg-verify')
    : OUT_DIR);
  fs.mkdirSync(targetDir, { recursive: true });
  const outName = `${base}.png`;
  const outPath = path.join(targetDir, outName);
  await page.setViewportSize({ width: job.width ?? 1920, height: job.height ?? 1080 });
  await page.goto(job.url, { waitUntil: 'load', timeout: 30000 });
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
  });
  await page.waitForTimeout(150);
  await page.screenshot({ path: outPath, type: 'png' });
  const buffer = fs.readFileSync(outPath);
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  rendered.push({
    source_kind: job.kind,
    source: path.relative(PREPRODUCTION, path.join(job.kind === 'html' ? HTML_DIR : SVG_DIR, job.name)).replaceAll('\\', '/'),
    rendered: path.relative(PREPRODUCTION, outPath).replaceAll('\\', '/'),
    width: job.width ?? 1920,
    height: job.height ?? 1080,
    sha256: hash,
    bytes: buffer.length,
  });
  console.log(`rendered ${job.name} -> ${path.relative(OUT_DIR, outPath)}`);
}

await context.close();
await browser.close();
server.close();

const previousReport = fs.existsSync(REPORT) ? JSON.parse(fs.readFileSync(REPORT, 'utf8')) : { assets: [] };
const previous = Array.isArray(previousReport) ? previousReport : (previousReport.assets ?? []);
const merged = new Map(previous.map((entry) => [entry.rendered, entry]));
for (const entry of rendered) merged.set(entry.rendered, entry);
fs.writeFileSync(REPORT, JSON.stringify({
  generated_at: new Date().toISOString(),
  viewport: '1920x1080',
  renderer: 'playwright chromium',
  assets: [...merged.values()].sort((a, b) => a.rendered.localeCompare(b.rendered)),
}, null, 2));

console.log(`\n${rendered.length} PNG rendered. Report: ${REPORT}`);
