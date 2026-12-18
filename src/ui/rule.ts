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

// Inset loupe SVG logical geometry (raised caliper bracket with clear separation from caret)
export const LOUPE_SVG_WIDTH = 248;
export const LOUPE_SVG_HEIGHT = 104;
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
  readonly isMagnified: boolean;
  readonly caption: string;
  readonly combinedX: number;
  readonly targetX: number;
}

export function computeLoupeGeometry(params: {
  combinedAtomic: bigint | null;
  targetAtomic: bigint | null;
  axisMaxAtomic: bigint;
  decimals?: number;
  mainTrackCssPx?: number;
  loupeTrackCssPx?: number;
}): LoupeGeometry {
  const decimals = params.decimals ?? CANONICAL_DECIMALS;
  const { combinedAtomic: C, targetAtomic: T, axisMaxAtomic } = params;

  if (C === null || T === null || axisMaxAtomic <= 0n) {
    return {
      visible: false,
      windowMinAtomic: 0n,
      windowMaxAtomic: 0n,
      magnification: 1,
      isMagnified: false,
      caption: '',
      combinedX: LOUPE_TRACK_LEFT,
      targetX: LOUPE_TRACK_LEFT,
    };
  }

  const mainTrackPx =
    params.mainTrackCssPx !== undefined && Number.isFinite(params.mainTrackCssPx) && params.mainTrackCssPx > 0
      ? params.mainTrackCssPx
      : MAIN_TRACK_WIDTH;
  const loupeTrackPx =
    params.loupeTrackCssPx !== undefined && Number.isFinite(params.loupeTrackCssPx) && params.loupeTrackCssPx > 0
      ? params.loupeTrackCssPx
      : LOUPE_TRACK_WIDTH;

  const u = centUnit(decimals);
  const oneUsdc = pow10(decimals);
  const axisUsdc = Number(axisMaxAtomic) / Number(oneUsdc);
  const mainPxPerUsdc = mainTrackPx / Math.max(axisUsdc, 0.01);
  const oneCentPxOnMain = mainPxPerUsdc * 0.01;
  const diffAtomic = T >= C ? T - C : C - T;
  const diffPxOnMain = atomicToRatio(diffAtomic, axisMaxAtomic) * mainTrackPx;

  // Show loupe whenever 1 cent is sub-pixel on the main ruler or markers are close (< 28px apart)
  const needsLoupe = oneCentPxOnMain < 1 || diffPxOnMain < 28;
  if (!needsLoupe) {
    return {
      visible: false,
      windowMinAtomic: 0n,
      windowMaxAtomic: 0n,
      magnification: 1,
      isMagnified: false,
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
  const insetPxPerUsdc = loupeTrackPx / Math.max(winSpanUsdc, 0.001);
  const rawRatio = insetPxPerUsdc / mainPxPerUsdc;
  const magnification = Math.round(rawRatio);
  const isMagnified = rawRatio > 1 && magnification > 1;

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

  const caption = isMagnified
    ? `Magnified detail · ${magnification}× · ${lowStr}–${highStr} USDC`
    : `Endpoint detail · ${lowStr}–${highStr} USDC`;

  return {
    visible: true,
    windowMinAtomic: winMin,
    windowMaxAtomic: winMax,
    magnification,
    isMagnified,
    caption,
    combinedX,
    targetX,
  };
}

function measureTrackCssPx(svg: SVGSVGElement | null, logicalTrackWidth: number, logicalSvgWidth: number): number | undefined {
  if (!svg || !svg.isConnected) return undefined;
  try {
    const ctm = svg.getScreenCTM();
    if (ctm && Number.isFinite(ctm.a) && ctm.a > 0) {
      return logicalTrackWidth * ctm.a;
    }
  } catch {
    // Fallback to bounding box if CTM unavailable
  }
  const rect = svg.getBoundingClientRect();
  if (rect.width > 0) {
    return (rect.width / logicalSvgWidth) * logicalTrackWidth;
  }
  return undefined;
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
  readonly onDragCancel?: () => void;
}

interface MainSvgNodes {
  readonly svg: SVGSVGElement;
  readonly unknownFill: SVGRectElement;
  readonly privateFill: SVGRectElement;
  readonly quoteFill: SVGRectElement;
  readonly qBaselineGroup: SVGGElement;
  readonly qBaselineDash: SVGLineElement;
  readonly qBaselineTick: SVGLineElement;
  readonly qBaselineText: SVGTextElement;
  readonly axisMaxText: SVGTextElement;
  readonly refLine: SVGLineElement;
  readonly caliperGroup: SVGGElement;
  readonly caliperBar: SVGLineElement;
  readonly caliperLeftCap: SVGLineElement;
  readonly caliperRightCap: SVGLineElement;
  readonly targetGroup: SVGGElement;
  readonly targetLine: SVGLineElement;
  readonly targetCaret: SVGPolygonElement;
  readonly refNameText: SVGTextElement;
  readonly refValText: SVGTextElement;
  readonly targetNameText: SVGTextElement;
  readonly targetValText: SVGTextElement;
}

export class CalibratedRulerView {
  private readonly mainHost: HTMLElement;
  private readonly loupePanel: HTMLElement;
  private readonly loupeCaption: HTMLElement;
  private readonly loupeHost: HTMLElement;
  private readonly rulerStage: HTMLElement;
  private readonly callbacks: RulerCallbacks;

  private activePointerId: number | null = null;
  private canDrag = false;
  private currentAxisMax: bigint = computeNiceAxisMax(pow10(CANONICAL_DECIMALS));
  private currentDecimals: number = CANONICAL_DECIMALS;
  private lastPreviewAtomic: bigint | null = null;
  private lastRenderInput: RulerRenderInput | null = null;
  private abortActiveDrag: (() => void) | null = null;

  private mainNodes: MainSvgNodes | null = null;
  private mobileLabelsEl: HTMLDivElement | null = null;
  private loupeSvg: SVGSVGElement | null = null;
  private resizeObserver: ResizeObserver | null = null;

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

    this.attachHostPointerHandlers();
    this.attachResizeObserver();
  }

  private attachResizeObserver(): void {
    const refresh = (): void => {
      this.refreshLoupeMagnification();
    };
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(refresh);
      this.resizeObserver.observe(this.rulerStage);
      this.resizeObserver.observe(this.mainHost);
      this.resizeObserver.observe(this.loupePanel);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', refresh);
    }
  }

  private clientXToTargetAtomic(clientX: number): bigint {
    const svg = this.mainNodes?.svg;
    if (!svg) return centUnit(this.currentDecimals);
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

  private attachHostPointerHandlers(): void {
    const finishDrag = (
      pointerId: number,
      mode: 'commit' | 'cancel',
      clientX?: number,
    ): void => {
      if (this.activePointerId === null || this.activePointerId !== pointerId) return;
      // Clear activePointerId FIRST so lostpointercapture fired by releasePointerCapture is a no-op
      this.activePointerId = null;
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);

      try {
        if (this.mainHost.hasPointerCapture(pointerId)) {
          this.mainHost.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if pointer capture was already lost
      }

      if (this.mainNodes) {
        this.mainNodes.svg.setAttribute('data-dragging', 'false');
      }

      const preview = this.lastPreviewAtomic;
      this.lastPreviewAtomic = null;

      if (mode === 'cancel') {
        if (this.callbacks.onDragCancel) {
          this.callbacks.onDragCancel();
        } else if (preview !== null) {
          this.callbacks.onTargetCommit(preview);
        }
        return;
      }

      const finalVal =
        preview ??
        (clientX !== undefined ? this.clientXToTargetAtomic(clientX) : centUnit(this.currentDecimals));
      this.callbacks.onTargetCommit(finalVal);
    };

    const onWindowPointerUp = (event: PointerEvent): void => {
      finishDrag(event.pointerId, 'commit', event.clientX);
    };

    const onWindowPointerCancel = (event: PointerEvent): void => {
      finishDrag(event.pointerId, 'cancel');
    };

    this.abortActiveDrag = () => {
      if (this.activePointerId === null) return;
      const pointerId = this.activePointerId;
      this.activePointerId = null;
      this.lastPreviewAtomic = null;
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);
      try {
        if (this.mainHost.hasPointerCapture(pointerId)) {
          this.mainHost.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if pointer capture was already lost
      }
    };

    this.mainHost.addEventListener('pointerdown', (event: PointerEvent) => {
      if (!this.canDrag || event.button !== 0 || !this.mainNodes) return;
      if (this.mobileLabelsEl && this.mobileLabelsEl.contains(event.target as Node)) return;

      this.activePointerId = event.pointerId;
      try {
        this.mainHost.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic PointerEvents without active browser pointer may reject setPointerCapture;
        // window listeners below still guarantee completion outside SVG.
      }
      window.addEventListener('pointerup', onWindowPointerUp);
      window.addEventListener('pointercancel', onWindowPointerCancel);

      this.mainNodes.svg.setAttribute('data-dragging', 'true');
      this.callbacks.onDragStart();

      const next = this.clientXToTargetAtomic(event.clientX);
      this.lastPreviewAtomic = next;
      this.callbacks.onTargetPreview(next);
    });

    this.mainHost.addEventListener('pointermove', (event: PointerEvent) => {
      if (this.activePointerId !== event.pointerId) return;
      const next = this.clientXToTargetAtomic(event.clientX);
      if (next !== this.lastPreviewAtomic) {
        this.lastPreviewAtomic = next;
        this.callbacks.onTargetPreview(next);
      }
    });

    this.mainHost.addEventListener('pointerup', (event: PointerEvent) => {
      finishDrag(event.pointerId, 'commit', event.clientX);
    });

    this.mainHost.addEventListener('pointercancel', (event: PointerEvent) => {
      finishDrag(event.pointerId, 'cancel');
    });

    this.mainHost.addEventListener('lostpointercapture', (event: PointerEvent) => {
      // Only acts if capture was lost unexpectedly without prior pointerup/pointercancel
      finishDrag(event.pointerId, 'commit', event.clientX);
    });
  }

  private ensureMainNodes(): MainSvgNodes {
    if (this.mainNodes && this.mainNodes.svg.isConnected) {
      return this.mainNodes;
    }

    const svg = svgEl('svg', {
      class: 'ruler-svg',
      viewBox: `0 0 ${MAIN_SVG_WIDTH} ${MAIN_SVG_HEIGHT}`,
      role: 'img',
      'aria-label': 'Calibrated proportional reserve measuring rule',
      'data-dragging': 'false',
    });

    // 1. Track background bar (subtle tinted near-white matching --color-surface)
    svg.appendChild(
      svgEl('rect', {
        x: MAIN_TRACK_LEFT,
        y: TRACK_Y,
        width: MAIN_TRACK_WIDTH,
        height: TRACK_H,
        rx: 2,
        fill: '#f8f9fc',
        stroke: '#d6d6e0',
        'stroke-width': 1,
      }),
    );

    // 2. Proportional filled spans (reused in place)
    const unknownFill = svgEl('rect', {
      x: MAIN_TRACK_LEFT,
      y: TRACK_Y + 1,
      width: 0,
      height: TRACK_H - 2,
      fill: '#f1f1f6',
      display: 'none',
    });
    const privateFill = svgEl('rect', {
      x: MAIN_TRACK_LEFT,
      y: TRACK_Y + 1,
      width: 0,
      height: TRACK_H - 2,
      fill: '#dfe0f7',
      display: 'none',
    });
    const quoteFill = svgEl('rect', {
      x: MAIN_TRACK_LEFT,
      y: TRACK_Y + 1,
      width: 0,
      height: TRACK_H - 2,
      fill: '#edecfb',
      display: 'none',
    });
    svg.append(unknownFill, privateFill, quoteFill);

    // 3. Center hairline + calibrated integer tick marks (static)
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

    // 4. Separate Q-only baseline hairline below the bar when P > 0
    const qBaselineGroup = svgEl('g', { display: 'none' });
    const qBaselineDash = svgEl('line', {
      x1: MAIN_TRACK_LEFT,
      y1: TRACK_Y + TRACK_H + 6,
      x2: MAIN_TRACK_LEFT,
      y2: TRACK_Y + TRACK_H + 6,
      stroke: '#858596',
      'stroke-width': 1.25,
      'stroke-dasharray': '3 2',
    });
    const qBaselineTick = svgEl('line', {
      x1: MAIN_TRACK_LEFT,
      y1: TRACK_Y + TRACK_H + 2,
      x2: MAIN_TRACK_LEFT,
      y2: TRACK_Y + TRACK_H + 10,
      stroke: '#554e7b',
      'stroke-width': 1.5,
    });
    const qBaselineText = svgEl(
      'text',
      {
        class: 'ruler-svg-label',
        x: MAIN_TRACK_LEFT + 6,
        y: TRACK_Y + TRACK_H + 10,
        fill: '#646472',
        'font-size': 11,
        'font-variant-numeric': 'tabular-nums',
      },
      '',
    );
    qBaselineGroup.append(qBaselineDash, qBaselineTick, qBaselineText);
    svg.appendChild(qBaselineGroup);

    // 5. Axis end labels (hidden on narrow <=640px screens in favor of crisp HTML readout row)
    svg.appendChild(
      svgEl(
        'text',
        {
          class: 'ruler-svg-label',
          x: MAIN_TRACK_LEFT,
          y: 80,
          fill: '#646472',
          'font-size': 12,
          'font-variant-numeric': 'tabular-nums',
        },
        '0',
      ),
    );
    const axisMaxText = svgEl(
      'text',
      {
        class: 'ruler-svg-label',
        'data-axis-max': 'true',
        x: MAIN_TRACK_RIGHT,
        y: TRACK_Y - 12,
        'text-anchor': 'end',
        fill: '#646472',
        'font-size': 12,
        'font-variant-numeric': 'tabular-nums',
      },
      '',
    );
    svg.appendChild(axisMaxText);

    // 6. Pinned stationary reference hairline
    const refLine = svgEl('line', {
      x1: MAIN_TRACK_LEFT,
      y1: TRACK_Y - 5,
      x2: MAIN_TRACK_LEFT,
      y2: TRACK_Y + TRACK_H + 5,
      stroke: '#28253b',
      'stroke-width': 1.75,
      display: 'none',
    });
    svg.appendChild(refLine);

    // 7. Persistent shortfall caliper bracket (transform & opacity animated at 180ms)
    const caliperGroup = svgEl('g', { class: 'caliper-bracket' });
    caliperGroup.style.opacity = '0';
    caliperGroup.style.transform = `translateX(${MAIN_TRACK_LEFT}px)`;
    const by = TRACK_Y - 12;
    const caliperBar = svgEl('line', {
      x1: 0,
      y1: by,
      x2: 0,
      y2: by,
      stroke: '#7c3b4c',
      'stroke-width': 1.5,
    });
    const caliperLeftCap = svgEl('line', {
      x1: 0,
      y1: by - 4,
      x2: 0,
      y2: by + 4,
      stroke: '#7c3b4c',
      'stroke-width': 1.5,
    });
    const caliperRightCap = svgEl('line', {
      x1: 0,
      y1: by - 4,
      x2: 0,
      y2: by + 4,
      stroke: '#7c3b4c',
      'stroke-width': 1.5,
    });
    caliperGroup.append(caliperBar, caliperLeftCap, caliperRightCap);
    svg.appendChild(caliperGroup);

    // 8. Persistent movable Target marker (transform animated at 140ms)
    const targetGroup = svgEl('g', {
      class: 'marker-target-group marker-movable',
      display: 'none',
    });
    const targetLine = svgEl('line', {
      x1: 0,
      y1: TRACK_Y - 6,
      x2: 0,
      y2: TRACK_Y + TRACK_H + 6,
      stroke: '#28253b',
      'stroke-width': 2.25,
    });
    const targetCaret = svgEl('polygon', {
      points: '-6,22 6,22 0,30',
      fill: '#28253b',
    });
    const targetHitRail = svgEl('rect', {
      x: -16,
      y: 16,
      width: 32,
      height: TRACK_H + 34,
      fill: 'transparent',
    });
    targetGroup.append(targetLine, targetCaret, targetHitRail);
    svg.appendChild(targetGroup);

    // 9. Collision-safe marker readouts under the track (desktop SVG labels)
    const refNameText = svgEl('text', {
      class: 'ruler-svg-label',
      x: MAIN_TRACK_LEFT,
      y: 84,
      fill: '#646472',
      'font-size': 12,
      display: 'none',
    });
    const refValText = svgEl('text', {
      class: 'ruler-svg-label',
      x: MAIN_TRACK_LEFT,
      y: 99,
      fill: '#28253b',
      'font-size': 12,
      'font-weight': 600,
      'font-variant-numeric': 'tabular-nums',
      display: 'none',
    });
    const targetNameText = svgEl('text', {
      class: 'ruler-svg-label',
      x: MAIN_TRACK_LEFT,
      y: 84,
      fill: '#646472',
      'font-size': 12,
      display: 'none',
    });
    const targetValText = svgEl('text', {
      class: 'ruler-svg-label',
      x: MAIN_TRACK_LEFT,
      y: 99,
      fill: '#28253b',
      'font-size': 12,
      'font-weight': 600,
      'font-variant-numeric': 'tabular-nums',
      display: 'none',
    });
    svg.append(refNameText, refValText, targetNameText, targetValText);

    // Crisp HTML readout row rendered below SVG on narrow screens (<=640px) so text is never shrunk to 6px
    const mobileLabels = document.createElement('div');
    mobileLabels.className = 'ruler-mobile-labels';

    this.mainHost.replaceChildren(svg, mobileLabels);
    this.mobileLabelsEl = mobileLabels;

    this.mainNodes = {
      svg,
      unknownFill,
      privateFill,
      quoteFill,
      qBaselineGroup,
      qBaselineDash,
      qBaselineTick,
      qBaselineText,
      axisMaxText,
      refLine,
      caliperGroup,
      caliperBar,
      caliperLeftCap,
      caliperRightCap,
      targetGroup,
      targetLine,
      targetCaret,
      refNameText,
      refValText,
      targetNameText,
      targetValText,
    };
    return this.mainNodes;
  }

  private renderMobileLabels(params: {
    axisMaxLabel: string;
    refName: string | null;
    refVal: string | null;
    targetVal: string | null;
    quoteOnlyStr: string | null;
  }): void {
    if (!this.mobileLabelsEl) return;
    const frag = document.createDocumentFragment();

    const scaleRow = document.createElement('div');
    scaleRow.className = 'ruler-mobile-scale';
    const zeroSpan = document.createElement('span');
    zeroSpan.textContent = '0';
    const maxSpan = document.createElement('span');
    maxSpan.textContent = params.axisMaxLabel;
    scaleRow.append(zeroSpan, maxSpan);
    frag.appendChild(scaleRow);

    if (params.refName && params.refVal) {
      const readoutsRow = document.createElement('div');
      readoutsRow.className = 'ruler-mobile-readouts';

      const refItem = document.createElement('span');
      refItem.className = 'ruler-mobile-item';
      const refStrong = document.createElement('strong');
      refStrong.textContent = params.refVal;
      refItem.append(`${params.refName} `, refStrong);
      readoutsRow.appendChild(refItem);

      if (params.targetVal) {
        const targetItem = document.createElement('span');
        targetItem.className = 'ruler-mobile-item';
        const targetStrong = document.createElement('strong');
        targetStrong.textContent = params.targetVal;
        targetItem.append('Target ', targetStrong);
        readoutsRow.appendChild(targetItem);
      }

      if (params.quoteOnlyStr) {
        const quoteOnlyItem = document.createElement('span');
        quoteOnlyItem.className = 'ruler-mobile-item';
        quoteOnlyItem.textContent = params.quoteOnlyStr;
        readoutsRow.appendChild(quoteOnlyItem);
      }

      frag.appendChild(readoutsRow);
    }

    this.mobileLabelsEl.replaceChildren(frag);
  }

  refreshLoupeMagnification(): void {
    if (!this.lastRenderInput || !this.mainNodes) return;
    const { decision, axisMaxAtomic, quoteLabel } = this.lastRenderInput;
    const decimals = this.lastRenderInput.decimals ?? CANONICAL_DECIMALS;
    const C = decision.combinedAtomic;
    const T = decision.targetAtomic;

    const mainTrackCssPx = measureTrackCssPx(this.mainNodes.svg, MAIN_TRACK_WIDTH, MAIN_SVG_WIDTH);
    const loupeTrackCssPx = measureTrackCssPx(this.loupeSvg, LOUPE_TRACK_WIDTH, LOUPE_SVG_WIDTH);

    const loupe = computeLoupeGeometry({
      combinedAtomic: C,
      targetAtomic: T,
      axisMaxAtomic,
      decimals,
      mainTrackCssPx,
      loupeTrackCssPx,
    });

    if (loupe.visible && C !== null && T !== null) {
      this.rulerStage.setAttribute('data-loupe', 'visible');
      this.loupePanel.hidden = false;
      this.loupeCaption.textContent = loupe.caption;
      this.renderLoupeSvg(loupe, decision, quoteLabel, decimals);

      // Re-measure once after layout so first paint matches exact getScreenCTM() scale
      const postMainPx = measureTrackCssPx(this.mainNodes.svg, MAIN_TRACK_WIDTH, MAIN_SVG_WIDTH);
      const postLoupePx = measureTrackCssPx(this.loupeSvg, LOUPE_TRACK_WIDTH, LOUPE_SVG_WIDTH);
      if (
        postMainPx !== undefined &&
        postLoupePx !== undefined &&
        (postMainPx !== mainTrackCssPx || postLoupePx !== loupeTrackCssPx)
      ) {
        const exactLoupe = computeLoupeGeometry({
          combinedAtomic: C,
          targetAtomic: T,
          axisMaxAtomic,
          decimals,
          mainTrackCssPx: postMainPx,
          loupeTrackCssPx: postLoupePx,
        });
        this.loupeCaption.textContent = exactLoupe.caption;
        this.loupeSvg?.setAttribute('aria-label', exactLoupe.caption);
      }
    } else {
      this.rulerStage.setAttribute('data-loupe', 'hidden');
      this.loupePanel.hidden = true;
      this.loupeSvg = null;
      this.loupeHost.replaceChildren();
    }
  }

  render(input: RulerRenderInput): void {
    const decimals = input.decimals ?? CANONICAL_DECIMALS;
    this.currentAxisMax = input.axisMaxAtomic;
    this.currentDecimals = decimals;
    this.lastRenderInput = input;

    const nodes = this.ensureMainNodes();
    const { decision, axisMaxAtomic, quoteLabel } = input;
    const P = decision.privateBalanceAtomic;
    const Q = decision.quoteMinOutAtomic;
    const C = decision.combinedAtomic;
    const T = decision.targetAtomic;
    const isCovered =
      decision.status === 'lot_covers_target' || decision.status === 'already_covered';
    const isShortfall = decision.status === 'shortfall';
    const isUnknown = decision.status === 'unknown_balance';

    this.canDrag =
      decision.status !== 'stale' &&
      decision.status !== 'confidential_unavailable' &&
      decision.quoteMinOutAtomic !== null;

    nodes.svg.setAttribute(
      'data-dragging',
      input.isDragging || this.activePointerId !== null ? 'true' : 'false',
    );

    const xOf = (val: bigint): number => {
      const r = Math.max(0, Math.min(1, atomicToRatio(val, axisMaxAtomic)));
      return MAIN_TRACK_LEFT + r * MAIN_TRACK_WIDTH;
    };

    // 2. Proportional filled spans
    if (isUnknown && Q !== null && Q > 0n) {
      const xQ = xOf(Q);
      nodes.unknownFill.setAttribute('x', String(MAIN_TRACK_LEFT));
      nodes.unknownFill.setAttribute('width', String(Math.max(0, xQ - MAIN_TRACK_LEFT)));
      nodes.unknownFill.removeAttribute('display');
      nodes.privateFill.setAttribute('display', 'none');
      nodes.quoteFill.setAttribute('display', 'none');
    } else if (P !== null && Q !== null && C !== null) {
      nodes.unknownFill.setAttribute('display', 'none');
      const xP = xOf(P);
      const xC = xOf(C);
      if (P > 0n && xP > MAIN_TRACK_LEFT) {
        nodes.privateFill.setAttribute('x', String(MAIN_TRACK_LEFT));
        nodes.privateFill.setAttribute('width', String(Math.max(0, xP - MAIN_TRACK_LEFT)));
        nodes.privateFill.removeAttribute('display');
      } else {
        nodes.privateFill.setAttribute('display', 'none');
      }
      if (xC > xP) {
        nodes.quoteFill.setAttribute('x', xP.toFixed(2));
        nodes.quoteFill.setAttribute('width', Math.max(0, xC - xP).toFixed(2));
        nodes.quoteFill.removeAttribute('display');
      } else {
        nodes.quoteFill.setAttribute('display', 'none');
      }
    } else {
      nodes.unknownFill.setAttribute('display', 'none');
      nodes.privateFill.setAttribute('display', 'none');
      nodes.quoteFill.setAttribute('display', 'none');
    }

    // 4. Separate Q-only baseline hairline below the bar when P > 0
    let quoteOnlyStr: string | null = null;
    if (P !== null && P > 0n && Q !== null && Q > 0n) {
      const xQ = xOf(Q);
      quoteOnlyStr = `Quote only ${formatCompactFigure(Q, decimals, { maxDecimals: 3 })}`;
      nodes.qBaselineDash.setAttribute('x2', xQ.toFixed(2));
      nodes.qBaselineTick.setAttribute('x1', xQ.toFixed(2));
      nodes.qBaselineTick.setAttribute('x2', xQ.toFixed(2));
      nodes.qBaselineText.setAttribute('x', Math.min(xQ + 6, MAIN_TRACK_RIGHT - 110).toFixed(2));
      nodes.qBaselineText.textContent = quoteOnlyStr;
      nodes.qBaselineGroup.removeAttribute('display');
    } else {
      nodes.qBaselineGroup.setAttribute('display', 'none');
    }

    // 5. Axis max label
    const maxLabel = `${formatCompactFigure(axisMaxAtomic, decimals, { maxDecimals: 0 })} USDC`;
    nodes.axisMaxText.textContent = maxLabel;

    // 6. Pinned stationary reference hairline
    const refAtomic = C ?? (isUnknown ? Q : null);
    const xRef = refAtomic !== null ? xOf(refAtomic) : null;
    if (xRef !== null && refAtomic !== null) {
      nodes.refLine.setAttribute('x1', xRef.toFixed(2));
      nodes.refLine.setAttribute('x2', xRef.toFixed(2));
      nodes.refLine.setAttribute('stroke', isUnknown ? '#858596' : '#28253b');
      nodes.refLine.removeAttribute('display');
    } else {
      nodes.refLine.setAttribute('display', 'none');
    }

    // 7. Shortfall caliper bracket (persistent node: transform + opacity 180ms transition)
    const xT = T !== null ? xOf(T) : null;
    if (isShortfall && xRef !== null && xT !== null && xT - xRef >= 6) {
      const spanPx = xT - xRef;
      nodes.caliperBar.setAttribute('x2', spanPx.toFixed(2));
      nodes.caliperRightCap.setAttribute('x1', spanPx.toFixed(2));
      nodes.caliperRightCap.setAttribute('x2', spanPx.toFixed(2));
      nodes.caliperGroup.style.transform = `translateX(${xRef.toFixed(2)}px)`;
      nodes.caliperGroup.style.opacity = '1';
    } else {
      nodes.caliperGroup.style.opacity = '0';
    }

    // 8. Persistent movable Target marker (transform-only 140ms transition)
    if (xT !== null && T !== null) {
      const targetColor = isCovered ? '#376d53' : isShortfall ? '#7c3b4c' : '#28253b';
      nodes.targetGroup.removeAttribute('display');
      nodes.targetGroup.style.transform = `translateX(${xT.toFixed(2)}px)`;
      nodes.targetLine.setAttribute('stroke', targetColor);
      nodes.targetCaret.setAttribute('fill', targetColor);
    } else {
      nodes.targetGroup.setAttribute('display', 'none');
    }

    // 9. Collision-safe marker readouts under the track (desktop SVG + mobile HTML)
    let refName: string | null = null;
    let refVal: string | null = null;
    let targetVal: string | null = null;

    if (xRef !== null && refAtomic !== null) {
      refName = P !== null && P > 0n ? 'Combined P+Q' : quoteLabel;
      refVal = formatCompactFigure(refAtomic, decimals, { maxDecimals: 4 });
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

      nodes.refNameText.setAttribute('x', (xRef + refOffsetX).toFixed(2));
      nodes.refNameText.setAttribute('y', String(labelY));
      nodes.refNameText.setAttribute('text-anchor', refAnchor);
      nodes.refNameText.textContent = refName;
      nodes.refNameText.removeAttribute('display');

      nodes.refValText.setAttribute('x', (xRef + refOffsetX).toFixed(2));
      nodes.refValText.setAttribute('y', String(labelY + 15));
      nodes.refValText.setAttribute('text-anchor', refAnchor);
      nodes.refValText.textContent = refVal;
      nodes.refValText.removeAttribute('display');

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
        targetVal = formatCentEditable(T, decimals);

        nodes.targetNameText.setAttribute('x', (xT + targetOffsetX).toFixed(2));
        nodes.targetNameText.setAttribute('y', String(labelY));
        nodes.targetNameText.setAttribute('text-anchor', targetAnchor);
        nodes.targetNameText.textContent = 'Target';
        nodes.targetNameText.removeAttribute('display');

        nodes.targetValText.setAttribute('x', (xT + targetOffsetX).toFixed(2));
        nodes.targetValText.setAttribute('y', String(labelY + 15));
        nodes.targetValText.setAttribute('text-anchor', targetAnchor);
        nodes.targetValText.textContent = targetVal;
        nodes.targetValText.removeAttribute('display');
      } else {
        nodes.targetNameText.setAttribute('display', 'none');
        nodes.targetValText.setAttribute('display', 'none');
      }
    } else {
      nodes.refNameText.setAttribute('display', 'none');
      nodes.refValText.setAttribute('display', 'none');
      nodes.targetNameText.setAttribute('display', 'none');
      nodes.targetValText.setAttribute('display', 'none');
    }

    this.renderMobileLabels({
      axisMaxLabel: maxLabel,
      refName,
      refVal,
      targetVal,
      quoteOnlyStr,
    });

    // 10. Render dynamic truthful magnified loupe using real rendered CSS pixels
    this.refreshLoupeMagnification();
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

    // Shifted down 6px from 30 -> 36 so caliper bracket sits cleanly ~5px above the Target caret
    const barY = 36;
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

    // Movable target line with geometric caret notch (top edge at barY - 10 = 26)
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

    // Caliper bracket between C and T: ALWAYS uses combinedDiffDisplay (C - T), raised cleanly above caret
    const x1 = Math.min(loupe.combinedX, loupe.targetX);
    const x2 = Math.max(loupe.combinedX, loupe.targetX);
    const spanDiff = decision.combinedDiffDisplay ?? decision.diffDisplay;
    if (x2 - x1 >= 2 && spanDiff && decision.deltaAtomic !== null && decision.deltaAtomic !== 0n) {
      const bracketY = 18; // end-caps span 15..21, leaving 5px clear air above caret top at 26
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
        ? `${spanDiff.display} spare`
        : spanDiff.display;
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
          y: 78,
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
          y: 92,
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
          y: 78,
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
          y: 92,
          'text-anchor': 'end',
          fill: '#646472',
          'font-size': 11,
        },
        rightRole,
      ),
    );

    this.loupeSvg = svg;
    this.loupeHost.replaceChildren(svg);
  }

  reset(): void {
    this.abortActiveDrag?.();
    this.canDrag = false;
    this.currentAxisMax = computeNiceAxisMax(pow10(CANONICAL_DECIMALS));
    this.currentDecimals = CANONICAL_DECIMALS;
    this.lastPreviewAtomic = null;
    this.lastRenderInput = null;

    if (this.mainNodes) {
      this.mainNodes.axisMaxText.textContent = '';
      this.mainNodes.qBaselineText.textContent = '';
      this.mainNodes.refNameText.textContent = '';
      this.mainNodes.refValText.textContent = '';
      this.mainNodes.targetNameText.textContent = '';
      this.mainNodes.targetValText.textContent = '';
      this.mainNodes.svg.setAttribute('data-dragging', 'false');
    }
    this.mainNodes = null;
    this.mobileLabelsEl = null;
    this.mainHost.replaceChildren();

    this.loupeSvg = null;
    this.loupeCaption.textContent = '';
    this.loupeHost.replaceChildren();
    this.loupePanel.hidden = true;
    this.rulerStage.setAttribute('data-loupe', 'hidden');
  }

  clear(): void {
    this.reset();
  }

  getMainSvg(): SVGSVGElement | null {
    return this.mainNodes?.svg ?? null;
  }

  getLoupeSvg(): SVGSVGElement | null {
    return this.loupeSvg;
  }

  destroy(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }
}
