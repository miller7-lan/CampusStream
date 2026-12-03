process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { assertLocalOrLanTarget } from './env_probes.mjs';
import { ERROR_CODES, HarnessError } from './report_writer.mjs';

function queryRegistryAppPath(regKey) {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg.exe', ['query', regKey, '/ve'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i);
      if (m) {
        const candidate = m[1].trim().replace(/^"|"$/g, '');
        if (candidate && fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    // key not present
  }
  return null;
}

function findEdgeExecutable() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    localAppData ? path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  return (
    queryRegistryAppPath('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe') ||
    queryRegistryAppPath('HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe')
  );
}

function findChromeExecutable() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  return (
    queryRegistryAppPath('HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe') ||
    queryRegistryAppPath('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe')
  );
}

export function detectBrowserBinary(preferred = 'auto') {
  const pref = String(preferred || 'auto').toLowerCase();
  const edgePath = findEdgeExecutable();
  const chromePath = findChromeExecutable();

  if (pref === 'msedge' || pref === 'edge') {
    if (edgePath) return { channel: 'msedge', executablePath: edgePath };
    throw new HarnessError(
      ERROR_CODES.TARGET_UNAVAILABLE,
      'Requested Microsoft Edge binary was not found on this host'
    );
  }

  if (pref === 'chrome') {
    if (chromePath) return { channel: 'chrome', executablePath: chromePath };
    throw new HarnessError(
      ERROR_CODES.TARGET_UNAVAILABLE,
      'Requested Google Chrome binary was not found on this host'
    );
  }

  if (edgePath) return { channel: 'msedge', executablePath: edgePath };
  if (chromePath) return { channel: 'chrome', executablePath: chromePath };

  throw new HarnessError(
    ERROR_CODES.TARGET_UNAVAILABLE,
    'Neither Microsoft Edge nor Google Chrome was found on this host'
  );
}

export function createBrowserDriver() {
  const activeSessions = new Set();
  const cdpByPage = new WeakMap();

  async function resolvePageAndCdp(sessionOrPage) {
    if (!sessionOrPage) {
      throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, 'Missing browser session or page');
    }
    if (sessionOrPage.page && sessionOrPage.cdp) {
      return { page: sessionOrPage.page, cdp: sessionOrPage.cdp };
    }
    const page = sessionOrPage.page ?? sessionOrPage;
    let cdp = cdpByPage.get(page);
    if (!cdp) {
      cdp = await page.context().newCDPSession(page);
      cdpByPage.set(page, cdp);
    }
    return { page, cdp };
  }

  async function launchEdgeOrChrome({
    preferred = 'auto',
    headless = true,
    viewport = { width: 1280, height: 800 },
    hasTouch = false,
    isMobile = false,
    deviceScaleFactor = 1,
    ignoreHTTPSErrors = true,
    appUrl = null,
    extraArgs = [],
  } = {}) {
    if (appUrl) {
      assertLocalOrLanTarget(appUrl);
    }

    const browserInfo = detectBrowserBinary(preferred);
    const launchArgs = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--autoplay-policy=no-user-gesture-required',
      ...(headless ? ['--headless=new'] : []),
      ...(!headless && appUrl ? [`--app=${appUrl}`] : []),
      ...extraArgs,
    ];

    const browser = await chromium.launch({
      executablePath: browserInfo.executablePath,
      headless,
      args: launchArgs,
    });

    try {
      const context = await browser.newContext({
        viewport,
        hasTouch,
        isMobile,
        deviceScaleFactor,
        ignoreHTTPSErrors,
      });

      const page = await context.newPage();
      const errors = [];
      const consoleLogs = [];

      page.on('pageerror', (err) => {
        errors.push({ type: 'pageerror', message: err.message, stack: err.stack || null });
      });
      page.on('console', (msg) => {
        consoleLogs.push({ type: msg.type(), text: msg.text() });
      });

      const cdp = await context.newCDPSession(page);
      cdpByPage.set(page, cdp);

      let closed = false;
      const session = {
        browser,
        context,
        page,
        cdp,
        browserInfo,
        errors,
        consoleLogs,
        async close() {
          if (closed) return;
          closed = true;
          activeSessions.delete(session);
          try {
            await cdp.detach().catch(() => {});
          } catch {
            // ignore
          }
          try {
            await context.close().catch(() => {});
          } catch {
            // ignore
          }
          try {
            await browser.close().catch(() => {});
          } catch {
            // ignore
          }
        },
      };

      activeSessions.add(session);
      return session;
    } catch (err) {
      await browser.close().catch(() => {});
      throw err;
    }
  }

  async function openDesktopClient(url, opts = {}) {
    assertLocalOrLanTarget(url);
    const session = await launchEdgeOrChrome({
      preferred: opts.preferred ?? 'auto',
      headless: opts.headless ?? true,
      viewport: opts.viewport ?? { width: 1280, height: 800 },
      hasTouch: false,
      isMobile: false,
      deviceScaleFactor: opts.deviceScaleFactor ?? 1,
      ignoreHTTPSErrors: opts.ignoreHTTPSErrors ?? true,
      appUrl: opts.appMode ? url : null,
      extraArgs: opts.extraArgs ?? [],
    });

    try {
      await session.page.goto(url, {
        waitUntil: opts.waitUntil ?? 'domcontentloaded',
        timeout: opts.timeoutMs ?? 10000,
      });
      return session;
    } catch (err) {
      await session.close();
      throw new HarnessError(
        ERROR_CODES.TARGET_UNAVAILABLE,
        `Failed to open desktop client URL "${url}": ${err.message}`,
        { url }
      );
    }
  }

  async function openMobilePwa(url, opts = {}) {
    assertLocalOrLanTarget(url);
    const session = await launchEdgeOrChrome({
      preferred: opts.preferred ?? 'auto',
      headless: opts.headless ?? true,
      viewport: opts.viewport ?? { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: opts.deviceScaleFactor ?? 2,
      ignoreHTTPSErrors: opts.ignoreHTTPSErrors ?? true,
      extraArgs: opts.extraArgs ?? [],
    });

    try {
      await session.page.goto(url, {
        waitUntil: opts.waitUntil ?? 'domcontentloaded',
        timeout: opts.timeoutMs ?? 10000,
      });
      return session;
    } catch (err) {
      await session.close();
      throw new HarnessError(
        ERROR_CODES.TARGET_UNAVAILABLE,
        `Failed to open mobile PWA URL "${url}": ${err.message}`,
        { url }
      );
    }
  }

  async function touchTap(sessionOrPage, x, y) {
    const { page } = await resolvePageAndCdp(sessionOrPage);
    await page.touchscreen.tap(Math.round(x), Math.round(y));
  }

  async function touchSwipe(sessionOrPage, x1, y1, x2, y2, steps = 10) {
    const { cdp } = await resolvePageAndCdp(sessionOrPage);
    const totalSteps = Math.max(1, Math.trunc(steps));

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(x1), y: Math.round(y1), id: 0, force: 1 }],
    });

    for (let i = 1; i <= totalSteps; i += 1) {
      const t = i / totalSteps;
      const x = Math.round(x1 + (x2 - x1) * t);
      const y = Math.round(y1 + (y2 - y1) * t);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y, id: 0, force: 1 }],
      });
    }

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  }

  async function pinchZoom(sessionOrPage, cx, cy, startDist, endDist, steps = 8) {
    const { cdp } = await resolvePageAndCdp(sessionOrPage);
    const totalSteps = Math.max(1, Math.trunc(steps));
    const r0 = startDist / 2;
    const r1 = endDist / 2;

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: Math.round(cx - r0), y: Math.round(cy), id: 0, force: 1 },
        { x: Math.round(cx + r0), y: Math.round(cy), id: 1, force: 1 },
      ],
    });

    for (let i = 1; i <= totalSteps; i += 1) {
      const t = i / totalSteps;
      const r = r0 + (r1 - r0) * t;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: Math.round(cx - r), y: Math.round(cy), id: 0, force: 1 },
          { x: Math.round(cx + r), y: Math.round(cy), id: 1, force: 1 },
        ],
      });
    }

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  }

  async function typeText(sessionOrPage, text, { useIme = false } = {}) {
    const { page, cdp } = await resolvePageAndCdp(sessionOrPage);
    if (!useIme) {
      await page.keyboard.type(text);
      return;
    }
    await cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
    await cdp.send('Input.insertText', { text });
  }

  async function closeAll() {
    const sessions = Array.from(activeSessions);
    await Promise.allSettled(sessions.map((s) => s.close()));
  }

  return {
    detectBrowserBinary,
    launchEdgeOrChrome,
    openDesktopClient,
    openMobilePwa,
    touchTap,
    touchSwipe,
    pinchZoom,
    typeText,
    closeAll,
  };
}
