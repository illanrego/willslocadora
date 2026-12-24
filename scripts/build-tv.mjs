import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(root, 'tv/samsung');
const output = resolve(root, 'dist-tv');

rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });

for (const file of ['config.xml', 'index.html', 'tv.css']) cpSync(resolve(source, file), resolve(output, file));
cpSync(resolve(root, 'public/favicon.png'), resolve(output, 'icon.png'));

await build({
  entryPoints: [resolve(source, 'src/app.mjs')],
  outfile: resolve(output, 'app.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome69'],
  minify: true,
  legalComments: 'none',
  sourcemap: false,
});

function directorySize(path) {
  const entry = statSync(path);
  if (entry.isFile()) return entry.size;
  return readdirSync(path, { withFileTypes: true }).reduce((total, child) => total + directorySize(resolve(path, child.name)), 0);
}

const bytes = directorySize(output);
const maximum = 3 * 1024 * 1024;
if (bytes > maximum) throw new Error(`TV build is ${(bytes / 1024).toFixed(0)} KiB; expected at most 3 MiB`);
console.log(`Built lean Samsung TV app in dist-tv (${(bytes / 1024).toFixed(0)} KiB)`);
