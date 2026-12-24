import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('lean TV client keeps the Tizen 5.5 package bounds and one network origin', () => {
  const config = read('tv/samsung/config.xml');
  const html = read('tv/samsung/index.html');
  assert.match(config, /required_version="5\.5"/);
  assert.match(config, /<content src="index\.html"\/>/);
  assert.match(config, /privilege\/internet/);
  assert.match(config, /privilege\/application\.info/);
  assert.match(config, /privilege\/application\.launch/);
  assert.match(config, /<access origin="https:\/\/locadora-api\.willstartpage\.workers\.dev" subdomains="false"\/>/);
  assert.doesNotMatch(config, /locadora-data|origin="\*"/);
  // Only the bundled app script is loaded: no shared web globals or 3D engine.
  assert.match(html, /<script src="\.\/app\.js"><\/script>/);
  assert.doesNotMatch(html, /app-core\.js|i18n\.js|genre-themes\.js|immersive|vhs-3d/);
  assert.match(html, /Falha ao abrir a loja/);
});

test('lean TV client is a 5 × 2 poster shelf with no 3D tape inspection', () => {
  const app = read('tv/samsung/src/app.mjs');
  const css = read('tv/samsung/tv.css');
  const build = read('scripts/build-tv.mjs');
  const manifest = JSON.parse(read('package.json'));
  assert.match(css, /grid-template-columns:\s*repeat\(5,\s*259px\)/);
  assert.match(css, /grid-auto-rows:\s*431px/);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.doesNotMatch(css, /:focus-visible|\binset\s*:|aspect-ratio|clamp\(|min\(/);
  assert.match(app, /const PAGE_SIZE = 10;/);
  assert.match(app, /stremio:\/\/\/detail\/movie\/\$\{imdbId\}\/\$\{imdbId\}/);
  assert.match(app, /stremio:\/\/\/detail\/series\/\$\{imdbId\}/);
  assert.match(app, /runtime\.openProvider\(\{ providerId: 'stremio', stremioUri: uri \}\)/);
  assert.doesNotMatch(app, /immersive-shelf|vhs-3d|createVhsViewer|three|guestRental|pairing|tv-account/);
  assert.doesNotMatch(build, /three-tv|three\.module/);
  assert.match(build, /target:\s*\['chrome69'\]/);
  assert.match(build, /3 \* 1024 \* 1024/);
  assert.equal(manifest.scripts['build:tv'], 'node scripts/build-tv.mjs');
  assert.equal(manifest.devDependencies['three-tv'], undefined);
  // The rebuilt client has no 3D engine, no local audio and no public web bundle.
  assert.equal(existsSync(new URL('../public/core.js', import.meta.url)), false);
});
