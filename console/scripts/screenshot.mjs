// Starts the server with MOCK=1 and screenshots the dashboard (desktop + mobile, dark + light,
// plus the alert scenarios) into screenshots/. Needs `playwright` or `playwright-core` resolvable
// (NODE_PATH works) and a Chromium build (the Playwright image has them in /ms-playwright).
//   node scripts/screenshot.mjs [outDir]

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(root, process.argv[2] ?? 'screenshots');
const port = Number(process.env.SHOT_PORT ?? 8099);
const require = createRequire(import.meta.url);

function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return require(name);
    } catch {
      /* try next */
    }
  }
  throw new Error('playwright not found: npm i playwright-core@1.49.0 and set NODE_PATH');
}

async function waitFor(url, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start: ${url}`);
}

const SHOTS = [
  { name: 'desktop-dark', w: 1440, h: 900, theme: 'dark' },
  { name: 'desktop-light', w: 1440, h: 900, theme: 'light' },
  { name: 'mobile-dark', w: 390, h: 844, theme: 'dark', mobile: true },
  { name: 'mobile-light', w: 390, h: 844, theme: 'light', mobile: true },
  { name: 'desktop-dark-vpn-down', w: 1440, h: 900, theme: 'dark', scenario: 'vpn-down' },
  { name: 'desktop-light-degraded', w: 1440, h: 900, theme: 'light', scenario: 'degraded' },
  { name: 'tablet-dark-empty', w: 900, h: 1100, theme: 'dark', scenario: 'empty' },
];

const server = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: { ...process.env, MOCK: '1', PORT: String(port), HOST: '127.0.0.1', PUBLIC_HOST: 'helios.lan', PUBLIC_PORTS: 'jellyfin=8096,seerr=5055,radarr=7878,sonarr=8989,prowlarr=9696,deluge=8112' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

let browser;
try {
  await waitFor(`http://127.0.0.1:${port}/healthz`);
  mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const shot of SHOTS) {
    const ctx = await browser.newContext({
      viewport: { width: shot.w, height: shot.h },
      deviceScaleFactor: shot.mobile ? 2 : 1,
      isMobile: !!shot.mobile,
      hasTouch: !!shot.mobile,
      colorScheme: shot.theme,
      reducedMotion: 'reduce',
    });
    await ctx.addInitScript((t) => localStorage.setItem('helios-theme', t), shot.theme);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    const qs = shot.scenario ? `?scenario=${shot.scenario}` : '';
    await page.goto(`http://127.0.0.1:${port}/${qs}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.stage-nodes .node:not(.node-skeleton)', { timeout: 10000 });
    const file = path.join(outDir, `${shot.name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    // Above-the-fold view too, for the desktop default.
    if (!shot.scenario && !shot.mobile) await page.screenshot({ path: path.join(outDir, `${shot.name}-fold.png`) });
    const overflow = await page.evaluate(() => {
      // Page overflow, or any element sticking out of its card.
      let worst = document.documentElement.scrollWidth - window.innerWidth;
      for (const card of document.querySelectorAll('.card')) {
        const r = card.getBoundingClientRect();
        for (const el of card.querySelectorAll('*')) worst = Math.max(worst, Math.round(el.getBoundingClientRect().right - r.right));
      }
      return worst;
    });
    console.log(`shot ${shot.name}: ${file}${overflow > 0 ? ` HORIZONTAL OVERFLOW ${overflow}px` : ''}${errors.length ? ` ERRORS: ${errors.join(' | ')}` : ''}`);
    if (errors.length || overflow > 0) process.exitCode = 1;
    await ctx.close();
  }
  // Loading skeleton: hold /api/status so the first paint is captured.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.route('**/api/status*', () => new Promise(() => {}));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('.node-skeleton');
    await page.screenshot({ path: path.join(outDir, 'desktop-dark-loading.png') });
    console.log('shot desktop-dark-loading');
    await ctx.close();
  }
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
