import {
  CANONICAL_DECIMALS,
  atomicToRatio,
  centUnit,
  computeNiceAxisMax,
  floorToCent,
  formatCentEditable,
  formatCompactFigure,
  pow10,
} from '../domain/amount.ts';
import type { CoverDecision } from '../domain/cover.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Main SVG logical geometry
export const MAIN_SVG_WIDTH = 860;
export const MAIN_SVG_HEIGHT = 114;
export const MAIN_TRACK_LEFT = 14;
export const MAIN_TRACK_RIGHT = 846;
export const MAIN_TRACK_WIDTH = MAIN_TRACK_RIGHT - MAIN_TRACK_LEFT;
const TRACK_Y = 38;
const TRACK_H = 18;

// Inset loupe SVG logical geometry
export const LOUPE_SVG_WIDTH = 248;
export const LOUPE_SVG_HEIGHT = 96;
export const LOUPE_TRACK_LEFT = 14;
export const LOUPE_TRACK_RIGHT = 234;
export const LOUPE_TRACK_WIDTH = LOUPE_TRACK_RIGHT - LOUPE_TRACK_LEFT;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

export interface LoupeGeometry {
  readonly visible: boolean;
  readonly windowMinAtomic: bigint;
  readonly windowMaxAtomic: bigint;
  readonly magnification: number;
  readonly caption: string;
  readonly combinedX: number;
  readonly targetX: number;
}

export function computeLoupeGeometry(params: {
  combinedAtomic: bigint | null;
  targetAtomic: bigint | null;
  axisMaxAtomic: bigint;
  decimals?: number;
}): LoupeGeometry {
  const decimals = params.decimals ?? CANONICAL_DECIMALS;
  const { combinedAtomic: C, targetAtomic: T, axisMaxAtomic } = params;

  if (C === null || T === null || axisMaxAtomic <= 0n) {
    return {
      visible: false,
      windowMinAtomic: 0n,
      windowMaxAtomic: 0n,
      magnification: 1,
      caption: '',
      combinedX: LOUPE_TRACK_LEFT,
      targetX: LOUPE_TRACK_LEFT,
    };
  }

  const u = centUnit(decimals);
  const oneUsdc = pow10(decimals);
  const axisUsdc = Number(axisMaxAtomic) / Number(oneUsdc);
  const mainPxPerUsdc = MAIN_TRACK_WIDTH / Math.max(axisUsdc, 0.01);
  const oneCentPxOnMain = mainPxPerUsdc * 0.01;
  const diffAtomic = T >= C ? T - C : C - T;
  const diffPxOnMain = atomicToRatio(diffAtomic, axisMaxAtomic) * MAIN_TRACK_WIDTH;

  // Show loupe whenever 1 cent is sub-pixel on the main ruler or markers are close (< 28px apart)
  const needsLoupe = oneCentPxOnMain < 1 || diffPxOnMain < 28;
  if (!needsLoupe) {
    return {
      visible: false,
      windowMinAtomic: 0n,
      windowMaxAtomic: 0n,
      magnification: 1,
      caption: '',
      combinedX: LOUPE_TRACK_LEFT,
      targetX: LOUPE_TRACK_LEFT,
    };
  }

  const lowMarker = C < T ? C : T;
  const highMarker = C > T ? C : T;
  const rawSpan = highMarker - lowMarker;
  const milliUnit = pow10(decimals - 3);
  const subCentGap = rawSpan > 0n && rawSpan < u / 2n;

  let winMin: bigint;
  let winMax: bigint;
  let captionDecimals = 2;

  if (subCentGap) {
    // Tight millicent zoom so sub-0.005 USDC crossings stay legibly separated in the loupe
    const pad = rawSpan * 3n > milliUnit ? rawSpan * 3n : milliUnit * 2n;
    const minSpan = milliUnit * 4n;
    winMin = lowMarker > pad ? ((lowMarker - pad) / milliUnit) * milliUnit : 0n;
    winMax = ((highMarker + pad + milliUnit - 1n) / milliUnit) * milliUnit;
    if (winMax - winMin < minSpan) {
      winMax = winMin + minSpan;
    }
    captionDecimals = 3;
  } else {
    const minSpan = 3n * u;
    const pad = rawSpan > u ? rawSpan : u;
    winMin = lowMarker > pad ? floorToCent(lowMarker - pad, decimals) : 0n;
    winMax = floorToCent(highMarker + pad + u, decimals);
    if (winMax - winMin < minSpan) {
      winMax = winMin + minSpan;
    }
  }

  const winSpanAtomic = winMax - winMin;
  const winSpanUsdc = Number(winSpanAtomic) / Number(oneUsdc);
  const insetPxPerUsdc = LOUPE_TRACK_WIDTH / Math.max(winSpanUsdc, 0.001);
  const magnification = Math.max(2, Math.round(insetPxPerUsdc / mainPxPerUsdc));

  const combinedX = LOUPE_TRACK_LEFT + atomicToRatio(C - winMin, winSpanAtomic) * LOUPE_TRACK_WIDTH;
  const targetX = LOUPE_TRACK_LEFT + atomicToRatio(T - winMin, winSpanAtomic) * LOUPE_TRACK_WIDTH;

  const lowStr =
    captionDecimals === 3
      ? formatCompactFigure(winMin, decimals, { groupThousands: false, maxDecimals: 3 })
      : formatCentEditable(winMin, decimals);
  const highStr =
    captionDecimals === 3
      ? formatCompactFigure(winMax, decimals, { groupThousands: false, maxDecimals: 3 })
      : formatCentEditable(winMax, decimals);

  return {
    visible: true,
    windowMinAtomic: winMin,
    windowMaxAtomic: winMax,
    magnification,
    caption: `Magnified detail · ${magnification}× · ${lowStr}–${highStr} USDC`,
    combinedX,
    targetX,
  };
}

export interface RulerRenderInput {
  readonly decision: CoverDecision;
  readonly axisMaxAtomic: bigint;
  readonly quoteLabel: string;
  readonly decimals?: number;
  readonly isDragging: boolean;
}

export interface RulerCallbacks {
  readonly onDragStart: () => void;
  readonly onTargetPreview: (targetAtomic: bigint) => void;
  readonly onTargetCommit: (targetAtomic: bigint) => void;
}

export class CalibratedRulerView {
  private readonly mainHost: HTMLElement;
  private readonly loupePanel: HTMLElement;
  private readonly loupeCaption: HTMLElement;
  private readonly loupeHost: HTMLElement;
  private readonly rulerStage: HTMLElement;
  private readonly callbacks: RulerCallbacks;

  private activePointerId: number | null = null;
  private currentAxisMax: bigint = computeNiceAxisMax(pow10(CANONICAL_DECIMALS));
  private currentDecimals: number = CANONICAL_DECIMALS;
  private lastPreviewAtomic: bigint | null = null;
  private mainSvg: SVGSVGElement | null = null;

  constructor(
    rulerStage: HTMLElement,
    mainHost: HTMLElement,
    loupePanel: HTMLElement,
    loupeCaption: HTMLElement,
    loupeHost: HTMLElement,
    callbacks: RulerCallbacks,
  ) {
    this.rulerStage = rulerStage;
    this.mainHost = mainHost;
    this.loupePanel = loupePanel;
    this.loupeCaption = loupeCaption;
    this.loupeHost = loupeHost;
    this.callbacks = callbacks;
  }

  private clientXToTargetAtomic(clientX: number, svg: SVGSVGElement): bigint {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return centUnit(this.currentDecimals);
    const svgX = ((clientX - rect.left) / rect.width) * MAIN_SVG_WIDTH;
    const clampedX = Math.max(MAIN_TRACK_LEFT, Math.min(MAIN_TRACK_RIGHT, svgX));
    const ratio = (clampedX - MAIN_TRACK_LEFT) / MAIN_TRACK_WIDTH;

    const u = centUnit(this.currentDecimals);
    const maxCents = this.currentAxisMax / u;
    const pickedCents = BigInt(Math.max(1, Math.round(ratio * Number(maxCents))));
    return pickedCents * u;
  }

  private attachPointerHandlers(svg: SVGSVGElement, interactive: boolean): void {
    if (!interactive) return;

    svg.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.button !== 0) return;
      this.activePointerId = event.pointerId;
      svg.setPointerCapture(event.pointerId);
      svg.setAttribute('data-dragging', 'true');
      this.callbacks.onDragStart();
      const next = this.clientXToTargetAtomic(event.clientX, svg);
      this.lastPreviewAtomic = next;
      this.callbacks.onTargetPreview(next);
    });

    svg.addEventListener('pointermove', (event: PointerEvent) => {
      if (this.activePointerId !== event.pointerId) return;
      const next = this.clientXToTargetAtomic(event.clientX, svg);
      if (next !== this.lastPreviewAtomic) {
        this.lastPreviewAtomic = next;
        this.callbacks.onTargetPreview(next);
      }
    });

    const finishDrag = (event: PointerEvent): void => {
      if (this.activePointerId !== event.pointerId) return;
      if (svg.hasPointerCapture(event.pointerId)) {
        svg.releasePointerCapture(event.pointerId);
      }
      this.activePointerId = null;
      svg.setAttribute('data-dragging', 'false');
      const finalVal = this.lastPreviewAtomic ?? this.clientXToTargetAtomic(event.clientX, svg);
      this.lastPreviewAtomic = null;
      this.callbacks.onTargetCommit(finalVal);
    };

    svg.addEventListener('pointerup', finishDrag);
    svg.addEventListener('pointercancel', finishDrag);
  }

  render(input: RulerRenderInput): void {
    const decimals = input.decimals ?? CANONICAL_DECIMALS;
    this.currentAxisMax = input.axisMaxAtomic;
    this.currentDecimals = decimals;

    const { decision, axisMaxAtomic, quoteLabel } = input;
    const P = decision.privateBalanceAtomic;
    const Q = decision.quoteMinOutAtomic;
    const C = decision.combinedAtomic;
    const T = decision.targetAtomic;
    const isCovered =
      decision.status === 'lot_covers_target' || decision.status === 'already_covered';
    const isShortfall = decision.status === 'shortfall';
    const isUnknown = decision.status === 'unknown_balance';

    const xOf = (val: bigint): number => {
      const r = Math.max(0, Math.min(1, atomicToRatio(val, axisMaxAtomic)));
      return MAIN_TRACK_LEFT + r * MAIN_TRACK_WIDTH;
    };

    const svg = svgEl('svg', {
      class: 'ruler-svg',
      viewBox: `0 0 ${MAIN_SVG_WIDTH} ${MAIN_SVG_HEIGHT}`,
      role: 'img',
      'aria-label': 'Calibrated proportional reserve measuring rule',
      'data-dragging': input.isDragging ? 'true' : 'false',
    });

    // 1. Track background bar
    svg.appendChild(
      svgEl('rect', {
        x: MAIN_TRACK_LEFT,
        y: TRACK_Y,
        width: MAIN_TRACK_WIDTH,
        height: TRACK_H,
        rx: 2,
        fill: '#ffffff',
        stroke: '#d6d6e0',
        'stroke-width': 1,
      }),
    );

    // 2. Proportional filled spans (P + Q) or muted Q-only reference when unknown
    if (isUnknown && Q !== null && Q > 0n) {
      const xQ = xOf(Q);
      svg.appendChild(
        svgEl('rect', {
          x: MAIN_TRACK_LEFT,
          y: TRACK_Y + 1,
          width: Math.max(0, xQ - MAIN_TRACK_LEFT),
          height: TRACK_H - 2,
          fill: '#f1f1f6',
        }),
      );
    } else if (P !== null && Q !== null && C !== null) {
      const xP = xOf(P);
      const xC = xOf(C);
      if (P > 0n && xP > MAIN_TRACK_LEFT) {
        svg.appendChild(
          svgEl('rect', {
            x: MAIN_TRACK_LEFT,
            y: TRACK_Y + 1,
            width: Math.max(0, xP - MAIN_TRACK_LEFT),
            height: TRACK_H - 2,
            fill: '#dfe0f7',
          }),
        );
      }
      if (xC > xP) {
        svg.appendChild(
          svgEl('rect', {
            x: xP,
            y: TRACK_Y + 1,
            width: Math.max(0, xC - xP),
            height: TRACK_H - 2,
            fill: '#edecfb',
          }),
        );
      }
    }

    // 3. Center hairline + calibrated integer tick marks (<= 20 ticks for clarity)
    svg.appendChild(
      svgEl('line', {
        x1: MAIN_TRACK_LEFT,
        y1: TRACK_Y + TRACK_H / 2,
        x2: MAIN_TRACK_RIGHT,
        y2: TRACK_Y + TRACK_H / 2,
        stroke: '#c6c6d4',
        'stroke-width': 1,
      }),
    );

    const tickCount = 20;
    for (let i = 0; i <= tickCount; i += 1) {
      const tx = MAIN_TRACK_LEFT + (MAIN_TRACK_WIDTH * i) / tickCount;
      const major = i % 5 === 0;
      svg.appendChild(
        svgEl('line', {
          x1: tx.toFixed(2),
          y1: major ? TRACK_Y + 2 : TRACK_Y + 5,
          x2: tx.toFixed(2),
          y2: major ? TRACK_Y + TRACK_H - 2 : TRACK_Y + TRACK_H - 5,
          stroke: major ? '#858596' : '#b7b7c7',
          'stroke-width': 1,
        }),
      );
    }

    // 4. Separate Q-only baseline hairline below the bar when P > 0 (shows private balance delta)
    if (P !== null && P > 0n && Q !== null && Q > 0n) {
      const xQ = xOf(Q);
      svg.appendChild(
        svgEl('line', {
          x1: MAIN_TRACK_LEFT,
          y1: TRACK_Y + TRACK_H + 6,
          x2: xQ.toFixed(2),
          y2: TRACK_Y + TRACK_H + 6,
          stroke: '#858596',
          'stroke-width': 1.25,
          'stroke-dasharray': '3 2',
        }),
      );
      svg.appendChild(
        svgEl('line', {
          x1: xQ.toFixed(2),
          y1: TRACK_Y + TRACK_H + 2,
          x2: xQ.toFixed(2),
          y2: TRACK_Y + TRACK_H + 10,
          stroke: '#554e7b',
          'stroke-width': 1.5,
        }),
      );
      svg.appendChild(
        svgEl(
          'text',
          {
            x: Math.min(xQ + 6, MAIN_TRACK_RIGHT - 110).toFixed(2),
            y: TRACK_Y + TRACK_H + 10,
            fill: '#646472',
            'font-size': 11,
            'font-variant-numeric': 'tabular-nums',
          },
          `Quote only ${formatCompactFigure(Q, decimals, { maxDecimals: 3 })}`,
        ),
      );
    }

    // 5. Axis end labels (0 and axisMax)
    svg.appendChild(
      svgEl(
        'text',
        {
          x: MAIN_TRACK_LEFT,
          y: 80,
          fill: '#646472',
          'font-size': 12,
          'font-variant-numeric': 'tabular-nums',
        },
        '0',
      ),
    );

    const maxLabel = `${formatCompactFigure(axisMaxAtomic, decimals, { maxDecimals: 0 })} USDC`;
    svg.appendChild(
      svgEl(
        'text',
        {
          x: MAIN_TRACK_RIGHT,
          y: TRACK_Y - 12,
          'text-anchor': 'end',
          fill: '#646472',
          'font-size': 12,
          'font-variant-numeric': 'tabular-nums',
        },
        maxLabel,
      ),
    );

    // 6. Pinned stationary reference hairline (C = P + Q, or Q when unknown)
    const refAtomic = C ?? (isUnknown ? Q : null);
    const xRef = refAtomic !== null ? xOf(refAtomic) : null;
    if (xRef !== null && refAtomic !== null) {
      svg.appendChild(
        svgEl('line', {
          x1: xRef.toFixed(2),
          y1: TRACK_Y - 5,
          x2: xRef.toFixed(2),
          y2: TRACK_Y + TRACK_H + 5,
          stroke: isUnknown ? '#858596' : '#28253b',
          'stroke-width': 1.75,
        }),
      );
    }

    // 7. Shortfall caliper bracket on main scale when gap is visually wide enough
    const xT = T !== null ? xOf(T) : null;
    if (isShortfall && xRef !== null && xT !== null && xT - xRef >= 6) {
      const bracketGroup = svgEl('g', { class: 'caliper-bracket' });
      const by = TRACK_Y - 12;
      bracketGroup.appendChild(
        svgEl('line', {
          x1: xRef.toFixed(2),
          y1: by,
          x2: xT.toFixed(2),
          y2: by,
          stroke: '#7c3b4c',
          'stroke-width': 1.5,
        }),
      );
      bracketGroup.appendChild(
        svgEl('line', {
          x1: xRef.toFixed(2),
          y1: by - 4,
          x2: xRef.toFixed(2),
          y2: by + 4,
          stroke: '#7c3b4c',
          'stroke-width': 1.5,
        }),
      );
      bracketGroup.appendChild(
        svgEl('line', {
          x1: xT.toFixed(2),
          y1: by - 4,
          x2: xT.toFixed(2),
          y2: by + 4,
          stroke: '#7c3b4c',
          'stroke-width': 1.5,
        }),
      );
      svg.appendChild(bracketGroup);
    }

    // 8. Movable Target line with crisp geometric notch/caret handle (transform-based 140ms motion)
    if (xT !== null && T !== null) {
      const targetColor = isCovered ? '#376d53' : isShortfall ? '#7c3b4c' : '#28253b';
      const targetGroup = svgEl('g', {
        class: 'marker-target-group marker-movable',
      });
      targetGroup.style.transform = `translateX(${xT.toFixed(2)}px)`;

      // Vertical movable hairline at local x = 0
      targetGroup.appendChild(
        svgEl('line', {
          x1: 0,
          y1: TRACK_Y - 6,
          x2: 0,
          y2: TRACK_Y + TRACK_H + 6,
          stroke: targetColor,
          'stroke-width': 2.25,
        }),
      );

      // Distinct geometric downward notch/caret handle above track (non-color affordance)
      targetGroup.appendChild(
        svgEl('polygon', {
          points: '-6,22 6,22 0,30',
          fill: targetColor,
        }),
      );

      // Wide invisible hit-target rail for comfortable dragging
      targetGroup.appendChild(
        svgEl('rect', {
          x: -16,
          y: 16,
          width: 32,
          height: TRACK_H + 34,
          fill: 'transparent',
        }),
      );

      svg.appendChild(targetGroup);
    }

    // 9. Collision-safe marker readouts under the track
    if (xRef !== null && refAtomic !== null) {
      const refName = P !== null && P > 0n ? 'Combined P+Q' : quoteLabel;
      const refVal = formatCompactFigure(refAtomic, decimals, { maxDecimals: 4 });
      const collideWithTarget = xT !== null && Math.abs(xT - xRef) < 110;
      const refAnchor = collideWithTarget
        ? xT !== null && xRef <= xT
          ? 'end'
          : 'start'
        : xRef > MAIN_TRACK_RIGHT - 90
          ? 'end'
          : xRef < MAIN_TRACK_LEFT + 70
            ? 'start'
            : 'middle';
      const refOffsetX = collideWithTarget ? (xT !== null && xRef <= xT ? -8 : 8) : 0;
      const labelY = P !== null && P > 0n ? 94 : 84;

      svg.appendChild(
        svgEl(
          'text',
          {
            x: (xRef + refOffsetX).toFixed(2),
            y: labelY,
            'text-anchor': refAnchor,
            fill: '#646472',
            'font-size': 12,
          },
          refName,
        ),
      );
      svg.appendChild(
        svgEl(
          'text',
          {
            x: (xRef + refOffsetX).toFixed(2),
            y: labelY + 15,
            'text-anchor': refAnchor,
            fill: '#28253b',
            'font-size': 12,
            'font-weight': 600,
            'font-variant-numeric': 'tabular-nums',
          },
          refVal,
        ),
      );

      if (xT !== null && T !== null) {
        const targetAnchor = collideWithTarget
          ? xT >= xRef
            ? 'start'
            : 'end'
          : xT > MAIN_TRACK_RIGHT - 70
            ? 'end'
            : xT < MAIN_TRACK_LEFT + 60
              ? 'start'
              : 'middle';
        const targetOffsetX = collideWithTarget ? (xT >= xRef ? 8 : -8) : 0;
        const targetVal = formatCentEditable(T, decimals);

        svg.appendChild(
          svgEl(
            'text',
            {
              x: (xT + targetOffsetX).toFixed(2),
              y: labelY,
              'text-anchor': targetAnchor,
              fill: '#646472',
              'font-size': 12,
            },
            'Target',
          ),
        );
        svg.appendChild(
          svgEl(
            'text',
            {
              x: (xT + targetOffsetX).toFixed(2),
              y: labelY + 15,
              'text-anchor': targetAnchor,
              fill: '#28253b',
              'font-size': 12,
              'font-weight': 600,
              'font-variant-numeric': 'tabular-nums',
            },
            targetVal,
          ),
        );
      }
    }

    // Attach pointer drag when live comparison is active
    const canDrag =
      decision.status !== 'stale' &&
      decision.status !== 'confidential_unavailable' &&
      decision.quoteMinOutAtomic !== null;
    this.attachPointerHandlers(svg, canDrag);

    this.mainSvg = svg;
    this.mainHost.replaceChildren(svg);

    // 10. Render dynamic truthful magnified loupe
    const loupe = computeLoupeGeometry({
      combinedAtomic: C,
      targetAtomic: T,
      axisMaxAtomic,
      decimals,
    });

    if (loupe.visible && C !== null && T !== null) {
      this.rulerStage.setAttribute('data-loupe', 'visible');
      this.loupePanel.hidden = false;
      this.loupeCaption.textContent = loupe.caption;
      this.renderLoupeSvg(loupe, decision, quoteLabel, decimals);
    } else {
      this.rulerStage.setAttribute('data-loupe', 'hidden');
      this.loupePanel.hidden = true;
      this.loupeHost.replaceChildren();
    }
  }

  private renderLoupeSvg(
    loupe: LoupeGeometry,
    decision: CoverDecision,
    quoteLabel: string,
    decimals: number,
  ): void {
    const C = decision.combinedAtomic!;
    const T = decision.targetAtomic!;
    const P = decision.privateBalanceAtomic;
    const isCovered =
      decision.status === 'lot_covers_target' || decision.status === 'already_covered';
    const isShortfall = decision.status === 'shortfall';

    const svg = svgEl('svg', {
      class: 'loupe-svg',
      viewBox: `0 0 ${LOUPE_SVG_WIDTH} ${LOUPE_SVG_HEIGHT}`,
      role: 'img',
      'aria-label': loupe.caption,
    });

    const barY = 30;
    const barH = 22;

    // Base rail
    svg.appendChild(
      svgEl('line', {
        x1: LOUPE_TRACK_LEFT,
        y1: barY + barH / 2,
        x2: LOUPE_TRACK_RIGHT,
        y2: barY + barH / 2,
        stroke: '#c6c6d4',
        'stroke-width': 1,
      }),
    );

    // Shaded lavender region up to combined endpoint
    const fillW = Math.max(0, Math.min(LOUPE_TRACK_WIDTH, loupe.combinedX - LOUPE_TRACK_LEFT));
    if (fillW > 0) {
      svg.appendChild(
        svgEl('rect', {
          x: LOUPE_TRACK_LEFT,
          y: barY,
          width: fillW.toFixed(2),
          height: barH,
          fill: '#edecfb',
        }),
      );
    }

    // Subtle interior calibration ticks inside loupe
    for (let i = 1; i < 6; i += 1) {
      const tx = LOUPE_TRACK_LEFT + (LOUPE_TRACK_WIDTH * i) / 6;
      svg.appendChild(
        svgEl('line', {
          x1: tx.toFixed(2),
          y1: barY + 6,
          x2: tx.toFixed(2),
          y2: barY + barH - 6,
          stroke: '#b7b7c7',
          'stroke-width': 1,
        }),
      );
    }

    // Pinned reference line (C)
    svg.appendChild(
      svgEl('line', {
        x1: loupe.combinedX.toFixed(2),
        y1: barY - 4,
        x2: loupe.combinedX.toFixed(2),
        y2: barY + barH + 4,
        stroke: '#28253b',
        'stroke-width': 1.75,
      }),
    );

    // Movable target line with geometric caret notch
    const targetColor = isCovered ? '#376d53' : isShortfall ? '#7c3b4c' : '#28253b';
    svg.appendChild(
      svgEl('line', {
        x1: loupe.targetX.toFixed(2),
        y1: barY - 4,
        x2: loupe.targetX.toFixed(2),
        y2: barY + barH + 4,
        stroke: targetColor,
        'stroke-width': 2.25,
      }),
    );
    svg.appendChild(
      svgEl('polygon', {
        points: `${(loupe.targetX - 4.5).toFixed(2)},${barY - 10} ${(loupe.targetX + 4.5).toFixed(2)},${barY - 10} ${loupe.targetX.toFixed(2)},${barY - 4}`,
        fill: targetColor,
      }),
    );

    // Caliper bracket between C and T with explicit label
    const x1 = Math.min(loupe.combinedX, loupe.targetX);
    const x2 = Math.max(loupe.combinedX, loupe.targetX);
    if (x2 - x1 >= 2 && decision.diffDisplay && decision.deltaAtomic !== 0n) {
      const bracketY = 17;
      const bracketStroke = isShortfall ? '#7c3b4c' : '#376d53';
      svg.appendChild(
        svgEl('line', {
          x1: x1.toFixed(2),
          y1: bracketY,
          x2: x2.toFixed(2),
          y2: bracketY,
          stroke: bracketStroke,
          'stroke-width': 1.25,
        }),
      );
      svg.appendChild(
        svgEl('line', {
          x1: x1.toFixed(2),
          y1: bracketY - 3,
          x2: x1.toFixed(2),
          y2: bracketY + 3,
          stroke: bracketStroke,
          'stroke-width': 1.25,
        }),
      );
      svg.appendChild(
        svgEl('line', {
          x1: x2.toFixed(2),
          y1: bracketY - 3,
          x2: x2.toFixed(2),
          y2: bracketY + 3,
          stroke: bracketStroke,
          'stroke-width': 1.25,
        }),
      );
      const midX = (x1 + x2) / 2;
      const bracketLabel = isCovered
        ? `${decision.diffDisplay.display} spare`
        : decision.diffDisplay.display;
      svg.appendChild(
        svgEl(
          'text',
          {
            x: Math.max(54, Math.min(LOUPE_SVG_WIDTH - 54, midX)).toFixed(2),
            y: 11,
            'text-anchor': 'middle',
            fill: '#28253b',
            'font-size': 11,
            'font-weight': 500,
            'font-variant-numeric': 'tabular-nums',
          },
          bracketLabel,
        ),
      );
    }

    // Bottom labels aligned left/right cleanly without collision
    const refLabel = P !== null && P > 0n ? 'Combined' : quoteLabel;
    const refValue = formatCompactFigure(C, decimals, { maxDecimals: 4 });
    const targetValue = formatCentEditable(T, decimals);
    const refLeft = loupe.combinedX <= loupe.targetX;

    const leftVal = refLeft ? refValue : targetValue;
    const leftRole = refLeft ? refLabel : 'Target';
    const rightVal = refLeft ? targetValue : refValue;
    const rightRole = refLeft ? 'Target' : refLabel;

    svg.appendChild(
      svgEl(
        'text',
        {
          x: LOUPE_TRACK_LEFT,
          y: 72,
          fill: '#28253b',
          'font-size': 12,
          'font-weight': 600,
          'font-variant-numeric': 'tabular-nums',
        },
        leftVal,
      ),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: LOUPE_TRACK_LEFT,
          y: 86,
          fill: '#646472',
          'font-size': 11,
        },
        leftRole,
      ),
    );

    svg.appendChild(
      svgEl(
        'text',
        {
          x: LOUPE_TRACK_RIGHT,
          y: 72,
          'text-anchor': 'end',
          fill: '#28253b',
          'font-size': 12,
          'font-weight': 600,
          'font-variant-numeric': 'tabular-nums',
        },
        rightVal,
      ),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: LOUPE_TRACK_RIGHT,
          y: 86,
          'text-anchor': 'end',
          fill: '#646472',
          'font-size': 11,
        },
        rightRole,
      ),
    );

    this.loupeHost.replaceChildren(svg);
  }

  getMainSvg(): SVGSVGElement | null {
    return this.mainSvg;
  }
}
