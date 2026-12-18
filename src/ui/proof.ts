import {
  CANONICAL_DECIMALS,
  formatAtomicExact,
} from '../domain/amount.ts';
import type { CoverDecision, FreshnessStatus } from '../domain/cover.ts';
import { buildLocalLimitOrderPreview } from '../domain/order-preview.ts';
import { DEFAULT_RETRY_AFTER_SEC } from '../net/policy.ts';
import type { AccessProbeOutcome } from '../net/quote.ts';
import type { EmptyIntentSimulationSummary } from '../net/rpc.ts';
import type { PrivateBalanceSnapshot } from '../net/session.ts';
import type { VerifiedQuote, VerifiedTokenCatalog } from '../net/validate.ts';

export interface ProofViewModel {
  readonly balance: PrivateBalanceSnapshot | null;
  readonly balanceError: string | null;
  readonly simulation: EmptyIntentSimulationSummary | null;
  readonly simulationError: string | null;
  readonly quote: VerifiedQuote | null;
  readonly quoteError: string | null;
  readonly advancedProbe: AccessProbeOutcome | null;
  readonly basicProbe: AccessProbeOutcome | null;
  readonly catalog: VerifiedTokenCatalog | null;
  readonly decision: CoverDecision;
  readonly freshness: FreshnessStatus | null;
  readonly targetEditNetworkRequests: number;
  readonly isPartnerPage: boolean;
  readonly activeQuoteMode: 'public' | 'basic' | 'advanced';
  readonly basicRetryRemainingSec?: number;
  readonly advancedRetryRemainingSec?: number;
  readonly publicRetryRemainingSec?: number;
  readonly basicProbeBusy?: boolean;
  readonly advancedProbeBusy?: boolean;
  readonly flowLoading?: boolean;
}

export type DiagnosticProbeKind = 'basic' | 'advanced';

export interface ActiveDiagnosticProbe {
  readonly kind: DiagnosticProbeKind;
  readonly seq: number;
  readonly signal: AbortSignal;
}

export class DiagnosticProbeTracker {
  private readonly slots: Record<
    DiagnosticProbeKind,
    { seq: number; busy: boolean; controller: AbortController | null }
  > = {
    basic: { seq: 0, busy: false, controller: null },
    advanced: { seq: 0, busy: false, controller: null },
  };

  isBusy(kind?: DiagnosticProbeKind): boolean {
    if (kind) return this.slots[kind].busy;
    return this.slots.basic.busy || this.slots.advanced.busy;
  }

  getSequence(kind: DiagnosticProbeKind): number {
    return this.slots[kind].seq;
  }

  begin(kind: DiagnosticProbeKind): ActiveDiagnosticProbe | null {
    if (this.isBusy()) return null;
    const slot = this.slots[kind];
    slot.seq += 1;
    slot.busy = true;
    const controller = new AbortController();
    slot.controller = controller;
    return { kind, seq: slot.seq, signal: controller.signal };
  }

  isCurrent(kind: DiagnosticProbeKind, seq: number): boolean {
    const slot = this.slots[kind];
    return slot.seq === seq && slot.busy;
  }

  finish(kind: DiagnosticProbeKind, seq: number): boolean {
    const slot = this.slots[kind];
    if (slot.seq !== seq) return false;
    slot.busy = false;
    slot.controller = null;
    return true;
  }

  abortAll(): void {
    for (const kind of ['basic', 'advanced'] as const) {
      const slot = this.slots[kind];
      slot.seq += 1;
      const controller = slot.controller;
      slot.controller = null;
      slot.busy = false;
      if (controller) {
        controller.abort();
      }
    }
  }
}

export class DiagnosticCooldownTracker {
  private readonly blockedUntilMs: Record<DiagnosticProbeKind, number> = {
    basic: 0,
    advanced: 0,
  };

  block(
    kind: DiagnosticProbeKind,
    retryAfterSeconds: number | null | undefined,
    nowMs: number = Date.now(),
  ): number {
    const secs =
      typeof retryAfterSeconds === 'number' &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds > 0
        ? retryAfterSeconds
        : DEFAULT_RETRY_AFTER_SEC;
    const until = nowMs + secs * 1000;
    if (until > this.blockedUntilMs[kind]) {
      this.blockedUntilMs[kind] = until;
    }
    return this.blockedUntilMs[kind];
  }

  getBlockedUntilMs(kind: DiagnosticProbeKind): number {
    return this.blockedUntilMs[kind];
  }

  getRemainingSec(kind: DiagnosticProbeKind, nowMs: number = Date.now()): number {
    const until = this.blockedUntilMs[kind];
    if (until <= nowMs) {
      if (until !== 0) {
        this.blockedUntilMs[kind] = 0;
      }
      return 0;
    }
    return Math.ceil((until - nowMs) / 1000);
  }

  isBlocked(kind: DiagnosticProbeKind, nowMs: number = Date.now()): boolean {
    return this.getRemainingSec(kind, nowMs) > 0;
  }

  clear(kind?: DiagnosticProbeKind): void {
    if (kind) {
      this.blockedUntilMs[kind] = 0;
    } else {
      this.blockedUntilMs.basic = 0;
      this.blockedUntilMs.advanced = 0;
    }
  }
}

export interface ProofDiagnosticButtonState {
  readonly basicRemainingSec: number;
  readonly advancedRemainingSec: number;
  readonly publicRemainingSec?: number;
  readonly basicBusy?: boolean;
  readonly advancedBusy?: boolean;
  readonly flowLoading?: boolean;
}

export interface ProofPanelActions {
  readonly onCheckBasicAccess?: () => void;
  readonly onSwitchQuoteMode?: (mode: 'public' | 'advanced') => void;
  readonly onConnectWallet?: () => void;
  readonly onCopyAnonymousSummary: (summaryText: string) => Promise<boolean>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendRow(
  dl: HTMLDListElement,
  term: string,
  value: string,
  mono = false,
  dataAttr?: [string, string],
): HTMLElement {
  const dt = el('dt', undefined, term);
  const dd = el('dd', mono ? 'mono-value' : undefined, value);
  if (dataAttr) {
    dd.setAttribute(dataAttr[0], dataAttr[1]);
  }
  dl.appendChild(dt);
  dl.appendChild(dd);
  return dd;
}

function truncateHash(hash: string): string {
  if (hash.length <= 20) return hash;
  return `${hash.slice(0, 12)}…${hash.slice(-6)}`;
}

export function formatFreshnessText(freshness: FreshnessStatus): string {
  const secs = Math.ceil(freshness.remainingMs / 1000);
  return freshness.fresh
    ? `${secs}s remaining (90s policy)`
    : `Expired (${freshness.reason ?? 'stale'})`;
}

// Surgical 1-second freshness updater: updates ONLY the remaining-seconds text node,
// preserving <details> open state and keyboard focus inside the proof panel (P1-3).
export function updateProofFreshnessText(
  container: HTMLElement,
  freshness: FreshnessStatus | null,
): boolean {
  if (!freshness) return false;
  const node = container.querySelector<HTMLElement>('[data-freshness-value="true"]');
  if (!node) return false;
  node.textContent = formatFreshnessText(freshness);
  return true;
}

function applyBasicButtonState(
  btn: HTMLButtonElement,
  remainingSec: number,
  busy: boolean,
  lockedByOther: boolean,
): void {
  if (busy) {
    btn.disabled = true;
    btn.textContent = 'Checking basic access…';
  } else if (remainingSec > 0) {
    btn.disabled = true;
    btn.textContent = `Retry basic access in ${remainingSec}s`;
  } else if (lockedByOther) {
    btn.disabled = true;
    btn.textContent = 'Check basic access';
  } else {
    btn.disabled = false;
    btn.textContent = 'Check basic access';
  }
}

function applyAdvancedButtonState(
  btn: HTMLButtonElement,
  remainingSec: number,
  busy: boolean,
  idleLabel: string,
  lockedByOther: boolean,
): void {
  if (busy) {
    btn.disabled = true;
    btn.textContent = 'Requesting confidential quote…';
  } else if (remainingSec > 0) {
    btn.disabled = true;
    btn.textContent = `Retry confidential quote in ${remainingSec}s`;
  } else if (lockedByOther) {
    btn.disabled = true;
    btn.textContent = idleLabel;
  } else {
    btn.disabled = false;
    btn.textContent = idleLabel;
  }
}

function applyPublicButtonState(
  btn: HTMLButtonElement,
  remainingSec: number,
  locked: boolean,
): void {
  if (remainingSec > 0) {
    btn.disabled = true;
    btn.textContent = `Retry public quote in ${remainingSec}s`;
  } else if (locked) {
    btn.disabled = true;
    btn.textContent = 'Return to public quote';
  } else {
    btn.disabled = false;
    btn.textContent = 'Return to public quote';
  }
}

// Surgical diagnostic cooldown updater: mutates only button disabled/label state
// without replacing proof DOM nodes or disturbing open disclosures/focus.
export function updateProofDiagnosticCooldowns(
  container: HTMLElement,
  diag: ProofDiagnosticButtonState,
): void {
  const basicBusy = Boolean(diag.basicBusy);
  const advancedBusy = Boolean(diag.advancedBusy);
  const flowLoading = Boolean(diag.flowLoading);
  const flowLocked = basicBusy || advancedBusy || flowLoading;
  const publicRemainingSec = diag.publicRemainingSec ?? 0;

  const basicBtn = container.querySelector<HTMLButtonElement>('[data-diagnostic-btn="basic"]');
  if (basicBtn) {
    applyBasicButtonState(basicBtn, diag.basicRemainingSec, basicBusy, advancedBusy || flowLoading);
  }
  const advBtn = container.querySelector<HTMLButtonElement>('[data-diagnostic-btn="advanced"]');
  if (advBtn) {
    const idleLabel = advBtn.getAttribute('data-idle-label') || 'Try confidential quote';
    applyAdvancedButtonState(
      advBtn,
      diag.advancedRemainingSec,
      advancedBusy,
      idleLabel,
      basicBusy || flowLoading,
    );
  }
  const pubBtn = container.querySelector<HTMLButtonElement>('[data-diagnostic-btn="public"]');
  if (pubBtn) {
    applyPublicButtonState(pubBtn, publicRemainingSec, flowLocked);
  }
  const walletBtn = container.querySelector<HTMLButtonElement>('[data-focus-key="connect-wallet"]');
  if (walletBtn) {
    walletBtn.disabled = flowLocked || publicRemainingSec > 0;
  }
}

// T60: Anonymous summary contains ONLY the 3 high-level states & verification booleans.
// Zero identifiers, zero amounts, zero hashes, zero session tokens, zero keys.
export function buildAnonymousSummary(vm: ProofViewModel): string {
  const balanceStatus = vm.balance
    ? 'verified (private balance read)'
    : 'unavailable';
  const simStatus = vm.simulation?.verified
    ? 'verified (empty intent simulated)'
    : 'not verified';
  const quoteStatus = vm.quote?.signatureVerified
    ? `verified (${vm.quote.confidentiality} dry quote)`
    : 'unavailable';
  const accessStatus = vm.advancedProbe
    ? vm.advancedProbe.kind === 'partner_access_required'
      ? 'HTTP 401 (partner access required)'
      : vm.advancedProbe.kind === 'verified_quote'
        ? 'verified'
        : `HTTP ${vm.advancedProbe.httpStatus ?? 'error'}`
    : 'not checked';

  return [
    'Unposted anonymous check summary',
    `Account balance read: ${balanceStatus}`,
    `Public verifier simulation: ${simStatus}`,
    `Signed quote: ${quoteStatus}`,
    `Advanced access check: ${accessStatus}`,
    `Target adjustment requests: ${vm.targetEditNetworkRequests}`,
  ].join('\n');
}

export function clearProofPanel(container: HTMLElement): void {
  if (typeof container.querySelectorAll === 'function') {
    for (const det of container.querySelectorAll<HTMLDetailsElement>('details[data-disclosure]')) {
      det.open = false;
    }
    for (const feedback of container.querySelectorAll<HTMLElement>('.copy-feedback, [role="status"]')) {
      feedback.textContent = '';
    }
  }
  container.replaceChildren();
}

export function renderProofPanel(
  container: HTMLElement,
  vm: ProofViewModel,
  actions: ProofPanelActions,
): void {
  // Capture open disclosures and focused element inside proofPanel before re-rendering
  const openDisclosures = new Set<string>();
  for (const det of container.querySelectorAll<HTMLDetailsElement>('details[data-disclosure]')) {
    const key = det.getAttribute('data-disclosure');
    if (key && det.open) {
      openDisclosures.add(key);
    }
  }
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  const activeFocusKey =
    activeEl instanceof HTMLElement && container.contains(activeEl)
      ? activeEl.getAttribute('data-focus-key')
      : null;

  const frag = document.createDocumentFragment();
  const decimals = vm.catalog?.usdc.decimals ?? CANONICAL_DECIMALS;
  const grid = el('div', 'proof-grid');
  grid.setAttribute('data-receipt-grid', 'true');

  // 1. Account & Private Balance (strictly first per spec §4 line 120)
  const secAccount = el('section', 'proof-section');
  secAccount.appendChild(el('h2', 'proof-heading', '1. Account & private balance'));
  const dlAccount = el('dl', 'proof-list');

  if (vm.balance) {
    appendRow(
      dlAccount,
      'Session type',
      vm.balance.mode === 'wallet' ? 'Wallet session (ERC-191)' : 'Ephemeral tab session (Ed25519)',
    );
    appendRow(
      dlAccount,
      'Token refresh',
      vm.balance.refreshedBeforeRead ? 'Refreshed before reading balances' : 'Active session',
    );
    appendRow(
      dlAccount,
      'Exact private USDC',
      `${formatAtomicExact(vm.balance.availableAtomic, decimals, { trimTrailingZeros: false })} USDC`,
      true,
    );
    appendRow(
      dlAccount,
      'Observed at',
      new Date(vm.balance.observedAtMs).toISOString(),
      true,
    );
  } else {
    appendRow(
      dlAccount,
      'Balance status',
      vm.balanceError ?? 'Private balance unavailable',
    );
  }

  if (vm.decision.combinedAtomic !== null && vm.decision.targetAtomic !== null) {
    if (vm.decision.status === 'already_covered' && vm.decision.privateSurplusAtomic !== null) {
      appendRow(
        dlAccount,
        'Private surplus (P − T)',
        `${formatAtomicExact(vm.decision.privateSurplusAtomic, decimals, { trimTrailingZeros: true })} USDC`,
        true,
      );
      appendRow(
        dlAccount,
        'Combined surplus (C − T)',
        vm.decision.deltaAtomic !== null
          ? `${formatAtomicExact(vm.decision.deltaAtomic, decimals, { trimTrailingZeros: true })} USDC`
          : '—',
        true,
      );
    } else {
      appendRow(
        dlAccount,
        'Exact difference',
        vm.decision.deltaAtomic !== null
          ? `${formatAtomicExact(vm.decision.deltaAtomic, decimals, { trimTrailingZeros: true })} USDC`
          : '—',
        true,
      );
    }
  }

  appendRow(
    dlAccount,
    'Target edit requests',
    `${vm.targetEditNetworkRequests} outbound HTTP requests since snapshot`,
  );

  if (vm.freshness) {
    appendRow(
      dlAccount,
      'Freshness window',
      formatFreshnessText(vm.freshness),
      false,
      ['data-freshness-value', 'true'],
    );
  }

  secAccount.appendChild(dlAccount);
  grid.appendChild(secAccount);

  // 2. Public Verifier Empty-Intent Simulation (strictly second)
  const secSim = el('section', 'proof-section');
  secSim.appendChild(el('h2', 'proof-heading', '2. Empty-intent simulation'));
  const dlSim = el('dl', 'proof-list');

  if (vm.simulation) {
    appendRow(dlSim, 'Status', 'Empty intent simulated (key A)');
    appendRow(
      dlSim,
      'DIP-4 event',
      `intents_executed matched${vm.simulation.version ? ` (v${vm.simulation.version})` : ''}`,
    );
    appendRow(dlSim, 'Intent hash', truncateHash(vm.simulation.intentHash), true);
    appendRow(dlSim, 'Contract salt', vm.simulation.saltUsed, true);
  } else {
    appendRow(dlSim, 'Status', vm.simulationError ?? 'Not yet simulated');
  }
  secSim.appendChild(dlSim);
  grid.appendChild(secSim);

  // 3. Signed Quote & Access Status (strictly third)
  const secQuote = el('section', 'proof-section');
  secQuote.appendChild(el('h2', 'proof-heading', '3. Signed quote & access'));
  const dlQuote = el('dl', 'proof-list');

  if (vm.quote) {
    appendRow(
      dlQuote,
      'Signature',
      'Verified against fixed SDK manager public key',
    );
    appendRow(
      dlQuote,
      'Quote mode',
      `${vm.quote.confidentiality} (${vm.quote.modeSource})`,
    );
    appendRow(dlQuote, 'Dry run', 'dry: true, zero deposit address');
    appendRow(
      dlQuote,
      'Exact minOut',
      `${formatAtomicExact(vm.quote.minAmountOutAtomic, decimals, { trimTrailingZeros: false })} USDC`,
      true,
    );
    appendRow(dlQuote, 'Timestamp', vm.quote.timestampIso, true);
    appendRow(dlQuote, 'Quote hash', truncateHash(vm.quote.quoteHash), true);
  } else {
    appendRow(dlQuote, 'Quote status', vm.quoteError ?? 'Quote unavailable');
  }

  if (vm.advancedProbe) {
    appendRow(dlQuote, 'Advanced access', vm.advancedProbe.summary, false, [
      'data-receipt-last-required',
      'true',
    ]);
  }
  if (vm.basicProbe) {
    appendRow(dlQuote, 'Basic access', vm.basicProbe.summary);
  }

  secQuote.appendChild(dlQuote);
  grid.appendChild(secQuote);
  frag.appendChild(grid);

  // Secondary proof actions (diagnostic & anonymous summary copy)
  const actionRow = el('div', 'proof-actions');

  const copyBtn = el('button', 'secondary-btn', 'Copy anonymous summary');
  copyBtn.type = 'button';
  copyBtn.setAttribute('data-focus-key', 'copy-summary');
  const copyFeedback = el('span', 'copy-feedback');
  copyFeedback.setAttribute('role', 'status');

  copyBtn.addEventListener('click', () => {
    const summary = buildAnonymousSummary(vm);
    void actions.onCopyAnonymousSummary(summary).then((ok) => {
      if (!copyFeedback.isConnected) return;
      copyFeedback.textContent = ok
        ? 'Anonymous summary copied (zero amounts or IDs).'
        : 'Clipboard unavailable in this browser context.';
    });
  });
  actionRow.appendChild(copyBtn);

  const basicBusy = Boolean(vm.basicProbeBusy);
  const advancedBusy = Boolean(vm.advancedProbeBusy);
  const flowLoading = Boolean(vm.flowLoading);
  const flowLocked = basicBusy || advancedBusy || flowLoading;
  const publicRemainingSec = vm.publicRetryRemainingSec ?? 0;

  if (!vm.isPartnerPage && actions.onCheckBasicAccess) {
    const basicBtn = el('button', 'secondary-btn', 'Check basic access');
    basicBtn.type = 'button';
    basicBtn.setAttribute('data-focus-key', 'check-basic');
    basicBtn.setAttribute('data-diagnostic-btn', 'basic');
    applyBasicButtonState(
      basicBtn,
      vm.basicRetryRemainingSec ?? 0,
      basicBusy,
      advancedBusy || flowLoading,
    );
    basicBtn.addEventListener('click', actions.onCheckBasicAccess);
    actionRow.appendChild(basicBtn);
  }

  if (!vm.isPartnerPage && actions.onSwitchQuoteMode) {
    if (vm.activeQuoteMode === 'public') {
      const switchBtn = el('button', 'secondary-btn', 'Try confidential quote');
      switchBtn.type = 'button';
      switchBtn.setAttribute('data-focus-key', 'switch-mode');
      switchBtn.setAttribute('data-diagnostic-btn', 'advanced');
      switchBtn.setAttribute('data-idle-label', 'Try confidential quote');
      applyAdvancedButtonState(
        switchBtn,
        vm.advancedRetryRemainingSec ?? 0,
        advancedBusy,
        'Try confidential quote',
        basicBusy || flowLoading,
      );
      switchBtn.addEventListener('click', () => actions.onSwitchQuoteMode?.('advanced'));
      actionRow.appendChild(switchBtn);
    } else {
      if (!vm.quote) {
        const retryAdvBtn = el('button', 'secondary-btn', 'Retry confidential quote');
        retryAdvBtn.type = 'button';
        retryAdvBtn.setAttribute('data-focus-key', 'retry-advanced');
        retryAdvBtn.setAttribute('data-diagnostic-btn', 'advanced');
        retryAdvBtn.setAttribute('data-idle-label', 'Retry confidential quote');
        applyAdvancedButtonState(
          retryAdvBtn,
          vm.advancedRetryRemainingSec ?? 0,
          advancedBusy,
          'Retry confidential quote',
          basicBusy || flowLoading,
        );
        retryAdvBtn.addEventListener('click', () => actions.onSwitchQuoteMode?.('advanced'));
        actionRow.appendChild(retryAdvBtn);
      }
      const switchBtn = el('button', 'secondary-btn', 'Return to public quote');
      switchBtn.type = 'button';
      switchBtn.setAttribute('data-focus-key', 'switch-mode');
      switchBtn.setAttribute('data-diagnostic-btn', 'public');
      applyPublicButtonState(switchBtn, publicRemainingSec, flowLocked);
      switchBtn.addEventListener('click', () => actions.onSwitchQuoteMode?.('public'));
      actionRow.appendChild(switchBtn);
    }
  }

  actionRow.appendChild(copyFeedback);
  frag.appendChild(actionRow);

  // 4. Local "Required limit" expander (pure local formula, zero network/send/copy buttons)
  const limitDetails = el('details', 'disclosure-block');
  limitDetails.setAttribute('data-disclosure', 'required-limit');
  if (openDisclosures.has('required-limit')) {
    limitDetails.open = true;
  }
  const limitSummary = el('summary', 'disclosure-summary', 'Required limit (local formula only)');
  limitSummary.setAttribute('data-focus-key', 'disclosure-required-limit');
  limitDetails.appendChild(limitSummary);
  const limitBody = el('div', 'disclosure-body');

  const requiredR = vm.decision.requiredFromLotAtomic;
  if (requiredR !== null && requiredR > 0n && vm.catalog) {
    const preview = buildLocalLimitOrderPreview({
      requiredUsdcAtomic: requiredR,
      baseAssetId: vm.catalog.bnb.assetId,
      quoteAssetId: vm.catalog.usdc.assetId,
      baseDecimals: vm.catalog.bnb.decimals,
      quoteDecimals: vm.catalog.usdc.decimals,
    });
    if (preview) {
      limitBody.appendChild(
        el(
          'p',
          undefined,
          `Required gross limit price for 0.1 BNB: ${preview.requiredPrice} USDC/BNB (rounded up at 8 decimals). Fees and partial fills are not guaranteed. POST /v0/orders is disabled in this app.`,
        ),
      );
      const pre = el(
        'pre',
        'schema-preview',
        JSON.stringify(preview.schemaOnly, null, 2),
      );
      limitBody.appendChild(pre);
    }
  } else {
    limitBody.appendChild(
      el(
        'p',
        undefined,
        'No limit order draft needed. Either the private balance already covers the target or no valid shortfall is active.',
      ),
    );
  }
  limitDetails.appendChild(limitBody);
  frag.appendChild(limitDetails);

  // 5. Collapsed "Use my account" expander (on main page only)
  if (!vm.isPartnerPage) {
    const acctDetails = el('details', 'disclosure-block');
    acctDetails.setAttribute('data-disclosure', 'use-account');
    if (openDisclosures.has('use-account')) {
      acctDetails.open = true;
    }
    const acctSummary = el('summary', 'disclosure-summary', 'Use my account or partner key');
    acctSummary.setAttribute('data-focus-key', 'disclosure-use-account');
    acctDetails.appendChild(acctSummary);
    const acctBody = el('div', 'disclosure-body');

    acctBody.appendChild(
      el(
        'p',
        undefined,
        'Optional: sign one empty read-only intent with your browser EVM wallet (ERC-191) to read your real confidential USDC balance. Session tokens are kept in tab memory only, sent to 1Click for authentication, refresh, and balance reads, and expire automatically. Your reserve target never leaves this tab.',
      ),
    );

    const acctActions = el('div', 'proof-actions');
    if (actions.onConnectWallet) {
      const walletBtn = el('button', 'secondary-btn', 'Connect EVM wallet (read-only)');
      walletBtn.type = 'button';
      walletBtn.setAttribute('data-focus-key', 'connect-wallet');
      walletBtn.disabled = flowLocked || publicRemainingSec > 0;
      walletBtn.addEventListener('click', actions.onConnectWallet);
      acctActions.appendChild(walletBtn);
    }

    const partnerLink = el('a', 'inline-link', 'Open isolated Partner JWT dry check');
    partnerLink.href = '/partner/';
    partnerLink.target = '_blank';
    partnerLink.rel = 'noopener noreferrer';
    partnerLink.setAttribute('data-focus-key', 'partner-link');
    acctActions.appendChild(partnerLink);

    acctBody.appendChild(acctActions);
    acctDetails.appendChild(acctBody);
    frag.appendChild(acctDetails);
  }

  container.replaceChildren(frag);

  if (activeFocusKey) {
    const restored = container.querySelector<HTMLElement>(`[data-focus-key="${activeFocusKey}"]`);
    restored?.focus();
  }
}
