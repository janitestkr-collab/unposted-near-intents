import {
  CANONICAL_DECIMALS,
  centUnit,
  computeNiceAxisMax,
  formatCentEditable,
  maxTargetAtomic,
  parseTargetUsdc,
  pow10,
} from '../domain/amount.ts';

export function syncTargetInputWidth(input: HTMLInputElement, text?: string): void {
  const value = text ?? input.value;
  const ch = Math.max(8, value.length + 1);
  input.style.setProperty('--target-ch', String(ch));
}

export function resetTargetInputElement(input: HTMLInputElement): void {
  input.value = '';
  input.defaultValue = '';
  if (typeof input.removeAttribute === 'function') {
    input.removeAttribute('value');
  }
  input.autocomplete = 'off';
  if (typeof input.setAttribute === 'function') {
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('aria-invalid', 'false');
  }
  input.disabled = false;
  syncTargetInputWidth(input, '');
}

export function resetRangeSliderElement(
  slider: HTMLInputElement,
  axisMaxAtomic: bigint = computeNiceAxisMax(pow10(CANONICAL_DECIMALS), CANONICAL_DECIMALS),
  decimals: number = CANONICAL_DECIMALS,
): void {
  const u = centUnit(decimals);
  const maxSliderUsdc = Math.max(1, Number(axisMaxAtomic / u) / 100);
  const maxStr = maxSliderUsdc.toFixed(2);
  slider.min = '0.01';
  slider.max = maxStr;
  slider.step = '0.01';
  slider.defaultValue = '0.01';
  slider.value = '0.01';
  if (typeof slider.setAttribute === 'function') {
    slider.setAttribute('min', '0.01');
    slider.setAttribute('max', maxStr);
    slider.setAttribute('step', '0.01');
    slider.setAttribute('value', '0.01');
  }
  if (typeof slider.removeAttribute === 'function') {
    slider.removeAttribute('aria-valuenow');
    slider.removeAttribute('aria-valuetext');
  }
  slider.disabled = false;
}

export function computeSnapshotAxisMax(
  combinedAtomic: bigint,
  targetAtomic: bigint | null,
  decimals: number,
): bigint {
  const T = targetAtomic ?? 0n;
  const maxVal = combinedAtomic > T ? combinedAtomic : T;
  return computeNiceAxisMax(maxVal > 0n ? maxVal : pow10(decimals), decimals);
}

export function computeExpandedAxisMax(
  currentAxisMax: bigint,
  combinedAtomic: bigint,
  targetAtomic: bigint | null,
  decimals: number,
): bigint {
  const T = targetAtomic ?? 0n;
  const maxVal = combinedAtomic > T ? combinedAtomic : T;
  if (maxVal > 0n && (maxVal > currentAxisMax || currentAxisMax === 0n)) {
    return computeNiceAxisMax(maxVal, decimals);
  }
  return currentAxisMax;
}

export function syncRangeSliderToTarget(
  slider: HTMLInputElement,
  axisMaxAtomic: bigint,
  targetAtomic: bigint | null,
  decimals: number,
  includeAriaValueText = false,
): void {
  const u = centUnit(decimals);
  const maxSliderUsdc = Math.max(1, Number(axisMaxAtomic / u) / 100);
  const curUsdc = targetAtomic !== null ? Number(targetAtomic / u) / 100 : 0.01;
  slider.min = '0.01';
  slider.max = maxSliderUsdc.toFixed(2);
  slider.step = '0.01';
  slider.value = Math.min(Math.max(0.01, curUsdc), maxSliderUsdc).toFixed(2);
  if (includeAriaValueText) {
    slider.setAttribute(
      'aria-valuetext',
      `${targetAtomic !== null ? formatCentEditable(targetAtomic, decimals) : 'invalid'} USDC`,
    );
  }
}

export interface TargetAxisSnapshot {
  targetAtomic: bigint | null;
  initialSuggestedTarget: bigint | null;
  lastCommittedTarget: bigint | null;
  axisMaxAtomic: bigint;
  inputRaw: string;
  inputError: string | null;
  userHasEditedTarget: boolean;
}

export function applyTargetReset(
  snapshot: TargetAxisSnapshot,
  combinedAtomic: bigint,
  decimals: number,
): bigint | null {
  if (snapshot.initialSuggestedTarget === null) return null;
  const minVal = centUnit(decimals);
  const maxVal = maxTargetAtomic(decimals);
  const clamped =
    snapshot.initialSuggestedTarget < minVal
      ? minVal
      : snapshot.initialSuggestedTarget > maxVal
        ? maxVal
        : snapshot.initialSuggestedTarget;

  snapshot.targetAtomic = clamped;
  snapshot.lastCommittedTarget = clamped;
  snapshot.inputRaw = formatCentEditable(clamped, decimals);
  snapshot.inputError = null;
  snapshot.userHasEditedTarget = false;
  snapshot.axisMaxAtomic = computeSnapshotAxisMax(combinedAtomic, clamped, decimals);
  return clamped;
}

export interface TargetSliderBindings {
  readonly getDecimals: () => number;
  readonly getCurrentTarget: () => bigint | null;
  readonly getLastCommittedTarget: () => bigint | null;
  readonly onPreview: (atomic: bigint) => void;
  readonly onStepOrCommit: (atomic: bigint) => void;
  readonly onRevert: (committedAtomic: bigint) => void;
}

export function attachTargetSliderHandlers(
  slider: HTMLInputElement,
  bindings: TargetSliderBindings,
): () => void {
  const onInput = (): void => {
    const parsed = parseTargetUsdc(slider.value, bindings.getDecimals());
    if (parsed.ok) {
      bindings.onPreview(parsed.atomic);
    }
  };

  const onChange = (): void => {
    const parsed = parseTargetUsdc(slider.value, bindings.getDecimals());
    if (parsed.ok) {
      bindings.onStepOrCommit(parsed.atomic);
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const decimals = bindings.getDecimals();
    const u = centUnit(decimals);

    if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowRight')) {
      event.preventDefault();
      const base = bindings.getCurrentTarget() ?? bindings.getLastCommittedTarget() ?? u;
      bindings.onStepOrCommit(base + 100n * u);
    } else if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowLeft')) {
      event.preventDefault();
      const base = bindings.getCurrentTarget() ?? bindings.getLastCommittedTarget() ?? u;
      const step = 100n * u;
      const next = base > step ? base - step : u;
      bindings.onStepOrCommit(next);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const parsed = parseTargetUsdc(slider.value, decimals);
      const target = parsed.ok
        ? parsed.atomic
        : (bindings.getCurrentTarget() ?? bindings.getLastCommittedTarget());
      if (target !== null) {
        bindings.onStepOrCommit(target);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      const last = bindings.getLastCommittedTarget();
      if (last !== null) {
        bindings.onRevert(last);
      }
    }
  };

  slider.addEventListener('input', onInput);
  slider.addEventListener('change', onChange);
  slider.addEventListener('keydown', onKeyDown);

  return () => {
    slider.removeEventListener('input', onInput);
    slider.removeEventListener('change', onChange);
    slider.removeEventListener('keydown', onKeyDown);
  };
}

export function attachResetButtonHandler(
  button: HTMLButtonElement,
  onReset: () => void,
): () => void {
  const onClick = (): void => {
    onReset();
  };
  button.addEventListener('click', onClick);
  return () => {
    button.removeEventListener('click', onClick);
  };
}

export interface TargetInputBindings {
  readonly getDecimals: () => number;
  readonly getCurrentTarget: () => bigint | null;
  readonly getLastCommittedTarget: () => bigint | null;
  readonly onValidLiveValue: (raw: string, atomic: bigint) => void;
  readonly onInvalidLiveValue: (raw: string, message: string) => void;
  readonly onStepOrCommit: (atomic: bigint) => void;
  readonly onRevert: (committedAtomic: bigint) => void;
}

export interface TargetInputHandle {
  readonly isComposing: () => boolean;
  readonly reset: () => void;
  readonly destroy: () => void;
}

export function attachTargetInputHandlers(
  input: HTMLInputElement,
  bindings: TargetInputBindings,
): TargetInputHandle {
  let composing = false;
  let lastCompositionEndAt: number | null = null;

  const evaluateRawValue = (raw: string): void => {
    syncTargetInputWidth(input, raw);
    const parsed = parseTargetUsdc(raw, bindings.getDecimals());
    if (!parsed.ok) {
      bindings.onInvalidLiveValue(raw, parsed.message);
      return;
    }
    bindings.onValidLiveValue(raw, parsed.atomic);
  };

  const onCompositionStart = (): void => {
    composing = true;
  };

  const onCompositionEnd = (event: CompositionEvent): void => {
    composing = false;
    lastCompositionEndAt = event.timeStamp;
    evaluateRawValue(input.value);
  };

  const onInput = (event: Event): void => {
    syncTargetInputWidth(input, input.value);
    const inputEvt = event as InputEvent;
    if (composing || Boolean(inputEvt.isComposing)) {
      return;
    }
    evaluateRawValue(input.value);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      composing ||
      event.isComposing ||
      event.keyCode === 229 ||
      (event.key === 'Enter' &&
        lastCompositionEndAt !== null &&
        Math.abs(event.timeStamp - lastCompositionEndAt) < 50)
    ) {
      return;
    }

    const decimals = bindings.getDecimals();
    const u = centUnit(decimals);
    const step = event.shiftKey ? 100n * u : u;

    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
      event.preventDefault();
      const base = bindings.getCurrentTarget() ?? bindings.getLastCommittedTarget() ?? u;
      bindings.onStepOrCommit(base + step);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const base = bindings.getCurrentTarget() ?? bindings.getLastCommittedTarget() ?? u;
      const next = base > step ? base - step : u;
      bindings.onStepOrCommit(next);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const parsed = parseTargetUsdc(input.value, decimals);
      if (parsed.ok) {
        bindings.onStepOrCommit(parsed.atomic);
      } else {
        bindings.onInvalidLiveValue(input.value, parsed.message);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      const last = bindings.getLastCommittedTarget();
      if (last !== null) {
        bindings.onRevert(last);
      }
    }
  };

  input.addEventListener('compositionstart', onCompositionStart);
  input.addEventListener('compositionend', onCompositionEnd);
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKeyDown);

  return {
    isComposing: () => composing,
    reset: () => {
      composing = false;
      lastCompositionEndAt = null;
      resetTargetInputElement(input);
    },
    destroy: () => {
      composing = false;
      lastCompositionEndAt = null;
      input.removeEventListener('compositionstart', onCompositionStart);
      input.removeEventListener('compositionend', onCompositionEnd);
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeyDown);
    },
  };
}
