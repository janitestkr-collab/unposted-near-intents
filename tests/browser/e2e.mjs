import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

const ROOT = process.cwd();
const DIST_DIR = join(ROOT, 'dist');
const EVIDENCE_DIR = join(ROOT, 'docs', 'evidence');
const HEADERS_FILE = join(ROOT, 'public', '_headers');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function findChromeBinary() {
  const progFiles = process.env.PROGRAMFILES || '';
  const progFilesX86 = process.env['PROGRAMFILES(X86)'] || '';
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.CHROME_PATH,
    progFiles ? join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    progFilesX86 ? join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    progFilesX86 ? join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('No system Chrome or Edge binary found.');
}

function parseHeadersFile(raw) {
  const map = new Map();
  let currentPath = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      currentPath = line.trim();
      map.set(currentPath, []);
    } else if (currentPath) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        map.get(currentPath).push([line.slice(0, idx).trim(), line.slice(idx + 1).trim()]);
      }
    }
  }
  return map;
}

function startStaticServer() {
  const headerRules = parseHeadersFile(readFileSync(HEADERS_FILE, 'utf8'));

  const server = createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    let filePath;
    if (urlPath === '/' || urlPath === '/index.html') {
      filePath = join(DIST_DIR, 'index.html');
    } else if (urlPath === '/partner' || urlPath === '/partner/' || urlPath === '/partner/index.html') {
      filePath = join(DIST_DIR, 'partner', 'index.html');
    } else {
      filePath = resolve(DIST_DIR, '.' + urlPath);
      if (!filePath.startsWith(DIST_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
    }

    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = extname(filePath).toLowerCase();
    const headers = { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' };
    const matchedRules = headerRules.get(urlPath);
    if (matchedRules) {
      for (const [k, v] of matchedRules) {
        headers[k] = v;
      }
    }
    res.writeHead(200, headers);
    res.end(readFileSync(filePath));
  });

  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveStart({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  off(method, fn) {
    const set = this.listeners.get(method);
    if (set) set.delete(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval exception: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async close() {
    this.ws.close();
  }
}

async function launchChrome(userDataDir) {
  const chromeBin = findChromeBinary();
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
    const timeout = setTimeout(() => rejectUrl(new Error('Chrome DevTools startup timed out')), 15000);
    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (m) {
        clearTimeout(timeout);
        resolveUrl(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timeout);
      rejectUrl(new Error(`Chrome exited early with code ${code}: ${stderrBuf.slice(-400)}`));
    });
  });

  const parsed = new URL(wsUrl);
  const targetsRes = await fetch(`http://${parsed.host}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('Could not find Chrome page target WebSocket URL.');
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', resolveOpen, { once: true });
    ws.addEventListener('error', rejectOpen, { once: true });
  });

  return { proc, cdp: new CdpClient(ws) };
}

async function waitForCondition(cdp, expr, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await cdp.evalJs(expr);
    if (val) return val;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms: ${expr}`);
}

async function setViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 430,
  });
  await new Promise((r) => setTimeout(r, 200));
}

async function capturePng(cdp, outputPath) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
  });
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(outputPath, Buffer.from(data, 'base64'));
}

function b64Json(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

async function dispatchRealKey(cdp, { key, code, windowsVirtualKeyCode, modifiers = 0 }) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
    modifiers,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
    modifiers,
  });
  await new Promise((r) => setTimeout(r, 80));
}

async function main() {
  const { server, baseUrl } = await startStaticServer();
  const tempProfile = mkdtempSync(join(tmpdir(), 'unposted-cdp-'));
  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(tempProfile);
    chromeProc = launched.proc;
    cdp = launched.cdp;

    const consoleErrors = [];
    const expected401Logs = [];
    const expected429Logs = [];
    const pageExceptions = [];
    const providerRequests = [];

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text);
      }
    });
    cdp.on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error') {
        const text = p.entry.text || '';
        const url = p.entry.url || '';
        if (text.includes('401') && url.includes('1click.chaindefuser.com/v0/quote')) {
          expected401Logs.push(`${text} (${url})`);
          return;
        }
        if (
          text.includes('429') &&
          (url.includes('1click.chaindefuser.com/v0/tokens') ||
            url.includes('1click.chaindefuser.com/v0/quote'))
        ) {
          expected429Logs.push(`${text} (${url})`);
          return;
        }
        consoleErrors.push(`${text} (${url})`);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageExceptions.push(p.exceptionDetails?.text || 'Uncaught exception');
    });
    cdp.on('Network.requestWillBeSent', (p) => {
      const url = p.request?.url || '';
      if (url.startsWith('https://1click.chaindefuser.com') || url.startsWith('https://free.rpc.fastnear.com')) {
        providerRequests.push({ method: p.request.method, url });
      }
    });

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__cspViolations = [];
        window.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
        });
      `,
    });

    // --- 1. Navigate to / at 1440x900 ---
    await setViewport(cdp, 1440, 900);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await waitForCondition(cdp, `document.readyState === 'complete' && !!document.getElementById('primary-action-btn')`);

    const initialState = await cdp.evalJs(`({
      h1: document.getElementById('hero-heading')?.textContent?.trim(),
      btn: document.getElementById('primary-action-btn')?.textContent?.trim(),
      precheck: document.querySelector('.precheck-detail')?.textContent?.trim() || '',
      marginLeft: document.querySelector('.stage-main') ? parseFloat(getComputedStyle(document.querySelector('.stage-main')).paddingLeft) : 0,
      footerHeight: document.querySelector('.scope-text')?.getBoundingClientRect().height || 0,
      footerLineH: document.querySelector('.scope-text') ? parseFloat(getComputedStyle(document.querySelector('.scope-text')).lineHeight) : 20,
      cookies: document.cookie,
      lsLen: localStorage.length,
      ssLen: sessionStorage.length
    })`);
    assert.equal(initialState.h1, 'Will one lot cover the reserve?');
    assert.equal(initialState.btn, 'Check one lot');
    assert.ok(initialState.precheck.includes('authentication') && initialState.precheck.includes('private balance read'));
    assert.ok(initialState.marginLeft >= 112, `Expected >=112px margin at 1440px, got ${initialState.marginLeft}`);
    const footerLines = Math.round(initialState.footerHeight / initialState.footerLineH);
    assert.ok(footerLines <= 2, `Expected Scope footer <= 2 lines at 1440x900, got ${footerLines} lines`);
    assert.equal(initialState.cookies, '');
    assert.equal(initialState.lsLen, 0);
    assert.equal(initialState.ssLen, 0);
    assert.equal(providerRequests.length, 0, 'Zero provider requests allowed before Check one lot');

    // --- 2. Live Single-Pair Browser Flow on Local dist/ (0.1 BNB -> USDC) ---
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(
      cdp,
      `document.getElementById('primary-action-btn')?.textContent?.trim() === 'Inspect proof' && !document.getElementById('ruler-stage').hidden`,
      25000,
    );
    await new Promise((r) => setTimeout(r, 300));

    // Verify Shot 1: The gap (K+u) + Visual Polish 1 (slider aligned to SVG bar)
    const gapState = await cdp.evalJs(`(() => {
      const svg = document.querySelector('.ruler-svg');
      const barRect = svg?.querySelector('rect')?.getBoundingClientRect();
      const sliderRect = document.getElementById('target-slider')?.getBoundingClientRect();
      const hintRect = document.querySelector('.slider-hint')?.getBoundingClientRect();
      return {
        verdict: document.getElementById('verdict-figure')?.textContent?.trim(),
        evidence: document.getElementById('evidence-facts')?.textContent?.trim(),
        targetVal: document.getElementById('target-input')?.value,
        quoteVal: document.getElementById('metric-quote')?.textContent?.trim(),
        loupeCaption: document.getElementById('loupe-caption')?.textContent?.trim(),
        loupeHidden: document.getElementById('loupe-panel')?.hidden,
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        sliderAlignLeftDiff: barRect && sliderRect ? Math.abs(barRect.left - sliderRect.left) : 999,
        sliderAlignRightDiff: barRect && sliderRect ? Math.abs(barRect.right - sliderRect.right) : 999,
        hintBelowSlider: hintRect && sliderRect ? hintRect.top >= sliderRect.bottom - 6 : false
      };
    })()`);
    assert.match(gapState.verdict, /^Short by /);
    assert.match(gapState.evidence, /Private balance read/);
    assert.match(gapState.evidence, /Public quote signed/);
    assert.equal(gapState.loupeHidden, false);
    assert.match(gapState.loupeCaption, /^Magnified detail · \d+× · \d+(?:\.\d{1,3})?–\d+(?:\.\d{1,3})? USDC$/);
    assert.equal(gapState.overflow, 0);
    assert.ok(gapState.sliderAlignLeftDiff <= 4, `Slider left misaligned by ${gapState.sliderAlignLeftDiff}px`);
    assert.ok(gapState.sliderAlignRightDiff <= 4, `Slider right misaligned by ${gapState.sliderAlignRightDiff}px`);
    assert.equal(gapState.hintBelowSlider, true, 'Slider hint must sit cleanly below range track');

    // Capture Screenshot 01: The gap (1440x900)
    await capturePng(cdp, join(EVIDENCE_DIR, '01-gap.png'));

    const reqsBeforeEdit = providerRequests.length;
    assert.ok(reqsBeforeEdit >= 5, `Expected live provider requests, got ${reqsBeforeEdit}`);

    // --- 3. P2-2 Motion + Crossing (ArrowDown) ---
    const motionCheck = await cdp.evalJs(`(() => {
      const markerBefore = document.querySelector('.marker-target-group');
      const caliperBefore = document.querySelector('.caliper-bracket');
      window.__prevMarker = markerBefore;
      window.__prevCaliper = caliperBefore;
      const inp = document.getElementById('target-input');
      inp.focus();
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      const markerAnims = markerBefore ? markerBefore.getAnimations().map(a => a.effect?.getTiming()?.duration) : [];
      const markerDuration = markerBefore ? getComputedStyle(markerBefore).transitionDuration : '';
      const caliperDuration = caliperBefore ? getComputedStyle(caliperBefore).transitionDuration : '';
      return {
        markerStillConnected: Boolean(markerBefore && markerBefore.isConnected),
        sameMarkerNode: markerBefore === document.querySelector('.marker-target-group'),
        sameCaliperNode: caliperBefore === document.querySelector('.caliper-bracket'),
        markerAnims,
        markerDuration,
        caliperDuration
      };
    })()`);
    assert.equal(motionCheck.markerStillConnected, true, 'P2-2: marker node must stay connected across updates');
    assert.equal(motionCheck.sameMarkerNode, true, 'P2-2: marker node must not be replaced on edit');
    assert.equal(motionCheck.sameCaliperNode, true, 'P2-2: caliper bracket node must persist');
    assert.ok(motionCheck.markerAnims.includes(140), `P2-2: expected live 140ms marker transition, got ${JSON.stringify(motionCheck.markerAnims)}`);
    assert.equal(motionCheck.markerDuration, '0.14s');
    assert.equal(motionCheck.caliperDuration, '0.18s, 0.18s');

    // Wait for transition to settle cleanly before capturing Shot 2
    await new Promise((r) => setTimeout(r, 250));

    const crossingState = await cdp.evalJs(`({
      verdict: document.getElementById('verdict-figure')?.textContent?.trim(),
      spare: document.getElementById('verdict-spare')?.textContent?.trim(),
      targetVal: document.getElementById('target-input')?.value,
      quoteVal: document.getElementById('metric-quote')?.textContent?.trim(),
      loupeCaption: document.getElementById('loupe-caption')?.textContent?.trim(),
      resetHidden: document.getElementById('reset-target-btn')?.hidden
    })`);
    assert.equal(crossingState.verdict, 'Lot covers target');
    assert.match(crossingState.spare, /spare$/);
    assert.equal(crossingState.quoteVal, gapState.quoteVal);
    assert.notEqual(crossingState.targetVal, gapState.targetVal);
    assert.equal(crossingState.resetHidden, false);
    assert.equal(providerRequests.length, reqsBeforeEdit, 'L07: target step must send 0 network requests');

    // Capture Screenshot 02: The crossing (1440x900)
    await capturePng(cdp, join(EVIDENCE_DIR, '02-crossing.png'));

    // Test reduced-motion (P2-2): 0ms and 0 animations
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await new Promise((r) => setTimeout(r, 100));
    const reducedMotionCheck = await cdp.evalJs(`(() => {
      const marker = document.querySelector('.marker-target-group');
      const inp = document.getElementById('target-input');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const anims = marker ? marker.getAnimations().length : -1;
      const dur = marker ? getComputedStyle(marker).transitionDuration : '';
      // Step back down to crossing state for receipt screenshot
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      return { anims, dur };
    })()`);
    assert.equal(reducedMotionCheck.dur, '0s', 'P2-2: reduced-motion must disable transition duration (0ms)');
    assert.equal(reducedMotionCheck.anims, 0, 'P2-2: reduced-motion must produce 0 running animations');
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });
    await new Promise((r) => setTimeout(r, 100));

    // --- 4. P2-5 Receipt Framing (<= 900px at 1440x900) + Shot 3 Capture ---
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await new Promise((r) => setTimeout(r, 200));

    const receiptMetrics = await cdp.evalJs(`(() => {
      const panel = document.getElementById('proof-panel');
      const grid = panel?.querySelector('[data-receipt-grid="true"]');
      const lastReq = panel?.querySelector('[data-receipt-last-required="true"]');
      return {
        text: panel?.textContent || '',
        gridBottom: grid ? grid.getBoundingClientRect().bottom : 9999,
        lastRequiredBottom: lastReq ? lastReq.getBoundingClientRect().bottom : 9999
      };
    })()`);
    assert.ok(receiptMetrics.text.includes('1. Account & private balance'));
    assert.ok(receiptMetrics.text.includes('2. Empty-intent simulation'));
    assert.ok(receiptMetrics.text.includes('3. Signed quote & access'));
    assert.ok(receiptMetrics.text.includes('0 outbound HTTP requests since snapshot'));
    assert.ok(receiptMetrics.text.includes('Verified against fixed SDK manager public key'));
    assert.ok(
      receiptMetrics.lastRequiredBottom <= 900,
      `P2-5: Last required receipt row bottom ${receiptMetrics.lastRequiredBottom.toFixed(1)}px exceeds 900px at 1440x900`,
    );
    assert.ok(
      receiptMetrics.gridBottom <= 900,
      `P2-5: Receipt grid bottom ${receiptMetrics.gridBottom.toFixed(1)}px exceeds 900px at 1440x900`,
    );

    // Capture Screenshot 03: The receipt (1440x900)
    await capturePng(cdp, join(EVIDENCE_DIR, '03-receipt.png'));

    // --- 5. P1-3 Proof <details> Open & Focus Persistence Across >= 2 Freshness Ticks ---
    const beforeTicks = await cdp.evalJs(`(() => {
      const details = Array.from(document.querySelectorAll('#proof-panel details'));
      for (const d of details) d.open = true;
      const summary = document.querySelector('#proof-panel summary[data-focus-key="disclosure-required-limit"]');
      summary?.focus();
      return {
        openCount: details.filter(d => d.open).length,
        freshnessBefore: document.querySelector('[data-freshness-value="true"]')?.textContent?.trim() || '',
        focusedKey: document.activeElement?.getAttribute?.('data-focus-key') || '',
        hasSchema: (document.querySelector('#proof-panel .schema-preview')?.textContent || '').includes('"orderType": "LIMIT"')
      };
    })()`);
    assert.equal(beforeTicks.openCount, 2, 'P1-3: both proof disclosures must open');
    assert.equal(beforeTicks.focusedKey, 'disclosure-required-limit');
    assert.equal(beforeTicks.hasSchema, true);

    // Wait 2.4s (>= 2 one-second freshness ticks)
    await new Promise((r) => setTimeout(r, 2400));

    const afterTicks = await cdp.evalJs(`(() => {
      const details = Array.from(document.querySelectorAll('#proof-panel details'));
      return {
        openCount: details.filter(d => d.open).length,
        freshnessAfter: document.querySelector('[data-freshness-value="true"]')?.textContent?.trim() || '',
        focusedKey: document.activeElement?.getAttribute?.('data-focus-key') || ''
      };
    })()`);
    assert.equal(afterTicks.openCount, 2, 'P1-3: both <details> must remain open after >=2 freshness ticks');
    assert.equal(afterTicks.focusedKey, 'disclosure-required-limit', 'P1-3: focus inside proof must be preserved across ticks');
    assert.notEqual(afterTicks.freshnessAfter, beforeTicks.freshnessBefore, 'P1-3: freshness remaining seconds must still update');

    // Close proof before drag/responsive tests
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await new Promise((r) => setTimeout(r, 150));

    // --- 6. P1-4 Drag Released Outside SVG + pointercancel Cleanup ---
    const svgBox = await cdp.evalJs(`(() => {
      const r = document.querySelector('.ruler-svg').getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    const startX = svgBox.left + svgBox.width * 0.78;
    const midX = svgBox.left + svgBox.width * 0.61;
    const outX = svgBox.left + svgBox.width * 0.51;
    const insideY = svgBox.top + svgBox.height * 0.42;
    const outsideY = svgBox.top + svgBox.height * 1.35;

    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: insideY, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: midX, y: insideY, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: outX, y: outsideY, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outX, y: outsideY, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 150));

    const afterDrag = await cdp.evalJs(`({
      dragging: document.querySelector('.ruler-svg')?.getAttribute('data-dragging'),
      targetVal: document.getElementById('target-input')?.value,
      liveAnnouncement: document.getElementById('live-announcer')?.textContent?.trim() || ''
    })`);
    assert.equal(afterDrag.dragging, 'false', 'P1-4: data-dragging must reset to false after release outside SVG');
    assert.notEqual(afterDrag.targetVal, crossingState.targetVal, 'P1-4: drag released outside SVG must commit dragged value');
    assert.ok(afterDrag.liveAnnouncement.length > 0, 'P1-4: polite live announcer must announce after drag commit');

    // Reset back to K+u shortfall, then test P1-5 IME composition guard + invalid/Escape/Reset
    await cdp.evalJs(`document.getElementById('reset-target-btn').click()`);
    await new Promise((r) => setTimeout(r, 150));

    const imeAndRevert = await cdp.evalJs(`(async () => {
      const inp = document.getElementById('target-input');
      const verdictBefore = document.getElementById('verdict-figure')?.textContent?.trim();

      // P1-5: Synthetic input with isComposing=true MUST NOT change verdict before compositionend
      inp.focus();
      inp.value = '20.00';
      inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: '20.00' }));
      const verdictDuringIme = document.getElementById('verdict-figure')?.textContent?.trim();

      // Now finalize composition -> verdict updates once
      inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '20.00' }));
      const verdictAfterIme = document.getElementById('verdict-figure')?.textContent?.trim();

      // Wait >50ms past Safari compositionend Enter-guard window, then Enter commits 20.00
      await new Promise(r => setTimeout(r, 70));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      inp.value = '1e2';
      inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
      const invalidFlag = inp.getAttribute('aria-invalid');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const revertedVal = inp.value;

      document.getElementById('reset-target-btn').click();
      const resetVal = inp.value;

      return { verdictBefore, verdictDuringIme, verdictAfterIme, invalidFlag, revertedVal, resetVal };
    })()`);
    assert.match(imeAndRevert.verdictBefore, /^Short by /);
    assert.equal(imeAndRevert.verdictDuringIme, imeAndRevert.verdictBefore, 'P1-5: verdict must not change during IME composition');
    assert.equal(imeAndRevert.verdictAfterIme, 'Lot covers target', 'P1-5: verdict must update once on compositionend');
    assert.equal(imeAndRevert.invalidFlag, 'true');
    assert.equal(imeAndRevert.revertedVal, '20.00');
    assert.equal(imeAndRevert.resetVal, gapState.targetVal);
    assert.equal(providerRequests.length, reqsBeforeEdit, 'All drag/IME/invalid/Escape/Reset actions must send 0 HTTP requests');

    // --- 7. P1-1 Real CSS-Pixel Magnification + Responsive Sweep (1440, 1366, 390, 360) + P2-1 Mobile Readability ---
    const viewports = [
      [1440, 900],
      [1366, 768],
      [390, 844],
      [360, 800],
    ];
    const magObservations = [];
    for (const [w, h] of viewports) {
      await setViewport(cdp, w, h);
      const metrics = await cdp.evalJs(`(() => {
        const mainSvg = document.querySelector('.ruler-svg');
        const loupeSvg = document.querySelector('.loupe-svg');
        const caption = document.getElementById('loupe-caption')?.textContent?.trim() || '';
        const axisText = document.querySelector('.ruler-svg [data-axis-max="true"]')?.textContent || document.querySelector('.ruler-mobile-scale span:last-child')?.textContent || '50 USDC';
        const axisNum = parseFloat(axisText.replace(/,/g, ''));
        const spanMatch = /([0-9.]+)–([0-9.]+)\\s+USDC$/.exec(caption);
        const spanNum = spanMatch ? (parseFloat(spanMatch[2]) - parseFloat(spanMatch[1])) : 0;
        const magMatch = /·\\s+(\\d+)×\\s+·/.exec(caption);
        const shownMag = magMatch ? parseInt(magMatch[1], 10) : 0;
        const mainScale = mainSvg?.getScreenCTM()?.a || 0;
        const loupeScale = loupeSvg?.getScreenCTM()?.a || 0;
        const expectedMag = (spanNum > 0 && axisNum > 0 && mainScale > 0 && loupeScale > 0)
          ? Math.round((220 * loupeScale / spanNum) / (832 * mainScale / axisNum))
          : 0;

        // Visible ruler label heights (for P2-1 mobile readability check)
        const visibleSvgLabelHeights = Array.from(document.querySelectorAll('.ruler-svg .ruler-svg-label'))
          .filter(el => getComputedStyle(el).display !== 'none')
          .map(el => el.getBoundingClientRect().height);
        const visibleMobileLabelHeights = Array.from(document.querySelectorAll('.ruler-mobile-labels span'))
          .filter(el => getComputedStyle(el.closest('.ruler-mobile-labels')).display !== 'none')
          .map(el => el.getBoundingClientRect().height);

        return {
          overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          btnH: document.getElementById('primary-action-btn').getBoundingClientRect().height,
          inputH: document.getElementById('target-input').getBoundingClientRect().height,
          cspCount: window.__cspViolations.length,
          caption,
          shownMag,
          expectedMag,
          visibleSvgLabelHeights,
          visibleMobileLabelHeights
        };
      })()`);
      assert.equal(metrics.overflow, 0, `/ overflow at ${w}x${h}: ${metrics.overflow}px`);
      assert.ok(metrics.btnH >= 44, `Primary button <44px at ${w}x${h}: ${metrics.btnH}`);
      assert.ok(metrics.inputH >= 44, `Target input <44px at ${w}x${h}: ${metrics.inputH}`);
      assert.equal(metrics.cspCount, 0, `CSP violation on / at ${w}x${h}`);
      assert.ok(
        metrics.expectedMag > 0 && Math.abs(metrics.shownMag - metrics.expectedMag) <= 1,
        `P1-1 at ${w}x${h}: displayed ${metrics.shownMag}x != real CTM ${metrics.expectedMag}x ("${metrics.caption}")`,
      );
      magObservations.push(`${w}x${h}=${metrics.shownMag}x`);

      if (w <= 360) {
        // P2-1: At 360x800, SVG micro-labels are hidden and HTML labels are >= 12px tall
        assert.equal(metrics.visibleSvgLabelHeights.length, 0, 'P2-1: SVG micro-labels must be hidden at 360x800');
        assert.ok(metrics.visibleMobileLabelHeights.length >= 2, 'P2-1: Mobile HTML ruler labels must be visible at 360x800');
        for (const lh of metrics.visibleMobileLabelHeights) {
          assert.ok(lh >= 12, `P2-1: Mobile ruler label height ${lh}px < 12px at 360x800`);
        }

        // P2-1 + R2 P1-1: Max 15-char input 999999999999.99 fits without clipping, AND Reset restores target + axisMax + slider simultaneously
        const maxAndResetCheck = await cdp.evalJs(`(() => {
          const inp = document.getElementById('target-input');
          const slider = document.getElementById('target-slider');
          const getAxisText = () =>
            document.querySelector('.ruler-svg [data-axis-max="true"]')?.textContent?.trim() ||
            document.querySelector('.ruler-mobile-scale span:last-child')?.textContent?.trim() || '';
          const getMobileAxisText = () =>
            document.querySelector('.ruler-mobile-scale span:last-child')?.textContent?.trim() || '';

          const beforeAxis = getAxisText();
          const beforeSliderMax = slider.max;
          const beforeTarget = inp.value;

          inp.focus();
          inp.value = '999999999999.99';
          inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
          const expanded = {
            clientWidth: inp.clientWidth,
            scrollWidth: inp.scrollWidth,
            docOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
            axisText: getAxisText(),
            sliderMax: slider.max,
          };

          document.getElementById('reset-target-btn').click();
          const afterReset = {
            targetVal: inp.value,
            axisText: getAxisText(),
            mobileAxisText: getMobileAxisText(),
            sliderMax: slider.max,
            sliderVal: slider.value,
          };
          return { beforeAxis, beforeSliderMax, beforeTarget, expanded, afterReset };
        })()`);
        assert.ok(
          maxAndResetCheck.expanded.scrollWidth <= maxAndResetCheck.expanded.clientWidth + 1,
          `P2-1: max input clipped at 360x800 (scrollWidth=${maxAndResetCheck.expanded.scrollWidth} > clientWidth=${maxAndResetCheck.expanded.clientWidth})`,
        );
        assert.equal(maxAndResetCheck.expanded.docOverflow, 0, `P2-1: max input caused horizontal overflow at 360x800`);
        assert.equal(maxAndResetCheck.expanded.axisText, '2,000,000,000,000 USDC', 'Expected max input to expand SVG axisMax to 2T');
        assert.equal(maxAndResetCheck.expanded.sliderMax, '2000000000000.00', 'Expected max input to expand slider max to 2T');
        assert.equal(maxAndResetCheck.afterReset.targetVal, gapState.targetVal, 'R2 P1-1: Reset must restore initial target');
        assert.equal(maxAndResetCheck.afterReset.axisText, maxAndResetCheck.beforeAxis, 'R2 P1-1: Reset must restore SVG axisMax to initial bound');
        assert.equal(maxAndResetCheck.afterReset.mobileAxisText, maxAndResetCheck.beforeAxis, 'R2 P1-1: Reset must restore mobile axisMax to initial bound');
        assert.equal(maxAndResetCheck.afterReset.sliderMax, maxAndResetCheck.beforeSliderMax, 'R2 P1-1: Reset must restore slider max');
        assert.equal(maxAndResetCheck.afterReset.sliderVal, gapState.targetVal, 'R2 P1-1: Reset must restore slider value');
        assert.equal(providerRequests.length, reqsBeforeEdit, 'R2 P1-1: max input + Reset must send 0 HTTP requests');
      }
    }

    // --- 7b. R2 P1-1 Desktop Axis Verification + R2 P2-1 Real Chrome Slider Shift+Arrow / Enter / Escape ---
    await setViewport(cdp, 1440, 900);
    const desktopAfterReset = await cdp.evalJs(`(() => {
      const axisText = document.querySelector('.ruler-svg [data-axis-max="true"]')?.textContent?.trim() || '';
      const slider = document.getElementById('target-slider');
      const caption = document.getElementById('loupe-caption')?.textContent?.trim() || '';
      const magMatch = /·\\s+(\\d+)×\\s+·/.exec(caption);
      return {
        axisText,
        sliderMax: slider.max,
        sliderVal: slider.value,
        targetVal: document.getElementById('target-input').value,
        shownMag: magMatch ? parseInt(magMatch[1], 10) : 0,
      };
    })()`);
    assert.equal(desktopAfterReset.targetVal, gapState.targetVal);
    assert.equal(desktopAfterReset.sliderVal, gapState.targetVal);
    assert.match(desktopAfterReset.axisText, /^\d+(?:,\d+)* USDC$/);
    assert.ok(parseFloat(desktopAfterReset.axisText.replace(/,/g, '')) <= 1000, `R2 P1-1 desktop: axisMax stuck at ${desktopAfterReset.axisText}`);
    assert.ok(parseFloat(desktopAfterReset.sliderMax) <= 1000, `R2 P1-1 desktop: slider max stuck at ${desktopAfterReset.sliderMax}`);
    assert.ok(desktopAfterReset.shownMag > 0 && desktopAfterReset.shownMag < 100000, `R2 P1-1 desktop: abnormal magnification ${desktopAfterReset.shownMag}x`);

    const initialTargetCents = Math.round(parseFloat(gapState.targetVal) * 100);
    await cdp.evalJs(`document.getElementById('target-slider').focus()`);
    // Shift = modifier 8 in CDP
    await dispatchRealKey(cdp, { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 });
    const afterShiftLeft = await cdp.evalJs(`({
      input: document.getElementById('target-input').value,
      slider: document.getElementById('target-slider').value
    })`);
    const expectedMinus1 = ((initialTargetCents - 100) / 100).toFixed(2);
    assert.equal(afterShiftLeft.input, expectedMinus1, `R2 P2-1: Shift+ArrowLeft must step -1.00 USDC (got ${afterShiftLeft.input}, expected ${expectedMinus1})`);
    assert.equal(afterShiftLeft.slider, expectedMinus1);

    await dispatchRealKey(cdp, { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, modifiers: 8 });
    const afterShiftRight = await cdp.evalJs(`document.getElementById('target-input').value`);
    assert.equal(afterShiftRight, gapState.targetVal, 'R2 P2-1: Shift+ArrowRight must step +1.00 USDC with no double step');

    await dispatchRealKey(cdp, { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 8 });
    const afterShiftDown = await cdp.evalJs(`document.getElementById('target-input').value`);
    assert.equal(afterShiftDown, expectedMinus1, 'R2 P2-1: Shift+ArrowDown must step -1.00 USDC');

    await dispatchRealKey(cdp, { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 8 });
    const afterShiftUp = await cdp.evalJs(`document.getElementById('target-input').value`);
    assert.equal(afterShiftUp, gapState.targetVal, 'R2 P2-1: Shift+ArrowUp must step +1.00 USDC');

    // Slider preview -> Escape revert -> preview -> Enter commit -> Reset
    await cdp.evalJs(`(() => {
      const s = document.getElementById('target-slider');
      s.focus();
      s.value = '25.00';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await dispatchRealKey(cdp, { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    const afterSliderEsc = await cdp.evalJs(`document.getElementById('target-input').value`);
    assert.equal(afterSliderEsc, gapState.targetVal, 'R2 P2-1: Escape on slider must revert uncommitted preview');

    await cdp.evalJs(`(() => {
      const s = document.getElementById('target-slider');
      s.focus();
      s.value = '25.00';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await dispatchRealKey(cdp, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await cdp.evalJs(`(() => {
      const s = document.getElementById('target-slider');
      s.value = '15.00';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await dispatchRealKey(cdp, { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    const afterSliderEnterAndEsc = await cdp.evalJs(`document.getElementById('target-input').value`);
    assert.equal(afterSliderEnterAndEsc, '25.00', 'R2 P2-1: Enter on slider must commit value as revert baseline');

    await cdp.evalJs(`document.getElementById('reset-target-btn').click()`);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(providerRequests.length, reqsBeforeEdit, 'R2 P2-1: slider keyboard edits + reset must send 0 HTTP requests');

    // --- 7c. R2 P1-2 Diagnostic 429 Cooldown (basic & advanced separately, 0 calls before expiry, 1 manual after) ---
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(cdp, `!document.getElementById('proof-panel').hidden && !!document.querySelector('[data-diagnostic-btn="basic"]')`, 5000);

    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: 'https://1click.chaindefuser.com/v0/quote', requestStage: 'Request' }],
    });
    let diagBasicHits = 0;
    let diagAdvancedHits = 0;
    const onDiag429Fetch = async (p) => {
      if (p.request.method === 'OPTIONS') {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 204,
          responseHeaders: [
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Access-Control-Allow-Headers', value: 'content-type, authorization, x-api-key' },
            { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
          ],
          body: '',
        });
        return;
      }
      const body = JSON.parse(p.request.postData || '{}');
      const level = body.confidentiality;
      if (level === 'basic') {
        diagBasicHits += 1;
        if (diagBasicHits === 1) {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: 429,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
              { name: 'Access-Control-Expose-Headers', value: 'Retry-After' },
              { name: 'Retry-After', value: '2' },
            ],
            body: b64Json({ message: 'basic probe rate limited' }),
          });
        } else {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: 401,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: b64Json({ message: 'Unauthorized' }),
          });
        }
        return;
      }
      if (level === 'advanced') {
        diagAdvancedHits += 1;
        if (diagAdvancedHits === 1) {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: 429,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
              { name: 'Access-Control-Expose-Headers', value: 'Retry-After' },
              { name: 'Retry-After', value: '2' },
            ],
            body: b64Json({ message: 'advanced probe rate limited' }),
          });
        } else {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: 401,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: b64Json({ message: 'Unauthorized' }),
          });
        }
        return;
      }
      await cdp.send('Fetch.continueRequest', { requestId: p.requestId });
    };
    cdp.on('Fetch.requestPaused', onDiag429Fetch);

    // Basic diagnostic 429 test
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="basic"]').click()`);
    await waitForCondition(
      cdp,
      `/^Retry basic access in [12]s$/.test(document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim() || '')`,
      5000,
    );
    const basicLockedState = await cdp.evalJs(`({
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      basicText: document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim(),
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      advText: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
    })`);
    assert.equal(diagBasicHits, 1);
    assert.equal(basicLockedState.basicDisabled, true, 'R2 P1-2: basic button must disable on 429');
    assert.equal(basicLockedState.advDisabled, false, 'R2 P1-2: basic 429 must not block advanced button');

    // Attempt forced click while basic cooldown is active -> handler MUST guard and make 0 calls
    await cdp.evalJs(`(() => {
      const b = document.querySelector('[data-diagnostic-btn="basic"]');
      b.disabled = false;
      b.click();
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(diagBasicHits, 1, 'R2 P1-2: basic cooldown must allow 0 calls before expiry');

    // Wait past 2s expiry -> button re-enables cleanly with 0 auto-refetch
    await new Promise((r) => setTimeout(r, 2250));
    const basicRecovered = await cdp.evalJs(`({
      disabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      text: document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim(),
    })`);
    assert.equal(basicRecovered.disabled, false, 'R2 P1-2: basic button must re-enable after expiry');
    assert.equal(basicRecovered.text, 'Check basic access');
    assert.equal(diagBasicHits, 1, 'R2 P1-2: basic expiry must NOT auto-refetch');

    // Manual retry after expiry -> exactly 1 call
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="basic"]').click()`);
    await waitForCondition(
      cdp,
      `(document.getElementById('proof-panel')?.textContent || '').includes('Basic quote · HTTP 401')`,
      5000,
    );
    assert.equal(diagBasicHits, 2, 'R2 P1-2: manual basic click after expiry must send 1 call');

    // Advanced diagnostic 429 test
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="advanced"]').click()`);
    await waitForCondition(
      cdp,
      `/^Retry confidential quote in [12]s$/.test(document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim() || '')`,
      5000,
    );
    const advLockedState = await cdp.evalJs(`({
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      advText: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
    })`);
    assert.equal(diagAdvancedHits, 1);
    assert.equal(advLockedState.advDisabled, true, 'R2 P1-2: advanced button must disable on 429');
    assert.equal(advLockedState.basicDisabled, false, 'R2 P1-2: advanced 429 must not block basic button');

    // Forced click before expiry -> 0 calls
    await cdp.evalJs(`(() => {
      const b = document.querySelector('[data-diagnostic-btn="advanced"]');
      b.disabled = false;
      b.click();
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(diagAdvancedHits, 1, 'R2 P1-2: advanced cooldown must allow 0 calls before expiry');

    // Wait past 2s expiry -> re-enables with 0 auto-refetch
    await new Promise((r) => setTimeout(r, 2250));
    const advRecovered = await cdp.evalJs(`({
      disabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      text: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
    })`);
    assert.equal(advRecovered.disabled, false, 'R2 P1-2: advanced button must re-enable after expiry');
    assert.equal(advRecovered.text, 'Retry confidential quote');
    assert.equal(diagAdvancedHits, 1, 'R2 P1-2: advanced expiry must NOT auto-refetch');

    // Manual click after expiry -> 1 call
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="advanced"]').click()`);
    await waitForCondition(
      cdp,
      `(document.getElementById('proof-panel')?.textContent || '').includes('Advanced quote · HTTP 401')`,
      5000,
    );
    assert.equal(diagAdvancedHits, 2, 'R2 P1-2: manual advanced click after expiry must send 1 call');

    cdp.off('Fetch.requestPaused', onDiag429Fetch);

    // --- 7d. R3 P1-1 Delayed Diagnostic Probes & Mid-Flight Clear Session Regressions ---
    let delayedMode = 'delayed-basic-401';
    let delayedBasicHits = 0;
    let delayedAdvHits = 0;
    let delayedAbortBasicHits = 0;
    const delayedTimers = new Set();
    let delayedFetchStopped = false;

    const scheduleDelayedFulfill = (delayMs, fn) => {
      const id = setTimeout(async () => {
        delayedTimers.delete(id);
        if (delayedFetchStopped) return;
        try {
          await fn();
        } catch {
          // Request may already be aborted (e.g. Clear session mid-flight)
        }
      }, delayMs);
      delayedTimers.add(id);
    };

    const onDelayedDiagFetch = async (p) => {
      if (p.request.method === 'OPTIONS') {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 204,
          responseHeaders: [
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Access-Control-Allow-Headers', value: 'content-type, authorization, x-api-key' },
            { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
          ],
          body: '',
        });
        return;
      }
      const body = JSON.parse(p.request.postData || '{}');
      const level = body.confidentiality;
      if (level === 'public') {
        await cdp.send('Fetch.continueRequest', { requestId: p.requestId });
        return;
      }
      if (level === 'basic') {
        if (delayedMode === 'delayed-basic-401') {
          delayedBasicHits += 1;
          scheduleDelayedFulfill(1200, () =>
            cdp.send('Fetch.fulfillRequest', {
              requestId: p.requestId,
              responseCode: 401,
              responseHeaders: [
                { name: 'Content-Type', value: 'application/json' },
                { name: 'Access-Control-Allow-Origin', value: '*' },
              ],
              body: b64Json({ message: 'Unauthorized' }),
            }),
          );
          return;
        }
        if (delayedMode === 'delayed-basic-abort') {
          delayedAbortBasicHits += 1;
          scheduleDelayedFulfill(1200, () =>
            cdp.send('Fetch.fulfillRequest', {
              requestId: p.requestId,
              responseCode: 401,
              responseHeaders: [
                { name: 'Content-Type', value: 'application/json' },
                { name: 'Access-Control-Allow-Origin', value: '*' },
              ],
              body: b64Json({ message: 'Unauthorized' }),
            }),
          );
          return;
        }
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 401,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: b64Json({ message: 'Unauthorized' }),
        });
        return;
      }
      if (level === 'advanced') {
        if (delayedMode === 'delayed-adv-429') {
          delayedAdvHits += 1;
          if (delayedAdvHits === 1) {
            scheduleDelayedFulfill(1200, () =>
              cdp.send('Fetch.fulfillRequest', {
                requestId: p.requestId,
                responseCode: 429,
                responseHeaders: [
                  { name: 'Content-Type', value: 'application/json' },
                  { name: 'Access-Control-Allow-Origin', value: '*' },
                  { name: 'Access-Control-Expose-Headers', value: 'Retry-After' },
                  { name: 'Retry-After', value: '2' },
                ],
                body: b64Json({ message: 'delayed advanced probe rate limited' }),
              }),
            );
            return;
          }
        }
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 401,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: b64Json({ message: 'Unauthorized' }),
        });
        return;
      }
      await cdp.send('Fetch.continueRequest', { requestId: p.requestId });
    };
    cdp.on('Fetch.requestPaused', onDelayedDiagFetch);

    // 7d-1: Delayed Check basic access (1.2s, 401)
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="basic"]').click()`);
    await new Promise((r) => setTimeout(r, 120));
    const basicMidFlight = await cdp.evalJs(`({
      basicText: document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim(),
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      pubText: document.querySelector('[data-diagnostic-btn="public"]')?.textContent?.trim(),
      pubDisabled: document.querySelector('[data-diagnostic-btn="public"]')?.disabled,
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      primaryDisabled: document.getElementById('primary-action-btn')?.disabled,
      walletDisabled: document.querySelector('[data-focus-key="connect-wallet"]')?.disabled,
    })`);
    assert.equal(basicMidFlight.basicText, 'Checking basic access…');
    assert.equal(basicMidFlight.basicDisabled, true);
    assert.equal(basicMidFlight.pubText, 'Return to public quote');
    assert.equal(basicMidFlight.pubDisabled, true, 'R3 P1-1: Return to public quote must disable during basic probe');
    assert.equal(basicMidFlight.advDisabled, true, 'R3 P1-1: advanced button must disable during basic probe');
    assert.equal(basicMidFlight.primaryDisabled, true, 'R3 P1-1: Refresh quote must disable during basic probe');
    assert.equal(basicMidFlight.walletDisabled, true, 'R3 P1-1: wallet connect must disable during basic probe');

    const reqsBeforeForcedBasic = providerRequests.length;
    await cdp.evalJs(`(() => {
      for (const sel of [
        '[data-diagnostic-btn="public"]',
        '[data-diagnostic-btn="advanced"]',
        '#primary-action-btn',
        '[data-focus-key="connect-wallet"]',
      ]) {
        const b = document.querySelector(sel);
        if (b) {
          b.disabled = false;
          b.click();
        }
      }
    })()`);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      providerRequests.length,
      reqsBeforeForcedBasic,
      'R3 P1-1: forced clicks during delayed basic probe must add 0 network calls',
    );

    await waitForCondition(
      cdp,
      `document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim() === 'Check basic access' && document.querySelector('[data-diagnostic-btn="basic"]')?.disabled === false`,
      5000,
    );
    assert.equal(delayedBasicHits, 1);
    const basicAfter401 = await cdp.evalJs(`({
      pubDisabled: document.querySelector('[data-diagnostic-btn="public"]')?.disabled,
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      primaryDisabled: document.getElementById('primary-action-btn')?.disabled,
    })`);
    assert.equal(basicAfter401.pubDisabled, false, 'R3 P1-1: Return to public quote must re-enable after basic 401');
    assert.equal(basicAfter401.advDisabled, false);
    assert.equal(basicAfter401.primaryDisabled, false);

    // Return to public quote now works cleanly and stays unstuck after close/reopen Inspect proof
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="public"]').click()`);
    await waitForCondition(
      cdp,
      `document.getElementById('primary-action-btn')?.textContent?.trim() === 'Hide proof' && !document.getElementById('ruler-stage').hidden`,
      20000,
    );
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(cdp, `document.getElementById('proof-panel').hidden === true`, 5000);
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(cdp, `document.getElementById('proof-panel').hidden === false`, 5000);
    const afterReopenProof = await cdp.evalJs(`({
      basicText: document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim(),
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      advText: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
    })`);
    assert.equal(afterReopenProof.basicText, 'Check basic access');
    assert.equal(afterReopenProof.basicDisabled, false, 'R3 P1-1: basic probe must not stay stuck after public return & reopen');
    assert.equal(afterReopenProof.advText, 'Try confidential quote');
    assert.equal(afterReopenProof.advDisabled, false);

    // 7d-2: Delayed Retry confidential quote (1.2s, 429, Retry-After: 2)
    delayedMode = 'instant-401';
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="advanced"]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim() === 'Retry confidential quote' && document.querySelector('[data-diagnostic-btn="public"]')?.disabled === false`,
      5000,
    );

    delayedMode = 'delayed-adv-429';
    delayedAdvHits = 0;
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="advanced"]').click()`);
    await new Promise((r) => setTimeout(r, 120));
    const advMidFlight = await cdp.evalJs(`({
      advText: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      pubText: document.querySelector('[data-diagnostic-btn="public"]')?.textContent?.trim(),
      pubDisabled: document.querySelector('[data-diagnostic-btn="public"]')?.disabled,
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      primaryDisabled: document.getElementById('primary-action-btn')?.disabled,
      walletDisabled: document.querySelector('[data-focus-key="connect-wallet"]')?.disabled,
    })`);
    assert.equal(advMidFlight.advText, 'Requesting confidential quote…');
    assert.equal(advMidFlight.advDisabled, true);
    assert.equal(advMidFlight.pubText, 'Return to public quote');
    assert.equal(advMidFlight.pubDisabled, true, 'R3 P1-1: Return to public quote must disable during advanced probe');
    assert.equal(advMidFlight.basicDisabled, true, 'R3 P1-1: basic button must disable during advanced probe');
    assert.equal(advMidFlight.primaryDisabled, true);
    assert.equal(advMidFlight.walletDisabled, true);

    const reqsBeforeForcedAdv = providerRequests.length;
    await cdp.evalJs(`(() => {
      for (const sel of ['[data-diagnostic-btn="public"]', '[data-diagnostic-btn="basic"]']) {
        const b = document.querySelector(sel);
        if (b) {
          b.disabled = false;
          b.click();
        }
      }
    })()`);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      providerRequests.length,
      reqsBeforeForcedAdv,
      'R3 P1-1: forced clicks during delayed advanced probe must add 0 network calls',
    );

    await waitForCondition(
      cdp,
      `/^Retry confidential quote in [12]s$/.test(document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim() || '')`,
      5000,
    );
    assert.equal(delayedAdvHits, 1);
    const advCooldownState = await cdp.evalJs(`({
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
      pubDisabled: document.querySelector('[data-diagnostic-btn="public"]')?.disabled,
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
    })`);
    assert.equal(advCooldownState.advDisabled, true);
    assert.equal(advCooldownState.pubDisabled, false, 'R3 P1-1: Return to public quote must unlock once advanced 429 settles');
    assert.equal(advCooldownState.basicDisabled, false);

    // Forced click during cooldown -> 0 calls
    await cdp.evalJs(`(() => {
      const b = document.querySelector('[data-diagnostic-btn="advanced"]');
      b.disabled = false;
      b.click();
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(delayedAdvHits, 1, 'R3 P1-1: forced advanced click during cooldown must add 0 calls');

    // Wait past 2s cooldown expiry -> 0 auto calls, manual retry sends 1 call and succeeds
    await new Promise((r) => setTimeout(r, 2250));
    const advAfterCooldown = await cdp.evalJs(`({
      text: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
      disabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
    })`);
    assert.equal(advAfterCooldown.disabled, false);
    assert.equal(advAfterCooldown.text, 'Retry confidential quote');
    assert.equal(delayedAdvHits, 1, 'R3 P1-1: cooldown expiry must NOT auto-refetch');

    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="advanced"]').click()`);
    await waitForCondition(
      cdp,
      `(document.getElementById('proof-panel')?.textContent || '').includes('Advanced quote · HTTP 401') && document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled === false`,
      5000,
    );
    assert.equal(delayedAdvHits, 2, 'R3 P1-1: manual advanced retry after cooldown must send 1 call');

    // 7d-3: Mid-flight Clear session aborts and clears busy so next check is unstuck
    delayedMode = 'delayed-basic-abort';
    delayedAbortBasicHits = 0;
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="basic"]').click()`);
    await new Promise((r) => setTimeout(r, 120));
    const beforeMidFlightClear = await cdp.evalJs(`({
      basicText: document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim(),
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      signOutHidden: document.getElementById('sign-out-btn')?.hidden,
      signOutDisabled: document.getElementById('sign-out-btn')?.disabled,
    })`);
    assert.equal(beforeMidFlightClear.basicText, 'Checking basic access…');
    assert.equal(beforeMidFlightClear.basicDisabled, true);
    assert.equal(beforeMidFlightClear.signOutHidden, false);
    assert.equal(beforeMidFlightClear.signOutDisabled, false);
    assert.equal(delayedAbortBasicHits, 1);

    // Click Clear session while basic probe is mid-flight
    await cdp.evalJs(`document.getElementById('sign-out-btn').click()`);
    await new Promise((r) => setTimeout(r, 150));
    const afterMidFlightClear = await cdp.evalJs(`({
      btnText: document.getElementById('primary-action-btn')?.textContent?.trim(),
      btnDisabled: document.getElementById('primary-action-btn')?.disabled,
      signOutHidden: document.getElementById('sign-out-btn')?.hidden,
    })`);
    assert.equal(afterMidFlightClear.btnText, 'Check one lot');
    assert.equal(afterMidFlightClear.btnDisabled, false, 'R3 P1-1: Clear session mid-flight must leave Check one lot enabled');
    assert.equal(afterMidFlightClear.signOutHidden, true);

    // Immediately start a fresh Check one lot and verify diagnostic probes are completely unstuck
    delayedMode = 'instant-401';
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(
      cdp,
      `document.getElementById('primary-action-btn')?.textContent?.trim() === 'Inspect proof' && !document.getElementById('ruler-stage').hidden`,
      20000,
    );
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(
      cdp,
      `!document.getElementById('proof-panel').hidden && !!document.querySelector('[data-diagnostic-btn="basic"]')`,
      5000,
    );
    const afterFreshCheck = await cdp.evalJs(`({
      basicText: document.querySelector('[data-diagnostic-btn="basic"]')?.textContent?.trim(),
      basicDisabled: document.querySelector('[data-diagnostic-btn="basic"]')?.disabled,
      advText: document.querySelector('[data-diagnostic-btn="advanced"]')?.textContent?.trim(),
      advDisabled: document.querySelector('[data-diagnostic-btn="advanced"]')?.disabled,
    })`);
    assert.equal(afterFreshCheck.basicText, 'Check basic access');
    assert.equal(afterFreshCheck.basicDisabled, false, 'R3 P1-1: basic probe must be unstuck on fresh check after mid-flight Clear session');
    assert.equal(afterFreshCheck.advText, 'Try confidential quote');
    assert.equal(afterFreshCheck.advDisabled, false);

    // Verify clicking Check basic access on the fresh check succeeds cleanly
    await cdp.evalJs(`document.querySelector('[data-diagnostic-btn="basic"]').click()`);
    await waitForCondition(
      cdp,
      `(document.getElementById('proof-panel')?.textContent || '').includes('Basic quote · HTTP 401') && document.querySelector('[data-diagnostic-btn="basic"]')?.disabled === false`,
      5000,
    );

    delayedFetchStopped = true;
    for (const id of delayedTimers) clearTimeout(id);
    delayedTimers.clear();
    cdp.off('Fetch.requestPaused', onDelayedDiagFetch);
    await cdp.send('Fetch.disable');

    // End session wipe verification (L07)
    await setViewport(cdp, 1440, 900);
    await cdp.evalJs(`document.getElementById('sign-out-btn').click()`);
    await new Promise((r) => setTimeout(r, 150));
    const afterSignOut = await cdp.evalJs(`({
      btn: document.getElementById('primary-action-btn')?.textContent?.trim(),
      signOutHidden: document.getElementById('sign-out-btn')?.hidden,
      cookies: document.cookie,
      lsLen: localStorage.length,
      ssLen: sessionStorage.length
    })`);
    assert.equal(afterSignOut.btn, 'Check one lot');
    assert.equal(afterSignOut.signOutHidden, true);
    assert.equal(afterSignOut.cookies, '');
    assert.equal(afterSignOut.lsLen, 0);
    assert.equal(afterSignOut.ssLen, 0);

    // --- 8. P1-6 Offline CDP Regression: HTTP 429 Retry-After=2 & 60s Fallback (No Auto-Refetch) ---
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: 'https://1click.chaindefuser.com/v0/tokens', requestStage: 'Request' }],
    });
    let tokensInterceptMode = 'retry-2';
    let tokensInterceptHits = 0;
    const on429Fetch = async (p) => {
      if (p.request.method === 'OPTIONS') {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 204,
          responseHeaders: [
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
          ],
          body: '',
        });
        return;
      }
      tokensInterceptHits += 1;
      const headers = [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Access-Control-Allow-Origin', value: '*' },
        { name: 'Access-Control-Expose-Headers', value: 'Retry-After' },
      ];
      if (tokensInterceptMode === 'retry-2') {
        headers.push({ name: 'Retry-After', value: '2' });
      }
      await cdp.send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: 429,
        responseHeaders: headers,
        body: b64Json({ message: 'rate limited' }),
      });
    };
    cdp.on('Fetch.requestPaused', on429Fetch);

    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await waitForCondition(cdp, `document.readyState === 'complete' && !!document.getElementById('primary-action-btn')`);
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(cdp, `/^Retry in [12]s$/.test(document.getElementById('primary-action-btn')?.textContent?.trim() || '')`, 5000);

    const hitsAt429 = tokensInterceptHits;
    const locked429 = await cdp.evalJs(`({
      text: document.getElementById('primary-action-btn')?.textContent?.trim(),
      disabled: document.getElementById('primary-action-btn')?.disabled
    })`);
    assert.equal(locked429.disabled, true, 'P1-6: button must be disabled during Retry-After cooldown');

    // Wait 2.4s -> button MUST re-enable automatically with 0 automatic refetch requests
    await new Promise((r) => setTimeout(r, 2400));
    const recovered429 = await cdp.evalJs(`({
      text: document.getElementById('primary-action-btn')?.textContent?.trim(),
      disabled: document.getElementById('primary-action-btn')?.disabled
    })`);
    assert.equal(recovered429.disabled, false, 'P1-6: button must re-enable after Retry-After expires');
    assert.equal(recovered429.text, 'Refresh quote');
    assert.equal(tokensInterceptHits, hitsAt429, 'P1-6: cooldown expiry must NOT auto-refetch');

    // Now verify 429 WITHOUT Retry-After header falls back to 60s cooldown
    tokensInterceptMode = 'no-header';
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(cdp, `/^Retry in (58|59|60)s$/.test(document.getElementById('primary-action-btn')?.textContent?.trim() || '')`, 5000);
    const fallback60 = await cdp.evalJs(`({
      text: document.getElementById('primary-action-btn')?.textContent?.trim(),
      disabled: document.getElementById('primary-action-btn')?.disabled
    })`);
    assert.equal(fallback60.disabled, true, 'P1-6: missing Retry-After must enforce 60s fallback cooldown');

    cdp.off('Fetch.requestPaused', on429Fetch);
    await cdp.send('Fetch.disable');

    // --- 9. Isolated /partner/ Page Verification: Hygiene, P1-5 Enter/Escape/IME, P1-7 Idle Expiry, 4 Viewports ---
    await setViewport(cdp, 1440, 900);
    await cdp.send('Page.navigate', { url: `${baseUrl}/partner/` });
    await waitForCondition(cdp, `document.readyState === 'complete' && !!document.getElementById('partner-jwt-input')`);

    const partnerCheck = await cdp.evalJs(`(() => {
      const inp = document.getElementById('partner-jwt-input');
      inp.value = 'short';
      document.getElementById('partner-run-btn').click();
      return {
        inputType: inp.type,
        autoComplete: inp.getAttribute('autocomplete'),
        clearedAfterClick: inp.value === '',
        errorShown: document.getElementById('subline-note')?.textContent?.trim() || '',
        cookies: document.cookie,
        lsLen: localStorage.length,
        ssLen: sessionStorage.length
      };
    })()`);
    assert.equal(partnerCheck.inputType, 'password');
    assert.equal(partnerCheck.autoComplete, 'off');
    assert.equal(partnerCheck.clearedAfterClick, true, 'Partner JWT input must clear immediately on click');
    assert.match(partnerCheck.errorShown, /valid Partner JWT/i);
    assert.equal(partnerCheck.cookies, '');
    assert.equal(partnerCheck.lsLen, 0);
    assert.equal(partnerCheck.ssLen, 0);

    // Local synthetic-session / empty-balance / public-dry UI test on /partner/ (NOT live Partner JWT)
    let partnerQuoteSawApiKey = false;
    let partnerQuoteSawAuth = false;
    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: 'https://1click.chaindefuser.com/v0/auth/*', requestStage: 'Request' },
        { urlPattern: 'https://1click.chaindefuser.com/v0/account/balances', requestStage: 'Request' },
        { urlPattern: 'https://1click.chaindefuser.com/v0/quote', requestStage: 'Request' },
      ],
    });

    const onPartnerFetch = async (p) => {
      const url = p.request.url;
      if (p.request.method === 'OPTIONS') {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 204,
          responseHeaders: [
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Access-Control-Allow-Headers', value: 'content-type, authorization, x-api-key' },
            { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
          ],
          body: '',
        });
        return;
      }

      if (url.endsWith('/v0/auth/authenticate')) {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 201,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: b64Json({
            accessToken: 'test-access-1',
            refreshToken: 'test-refresh-1',
            expiresIn: 900,
            refreshExpiresIn: 604800,
          }),
        });
        return;
      }

      if (url.endsWith('/v0/auth/refresh')) {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 201,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          // 4-second synthetic session lifetime so IME/slider/reset-axis run cleanly before P1-7 idle expiry
          body: b64Json({ accessToken: 'test-access-2', expiresIn: 4 }),
        });
        return;
      }

      if (url.endsWith('/v0/account/balances')) {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: b64Json({ balances: [] }),
        });
        return;
      }

      if (url.endsWith('/v0/quote')) {
        const hdrs = p.request.headers || {};
        const keyHeader = hdrs['X-API-Key'] || hdrs['x-api-key'];
        const authHeader = hdrs['Authorization'] || hdrs['authorization'];
        partnerQuoteSawApiKey = keyHeader === 'eyJhbGciOiJIUzI1NiJ9.partner-test-payload.sig';
        partnerQuoteSawAuth = Boolean(authHeader);

        // Fetch a real SDK-signed public dry quote with the exact same deadline, then set confidentiality='basic'
        const sentBody = JSON.parse(p.request.postData || '{}');
        const publicRes = await fetch('https://1click.chaindefuser.com/v0/quote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...sentBody, confidentiality: 'public' }),
        });
        const realSigned = await publicRes.json();
        if (realSigned && realSigned.quoteRequest) {
          realSigned.quoteRequest.confidentiality = sentBody.confidentiality;
        }
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 201,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: b64Json(realSigned),
        });
      }
    };
    cdp.on('Fetch.requestPaused', onPartnerFetch);

    await cdp.evalJs(`(() => {
      const inp = document.getElementById('partner-jwt-input');
      inp.value = 'eyJhbGciOiJIUzI1NiJ9.partner-test-payload.sig';
      document.getElementById('partner-run-btn').click();
    })()`);

    await waitForCondition(
      cdp,
      `!document.getElementById('ruler-stage').hidden && /^Short by /.test(document.getElementById('verdict-figure')?.textContent?.trim() || '')`,
      15000,
    );
    assert.equal(partnerQuoteSawApiKey, true, 'Partner quote must send X-API-Key header');
    assert.equal(partnerQuoteSawAuth, false, 'Partner quote must not send Authorization header');

    // P1-5, R2 P1-1, and R2 P2-1 on /partner/: IME, slider Shift+Arrow, and Reset axis recovery
    const partnerInitialTarget = await cdp.evalJs(`document.getElementById('target-input')?.value`);
    const partnerInitialSliderMax = await cdp.evalJs(`document.getElementById('target-slider')?.max`);
    const partnerIme = await cdp.evalJs(`(async () => {
      const inp = document.getElementById('target-input');
      const before = document.getElementById('verdict-figure')?.textContent?.trim();
      inp.focus();
      inp.value = '20.00';
      inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: '20.00' }));
      const during = document.getElementById('verdict-figure')?.textContent?.trim();
      inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '20.00' }));
      const after = document.getElementById('verdict-figure')?.textContent?.trim();
      await new Promise(r => setTimeout(r, 70));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      inp.value = '1e2';
      inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const reverted = inp.value;

      // Expand to 2T then Reset -> restores initial target, axisMax, and slider max/value
      inp.value = '999999999999.99';
      inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
      const expandedSliderMax = document.getElementById('target-slider')?.max;
      document.getElementById('reset-target-btn').click();
      return {
        before,
        during,
        after,
        reverted,
        expandedSliderMax,
        resetTarget: inp.value,
        resetSliderMax: document.getElementById('target-slider')?.max,
        resetSliderVal: document.getElementById('target-slider')?.value,
        jwtCleared: document.getElementById('partner-jwt-input').value === ''
      };
    })()`);
    assert.equal(partnerIme.during, partnerIme.before, 'P1-5 partner: IME must not flip verdict early');
    assert.equal(partnerIme.after, 'Lot covers target', 'P1-5 partner: compositionend must update verdict');
    assert.equal(partnerIme.reverted, '20.00', 'P1-5 partner: Enter commit + Escape revert must work');
    assert.equal(partnerIme.expandedSliderMax, '2000000000000.00');
    assert.equal(partnerIme.resetTarget, partnerInitialTarget, 'R2 P1-1 partner: Reset must restore target');
    assert.equal(partnerIme.resetSliderMax, partnerInitialSliderMax, 'R2 P1-1 partner: Reset must restore slider max');
    assert.equal(partnerIme.resetSliderVal, partnerInitialTarget, 'R2 P1-1 partner: Reset must restore slider value');
    assert.equal(partnerIme.jwtCleared, true);

    // R2 P2-1 on /partner/: real Shift+ArrowLeft on focused slider steps -1.00 USDC
    const partnerCents = Math.round(parseFloat(partnerInitialTarget) * 100);
    await cdp.evalJs(`document.getElementById('target-slider').focus()`);
    await dispatchRealKey(cdp, { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 });
    const partnerAfterShiftLeft = await cdp.evalJs(`document.getElementById('target-input')?.value`);
    assert.equal(partnerAfterShiftLeft, ((partnerCents - 100) / 100).toFixed(2), 'R2 P2-1 partner: slider Shift+ArrowLeft must step -1.00 USDC');

    // P1-7: Leave /partner/ completely idle past the 4s synthetic session expiry -> MUST auto-render Quote expired
    await waitForCondition(
      cdp,
      `document.getElementById('verdict-figure')?.textContent?.trim() === 'Quote expired' && document.getElementById('target-input')?.disabled === true`,
      7000,
    );

    cdp.off('Fetch.requestPaused', onPartnerFetch);
    await cdp.send('Fetch.disable');

    for (const [w, h] of viewports) {
      await setViewport(cdp, w, h);
      const pm = await cdp.evalJs(`({
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        cspCount: window.__cspViolations.length
      })`);
      assert.equal(pm.overflow, 0, `/partner/ overflow at ${w}x${h}: ${pm.overflow}px`);
      assert.equal(pm.cspCount, 0, `CSP violation on /partner/ at ${w}x${h}`);
    }

    assert.deepEqual(consoleErrors, [], `Unexpected console errors observed: ${JSON.stringify(consoleErrors)}`);
    assert.deepEqual(pageExceptions, [], `Page exceptions observed: ${JSON.stringify(pageExceptions)}`);

    console.log('Local Chrome CDP E2E PASSED (local dist/ 127.0.0.1 only):');
    console.log(' - NOT RUN locally: post-deploy L01 (deployed origin), WebKit, and live Partner JWT auth (L08)');
    console.log(` - Live single-pair (0.1 BNB -> USDC) flow verified (${reqsBeforeEdit} initial provider requests, 0 on target edits/slider/drag/IME/reset)`);
    console.log(` - Gap -> Crossing flip verified (${gapState.targetVal} -> ${crossingState.targetVal}); real CTM magnification: ${magObservations.join(', ')}`);
    console.log(` - R2 P1-1 Reset axis recovery verified (999999999999.99 -> Reset restores target ${gapState.targetVal}, axis ${desktopAfterReset.axisText}, slider max ${desktopAfterReset.sliderMax}, 0 requests)`);
    console.log(` - R2 P2-1 Slider keyboard verified (Shift+ArrowLeft/Right/Up/Down ±1.00 USDC with no double step, Enter commit, Escape revert, 0 requests)`);
    console.log(` - P1-3 proof <details> + focus persisted across >=2 ticks; P1-4 drag outside SVG committed; P1-5 IME verified`);
    console.log(` - 429 cooldown verified: initial tokens (Retry-After=2 & 60s fallback) + diagnostic basic/advanced probes (0 calls before expiry, 1 manual call after)`);
    console.log(` - R3 P1-1 delayed probes (1.2s basic 401 & advanced 429) lock Return to public quote/cross-controls (0 forced calls), clear busy cleanly on finish/reopen, and abort cleanly on mid-flight Clear session`);
    console.log(` - /partner/ local synthetic-session / empty-balance / public-dry UI test (not live Partner JWT): hygiene, IME/slider/reset-axis, idle expiry auto-lock`);
    console.log(` - P2-1 360x800 mobile labels >=12px & 999999999999.99 fits; P2-2 140ms/180ms motion & 0ms reduced-motion verified`);
    console.log(` - P2-5 receipt bottom ${receiptMetrics.lastRequiredBottom.toFixed(1)}px <= 900px at 1440x900; Scope footer ${footerLines} lines`);
    console.log(` - 0 unexpected console errors (${expected401Logs.length} expected keyless 401 probe log(s), ${expected429Logs.length} synthetic 429 test log(s)), 0 page exceptions, 0 CSP violations, 0 cookies/storage`);
    console.log(' - Evidence screenshots captured to docs/evidence/01-gap.png, 02-crossing.png, 03-receipt.png');
  } finally {
    if (cdp) {
      try {
        await cdp.close();
      } catch {
        // ignore
      }
    }
    if (chromeProc && !chromeProc.killed) {
      chromeProc.kill();
    }
    server.close();
    try {
      rmSync(tempProfile, { recursive: true, force: true });
    } catch {
      // ignore Windows transient lock after kill
    }
  }
}

main().catch((err) => {
  console.error('CDP E2E FAILED:', err);
  process.exit(1);
});
