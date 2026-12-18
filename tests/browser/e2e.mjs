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
        if (text.includes('429') && url.includes('1click.chaindefuser.com/v0/tokens')) {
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
        const axisText = document.querySelector('.ruler-mobile-scale span:last-child')?.textContent || document.querySelectorAll('.ruler-svg text')[1]?.textContent || '50 USDC';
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

        // P2-1: Max 15-char input 999999999999.99 fits without horizontal clipping inside input or document
        const maxInputCheck = await cdp.evalJs(`(() => {
          const inp = document.getElementById('target-input');
          inp.focus();
          inp.value = '999999999999.99';
          inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
          const res = {
            clientWidth: inp.clientWidth,
            scrollWidth: inp.scrollWidth,
            docOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
          };
          document.getElementById('reset-target-btn').click();
          return res;
        })()`);
        assert.ok(
          maxInputCheck.scrollWidth <= maxInputCheck.clientWidth + 1,
          `P2-1: max input clipped at 360x800 (scrollWidth=${maxInputCheck.scrollWidth} > clientWidth=${maxInputCheck.clientWidth})`,
        );
        assert.equal(maxInputCheck.docOverflow, 0, `P2-1: max input caused horizontal overflow at 360x800`);
      }
    }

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

    // P1-7 & P1-5 on /partner/: Fulfill auth/refresh with 2s expiresIn + real SDK-signed quote for matching deadline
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
          // 2-second session lifetime so P1-7 idle expiry triggers deterministically in ~2.2s
          body: b64Json({ accessToken: 'test-access-2', expiresIn: 2 }),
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

    // P1-5 on /partner/: IME isComposing deferred, Enter commits, Escape reverts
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
      return { before, during, after, reverted: inp.value, jwtCleared: document.getElementById('partner-jwt-input').value === '' };
    })()`);
    assert.equal(partnerIme.during, partnerIme.before, 'P1-5 partner: IME must not flip verdict early');
    assert.equal(partnerIme.after, 'Lot covers target', 'P1-5 partner: compositionend must update verdict');
    assert.equal(partnerIme.reverted, '20.00', 'P1-5 partner: Enter commit + Escape revert must work');
    assert.equal(partnerIme.jwtCleared, true);

    // P1-7: Leave /partner/ completely idle past the 2s session expiry -> MUST auto-render Quote expired
    await waitForCondition(
      cdp,
      `document.getElementById('verdict-figure')?.textContent?.trim() === 'Quote expired' && document.getElementById('target-input')?.disabled === true`,
      4500,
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

    console.log('Local Chrome CDP E2E PASSED (local dist/ 127.0.0.1; deployed L01 & WebKit verified separately):');
    console.log(` - Live single-pair (0.1 BNB -> USDC) flow verified (${reqsBeforeEdit} initial provider requests, 0 on target edits/drag/IME/reset)`);
    console.log(` - Gap -> Crossing flip verified (${gapState.targetVal} -> ${crossingState.targetVal}); real CTM magnification: ${magObservations.join(', ')}`);
    console.log(` - P1-3 proof <details> + focus persisted across >=2 ticks; P1-4 drag outside SVG committed; P1-5 IME + partner Enter/Escape verified`);
    console.log(` - P1-6 429 Retry-After=2 recovery (0 auto-refetch) & 60s fallback verified; P1-7 partner idle expiry auto-locked`);
    console.log(` - P2-1 360x800 mobile labels >=12px & 999999999999.99 fits; P2-2 140ms/180ms motion & 0ms reduced-motion verified`);
    console.log(` - P2-5 receipt bottom ${receiptMetrics.lastRequiredBottom.toFixed(1)}px <= 900px at 1440x900; Scope footer ${footerLines} lines`);
    console.log(` - 0 unexpected console errors (${expected401Logs.length} expected keyless 401 probe log(s), ${expected429Logs.length} synthetic 429 test log(s)), 0 page exceptions, 0 CSP violations, 0 cookies/storage`);
    console.log(' - Evidence screenshots written to docs/evidence/01-gap.png, 02-crossing.png, 03-receipt.png');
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
