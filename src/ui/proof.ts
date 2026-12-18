import {
  CANONICAL_DECIMALS,
  formatAtomicExact,
} from '../domain/amount.ts';
import type { CoverDecision, FreshnessStatus } from '../domain/cover.ts';
import { buildLocalLimitOrderPreview } from '../domain/order-preview.ts';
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

function appendRow(dl: HTMLDListElement, term: string, value: string, mono = false): void {
  const dt = el('dt', undefined, term);
  const dd = el('dd', mono ? 'mono-value' : undefined, value);
  dl.appendChild(dt);
  dl.appendChild(dd);
}

function truncateHash(hash: string): string {
  if (hash.length <= 20) return hash;
  return `${hash.slice(0, 12)}…${hash.slice(-6)}`;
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

export function renderProofPanel(
  container: HTMLElement,
  vm: ProofViewModel,
  actions: ProofPanelActions,
): void {
  const frag = document.createDocumentFragment();
  const decimals = vm.catalog?.usdc.decimals ?? CANONICAL_DECIMALS;
  const grid = el('div', 'proof-grid');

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
    appendRow(
      dlAccount,
      'Exact difference',
      vm.decision.deltaAtomic !== null
        ? `${formatAtomicExact(vm.decision.deltaAtomic, decimals, { trimTrailingZeros: true })} USDC`
        : '—',
      true,
    );
  }

  appendRow(
    dlAccount,
    'Target edit requests',
    `${vm.targetEditNetworkRequests} outbound HTTP requests since snapshot`,
  );

  if (vm.freshness) {
    const secs = Math.ceil(vm.freshness.remainingMs / 1000);
    appendRow(
      dlAccount,
      'Freshness window',
      vm.freshness.fresh ? `${secs}s remaining (90s policy)` : `Expired (${vm.freshness.reason ?? 'stale'})`,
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
    appendRow(dlQuote, 'Advanced access', vm.advancedProbe.summary);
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
  const copyFeedback = el('span', 'copy-feedback');
  copyFeedback.setAttribute('role', 'status');

  copyBtn.addEventListener('click', () => {
    const summary = buildAnonymousSummary(vm);
    void actions.onCopyAnonymousSummary(summary).then((ok) => {
      copyFeedback.textContent = ok
        ? 'Anonymous summary copied (zero amounts or IDs).'
        : 'Clipboard unavailable in this browser context.';
    });
  });
  actionRow.appendChild(copyBtn);

  if (!vm.isPartnerPage && actions.onCheckBasicAccess) {
    const basicBtn = el('button', 'secondary-btn', 'Check basic access');
    basicBtn.type = 'button';
    basicBtn.addEventListener('click', actions.onCheckBasicAccess);
    actionRow.appendChild(basicBtn);
  }

  if (!vm.isPartnerPage && actions.onSwitchQuoteMode) {
    const nextMode = vm.activeQuoteMode === 'public' ? 'advanced' : 'public';
    const switchLabel =
      nextMode === 'advanced'
        ? 'Try confidential quote'
        : 'Return to public quote';
    const switchBtn = el('button', 'secondary-btn', switchLabel);
    switchBtn.type = 'button';
    switchBtn.addEventListener('click', () => actions.onSwitchQuoteMode?.(nextMode));
    actionRow.appendChild(switchBtn);
  }

  actionRow.appendChild(copyFeedback);
  frag.appendChild(actionRow);

  // 4. Local "Required limit" expander (pure local formula, zero network/send/copy buttons)
  const limitDetails = el('details', 'disclosure-block');
  const limitSummary = el('summary', 'disclosure-summary', 'Required limit (local formula only)');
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
    const acctSummary = el('summary', 'disclosure-summary', 'Use my account or partner key');
    acctDetails.appendChild(acctSummary);
    const acctBody = el('div', 'disclosure-body');

    acctBody.appendChild(
      el(
        'p',
        undefined,
        'Optional: sign one empty read-only intent with your browser EVM wallet (ERC-191) to read your real confidential USDC balance. Access tokens expire automatically and never leave this tab.',
      ),
    );

    const acctActions = el('div', 'proof-actions');
    if (actions.onConnectWallet) {
      const walletBtn = el('button', 'secondary-btn', 'Connect EVM wallet (read-only)');
      walletBtn.type = 'button';
      walletBtn.addEventListener('click', actions.onConnectWallet);
      acctActions.appendChild(walletBtn);
    }

    const partnerLink = el('a', 'inline-link', 'Open isolated Partner JWT dry check');
    partnerLink.href = '/partner/';
    partnerLink.target = '_blank';
    partnerLink.rel = 'noopener noreferrer';
    acctActions.appendChild(partnerLink);

    acctBody.appendChild(acctActions);
    acctDetails.appendChild(acctBody);
    frag.appendChild(acctDetails);
  }

  container.replaceChildren(frag);
}
