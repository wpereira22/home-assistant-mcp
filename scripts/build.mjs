#!/usr/bin/env node
// Build: type-check + emit src/ with tsc, then bundle the MCP Apps card into one self-contained dist/card.html.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(join(root, 'node_modules/.bin/tsc'), ['-p', root], { stdio: 'inherit', cwd: root });
const r = await build({ entryPoints: [join(root, 'ui/card.ts')], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false, platform: 'browser', legalComments: 'none' });
const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = readFileSync(join(root, 'ui/card.html'), 'utf8').replace('/*__CARD_JS__*/', () => js);
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/card.html'), html);
console.log(`built dist/ and dist/card.html (${Math.round(html.length / 1024)} KB)`);
