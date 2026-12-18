import {
  CANONICAL_DECIMALS,
  centUnit,
  computeNiceAxisMax,
  formatCentEditable,
  formatCompactFigure,
  maxTargetAtomic,
  parseTargetUsdc,
  pow10,
} from './domain/amount.ts';
import {
  computeInitialSuggestedTarget,
  evaluateCover,
  evaluateFreshness,
  type FreshnessStatus,
} from './domain/cover.ts';
import { NetworkPolicy, TOTAL_FLOW_TIMEOUT_MS } from './net/policy.ts';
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
import { renderProofPanel } from './ui/proof.ts';
import { CalibratedRulerView } from './ui/rule.ts';

function mustGet<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required element #${id}`);
  return node as T;
}

export function bootstrapPartnerApp(): void {
  const policy = new NetworkPolicy();
  const session = new PrivateSessionManager();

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
  let targetAtomic: bigint | null = null;
  let initialSuggestedTarget: bigint | null = null;
  let inputRaw = '';
  let inputError: string | null = null;
  let axisMaxAtomic = computeNiceAxisMax(pow10(CANONICAL_DECIMALS));
  let isDragging = false;
  let proofOpen = false;
  let loading = false;
  let lastCommittedTarget: bigint | null = null;

  const getDecimals = (): number => catalog?.usdc.decimals ?? CANONICAL_DECIMALS;

  const selectedMode = (): 'basic' | 'advanced' => {
    const checked = document.querySelector<HTMLInputElement>('input[name="conf-mode"]:checked');
    return checked?.value === 'advanced' ? 'advanced' : 'basic';
  };

  const clearSecretInput = (): void => {
    jwtInput.value = '';
  };

  const computeFreshnessNow = (): FreshnessStatus | null => {
    if (!quote || !balance) return null;
    return evaluateFreshness(
      {
        quoteTimestampMs: quote.timestampMs,
        quoteObservedAtMs: quote.observedAtMs,
        balanceObservedAtMs: balance.observedAtMs,
        requestDeadlineMs: quote.requestDeadlineMs,
        sessionExpiresAtMs: balance.sessionExpiresAtMs,
      },
      Date.now(),
    );
  };

  const wipeAll = (): void => {
    clearSecretInput();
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
    confidentialUnavailable = false;
    targetAtomic = null;
    initialSuggestedTarget = null;
    inputRaw = '';
    inputError = null;
    proofOpen = false;
    loading = false;
    lastCommittedTarget = null;
    render();
  };

  const applyTargetValue = (
    nextAtomic: bigint,
    options: { commit: boolean; keepAxisFixed?: boolean },
  ): void => {
    const decimals = getDecimals();
    const u = centUnit(decimals);
    const maxVal = maxTargetAtomic(decimals);
    const clamped = nextAtomic < u ? u : nextAtomic > maxVal ? maxVal : nextAtomic;
    targetAtomic = clamped;
    inputRaw = formatCentEditable(clamped, decimals);
    inputError = null;
    if (!options.keepAxisFixed) {
      const C = balance && quote ? balance.availableAtomic + quote.minAmountOutAtomic : 0n;
      const top = clamped > C ? clamped : C;
      if (top > axisMaxAtomic) {
        axisMaxAtomic = computeNiceAxisMax(top, decimals);
      }
    }
    if (options.commit) {
      lastCommittedTarget = clamped;
    }
    render();
    if (options.commit) {
      const decision = evaluateCover({
        privateBalanceAtomic: balance ? balance.availableAtomic : null,
        quoteMinOutAtomic: quote ? quote.minAmountOutAtomic : null,
        targetAtomic,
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

    runBtn.disabled = false;
    runBtn.textContent = 'Run one dry quote';

    if (!quote && !confidentialUnavailable && !quoteError) {
      verdictRow.setAttribute('data-state', 'idle');
      verdictFigure.textContent = 'Paste key for one dry check';
      verdictSpare.hidden = true;
      metricsLine.hidden = true;
      rulerStage.hidden = true;
      inspectBtn.hidden = true;
      proofPanel.hidden = true;
      sublineNote.textContent = '';
      evidenceFacts.textContent = 'Key cleared immediately after one request';
      return;
    }

    const freshness = computeFreshnessNow();
    const decision = evaluateCover({
      privateBalanceAtomic: balance ? balance.availableAtomic : null,
      quoteMinOutAtomic: quote ? quote.minAmountOutAtomic : null,
      targetAtomic: inputError ? null : targetAtomic,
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

    if (document.activeElement !== targetInput || !inputError) {
      targetInput.value = inputRaw;
    }
    targetInput.setAttribute('aria-invalid', inputError ? 'true' : 'false');
    targetInput.disabled = quote === null || confidentialUnavailable || Boolean(freshness && !freshness.fresh);

    resetTargetBtn.hidden = !(
      initialSuggestedTarget !== null &&
      targetAtomic !== initialSuggestedTarget &&
      !targetInput.disabled
    );

    sublineNote.textContent = inputError ?? quoteError ?? decision.subline;
    sublineNote.setAttribute('data-tone', inputError || quoteError ? 'error' : 'neutral');

    rulerStage.hidden = quote === null || confidentialUnavailable;
    if (!rulerStage.hidden) {
      const u = centUnit(decimals);
      const maxUsdc = Math.max(1, Number(axisMaxAtomic / u) / 100);
      const curUsdc = targetAtomic !== null ? Number(targetAtomic / u) / 100 : 0.01;
      targetSlider.min = '0.01';
      targetSlider.max = maxUsdc.toFixed(2);
      targetSlider.step = '0.01';
      targetSlider.value = Math.min(Math.max(0.01, curUsdc), maxUsdc).toFixed(2);
      targetSlider.disabled = targetInput.disabled;

      rulerView.render({
        decision,
        axisMaxAtomic,
        quoteLabel: metricQuoteLabel.textContent,
        decimals,
        isDragging,
      });
    }

    inspectBtn.hidden = false;
    inspectBtn.textContent = proofOpen ? 'Hide proof' : 'Inspect proof';
    inspectBtn.setAttribute('aria-expanded', proofOpen ? 'true' : 'false');
    evidenceFacts.textContent = lastProbe ? lastProbe.summary : 'Partner dry quote finished';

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
          balance = await session.fetchPrivateBalance(policy, tokens.usdc.assetId, controller.signal);
          balanceError = null;
        } catch (err) {
          balance = null;
          balanceError = err instanceof Error ? err.message : 'Private balance unavailable.';
        }
      })();

      const simPromise = (async () => {
        try {
          simulation = await simulateEmptyIntentWithKeyA(
            policy,
            saltInfo.currentSalt,
            controller.signal,
          );
          simulationError = null;
        } catch (err) {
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
        initialSuggestedTarget = suggested;
        if (suggested !== null) {
          targetAtomic = suggested;
          inputRaw = formatCentEditable(suggested, tokens.usdc.decimals);
          lastCommittedTarget = suggested;
        }
        axisMaxAtomic = computeNiceAxisMax(
          targetAtomic && targetAtomic > combined ? targetAtomic : combined,
          tokens.usdc.decimals,
        );
      } else {
        quote = null;
        confidentialUnavailable = true;
        quoteError = probe.summary;
      }
    } catch (err) {
      if (policy.getGeneration() !== flowGen) return;
      quote = null;
      confidentialUnavailable = true;
      quoteError = err instanceof Error ? err.message : 'Partner dry quote request failed.';
    } finally {
      window.clearTimeout(timer);
      loading = false;
      clearSecretInput();
      if (activeController === controller) {
        activeController = null;
      }
      render();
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

  resetTargetBtn.addEventListener('click', () => {
    if (initialSuggestedTarget !== null) {
      applyTargetValue(initialSuggestedTarget, { commit: true });
    }
  });

  // Prevent accidental Enter submission on password input
  jwtInput.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  });

  targetInput.addEventListener('input', () => {
    inputRaw = targetInput.value;
    const parsed = parseTargetUsdc(targetInput.value, getDecimals());
    if (!parsed.ok) {
      inputError = parsed.message;
      render();
      return;
    }
    inputError = null;
    targetAtomic = parsed.atomic;
    render();
  });

  targetInput.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const decimals = getDecimals();
    const u = centUnit(decimals);
    const step = event.shiftKey ? 100n * u : u;
    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
      event.preventDefault();
      applyTargetValue((targetAtomic ?? u) + step, { commit: true });
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const base = targetAtomic ?? u;
      applyTargetValue(base > step ? base - step : u, { commit: true });
    } else if (event.key === 'Escape' && lastCommittedTarget !== null) {
      event.preventDefault();
      applyTargetValue(lastCommittedTarget, { commit: false });
    }
  });

  targetSlider.addEventListener('input', () => {
    const parsed = parseTargetUsdc(targetSlider.value, getDecimals());
    if (parsed.ok) applyTargetValue(parsed.atomic, { commit: false, keepAxisFixed: true });
  });

  targetSlider.addEventListener('change', () => {
    const parsed = parseTargetUsdc(targetSlider.value, getDecimals());
    if (parsed.ok) applyTargetValue(parsed.atomic, { commit: true, keepAxisFixed: false });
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

  render();
}

bootstrapPartnerApp();
