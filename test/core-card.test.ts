// The card view (ui/) is not covered by tsc, so this bundles it the way the build does (in memory, nothing written) and
// checks the rules the view must keep: one self-contained file, only everyday tools, and never a confirmation.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const src = readFileSync(path('../ui/card.ts'), 'utf8');
const html = readFileSync(path('../ui/card.html'), 'utf8');

describe('card view', () => {
  it('bundles without errors or warnings into one script', async () => {
    const r = await build({ entryPoints: [path('../ui/card.ts')], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false, platform: 'browser', legalComments: 'none', logLevel: 'silent' });
    expect(r.errors).toEqual([]); expect(r.warnings).toEqual([]);
    expect(r.outputFiles).toHaveLength(1); expect(r.outputFiles[0]!.text.length).toBeGreaterThan(10_000);
  });

  it('is one self-contained page with light and dark palettes', () => {
    expect(html.match(/\/\*__CARD_JS__\*\//g)).toHaveLength(1);
    expect(html).not.toMatch(/<link\b|<script[^>]+src=|@import|url\(\s*['"]?https?:|https?:\/\/(?!www\.w3\.org)/i); // nothing fetched from anywhere
    expect(html).toMatch(/prefers-color-scheme:dark/); expect(html).toMatch(/\[data-theme="dark"\]/); expect(html).toMatch(/\[data-theme="light"\]/);
    expect(html).toMatch(/prefers-reduced-motion/); expect(html).toMatch(/focus-visible/);
  });

  it('only ever calls everyday tools, and never sends a confirmation', () => {
    // every tool the view can call, by name, straight from the source
    const called = new Set([...src.matchAll(/\b(?:act\([^,]+,|call\()\s*'(ha_[a-z_]+)'/g)].map((m) => m[1]));
    expect([...called].sort()).toEqual(['ha_control', 'ha_get_state', 'ha_run', 'ha_todo', 'ha_undo']);
    // confirm / confirm_token / dry_run appear in comments only, never as an argument the view builds
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/ .*$/gm, '$1');
    expect(code).not.toMatch(/confirm_token|confirm\s*:|['"]confirm['"]\s*:/);
    expect(code).toMatch(/card\.kind === 'confirm' \|\| card\.kind === 'error'/); // no controls on confirmation or error cards
    expect(code).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/); // text only: names come from Home Assistant
  });
});
