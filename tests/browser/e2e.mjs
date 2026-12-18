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

  // Fetch page target WebSocket URL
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
    await new Promise((r) => setTimeout(r, 200));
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
  await new Promise((r) => setTimeout(r, 150));
}

async function capturePng(cdp, outputPath) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
  });
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(outputPath, Buffer.from(data, 'base64'));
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
        // Ignore expected HTTP 401 network log from intentional keyless Advanced quote probe
        const text = p.entry.text || '';
        const url = p.entry.url || '';
        if (text.includes('401') && url.includes('1click.chaindefuser.com/v0/quote')) {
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

    // Attach CSP violation observer on every document load
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__cspViolations = [];
        window.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
        });
      `,
    });

    // --- Navigate to / at 1440x900 ---
    await setViewport(cdp, 1440, 900);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await waitForCondition(cdp, `document.readyState === 'complete' && !!document.getElementById('primary-action-btn')`);

    // Check pre-click invariants
    const initialState = await cdp.evalJs(`({
      h1: document.getElementById('hero-heading')?.textContent?.trim(),
      btn: document.getElementById('primary-action-btn')?.textContent?.trim(),
      marginLeft: document.querySelector('.stage-main') ? parseFloat(getComputedStyle(document.querySelector('.stage-main')).paddingLeft) : 0,
      cookies: document.cookie,
      lsLen: localStorage.length,
      ssLen: sessionStorage.length
    })`);
    assert.equal(initialState.h1, 'Will one lot cover the reserve?');
    assert.equal(initialState.btn, 'Check one lot');
    assert.ok(initialState.marginLeft >= 112, `Expected >=112px margin at 1440px, got ${initialState.marginLeft}`);
    assert.equal(initialState.cookies, '');
    assert.equal(initialState.lsLen, 0);
    assert.equal(initialState.ssLen, 0);
    assert.equal(providerRequests.length, 0, 'Zero provider requests allowed before Check one lot');

    // --- L01 + L05 + L07 Live Browser Flow ---
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await waitForCondition(
      cdp,
      `document.getElementById('primary-action-btn')?.textContent?.trim() === 'Inspect proof' && !document.getElementById('ruler-stage').hidden`,
      25000,
    );
    await new Promise((r) => setTimeout(r, 300));

    // Verify Shot 1: The gap (K+u)
    const gapState = await cdp.evalJs(`({
      verdict: document.getElementById('verdict-figure')?.textContent?.trim(),
      evidence: document.getElementById('evidence-facts')?.textContent?.trim(),
      targetVal: document.getElementById('target-input')?.value,
      quoteVal: document.getElementById('metric-quote')?.textContent?.trim(),
      loupeCaption: document.getElementById('loupe-caption')?.textContent?.trim(),
      loupeHidden: document.getElementById('loupe-panel')?.hidden,
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
    })`);
    assert.match(gapState.verdict, /^Short by /);
    assert.match(gapState.evidence, /Private balance read/);
    assert.match(gapState.evidence, /Public quote signed/);
    assert.equal(gapState.loupeHidden, false, 'Dynamic magnified loupe must be visible at 1-cent boundary');
    assert.match(gapState.loupeCaption, /^Magnified detail · \d+× · \d+(?:\.\d{1,3})?–\d+(?:\.\d{1,3})? USDC$/);
    assert.equal(gapState.overflow, 0);

    // Capture Screenshot 01: The gap (1440x900)
    await capturePng(cdp, join(EVIDENCE_DIR, '01-gap.png'));

    // Record exact provider request count before target adjustment (L07)
    const reqsBeforeEdit = providerRequests.length;
    assert.ok(reqsBeforeEdit >= 5, `Expected live provider requests (tokens, salt, sim, auth, refresh, balances, quote, probe), got ${reqsBeforeEdit}`);

    // Step down 1 cent via ArrowDown keystroke on #target-input
    await cdp.evalJs(`
      const el = document.getElementById('target-input');
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    `);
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
    assert.equal(crossingState.quoteVal, gapState.quoteVal, 'Public minimum must stay unchanged');
    assert.notEqual(crossingState.targetVal, gapState.targetVal);
    assert.equal(crossingState.resetHidden, false);
    assert.equal(providerRequests.length, reqsBeforeEdit, 'L07: target step must send 0 network requests');

    // Capture Screenshot 02: The crossing (1440x900)
    await capturePng(cdp, join(EVIDENCE_DIR, '02-crossing.png'));

    // Open Inspect proof -> Capture Screenshot 03: The receipt (1440x900)
    await cdp.evalJs(`document.getElementById('primary-action-btn').click()`);
    await new Promise((r) => setTimeout(r, 200));

    const receiptText = await cdp.evalJs(`document.getElementById('proof-panel')?.textContent || ''`);
    assert.ok(receiptText.includes('1. Account & private balance'));
    assert.ok(receiptText.includes('2. Empty-intent simulation'));
    assert.ok(receiptText.includes('3. Signed quote & access'));
    assert.ok(receiptText.includes('0 outbound HTTP requests since snapshot'));
    assert.ok(receiptText.includes('Verified against fixed SDK manager public key'));

    await capturePng(cdp, join(EVIDENCE_DIR, '03-receipt.png'));

    // Tier 2 checks: expand Required limit, verify invalid input + Escape revert, Reset, all with 0 requests
    const tier2 = await cdp.evalJs(`(() => {
      const details = Array.from(document.querySelectorAll('#proof-panel details'));
      const limitDet = details.find(d => d.textContent.includes('Required limit'));
      if (limitDet) limitDet.open = true;
      const schemaText = limitDet?.querySelector('.schema-preview')?.textContent || '';

      // Invalid target input test
      const inp = document.getElementById('target-input');
      inp.value = '1e2';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const invalidFlag = inp.getAttribute('aria-invalid');

      // Escape reverts to last committed target
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const revertedVal = inp.value;

      // Reset restores initial K+u
      document.getElementById('reset-target-btn').click();
      const resetVal = inp.value;

      return { hasSchema: schemaText.includes('"orderType": "LIMIT"'), invalidFlag, revertedVal, resetVal };
    })()`);
    assert.equal(tier2.hasSchema, true);
    assert.equal(tier2.invalidFlag, 'true');
    assert.equal(tier2.revertedVal, crossingState.targetVal);
    assert.equal(tier2.resetVal, gapState.targetVal);
    assert.equal(providerRequests.length, reqsBeforeEdit, 'Local receipt/input/reset must send 0 network requests');

    // --- Responsive Viewport Sweep on / (1440x900, 1366x768, 390x844, 360x800) ---
    const viewports = [
      [1440, 900],
      [1366, 768],
      [390, 844],
      [360, 800],
    ];
    for (const [w, h] of viewports) {
      await setViewport(cdp, w, h);
      const metrics = await cdp.evalJs(`({
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        btnH: document.getElementById('primary-action-btn').getBoundingClientRect().height,
        inputH: document.getElementById('target-input').getBoundingClientRect().height,
        cspCount: window.__cspViolations.length
      })`);
      assert.equal(metrics.overflow, 0, `/ overflow at ${w}x${h}: ${metrics.overflow}px`);
      assert.ok(metrics.btnH >= 44, `Primary button <44px at ${w}x${h}: ${metrics.btnH}`);
      assert.ok(metrics.inputH >= 44, `Target input <44px at ${w}x${h}: ${metrics.inputH}`);
      assert.equal(metrics.cspCount, 0, `CSP violation on / at ${w}x${h}`);
    }

    // End session wipe verification (L07)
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

    // --- Isolated /partner/ Page Verification across all 4 viewports ---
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

    for (const [w, h] of viewports) {
      await setViewport(cdp, w, h);
      const pm = await cdp.evalJs(`({
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        cspCount: window.__cspViolations.length
      })`);
      assert.equal(pm.overflow, 0, `/partner/ overflow at ${w}x${h}: ${pm.overflow}px`);
      assert.equal(pm.cspCount, 0, `CSP violation on /partner/ at ${w}x${h}`);
    }

    assert.deepEqual(consoleErrors, [], `Console errors observed: ${JSON.stringify(consoleErrors)}`);
    assert.deepEqual(pageExceptions, [], `Page exceptions observed: ${JSON.stringify(pageExceptions)}`);

    console.log('Headless Chrome CDP E2E PASSED:');
    console.log(` - L01/L05/L07 live browser flow verified (${reqsBeforeEdit} initial provider requests, 0 on target edits/reset)`);
    console.log(` - Gap -> Crossing flip verified (${gapState.targetVal} -> ${crossingState.targetVal}, loupe "${gapState.loupeCaption}")`);
    console.log(' - 4 viewports (1440x900, 1366x768, 390x844, 360x800): 0px overflow on / and /partner/');
    console.log(' - 0 console errors, 0 page exceptions, 0 CSP violations, 0 cookies/storage');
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
    // Clean up temporary Chrome profile directory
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
