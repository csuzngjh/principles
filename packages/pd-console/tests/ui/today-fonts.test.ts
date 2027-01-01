import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONSOLE_ROOT = join(__dirname, "..", "..");
const FONTS_DIR = join(CONSOLE_ROOT, "src", "ui", "assets", "fonts");
const CSS_PATH = join(CONSOLE_ROOT, "src", "ui", "pages", "today", "today.css");
const BUILD_UI_PATH = join(CONSOLE_ROOT, "scripts", "build-ui.mjs");

const FONT_FILES = [
  "noto-serif-sc-regular-subset.woff2",
  "noto-serif-sc-medium-subset.woff2",
];

describe("Today self-hosted reading serif", () => {
  it("ships non-empty WOFF2 subsets and the OFL license", () => {
    for (const name of FONT_FILES) {
      const path = join(FONTS_DIR, name);
      expect(existsSync(path), `${name} exists`).toBe(true);
      expect(statSync(path).size, `${name} is a real subset, not a stub`).toBeGreaterThan(10 * 1024);
      const head = readFileSync(path).subarray(0, 4).toString("latin1");
      expect(head, `${name} has the WOFF2 signature`).toBe("wOF2");
    }
    const license = readFileSync(join(FONTS_DIR, "OFL.txt"), "utf8");
    expect(license).toContain("SIL Open Font License");
    expect(license.length).toBeGreaterThan(1000);
  });

  it("copies the fonts explicitly in build-ui.mjs", () => {
    const source = readFileSync(BUILD_UI_PATH, "utf8");
    expect(source).toContain('path.join(assetsDir, "fonts")');
    for (const name of [...FONT_FILES, "OFL.txt"]) {
      expect(source).toContain(name);
    }
  });

  it("references only existing local font files from today.css, with no base64 or external font host", () => {
    const css = readFileSync(CSS_PATH, "utf8");
    const referenced = [...css.matchAll(/url\(['"]?\/assets\/fonts\/([^'")]+)['"]?\)/g)].map((match) => match[1]!);
    expect(referenced.sort()).toEqual([...FONT_FILES].sort());
    for (const file of referenced) {
      expect(existsSync(join(FONTS_DIR, file)), `${file} exists`).toBe(true);
    }
    expect(css).toContain("@font-face");
    expect(css).toMatch(/font-weight:\s*400/);
    expect(css).toMatch(/font-weight:\s*500/);
    expect(css).not.toContain("base64,");
    expect(css).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });
});
