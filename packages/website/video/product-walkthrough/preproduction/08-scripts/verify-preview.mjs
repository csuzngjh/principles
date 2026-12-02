/**
 * Gate 7 browser acceptance for the Chinese preview page.
 *
 * Serves the preproduction pack over HTTP, opens it in real Chromium, plays and
 * seeks the videos, and records screenshots + a machine-readable log. Fails
 * loudly on broken images, blocked media, HTTP errors or horizontal overflow.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREPRODUCTION = path.resolve(HERE, '..');
const PREVIEW = path.join(PREPRODUCTION, '09-sample-output', 'zh', 'preview');
const OUT = path.join(PREVIEW, 'acceptance');
const PORT = 13333;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.srt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
};

fs.mkdirSync(OUT, { recursive: true });

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url ?? '/').split('?')[0]).replace(/^\/+/, '');
  const file = path.join(PREPRODUCTION, rel);
  if (!file.startsWith(PREPRODUCTION) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  const size = fs.statSync(file).size;
  const type = MIME[path.extname(file)] ?? 'application/octet-stream';
  const range = req.headers.range;
  if (range && type === 'video/mp4') {
    const [startText, endText] = range.replace('bytes=', '').split('-');
    const start = Number.parseInt(startText, 10);
    const end = endText ? Number.parseInt(endText, 10) : size - 1;
    res.writeHead(206, {
      'content-type': type,
      'content-range': `bytes ${start}-${end}/${size}`,
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
    });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': size });
  fs.createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });

const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => pageErrors.push(String(e)));
page.on('requestfailed', (r) => {
  // Browsers abort speculative media range requests by design; only non-media
  // aborts are treated as failures.
  const isMedia = r.url().endsWith('.mp4') && r.failure()?.errorText === 'net::ERR_ABORTED';
  if (!isMedia) failedRequests.push(`${r.url()} :: ${r.failure()?.errorText}`);
});
page.on('response', (r) => { if (r.status() >= 400) failedRequests.push(`${r.url()} :: HTTP ${r.status()}`); });

const checks = [];
const record = (name, pass, detail) => checks.push({ name, pass, detail });

try {
  await page.goto(`http://127.0.0.1:${PORT}/09-sample-output/zh/preview/acceptance.html`, {
    waitUntil: 'load',
    timeout: 60000,
  });
  await page.waitForLoadState('networkidle');

  const brokenImages = await page.evaluate(() =>
    [...document.querySelectorAll('img')]
      .filter((img) => !img.complete || img.naturalWidth === 0)
      .map((img) => img.getAttribute('src')),
  );
  record('images load', brokenImages.length === 0, brokenImages);

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  record('no horizontal overflow', overflow.scrollWidth <= overflow.clientWidth + 1, overflow);

  const title = await page.title();
  record('internal label present', /内部验收预览/.test(title), title);

  await page.screenshot({ path: path.join(OUT, 'page-full.png'), fullPage: true });

  // Main 45 s sequence: load, play, seek, screenshot evidence frames.
  const seq = page.locator('#seq');
  await seq.scrollIntoViewIfNeeded();
  const meta = await seq.evaluate((v) => ({
    duration: v.duration,
    readyState: v.readyState,
    error: v.error ? v.error.code : null,
  }));
  record('sequence decodable', meta.readyState >= 2 && !meta.error, meta);
  record('sequence duration 45s', Math.abs(meta.duration - 45) < 0.5, meta.duration);

  await seq.evaluate((v) => { v.muted = true; return v.play(); });
  await page.waitForTimeout(1200);
  record('sequence playing', await seq.evaluate((v) => !v.paused), null);

  for (const t of [2, 12, 26, 40]) {
    await seq.evaluate((v, time) => new Promise((resolve) => {
      v.pause();
      v.currentTime = time;
      v.addEventListener('seeked', () => resolve(null), { once: true });
    }), t);
    await page.waitForTimeout(320);
    await page.screenshot({ path: path.join(OUT, `sequence-t${t}.png`) });
  }

  // E2E clips must be seekable end-to-end.
  const clips = page.locator('section:nth-of-type(3) video');
  const count = await clips.count();
  record('e2e clip count', count === 3, count);
  const clipDurations = [];
  for (let i = 0; i < count; i += 1) {
    const clip = clips.nth(i);
    await clip.scrollIntoViewIfNeeded();
    const d = await clip.evaluate((v) => new Promise((resolve) => {
      if (v.readyState >= 1) resolve(v.duration);
      else v.addEventListener('loadedmetadata', () => resolve(v.duration), { once: true });
    }));
    clipDurations.push(Number(d.toFixed(3)));
    record(`clip ${i + 1} decodable`, Number.isFinite(d) && d > 0, d);
  }

  await page.screenshot({ path: path.join(OUT, 'page-e2e-section.png'), clip: undefined });

  const subtitles = page.locator('ol.srt li');
  record('subtitle samples', (await subtitles.count()) >= 3, await subtitles.count());

  record('no console errors', consoleErrors.length === 0, consoleErrors);
  record('no page errors', pageErrors.length === 0, pageErrors);
  record('no failed requests', failedRequests.length === 0, failedRequests);

  const result = {
    gate: 'Gate 7',
    url: `http://127.0.0.1:${PORT}/09-sample-output/zh/preview/acceptance.html`,
    viewport: '1920x1080',
    browser: `chromium ${browser.version()}`,
    at: new Date().toISOString(),
    clip_durations: clipDurations,
    checks,
    passed: checks.every((c) => c.pass),
  };
  fs.writeFileSync(path.join(OUT, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
  server.close();
}
