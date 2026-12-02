#!/usr/bin/env node
/**
 * One-off maintenance: inject the root scene rule (#root) into every
 * composition's inline <style>. The HyperFrames compiler rewrites #root inside
 * a composition template but not inside a linked stylesheet, and lint forbids
 * styling the root through a class.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..');
const DIR = path.join(PROJECT, 'compositions');
const ROOT_RULE = `    #root {
      position: absolute;
      inset: 0;
      overflow: hidden;
      background: #0b0f1a;
      font-family: "PD Sans", sans-serif;
      color: #fafaf7;
    }
`;

for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.html'))) {
  const full = path.join(DIR, file);
  let html = fs.readFileSync(full, 'utf8');
  if (html.includes('#root {')) {
    console.log(`skip (already has #root): ${file}`);
    continue;
  }
  html = html.replace(/(<style>\r?\n)/, `$1${ROOT_RULE}`);
  fs.writeFileSync(full, html, 'utf8');
  console.log(`injected: ${file}`);
}
