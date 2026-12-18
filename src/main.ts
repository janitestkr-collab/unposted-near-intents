import {
  CANONICAL_DECIMALS,
  centUnit,
  computeNiceAxisMax,
  formatCentEditable,
  formatCompactFigure,
  maxTargetAtomic,
  pow10,
} from './domain/amount.ts';
import {
  computeInitialSuggestedTarget,
  evaluateCover,
  evaluateFreshness,
  type CoverDecision,
  type FreshnessStatus,
} from './domain/cover.ts';
import {
  DEFAULT_RETRY_AFTER_SEC,
  NetworkPolicy,
  PolicyError,
  TOTAL_FLOW_TIMEOUT_MS,
} from './net/policy.ts';
import {
  fetchVerifiedTokens,
  probeConfidentialAccess,
  requestVerifiedQuote,
  type AccessProbeOutcome,
} from './net/quote.ts';
import {
  fetchIntentsSalt,
  simulateEmptyIntentWithKeyA,
  type EmptyIntentSimulationSummary,
} from './net/rpc.ts';
import {
  PrivateSessionManager,
  SessionError,
  type Eip1193Provider,
  type PrivateBalanceSnapshot,
} from './net/session.ts';
import type { VerifiedQuote, VerifiedTokenCatalog } from './net/validate.ts';
import {
  clearProofPanel,
  DiagnosticCooldownTracker,
  DiagnosticProbeTracker,
  renderProofPanel,
  updateProofDiagnosticCooldowns,
  updateProofFreshnessText,
  type DiagnosticProbeKind,
} from './ui/proof.ts';
import { CalibratedRulerView } from './ui/rule.ts';
import {
  applyTargetReset,
  attachResetButtonHandler,
  attachTargetInputHandlers,
  attachTargetSliderHandlers,
  computeExpandedAxisMax,
  computeSnapshotAxisMax,
  resetRangeSliderElement,
  resetTargetInputElement,
  syncRangeSliderToTarget,
  syncTargetInputWidth,
  type TargetInputHandle,
} from './ui/target-input.ts';

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

interface AppState {
  phase: 'idle' | 'loading' | 'ready' | 'error';
  loadingStep: string;
  catalog: VerifiedTokenCatalog | null;
  balance: PrivateBalanceSnapshot | null;
  balanceError: string | null;
  simulation: EmptyIntentSimulationSummary | null;
  simulationError: string | null;
  quote: VerifiedQuote | null;
  quoteError: string | null;
  advancedProbe: AccessProbeOutcome | null;
  basicProbe: AccessProbeOutcome | null;
  activeQuoteMode: 'public' | 'advanced';
  confidentialUnavailable: boolean;
  targetAtomic: bigint | null;
  initialSuggestedTarget: bigint | null;
  lastCommittedTarget: bigint | null;
  userHasEditedTarget: boolean;
  inputRaw: string;
  inputError: string | null;
  axisMaxAtomic: bigint;
  isDragging: boolean;
  proofOpen: boolean;
  retryBlockedUntilMs: number;
  freshness: FreshnessStatus | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeIndicatorSvg(kind: 'covered' | 'shortfall' | 'warning' | 'none'): SVGSVGElement | null {
  if (kind === 'none') return null;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');

  if (kind === 'covered') {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '5.5');
    circle.setAttribute('fill', 'currentColor');
    svg.appendChild(circle);
  } else if (kind === 'shortfall') {
    // Symmetrical non-color geometric notch mark (open diamond)
    const poly = document.createElementNS(SVG_NS, 'polygon');
    poly.setAttribute('points', '8,2 14,8 8,14 2,8');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', 'currentColor');
    poly.setAttribute('stroke-width', '2');
    svg.appendChild(poly);
  } else {
    const tri = document.createElementNS(SVG_NS, 'polygon');
    tri.setAttribute('points', '8,2 14.5,13 1.5,13');
    tri.setAttribute('fill', 'none');
    tri.setAttribute('stroke', 'currentColor');
    tri.setAttribute('stroke-width', '1.75');
    svg.appendChild(tri);
  }
  return svg;
}

function mustGet<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required element #${id}`);
  return node as T;
}

export function bootstrapMainApp(): void {
  const policy = new NetworkPolicy();
  const session = new PrivateSessionManager();

  const appMain = mustGet<HTMLElement>('app-main');
  const signOutBtn = mustGet<HTMLButtonElement>('sign-out-btn');
  const verdictRow = mustGet<HTMLElement>('verdict-row');
  const verdictIndicator = mustGet<HTMLElement>('verdict-indicator');
  const verdictFigure = mustGet<HTMLElement>('verdict-figure');
  const verdictSpare = mustGet<HTMLElement>('verdict-spare');
  const precheckBrief = mustGet<HTMLElement>('precheck-brief');
  const metricsLine = mustGet<HTMLElement>('metrics-line');
  const metricPrivate = mustGet<HTMLElement>('metric-private');
  const metricQuoteLabel = mustGet<HTMLElement>('metric-quote-label');
  const metricQuote = mustGet<HTMLElement>('metric-quote');
  const targetInput = mustGet<HTMLInputElement>('target-input');
  const resetTargetBtn = mustGet<HTMLButtonElement>('reset-target-btn');
  const sublineNote = mustGet<HTMLElement>('subline-note');
  const rulerStage = mustGet<HTMLElement>('ruler-stage');
  const rulerSvgHost = mustGet<HTMLElement>('ruler-svg-host');
  const targetSlider = mustGet<HTMLInputElement>('target-slider');
  const loupePanel = mustGet<HTMLElement>('loupe-panel');
  const loupeCaption = mustGet<HTMLElement>('loupe-caption');
  const loupeSvgHost = mustGet<HTMLElement>('loupe-svg-host');
  const liveAnnouncer = mustGet<HTMLElement>('live-announcer');
  const primaryActionBtn = mustGet<HTMLButtonElement>('primary-action-btn');
  const evidenceFacts = mustGet<HTMLElement>('evidence-facts');
  const evidencePrivacy = document.querySelector<HTMLElement>('.evidence-privacy');
  const proofPanel = mustGet<HTMLElement>('proof-panel');

  const state: AppState = {
    phase: 'idle',
    loadingStep: '',
    catalog: null,
    balance: null,
    balanceError: null,
    simulation: null,
    simulationError: null,
    quote: null,
    quoteError: null,
    advancedProbe: null,
    basicProbe: null,
    activeQuoteMode: 'public',
    confidentialUnavailable: false,
    targetAtomic: null,
    initialSuggestedTarget: null,
    lastCommittedTarget: null,
    userHasEditedTarget: false,
    inputRaw: '',
    inputError: null,
    axisMaxAtomic: computeNiceAxisMax(pow10(CANONICAL_DECIMALS)),
    isDragging: false,
    proofOpen: false,
    retryBlockedUntilMs: 0,
    freshness: null,
  };

  const diagnosticCooldowns = new DiagnosticCooldownTracker();
  const diagnosticProbes = new DiagnosticProbeTracker();
  let activeFlowController: AbortController | null = null;
  let freshnessTimer: number | null = null;
  let retryCountdownTimer: number | null = null;
  let retryUnblockTimer: number | null = null;
  const diagnosticTimers: Record<
    DiagnosticProbeKind,
    { interval: number | null; timeout: number | null }
  > = {
    basic: { interval: null, timeout: null },
    advanced: { interval: null, timeout: null },
  };
  let lastRenderedStale = false;
  let targetInputHandle: TargetInputHandle | null = null;

  const isAnyFlowOrProbeBusy = (): boolean =>
    state.phase === 'loading' || diagnosticProbes.isBusy();

  const abortPendingDiagnostics = (): void => {
    diagnosticProbes.abortAll();
  };

  const getDecimals = (): number => state.catalog?.usdc.decimals ?? CANONICAL_DECIMALS;

  const computeFreshnessNow = (nowMs: number = Date.now()): FreshnessStatus | null => {
    if (!state.quote || !state.balance) return null;
    return evaluateFreshness(
      {
        quoteTimestampMs: state.quote.timestampMs,
        quoteObservedAtMs: state.quote.observedAtMs,
        balanceObservedAtMs: state.balance.observedAtMs,
        requestDeadlineMs: state.quote.requestDeadlineMs,
        sessionExpiresAtMs: state.balance.sessionExpiresAtMs,
      },
      nowMs,
    );
  };

  const announcePolite = (decision: CoverDecision): void => {
    if (decision.status === 'shortfall') {
      liveAnnouncer.textContent = `${decision.headline}. ${decision.subline}`;
    } else if (decision.status === 'lot_covers_target') {
      const spare = decision.diffDisplay ? `${decision.diffDisplay.display} spare. ` : '';
      liveAnnouncer.textContent = `${decision.headline}. ${spare}${decision.subline}`;
    } else {
      liveAnnouncer.textContent = `${decision.headline}. ${decision.subline}`;
    }
  };

  const computeCombinedAtomic = (): bigint =>
    state.balance !== null && state.quote !== null
      ? state.balance.availableAtomic + state.quote.minAmountOutAtomic
      : state.quote?.minAmountOutAtomic ?? 0n;

  const expandAxisIfNeeded = (): void => {
    state.axisMaxAtomic = computeExpandedAxisMax(
      state.axisMaxAtomic,
      computeCombinedAtomic(),
      state.targetAtomic,
      getDecimals(),
    );
  };

  const applyTargetValue = (
    nextAtomic: bigint,
    options: { commit: boolean; fromReset?: boolean; keepAxisFixed?: boolean; fitAxis?: boolean },
  ): void => {
    const decimals = getDecimals();
    const minVal = centUnit(decimals);
    const maxVal = maxTargetAtomic(decimals);
    const clamped = nextAtomic < minVal ? minVal : nextAtomic > maxVal ? maxVal : nextAtomic;

    state.targetAtomic = clamped;
    state.inputRaw = formatCentEditable(clamped, decimals);
    state.inputError = null;
    state.userHasEditedTarget = !options.fromReset;

    if (options.fromReset || options.fitAxis) {
      state.axisMaxAtomic = computeSnapshotAxisMax(computeCombinedAtomic(), clamped, decimals);
    } else if (!options.keepAxisFixed) {
      expandAxisIfNeeded();
    }
    if (options.commit) {
      state.lastCommittedTarget = clamped;
    }

    render();

    if (options.commit) {
      const decision = computeDecision();
      announcePolite(decision);
    }
  };

  const rulerView = new CalibratedRulerView(
    rulerStage,
    rulerSvgHost,
    loupePanel,
    loupeCaption,
    loupeSvgHost,
    {
      onDragStart: () => {
        state.isDragging = true;
      },
      onTargetPreview: (nextAtomic) => {
        applyTargetValue(nextAtomic, { commit: false, keepAxisFixed: true });
      },
      onTargetCommit: (finalAtomic) => {
        state.isDragging = false;
        applyTargetValue(finalAtomic, { commit: true, keepAxisFixed: false });
      },
      onDragCancel: () => {
        state.isDragging = false;
        if (state.lastCommittedTarget !== null) {
          applyTargetValue(state.lastCommittedTarget, { commit: false, keepAxisFixed: false });
          announcePolite(computeDecision());
        } else {
          render();
        }
      },
    },
  );

  const computeDecision = (): CoverDecision => {
    state.freshness = computeFreshnessNow();
    return evaluateCover({
      privateBalanceAtomic: state.balance ? state.balance.availableAtomic : null,
      quoteMinOutAtomic: state.quote ? state.quote.minAmountOutAtomic : null,
      targetAtomic: state.inputError ? null : state.targetAtomic,
      decimals: getDecimals(),
      freshness: state.freshness,
      confidentialUnavailable: state.confidentialUnavailable,
    });
  };

  const buildEvidenceFactsLine = (): string => {
    if (state.phase === 'idle') {
      return 'No network call made yet';
    }
    if (state.phase === 'loading') {
      return state.loadingStep || 'Checking one lot…';
    }
    const parts: string[] = [];
    if (state.balance) {
      parts.push('Private balance read');
    } else if (state.balanceError) {
      parts.push('Private balance unavailable');
    }
    if (state.quote) {
      const modeName = state.quote.confidentiality === 'public' ? 'Public quote signed' : `${state.quote.confidentiality} quote signed`;
      parts.push(modeName);
    } else if (state.confidentialUnavailable) {
      parts.push('Confidential quote unavailable');
    } else if (state.quoteError) {
      parts.push('Quote unavailable');
    }
    if (state.advancedProbe) {
      if (state.advancedProbe.kind === 'partner_access_required') {
        parts.push('Advanced access 401');
      } else if (state.advancedProbe.kind === 'verified_quote') {
        parts.push('Advanced quote signed');
      } else if (state.advancedProbe.httpStatus) {
        parts.push(`Advanced access HTTP ${state.advancedProbe.httpStatus}`);
      } else {
        parts.push('Advanced access error');
      }
    }
    return parts.join(' · ') || 'Check incomplete';
  };

  const clearIdleDomSurfaces = (): void => {
    if (document.activeElement === targetInput && typeof targetInput.blur === 'function') {
      targetInput.blur();
    }
    if (targetInputHandle) {
      targetInputHandle.reset();
    } else {
      resetTargetInputElement(targetInput);
    }
    resetRangeSliderElement(targetSlider, state.axisMaxAtomic, CANONICAL_DECIMALS);
    metricPrivate.textContent = '';
    metricQuoteLabel.textContent = '';
    metricQuote.textContent = '';
    verdictSpare.textContent = '';
    verdictSpare.hidden = true;
    resetTargetBtn.hidden = true;
    sublineNote.textContent = '';
    sublineNote.setAttribute('data-tone', 'neutral');
    liveAnnouncer.textContent = '';
    rulerView.reset();
    clearProofPanel(proofPanel);
  };

  const render = (): void => {
    const decimals = getDecimals();
    const hasSession = session.isAuthenticated() || state.balance !== null;
    signOutBtn.hidden = !hasSession;

    if (state.phase === 'idle') {
      appMain.setAttribute('data-proof-open', 'false');
      precheckBrief.hidden = false;
      metricsLine.hidden = true;
      rulerStage.hidden = true;
      proofPanel.hidden = true;
      verdictRow.setAttribute('data-state', 'idle');
      verdictIndicator.replaceChildren();
      verdictFigure.textContent = 'Ready to check one lot';
      clearIdleDomSurfaces();
      primaryActionBtn.textContent = 'Check one lot';
      primaryActionBtn.disabled = isAnyFlowOrProbeBusy();
      primaryActionBtn.setAttribute('aria-expanded', 'false');
      primaryActionBtn.removeAttribute('aria-busy');
      evidenceFacts.textContent = buildEvidenceFactsLine();
      if (evidencePrivacy) {
        evidencePrivacy.textContent = state.userHasEditedTarget
          ? `Target stays in this tab (${policy.getRequestsSinceSnapshot()} edit requests)`
          : 'Target stays in this tab';
      }
      return;
    }

    if (state.phase === 'loading') {
      precheckBrief.hidden = state.quote === null && state.balance === null;
      primaryActionBtn.textContent = state.quote ? 'Refreshing quote…' : 'Checking one lot…';
      primaryActionBtn.disabled = true;
      primaryActionBtn.setAttribute('aria-busy', 'true');
      syncProofDiagnosticButtons();
      evidenceFacts.textContent = buildEvidenceFactsLine();
    if (evidencePrivacy) {
      evidencePrivacy.textContent = state.userHasEditedTarget
        ? `Target stays in this tab (${policy.getRequestsSinceSnapshot()} edit requests)`
        : 'Target stays in this tab';
    }
      return;
    }

    precheckBrief.hidden = true;
    metricsLine.hidden = false;

    const decision = computeDecision();
    const isStale = decision.status === 'stale';
    lastRenderedStale = isStale;
    const isCovered =
      decision.status === 'lot_covers_target' || decision.status === 'already_covered';
    const isShortfall = decision.status === 'shortfall';

    // Verdict row
    if (isCovered) {
      verdictRow.setAttribute('data-state', 'covered');
      const icon = makeIndicatorSvg('covered');
      verdictIndicator.replaceChildren(...(icon ? [icon] : []));
      verdictFigure.textContent = decision.headline;
      if (decision.status === 'lot_covers_target' && decision.diffDisplay && decision.deltaAtomic !== 0n) {
        verdictSpare.hidden = false;
        verdictSpare.textContent = `${decision.diffDisplay.display} spare`;
      } else {
        verdictSpare.hidden = true;
        verdictSpare.textContent = '';
      }
    } else if (isShortfall) {
      verdictRow.setAttribute('data-state', 'shortfall');
      const icon = makeIndicatorSvg('shortfall');
      verdictIndicator.replaceChildren(...(icon ? [icon] : []));
      verdictFigure.textContent = decision.headline;
      verdictSpare.hidden = true;
      verdictSpare.textContent = '';
    } else {
      verdictRow.setAttribute('data-state', 'warning');
      const icon = makeIndicatorSvg('warning');
      verdictIndicator.replaceChildren(...(icon ? [icon] : []));
      verdictFigure.textContent = decision.headline;
      verdictSpare.hidden = true;
      verdictSpare.textContent = '';
    }

    // Compact context metrics
    metricPrivate.textContent = state.balance
      ? `${formatCompactFigure(state.balance.availableAtomic, decimals, { maxDecimals: 4 })} USDC`
      : 'Unavailable';

    const quoteLabelText =
      state.quote?.confidentiality === 'advanced'
        ? 'Advanced minimum'
        : state.quote?.confidentiality === 'basic'
          ? 'Basic minimum'
          : 'Public minimum';
    metricQuoteLabel.textContent = quoteLabelText;
    metricQuote.textContent = state.quote
      ? formatCompactFigure(state.quote.minAmountOutAtomic, decimals, { maxDecimals: 4 })
      : 'Unavailable';

    // Target input synchronization (preserve active focus text when invalid or composing)
    if (!(targetInputHandle?.isComposing() ?? false) && (document.activeElement !== targetInput || !state.inputError)) {
      targetInput.value = state.inputRaw;
    }
    syncTargetInputWidth(targetInput);
    targetInput.setAttribute('aria-invalid', state.inputError ? 'true' : 'false');
    targetInput.disabled = isStale || state.confidentialUnavailable || state.quote === null;

    // Reset button visibility
    const showReset =
      state.initialSuggestedTarget !== null &&
      state.targetAtomic !== state.initialSuggestedTarget &&
      !targetInput.disabled;
    resetTargetBtn.hidden = !showReset;

    // Subline note (1-line cause / validation)
    if (state.inputError) {
      sublineNote.textContent = state.inputError;
      sublineNote.setAttribute('data-tone', 'error');
    } else if (state.phase === 'error' && state.quoteError) {
      sublineNote.textContent = state.quoteError;
      sublineNote.setAttribute('data-tone', 'error');
    } else if (decision.privateBalanceChangesResult) {
      sublineNote.textContent = decision.subline;
      sublineNote.setAttribute('data-tone', 'covered');
    } else {
      sublineNote.textContent = decision.subline;
      sublineNote.setAttribute('data-tone', isShortfall ? 'neutral' : 'neutral');
    }

    // Ruler & Slider
    const hasVisualQuote = state.quote !== null && !state.confidentialUnavailable;
    rulerStage.hidden = !hasVisualQuote;
    if (hasVisualQuote) {
      syncRangeSliderToTarget(targetSlider, state.axisMaxAtomic, state.targetAtomic, decimals, true);
      targetSlider.disabled = targetInput.disabled;

      rulerView.render({
        decision,
        axisMaxAtomic: state.axisMaxAtomic,
        quoteLabel: quoteLabelText,
        decimals,
        isDragging: state.isDragging,
      });
    }

    // Primary CTA button (single button per spec §4 line 120)
    primaryActionBtn.removeAttribute('aria-busy');
    const now = Date.now();
    const retryWaitSec =
      state.retryBlockedUntilMs > now ? Math.ceil((state.retryBlockedUntilMs - now) / 1000) : 0;
    const flowLocked = isAnyFlowOrProbeBusy();

    if (retryWaitSec > 0 && (isStale || state.quote === null)) {
      primaryActionBtn.textContent = `Retry in ${retryWaitSec}s`;
      primaryActionBtn.disabled = true;
      primaryActionBtn.setAttribute('aria-expanded', 'false');
    } else if (isStale || state.quote === null) {
      primaryActionBtn.textContent = 'Refresh quote';
      primaryActionBtn.disabled = flowLocked;
      primaryActionBtn.setAttribute('aria-expanded', 'false');
    } else {
      primaryActionBtn.textContent = state.proofOpen ? 'Hide proof' : 'Inspect proof';
      primaryActionBtn.disabled = false;
      primaryActionBtn.setAttribute('aria-expanded', state.proofOpen ? 'true' : 'false');
    }

    evidenceFacts.textContent = buildEvidenceFactsLine();
    if (evidencePrivacy) {
      evidencePrivacy.textContent = state.userHasEditedTarget
        ? `Target stays in this tab (${policy.getRequestsSinceSnapshot()} edit requests)`
        : 'Target stays in this tab';
    }

    // Inline Proof Panel
    appMain.setAttribute('data-proof-open', state.proofOpen ? 'true' : 'false');
    proofPanel.hidden = !state.proofOpen;
    if (state.proofOpen) {
      renderProofPanel(
        proofPanel,
        {
          balance: state.balance,
          balanceError: state.balanceError,
          simulation: state.simulation,
          simulationError: state.simulationError,
          quote: state.quote,
          quoteError: state.quoteError,
          advancedProbe: state.advancedProbe,
          basicProbe: state.basicProbe,
          catalog: state.catalog,
          decision,
          freshness: state.freshness,
          targetEditNetworkRequests: policy.getRequestsSinceSnapshot(),
          isPartnerPage: false,
          activeQuoteMode: state.activeQuoteMode,
          basicRetryRemainingSec: diagnosticCooldowns.getRemainingSec('basic', now),
          advancedRetryRemainingSec: diagnosticCooldowns.getRemainingSec('advanced', now),
          publicRetryRemainingSec: retryWaitSec,
          basicProbeBusy: diagnosticProbes.isBusy('basic'),
          advancedProbeBusy: diagnosticProbes.isBusy('advanced'),
          flowLoading: false,
        },
        {
          onCheckBasicAccess: () => {
            void runBasicAccessProbe();
          },
          onSwitchQuoteMode: (mode) => {
            void switchQuoteMode(mode);
          },
          onConnectWallet: () => {
            if (isAnyFlowOrProbeBusy() || state.retryBlockedUntilMs > Date.now()) return;
            void runOneLotCheck({ useWallet: true });
          },
          onCopyAnonymousSummary: async (summaryText) => {
            try {
              await navigator.clipboard.writeText(summaryText);
              return true;
            } catch {
              return false;
            }
          },
        },
      );
    }
  };

  const clearDiagnosticTimers = (kind?: DiagnosticProbeKind): void => {
    const kinds: DiagnosticProbeKind[] = kind ? [kind] : ['basic', 'advanced'];
    for (const k of kinds) {
      if (diagnosticTimers[k].interval !== null) {
        window.clearInterval(diagnosticTimers[k].interval);
        diagnosticTimers[k].interval = null;
      }
      if (diagnosticTimers[k].timeout !== null) {
        window.clearTimeout(diagnosticTimers[k].timeout);
        diagnosticTimers[k].timeout = null;
      }
    }
  };

  const syncPrimaryFlowButtonLock = (nowMs: number = Date.now()): void => {
    if (state.phase === 'loading') {
      primaryActionBtn.disabled = true;
      return;
    }
    const isFlowStartingState =
      state.phase === 'idle' ||
      state.phase === 'error' ||
      lastRenderedStale ||
      state.quote === null;
    if (!isFlowStartingState) return;
    const retryWaitSec =
      state.retryBlockedUntilMs > nowMs
        ? Math.ceil((state.retryBlockedUntilMs - nowMs) / 1000)
        : 0;
    const flowLocked = isAnyFlowOrProbeBusy();
    if (retryWaitSec > 0 && (lastRenderedStale || state.quote === null)) {
      primaryActionBtn.textContent = `Retry in ${retryWaitSec}s`;
      primaryActionBtn.disabled = true;
    } else if (state.phase === 'idle') {
      primaryActionBtn.textContent = 'Check one lot';
      primaryActionBtn.disabled = flowLocked;
    } else {
      primaryActionBtn.textContent = 'Refresh quote';
      primaryActionBtn.disabled = flowLocked;
    }
  };

  const syncProofDiagnosticButtons = (nowMs: number = Date.now()): void => {
    syncPrimaryFlowButtonLock(nowMs);
    if (!state.proofOpen) return;
    const publicRemainingSec =
      state.retryBlockedUntilMs > nowMs
        ? Math.ceil((state.retryBlockedUntilMs - nowMs) / 1000)
        : 0;
    updateProofDiagnosticCooldowns(proofPanel, {
      basicRemainingSec: diagnosticCooldowns.getRemainingSec('basic', nowMs),
      advancedRemainingSec: diagnosticCooldowns.getRemainingSec('advanced', nowMs),
      publicRemainingSec,
      basicBusy: diagnosticProbes.isBusy('basic'),
      advancedBusy: diagnosticProbes.isBusy('advanced'),
      flowLoading: state.phase === 'loading',
    });
  };

  const scheduleDiagnosticCooldown = (
    kind: DiagnosticProbeKind,
    retryAfterSeconds: number | null | undefined,
  ): void => {
    const blockedUntil = diagnosticCooldowns.block(kind, retryAfterSeconds, Date.now());
    clearDiagnosticTimers(kind);

    const tick = (): void => {
      const now = Date.now();
      const remaining = diagnosticCooldowns.getRemainingSec(kind, now);
      if (remaining <= 0) {
        clearDiagnosticTimers(kind);
      }
      syncProofDiagnosticButtons(now);
    };

    const waitMs = Math.max(0, blockedUntil - Date.now());
    diagnosticTimers[kind].timeout = window.setTimeout(tick, waitMs + 20);
    diagnosticTimers[kind].interval = window.setInterval(tick, 250);
    syncProofDiagnosticButtons(Date.now());
  };

  const clearRetryTimers = (): void => {
    if (retryCountdownTimer !== null) {
      window.clearInterval(retryCountdownTimer);
      retryCountdownTimer = null;
    }
    if (retryUnblockTimer !== null) {
      window.clearTimeout(retryUnblockTimer);
      retryUnblockTimer = null;
    }
  };

  const scheduleRetryCooldown = (retryAfterSeconds: number): void => {
    const secs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? retryAfterSeconds
      : DEFAULT_RETRY_AFTER_SEC;
    const blockedUntil = Date.now() + secs * 1000;
    if (blockedUntil > state.retryBlockedUntilMs) {
      state.retryBlockedUntilMs = blockedUntil;
    }
    clearRetryTimers();

    const updateRetryButton = (): void => {
      const now = Date.now();
      const remaining = state.retryBlockedUntilMs > now
        ? Math.ceil((state.retryBlockedUntilMs - now) / 1000)
        : 0;
      if (remaining <= 0) {
        state.retryBlockedUntilMs = 0;
        clearRetryTimers();
        if (state.phase !== 'loading') {
          render();
        } else {
          syncProofDiagnosticButtons(now);
        }
        return;
      }
      if (state.phase !== 'loading' && (lastRenderedStale || state.quote === null)) {
        primaryActionBtn.textContent = `Retry in ${remaining}s`;
        primaryActionBtn.disabled = true;
      }
      syncProofDiagnosticButtons(now);
    };

    const waitMs = Math.max(0, state.retryBlockedUntilMs - Date.now());
    retryUnblockTimer = window.setTimeout(updateRetryButton, waitMs + 20);
    retryCountdownTimer = window.setInterval(updateRetryButton, 250);
  };

  const startFreshnessTicker = (): void => {
    if (freshnessTimer !== null) {
      window.clearInterval(freshnessTimer);
    }
    freshnessTimer = window.setInterval(() => {
      if (state.phase === 'ready' && state.quote && state.balance) {
        const next = computeFreshnessNow();
        if (!next) return;
        state.freshness = next;
        if (!next.fresh) {
          if (!lastRenderedStale) {
            render();
          }
          if (freshnessTimer !== null) {
            window.clearInterval(freshnessTimer);
            freshnessTimer = null;
          }
        } else if (state.proofOpen) {
          // Surgical update: only mutate remaining-seconds text node; preserve <details> & focus (P1-3)
          updateProofFreshnessText(proofPanel, next);
        }
      }
    }, 1000);
  };

  const wipeAllState = (): void => {
    if (activeFlowController) {
      activeFlowController.abort();
      activeFlowController = null;
    }
    abortPendingDiagnostics();
    policy.bumpGeneration();
    session.wipe();
    if (freshnessTimer !== null) {
      window.clearInterval(freshnessTimer);
      freshnessTimer = null;
    }
    clearRetryTimers();
    clearDiagnosticTimers();
    diagnosticCooldowns.clear();
    state.retryBlockedUntilMs = 0;
    lastRenderedStale = false;

    state.phase = 'idle';
    state.loadingStep = '';
    state.catalog = null;
    state.balance = null;
    state.balanceError = null;
    state.simulation = null;
    state.simulationError = null;
    state.quote = null;
    state.quoteError = null;
    state.advancedProbe = null;
    state.basicProbe = null;
    state.activeQuoteMode = 'public';
    state.confidentialUnavailable = false;
    state.targetAtomic = null;
    state.initialSuggestedTarget = null;
    state.lastCommittedTarget = null;
    state.userHasEditedTarget = false;
    state.inputRaw = '';
    state.inputError = null;
    state.axisMaxAtomic = computeNiceAxisMax(pow10(CANONICAL_DECIMALS));
    state.isDragging = false;
    state.proofOpen = false;
    state.freshness = null;
    clearIdleDomSurfaces();
    render();
  };

  const runBasicAccessProbe = async (): Promise<void> => {
    if (!state.catalog || isAnyFlowOrProbeBusy() || diagnosticCooldowns.isBlocked('basic')) return;
    const gen = policy.getGeneration();
    const activeProbe = diagnosticProbes.begin('basic');
    if (!activeProbe) return;
    syncProofDiagnosticButtons();
    try {
      const probe = await probeConfidentialAccess({
        policy,
        originAsset: state.catalog.bnb.assetId,
        destinationAsset: state.catalog.usdc.assetId,
        level: 'basic',
        signal: activeProbe.signal,
      });
      if (
        policy.getGeneration() !== gen ||
        !diagnosticProbes.isCurrent('basic', activeProbe.seq)
      ) {
        return;
      }
      state.basicProbe = probe;
      if (
        probe.kind === 'error' &&
        (probe.errorKind === 'rate_limited_429' || probe.httpStatus === 429)
      ) {
        scheduleDiagnosticCooldown('basic', probe.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
      }
      policy.markSnapshotRequestBaseline();
    } finally {
      if (diagnosticProbes.finish('basic', activeProbe.seq) && policy.getGeneration() === gen) {
        render();
      }
    }
  };

  const switchQuoteMode = async (mode: 'public' | 'advanced'): Promise<void> => {
    if (!state.catalog) return;

    if (mode === 'advanced') {
      if (isAnyFlowOrProbeBusy() || diagnosticCooldowns.isBlocked('advanced')) return;
      const gen = policy.getGeneration();
      const activeProbe = diagnosticProbes.begin('advanced');
      if (!activeProbe) return;
      state.activeQuoteMode = 'advanced';
      // Spec §2 line 37 + T48: deactivate prior public Q; never auto-fallback on failure
      state.quote = null;
      state.confidentialUnavailable = false;
      state.phase = 'loading';
      state.loadingStep = 'Requesting confidential dry quote…';
      render();

      try {
        const probe = await probeConfidentialAccess({
          policy,
          originAsset: state.catalog.bnb.assetId,
          destinationAsset: state.catalog.usdc.assetId,
          level: 'advanced',
          signal: activeProbe.signal,
        });
        if (
          policy.getGeneration() !== gen ||
          !diagnosticProbes.isCurrent('advanced', activeProbe.seq)
        ) {
          return;
        }

        state.advancedProbe = probe;
        if (probe.kind === 'verified_quote') {
          state.quote = probe.quote;
          state.confidentialUnavailable = false;
          state.phase = 'ready';
        } else {
          state.quote = null;
          state.confidentialUnavailable = true;
          state.quoteError = probe.summary;
          state.phase = 'ready';
          if (
            probe.kind === 'error' &&
            (probe.errorKind === 'rate_limited_429' || probe.httpStatus === 429)
          ) {
            scheduleDiagnosticCooldown(
              'advanced',
              probe.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC,
            );
          }
        }
        policy.markSnapshotRequestBaseline();
      } finally {
        if (
          diagnosticProbes.finish('advanced', activeProbe.seq) &&
          policy.getGeneration() === gen
        ) {
          if (state.phase === 'loading') {
            state.phase = 'ready';
          }
          render();
        }
      }
      return;
    }

    if (isAnyFlowOrProbeBusy() || state.retryBlockedUntilMs > Date.now()) return;
    // Explicit return to public quote requires a fresh verified quote
    state.activeQuoteMode = 'public';
    state.confidentialUnavailable = false;
    await runOneLotCheck({ useWallet: session.getMode() === 'wallet' });
  };

  const runOneLotCheck = async (options: { useWallet?: boolean } = {}): Promise<void> => {
    if (activeFlowController) {
      activeFlowController.abort();
    }
    abortPendingDiagnostics();
    const flowController = new AbortController();
    activeFlowController = flowController;

    const totalTimer = window.setTimeout(() => {
      flowController.abort();
    }, TOTAL_FLOW_TIMEOUT_MS);

    const flowGen = policy.bumpGeneration();
    state.phase = 'loading';
    state.loadingStep = 'Reading BSC token catalog and contract salt…';
    state.balanceError = null;
    state.simulationError = null;
    state.quoteError = null;
    state.confidentialUnavailable = false;
    state.activeQuoteMode = 'public';
    render();

    try {
      // Step 1: Verified tokens catalog & live intents.near salt
      const [catalog, saltInfo] = await Promise.all([
        fetchVerifiedTokens(policy, flowController.signal),
        fetchIntentsSalt(policy, flowController.signal),
      ]);
      if (policy.getGeneration() !== flowGen) return;
      state.catalog = catalog;

      // Step 2: Independent Key A public simulation, Independent Key B auth->refresh->balances, Public Quote, Advanced 401 Probe
      state.loadingStep = 'Authenticating session, simulating empty intent, and verifying public quote…';
      render();

      const runBalanceLane = async (): Promise<void> => {
        try {
          if (options.useWallet) {
            if (!window.ethereum) {
              throw new Error('No injected EVM wallet found in this browser.');
            }
            session.wipe();
            await session.authenticateWallet(
              policy,
              window.ethereum,
              saltInfo.currentSalt,
              flowController.signal,
            );
          } else if (!session.isAuthenticated() || session.getMode() !== 'ephemeral') {
            session.wipe();
            await session.authenticateEphemeral(
              policy,
              saltInfo.currentSalt,
              flowController.signal,
            );
          }
          const bal = await session.fetchPrivateBalance(
            policy,
            catalog.usdc.assetId,
            flowController.signal,
          );
          if (policy.getGeneration() !== flowGen) return;
          state.balance = bal;
          state.balanceError = null;
        } catch (err) {
          if (policy.getGeneration() !== flowGen) return;
          state.balance = null;
          if (err instanceof PolicyError && err.kind === 'rate_limited_429') {
            scheduleRetryCooldown(err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
          }
          state.balanceError =
            err instanceof SessionError || err instanceof PolicyError || err instanceof Error
              ? err.message
              : 'Balance unavailable. Reconnect to check coverage.';
        }
      };

      const runSimulationLane = async (): Promise<void> => {
        try {
          const sim = await simulateEmptyIntentWithKeyA(
            policy,
            saltInfo.currentSalt,
            flowController.signal,
          );
          if (policy.getGeneration() !== flowGen) return;
          state.simulation = sim;
          state.simulationError = null;
        } catch (err) {
          if (policy.getGeneration() !== flowGen) return;
          state.simulation = null;
          state.simulationError =
            err instanceof Error ? err.message : 'Empty intent simulation failed.';
        }
      };

      const runQuoteLane = async (): Promise<void> => {
        try {
          const quote = await requestVerifiedQuote({
            policy,
            originAsset: catalog.bnb.assetId,
            destinationAsset: catalog.usdc.assetId,
            confidentiality: 'public',
            signal: flowController.signal,
          });
          if (policy.getGeneration() !== flowGen) return;
          state.quote = quote;
          state.quoteError = null;
        } catch (err) {
          if (policy.getGeneration() !== flowGen) return;
          state.quote = null;
          if (err instanceof PolicyError && err.kind === 'rate_limited_429') {
            scheduleRetryCooldown(err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
          }
          state.quoteError =
            err instanceof Error ? err.message : 'Signed public quote could not be verified.';
        }
      };

      const runAdvancedProbeLane = async (): Promise<void> => {
        if (diagnosticCooldowns.isBlocked('advanced')) {
          return;
        }
        const probe = await probeConfidentialAccess({
          policy,
          originAsset: catalog.bnb.assetId,
          destinationAsset: catalog.usdc.assetId,
          level: 'advanced',
          signal: flowController.signal,
        });
        if (policy.getGeneration() !== flowGen) return;
        state.advancedProbe = probe;
        if (
          probe.kind === 'error' &&
          (probe.errorKind === 'rate_limited_429' || probe.httpStatus === 429)
        ) {
          scheduleDiagnosticCooldown(
            'advanced',
            probe.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC,
          );
        }
      };

      await Promise.all([
        runBalanceLane(),
        runSimulationLane(),
        runQuoteLane(),
        runAdvancedProbeLane(),
      ]);

      if (policy.getGeneration() !== flowGen) return;

      // Baseline outbound request count so subsequent target adjustments prove 0 network requests
      policy.markSnapshotRequestBaseline();

      // Compute suggested K+u target ONLY on first valid snapshot (preserve user-edited T on refresh!)
      const decimals = catalog.usdc.decimals;
      const combined =
        state.balance !== null && state.quote !== null
          ? state.balance.availableAtomic + state.quote.minAmountOutAtomic
          : state.quote?.minAmountOutAtomic ?? null;

      if (combined !== null) {
        const suggested = computeInitialSuggestedTarget(combined, decimals);
        if (state.initialSuggestedTarget === null) {
          state.initialSuggestedTarget = suggested;
        }
        if (!state.userHasEditedTarget && state.targetAtomic === null && suggested !== null) {
          state.targetAtomic = suggested;
          state.inputRaw = formatCentEditable(suggested, decimals);
          state.lastCommittedTarget = suggested;
        }
        state.axisMaxAtomic = computeSnapshotAxisMax(combined, state.targetAtomic, decimals);
      }

      state.phase = state.quote ? 'ready' : 'error';
      startFreshnessTicker();
      render();
      announcePolite(computeDecision());
    } catch (err) {
      if (policy.getGeneration() !== flowGen) return;
      if (err instanceof PolicyError && err.kind === 'rate_limited_429') {
        scheduleRetryCooldown(err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
      }
      state.quoteError =
        err instanceof Error ? err.message : 'Unable to complete verification check.';
      state.phase = 'error';
      render();
    } finally {
      window.clearTimeout(totalTimer);
      if (activeFlowController === flowController) {
        activeFlowController = null;
      }
    }
  };

  // --- Event wiring ---

  primaryActionBtn.addEventListener('click', () => {
    if (state.phase === 'loading') return;
    const fresh = computeFreshnessNow();
    const needsFlow =
      state.phase === 'idle' ||
      state.phase === 'error' ||
      state.quote === null ||
      Boolean(fresh && !fresh.fresh);
    if (needsFlow) {
      if (isAnyFlowOrProbeBusy()) return;
      if (state.retryBlockedUntilMs > Date.now() && (lastRenderedStale || state.quote === null)) {
        return;
      }
      if (state.phase === 'idle' || state.phase === 'error' || state.quote === null) {
        void runOneLotCheck({ useWallet: false });
        return;
      }
      void runOneLotCheck({ useWallet: session.getMode() === 'wallet' });
      return;
    }
    state.proofOpen = !state.proofOpen;
    render();
  });

  signOutBtn.addEventListener('click', () => {
    wipeAllState();
  });

  attachResetButtonHandler(resetTargetBtn, () => {
    const restored = applyTargetReset(state, computeCombinedAtomic(), getDecimals());
    if (restored !== null) {
      render();
      announcePolite(computeDecision());
    }
  });

  // Shared IME-safe numeric target input (spec §2, §4, P1-5, T03-T05, T55)
  targetInputHandle = attachTargetInputHandlers(targetInput, {
    getDecimals,
    getCurrentTarget: () => state.targetAtomic,
    getLastCommittedTarget: () => state.lastCommittedTarget,
    onValidLiveValue: (raw, atomic) => {
      state.inputRaw = raw;
      state.userHasEditedTarget = true;
      state.inputError = null;
      state.targetAtomic = atomic;
      expandAxisIfNeeded();
      render();
    },
    onInvalidLiveValue: (raw, message) => {
      state.inputRaw = raw;
      state.userHasEditedTarget = true;
      state.inputError = message;
      render();
    },
    onStepOrCommit: (atomic) => {
      applyTargetValue(atomic, { commit: true });
    },
    onRevert: (committedAtomic) => {
      applyTargetValue(committedAtomic, { commit: false, fitAxis: true });
    },
  });

  // Synced range slider (live preview on input, polite announce on change, Shift+Arrows/Enter/Escape)
  attachTargetSliderHandlers(targetSlider, {
    getDecimals,
    getCurrentTarget: () => state.targetAtomic,
    getLastCommittedTarget: () => state.lastCommittedTarget,
    onPreview: (atomic) => {
      applyTargetValue(atomic, { commit: false, keepAxisFixed: true });
    },
    onStepOrCommit: (atomic) => {
      applyTargetValue(atomic, { commit: true, keepAxisFixed: false });
    },
    onRevert: (committedAtomic) => {
      applyTargetValue(committedAtomic, { commit: false, fitAxis: true });
    },
  });

  // Lifecycle guards (spec §2 line 36, §5 line 166, T58)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      // Wipe real wallet sessions immediately when tab hides
      if (session.getMode() === 'wallet') {
        wipeAllState();
      }
    } else if (document.visibilityState === 'visible') {
      // Re-evaluate 90s freshness immediately on tab return
      if (state.phase === 'ready') {
        render();
      }
    }
  });

  window.addEventListener('pagehide', () => {
    wipeAllState();
  });

  window.addEventListener('pageshow', (event: PageTransitionEvent) => {
    if (event.persisted) {
      wipeAllState();
    } else if (state.phase === 'idle') {
      clearIdleDomSurfaces();
    }
  });

  // MetaMask account/chain change hygiene (T58)
  if (window.ethereum?.on) {
    window.ethereum.on('accountsChanged', () => {
      if (session.getMode() === 'wallet') {
        wipeAllState();
      }
    });
    window.ethereum.on('chainChanged', () => {
      if (session.getMode() === 'wallet') {
        wipeAllState();
      }
    });
  }

  render();
}

if (typeof document !== 'undefined' && document.getElementById('app-main')) {
  bootstrapMainApp();
}
