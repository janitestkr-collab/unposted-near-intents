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
  validatePartnerApiKey,
  type AccessProbeOutcome,
} from './net/quote.ts';
import {
  fetchIntentsSalt,
  simulateEmptyIntentWithKeyA,
  type EmptyIntentSimulationSummary,
} from './net/rpc.ts';
import { PrivateSessionManager, type PrivateBalanceSnapshot } from './net/session.ts';
import type { VerifiedQuote, VerifiedTokenCatalog } from './net/validate.ts';
import { clearProofPanel, renderProofPanel, updateProofFreshnessText } from './ui/proof.ts';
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
  type TargetAxisSnapshot,
  type TargetInputHandle,
} from './ui/target-input.ts';

export interface ExpirySchedulerClock {
  readonly now: () => number;
  readonly setTimeout: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export class FreshnessExpiryScheduler {
  private readonly clock: ExpirySchedulerClock;
  private timerId: ReturnType<typeof setTimeout> | null = null;

  constructor(clock?: Partial<ExpirySchedulerClock>) {
    this.clock = {
      now: clock?.now ?? (() => Date.now()),
      setTimeout: clock?.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms)),
      clearTimeout: clock?.clearTimeout ?? ((id) => globalThis.clearTimeout(id)),
    };
  }

  schedule(expiresAtMs: number, onExpire: () => void): void {
    this.cancel();
    const delayMs = Math.max(0, expiresAtMs - this.clock.now()) + 15;
    this.timerId = this.clock.setTimeout(() => {
      this.timerId = null;
      onExpire();
    }, delayMs);
  }

  cancel(): void {
    if (this.timerId !== null) {
      this.clock.clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  hasPending(): boolean {
    return this.timerId !== null;
  }
}

function mustGet<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required element #${id}`);
  return node as T;
}

export function bootstrapPartnerApp(): void {
  const policy = new NetworkPolicy();
  const session = new PrivateSessionManager();
  const expiryScheduler = new FreshnessExpiryScheduler();

  const partnerMain = mustGet<HTMLElement>('partner-main');
  const clearBtn = mustGet<HTMLButtonElement>('partner-clear-btn');
  const verdictRow = mustGet<HTMLElement>('verdict-row');
  const verdictFigure = mustGet<HTMLElement>('verdict-figure');
  const verdictSpare = mustGet<HTMLElement>('verdict-spare');
  const jwtInput = mustGet<HTMLInputElement>('partner-jwt-input');
  const runBtn = mustGet<HTMLButtonElement>('partner-run-btn');
  const inspectBtn = mustGet<HTMLButtonElement>('partner-inspect-btn');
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
  const evidenceFacts = mustGet<HTMLElement>('evidence-facts');
  const proofPanel = mustGet<HTMLElement>('proof-panel');

  let activeController: AbortController | null = null;
  let catalog: VerifiedTokenCatalog | null = null;
  let balance: PrivateBalanceSnapshot | null = null;
  let balanceError: string | null = null;
  let simulation: EmptyIntentSimulationSummary | null = null;
  let simulationError: string | null = null;
  let quote: VerifiedQuote | null = null;
  let quoteError: string | null = null;
  let lastProbe: AccessProbeOutcome | null = null;
  let activeMode: 'basic' | 'advanced' = 'basic';
  let confidentialUnavailable = false;
  const targetState: TargetAxisSnapshot = {
    targetAtomic: null,
    initialSuggestedTarget: null,
    lastCommittedTarget: null,
    axisMaxAtomic: computeNiceAxisMax(pow10(CANONICAL_DECIMALS)),
    inputRaw: '',
    inputError: null,
    userHasEditedTarget: false,
  };
  let isDragging = false;
  let proofOpen = false;
  let loading = false;
  let proofTickTimer: number | null = null;
  let retryBlockedUntilMs = 0;
  let retryCountdownTimer: number | null = null;
  let retryUnblockTimer: number | null = null;
  let targetInputHandle: TargetInputHandle | null = null;

  const getDecimals = (): number => catalog?.usdc.decimals ?? CANONICAL_DECIMALS;

  const selectedMode = (): 'basic' | 'advanced' => {
    const checked = document.querySelector<HTMLInputElement>('input[name="conf-mode"]:checked');
    return checked?.value === 'advanced' ? 'advanced' : 'basic';
  };

  const clearSecretInput = (): void => {
    jwtInput.value = '';
    jwtInput.defaultValue = '';
    if (typeof jwtInput.removeAttribute === 'function') {
      jwtInput.removeAttribute('value');
    }
    jwtInput.autocomplete = 'off';
    if (typeof jwtInput.setAttribute === 'function') {
      jwtInput.setAttribute('autocomplete', 'off');
    }
  };

  const clearFreshnessTimers = (): void => {
    expiryScheduler.cancel();
    if (proofTickTimer !== null) {
      window.clearInterval(proofTickTimer);
      proofTickTimer = null;
    }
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
    const secs =
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds
        : DEFAULT_RETRY_AFTER_SEC;
    const blockedUntil = Date.now() + secs * 1000;
    if (blockedUntil > retryBlockedUntilMs) {
      retryBlockedUntilMs = blockedUntil;
    }
    clearRetryTimers();

    const updateRetryState = (): void => {
      const now = Date.now();
      const remaining =
        retryBlockedUntilMs > now ? Math.ceil((retryBlockedUntilMs - now) / 1000) : 0;
      if (remaining <= 0) {
        retryBlockedUntilMs = 0;
        clearRetryTimers();
        if (!loading) {
          render();
        }
        return;
      }
      if (!loading) {
        runBtn.textContent = `Retry in ${remaining}s`;
        runBtn.disabled = true;
      }
    };

    const waitMs = Math.max(0, retryBlockedUntilMs - Date.now());
    retryUnblockTimer = window.setTimeout(updateRetryState, waitMs + 20);
    retryCountdownTimer = window.setInterval(updateRetryState, 250);
  };

  const computeFreshnessNow = (nowMs: number = Date.now()): FreshnessStatus | null => {
    if (!quote || !balance) return null;
    return evaluateFreshness(
      {
        quoteTimestampMs: quote.timestampMs,
        quoteObservedAtMs: quote.observedAtMs,
        balanceObservedAtMs: balance.observedAtMs,
        requestDeadlineMs: quote.requestDeadlineMs,
        sessionExpiresAtMs: balance.sessionExpiresAtMs,
      },
      nowMs,
    );
  };

  const armFreshnessExpiry = (): void => {
    clearFreshnessTimers();
    const freshness = computeFreshnessNow();
    if (!freshness || !freshness.fresh) return;

    // Schedule exact single re-render when the quote/session window expires while idle (P1-7)
    expiryScheduler.schedule(freshness.expiresAtMs, () => {
      if (proofTickTimer !== null) {
        window.clearInterval(proofTickTimer);
        proofTickTimer = null;
      }
      render();
    });

    // Surgical 1s text-only freshness update while proof panel is open (P1-3)
    proofTickTimer = window.setInterval(() => {
      const next = computeFreshnessNow();
      if (!next) return;
      if (!next.fresh) {
        clearFreshnessTimers();
        render();
      } else if (proofOpen) {
        updateProofFreshnessText(proofPanel, next);
      }
    }, 1000);
  };

  const clearIdleDomSurfaces = (): void => {
    clearSecretInput();
    if (document.activeElement === targetInput && typeof targetInput.blur === 'function') {
      targetInput.blur();
    }
    if (targetInputHandle) {
      targetInputHandle.reset();
    } else {
      resetTargetInputElement(targetInput);
    }
    resetRangeSliderElement(targetSlider, targetState.axisMaxAtomic, CANONICAL_DECIMALS);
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

  const wipeAll = (): void => {
    clearSecretInput();
    clearFreshnessTimers();
    clearRetryTimers();
    retryBlockedUntilMs = 0;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    policy.bumpGeneration();
    session.wipe();
    catalog = null;
    balance = null;
    balanceError = null;
    simulation = null;
    simulationError = null;
    quote = null;
    quoteError = null;
    lastProbe = null;
    activeMode = 'basic';
    confidentialUnavailable = false;
    targetState.targetAtomic = null;
    targetState.initialSuggestedTarget = null;
    targetState.lastCommittedTarget = null;
    targetState.inputRaw = '';
    targetState.inputError = null;
    targetState.userHasEditedTarget = false;
    targetState.axisMaxAtomic = computeNiceAxisMax(pow10(CANONICAL_DECIMALS));
    isDragging = false;
    proofOpen = false;
    loading = false;
    clearIdleDomSurfaces();
    render();
  };

  const computeCombinedAtomic = (): bigint =>
    (balance?.availableAtomic ?? 0n) + (quote?.minAmountOutAtomic ?? 0n);

  const expandAxisIfNeeded = (): void => {
    targetState.axisMaxAtomic = computeExpandedAxisMax(
      targetState.axisMaxAtomic,
      computeCombinedAtomic(),
      targetState.targetAtomic,
      getDecimals(),
    );
  };

  const applyTargetValue = (
    nextAtomic: bigint,
    options: { commit: boolean; fromReset?: boolean; keepAxisFixed?: boolean; fitAxis?: boolean },
  ): void => {
    const decimals = getDecimals();
    const u = centUnit(decimals);
    const maxVal = maxTargetAtomic(decimals);
    const clamped = nextAtomic < u ? u : nextAtomic > maxVal ? maxVal : nextAtomic;
    targetState.targetAtomic = clamped;
    targetState.inputRaw = formatCentEditable(clamped, decimals);
    targetState.inputError = null;
    targetState.userHasEditedTarget = !options.fromReset;
    if (options.fromReset || options.fitAxis) {
      targetState.axisMaxAtomic = computeSnapshotAxisMax(
        computeCombinedAtomic(),
        clamped,
        decimals,
      );
    } else if (!options.keepAxisFixed) {
      expandAxisIfNeeded();
    }
    if (options.commit) {
      targetState.lastCommittedTarget = clamped;
    }
    render();
    if (options.commit) {
      const decision = evaluateCover({
        privateBalanceAtomic: balance ? balance.availableAtomic : null,
        quoteMinOutAtomic: quote ? quote.minAmountOutAtomic : null,
        targetAtomic: targetState.targetAtomic,
        decimals,
        freshness: computeFreshnessNow(),
        confidentialUnavailable,
      });
      liveAnnouncer.textContent = `${decision.headline}. ${decision.subline}`;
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
        isDragging = true;
      },
      onTargetPreview: (next) => applyTargetValue(next, { commit: false, keepAxisFixed: true }),
      onTargetCommit: (finalVal) => {
        isDragging = false;
        applyTargetValue(finalVal, { commit: true, keepAxisFixed: false });
      },
      onDragCancel: () => {
        isDragging = false;
        if (targetState.lastCommittedTarget !== null) {
          applyTargetValue(targetState.lastCommittedTarget, { commit: false, keepAxisFixed: false });
        } else {
          render();
        }
      },
    },
  );

  const render = (): void => {
    const decimals = getDecimals();
    clearBtn.hidden = !session.isAuthenticated() && quote === null && !confidentialUnavailable;

    if (loading) {
      runBtn.disabled = true;
      runBtn.textContent = 'Running one dry quote…';
      evidenceFacts.textContent = 'Sending single dry quote (key already cleared from input)…';
      return;
    }

    const now = Date.now();
    const retryWaitSec =
      retryBlockedUntilMs > now ? Math.ceil((retryBlockedUntilMs - now) / 1000) : 0;
    if (retryWaitSec > 0) {
      runBtn.disabled = true;
      runBtn.textContent = `Retry in ${retryWaitSec}s`;
    } else {
      runBtn.disabled = false;
      runBtn.textContent = 'Run one dry quote';
    }

    if (!quote && !confidentialUnavailable && !quoteError) {
      partnerMain.setAttribute('data-proof-open', 'false');
      verdictRow.setAttribute('data-state', 'idle');
      verdictFigure.textContent = 'Paste key for one dry check';
      metricsLine.hidden = true;
      rulerStage.hidden = true;
      inspectBtn.hidden = true;
      inspectBtn.textContent = 'Inspect proof';
      inspectBtn.setAttribute('aria-expanded', 'false');
      proofPanel.hidden = true;
      clearIdleDomSurfaces();
      evidenceFacts.textContent = 'Key cleared immediately after one request';
      return;
    }

    const freshness = computeFreshnessNow();
    const decision = evaluateCover({
      privateBalanceAtomic: balance ? balance.availableAtomic : null,
      quoteMinOutAtomic: quote ? quote.minAmountOutAtomic : null,
      targetAtomic: targetState.inputError ? null : targetState.targetAtomic,
      decimals,
      freshness,
      confidentialUnavailable,
    });

    verdictRow.setAttribute(
      'data-state',
      decision.status === 'lot_covers_target' || decision.status === 'already_covered'
        ? 'covered'
        : decision.status === 'shortfall'
          ? 'shortfall'
          : 'warning',
    );
    verdictFigure.textContent = decision.headline;
    verdictSpare.hidden = !(
      decision.status === 'lot_covers_target' &&
      decision.diffDisplay &&
      decision.deltaAtomic !== 0n
    );
    if (!verdictSpare.hidden && decision.diffDisplay) {
      verdictSpare.textContent = `${decision.diffDisplay.display} spare`;
    } else {
      verdictSpare.textContent = '';
    }

    metricsLine.hidden = false;
    metricPrivate.textContent = balance
      ? `${formatCompactFigure(balance.availableAtomic, decimals, { maxDecimals: 4 })} USDC`
      : 'Unavailable';
    metricQuoteLabel.textContent =
      activeMode === 'advanced' ? 'Advanced minimum' : 'Basic minimum';
    metricQuote.textContent = quote
      ? formatCompactFigure(quote.minAmountOutAtomic, decimals, { maxDecimals: 4 })
      : 'Unavailable';

    if (
      !(targetInputHandle?.isComposing() ?? false) &&
      (document.activeElement !== targetInput || !targetState.inputError)
    ) {
      targetInput.value = targetState.inputRaw;
    }
    syncTargetInputWidth(targetInput);
    targetInput.setAttribute('aria-invalid', targetState.inputError ? 'true' : 'false');
    targetInput.disabled = quote === null || confidentialUnavailable || Boolean(freshness && !freshness.fresh);

    resetTargetBtn.hidden = !(
      targetState.initialSuggestedTarget !== null &&
      targetState.targetAtomic !== targetState.initialSuggestedTarget &&
      !targetInput.disabled
    );

    sublineNote.textContent = targetState.inputError ?? quoteError ?? decision.subline;
    sublineNote.setAttribute('data-tone', targetState.inputError || quoteError ? 'error' : 'neutral');

    rulerStage.hidden = quote === null || confidentialUnavailable;
    if (!rulerStage.hidden) {
      syncRangeSliderToTarget(
        targetSlider,
        targetState.axisMaxAtomic,
        targetState.targetAtomic,
        decimals,
        true,
      );
      targetSlider.disabled = targetInput.disabled;

      rulerView.render({
        decision,
        axisMaxAtomic: targetState.axisMaxAtomic,
        quoteLabel: metricQuoteLabel.textContent,
        decimals,
        isDragging,
      });
    }

    inspectBtn.hidden = false;
    inspectBtn.textContent = proofOpen ? 'Hide proof' : 'Inspect proof';
    inspectBtn.setAttribute('aria-expanded', proofOpen ? 'true' : 'false');
    evidenceFacts.textContent = lastProbe ? lastProbe.summary : 'Partner dry quote finished';

    partnerMain.setAttribute('data-proof-open', proofOpen ? 'true' : 'false');
    proofPanel.hidden = !proofOpen;
    if (proofOpen) {
      renderProofPanel(
        proofPanel,
        {
          balance,
          balanceError,
          simulation,
          simulationError,
          quote,
          quoteError,
          advancedProbe: activeMode === 'advanced' ? lastProbe : null,
          basicProbe: activeMode === 'basic' ? lastProbe : null,
          catalog,
          decision,
          freshness,
          targetEditNetworkRequests: policy.getRequestsSinceSnapshot(),
          isPartnerPage: true,
          activeQuoteMode: activeMode,
        },
        {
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

  const runOneShotPartnerCheck = async (): Promise<void> => {
    if (retryBlockedUntilMs > Date.now()) return;

    const rawKey = jwtInput.value;
    // Immediately clear input field BEFORE awaiting any network I/O (spec §5, T49)
    clearSecretInput();

    const validKey = validatePartnerApiKey(rawKey);
    if (!validKey) {
      quoteError = 'Enter a valid Partner JWT (ASCII header format, no Bearer prefix).';
      confidentialUnavailable = false;
      render();
      return;
    }

    clearFreshnessTimers();
    if (activeController) {
      activeController.abort();
    }
    const controller = new AbortController();
    activeController = controller;
    const timer = window.setTimeout(() => controller.abort(), TOTAL_FLOW_TIMEOUT_MS);

    const flowGen = policy.bumpGeneration();
    activeMode = selectedMode();
    loading = true;
    quote = null;
    quoteError = null;
    confidentialUnavailable = false;
    render();

    try {
      const [tokens, saltInfo] = await Promise.all([
        fetchVerifiedTokens(policy, controller.signal),
        fetchIntentsSalt(policy, controller.signal),
      ]);
      if (policy.getGeneration() !== flowGen) return;
      catalog = tokens;

      // Build isolated tab session & independent Key A simulation alongside single BYO quote
      const balancePromise = (async () => {
        try {
          session.wipe();
          await session.authenticateEphemeral(policy, saltInfo.currentSalt, controller.signal);
          const nextBalance = await session.fetchPrivateBalance(policy, tokens.usdc.assetId, controller.signal);
          if (policy.getGeneration() !== flowGen) return;
          balance = nextBalance;
          balanceError = null;
        } catch (err) {
          if (policy.getGeneration() !== flowGen) return;
          balance = null;
          if (err instanceof PolicyError && err.kind === 'rate_limited_429') {
            scheduleRetryCooldown(err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
          }
          balanceError = err instanceof Error ? err.message : 'Private balance unavailable.';
        }
      })();

      const simPromise = (async () => {
        try {
          const nextSim = await simulateEmptyIntentWithKeyA(
            policy,
            saltInfo.currentSalt,
            controller.signal,
          );
          if (policy.getGeneration() !== flowGen) return;
          simulation = nextSim;
          simulationError = null;
        } catch (err) {
          if (policy.getGeneration() !== flowGen) return;
          simulation = null;
          simulationError = err instanceof Error ? err.message : 'Simulation failed.';
        }
      })();

      const probePromise = probeConfidentialAccess({
        policy,
        originAsset: tokens.bnb.assetId,
        destinationAsset: tokens.usdc.assetId,
        level: activeMode,
        partnerApiKey: validKey,
        signal: controller.signal,
      });

      const [, , probe] = await Promise.all([balancePromise, simPromise, probePromise]);
      if (policy.getGeneration() !== flowGen) return;

      lastProbe = probe;
      policy.markSnapshotRequestBaseline();

      if (probe.kind === 'verified_quote') {
        quote = probe.quote;
        confidentialUnavailable = false;
        quoteError = null;
        const combined =
          (balance?.availableAtomic ?? 0n) + quote.minAmountOutAtomic;
        const suggested = computeInitialSuggestedTarget(combined, tokens.usdc.decimals);
        targetState.initialSuggestedTarget = suggested;
        if (suggested !== null) {
          targetState.targetAtomic = suggested;
          targetState.inputRaw = formatCentEditable(suggested, tokens.usdc.decimals);
          targetState.lastCommittedTarget = suggested;
          targetState.userHasEditedTarget = false;
        }
        targetState.axisMaxAtomic = computeSnapshotAxisMax(
          combined,
          targetState.targetAtomic,
          tokens.usdc.decimals,
        );
        armFreshnessExpiry();
      } else {
        quote = null;
        confidentialUnavailable = true;
        quoteError = probe.summary;
        if (probe.kind === 'error' && probe.errorKind === 'rate_limited_429') {
          scheduleRetryCooldown(probe.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
        }
      }
    } catch (err) {
      if (policy.getGeneration() !== flowGen) return;
      if (err instanceof PolicyError && err.kind === 'rate_limited_429') {
        scheduleRetryCooldown(err.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SEC);
      }
      quote = null;
      confidentialUnavailable = true;
      quoteError = err instanceof Error ? err.message : 'Partner dry quote request failed.';
    } finally {
      window.clearTimeout(timer);
      clearSecretInput();
      if (activeController === controller) {
        activeController = null;
      }
      if (policy.getGeneration() === flowGen) {
        loading = false;
        render();
      }
    }
  };

  runBtn.addEventListener('click', () => {
    void runOneShotPartnerCheck();
  });

  inspectBtn.addEventListener('click', () => {
    proofOpen = !proofOpen;
    render();
  });

  clearBtn.addEventListener('click', () => {
    wipeAll();
  });

  attachResetButtonHandler(resetTargetBtn, () => {
    const restored = applyTargetReset(targetState, computeCombinedAtomic(), getDecimals());
    if (restored !== null) {
      render();
      const decision = evaluateCover({
        privateBalanceAtomic: balance ? balance.availableAtomic : null,
        quoteMinOutAtomic: quote ? quote.minAmountOutAtomic : null,
        targetAtomic: targetState.targetAtomic,
        decimals: getDecimals(),
        freshness: computeFreshnessNow(),
        confidentialUnavailable,
      });
      liveAnnouncer.textContent = `${decision.headline}. ${decision.subline}`;
    }
  });

  // Prevent accidental Enter submission on password input
  jwtInput.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  });

  // Shared IME-safe numeric target input + Enter commit + Escape revert (P1-5)
  targetInputHandle = attachTargetInputHandlers(targetInput, {
    getDecimals,
    getCurrentTarget: () => targetState.targetAtomic,
    getLastCommittedTarget: () => targetState.lastCommittedTarget,
    onValidLiveValue: (raw, atomic) => {
      targetState.inputRaw = raw;
      targetState.inputError = null;
      targetState.targetAtomic = atomic;
      targetState.userHasEditedTarget = true;
      expandAxisIfNeeded();
      render();
    },
    onInvalidLiveValue: (raw, message) => {
      targetState.inputRaw = raw;
      targetState.inputError = message;
      targetState.userHasEditedTarget = true;
      render();
    },
    onStepOrCommit: (atomic) => {
      applyTargetValue(atomic, { commit: true });
    },
    onRevert: (committedAtomic) => {
      applyTargetValue(committedAtomic, { commit: false, fitAxis: true });
    },
  });

  attachTargetSliderHandlers(targetSlider, {
    getDecimals,
    getCurrentTarget: () => targetState.targetAtomic,
    getLastCommittedTarget: () => targetState.lastCommittedTarget,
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

  // Strict partner wipe on tab hide or pagehide (spec §5 line 166, T49, T58)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      wipeAll();
    }
  });
  window.addEventListener('pagehide', () => {
    wipeAll();
  });
  window.addEventListener('pageshow', (event: PageTransitionEvent) => {
    if (event.persisted) {
      wipeAll();
    } else if (!loading && !quote && !confidentialUnavailable && !quoteError) {
      clearIdleDomSurfaces();
    }
  });

  render();
}

if (typeof document !== 'undefined' && document.getElementById('partner-main')) {
  bootstrapPartnerApp();
}
