import { centUnit, parseTargetUsdc } from '../domain/amount.ts';

export function syncTargetInputWidth(input: HTMLInputElement, text?: string): void {
  const value = text ?? input.value;
  const ch = Math.max(8, value.length + 1);
  input.style.setProperty('--target-ch', String(ch));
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
    destroy: () => {
      input.removeEventListener('compositionstart', onCompositionStart);
      input.removeEventListener('compositionend', onCompositionEnd);
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeyDown);
    },
  };
}
