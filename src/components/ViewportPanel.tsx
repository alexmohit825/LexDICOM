import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Eraser, Maximize2, Minimize2, Trash2, X } from 'lucide-react';
import {
  DecodedSlice,
  DicomSeries,
  DicomSliceRef,
  DicomStudy,
  ExhibitConfig,
  MouseButtonBindings,
  Point2D,
  SchwabStepKey,
  ToolMode,
  ViewportAnnotation,
  ViewportState,
} from '../types/dicom';
import { decodeDicomSlice, prefetchAdjacentSlices } from '../engine/dicomDecoder';
import { computeViewportTransform, renderPanelToContext } from '../engine/exhibitExporter';
import { pixelToPatient3D, Vec3 } from '../engine/scoutGeometry';

interface ViewportPanelProps {
  panel: ViewportState;
  isActive: boolean;
  isMaximized: boolean;
  study: DicomStudy | null;
  series: DicomSeries | null;
  slice: DicomSliceRef | null;
  scoutLines: { p1: Point2D; p2: Point2D; label: string }[];
  cursor3dPoint: Point2D | null;
  bindings: MouseButtonBindings;
  exhibit: ExhibitConfig;
  showTextOverlay: boolean;
  activeSchwabStep: SchwabStepKey | null;
  onActivatePanel: (panelIndex: number) => void;
  onUpdatePanel: (panelIndex: number, patch: Partial<ViewportState>) => void;
  onStepSlice: (panelIndex: number, delta: number) => void;
  onToggleMaximize: (panelIndex: number) => void;
  onCloseOrClearPanel: (panelIndex: number, clearAnnotationsOnly: boolean) => void;
  onDropSeries: (panelIndex: number, studyInstanceUID: string, seriesInstanceUID: string) => void;
  onAdvanceSchwabStep: (placedKey: SchwabStepKey) => void;
  onHoverPixelValue: (info: string) => void;
  onJump3DCursor: (pt3D: Vec3, frameOfRef: string, sourcePanelIdx: number) => void;
}

function distPointToSegment(p: Point2D, a: Point2D, b: Point2D): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const wx = p.x - a.x;
  const wy = p.y - a.y;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(p.x - b.x, p.y - b.y);
  const t = c1 / c2;
  return Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
}

export const ViewportPanel: React.FC<ViewportPanelProps> = React.memo(
  ({
    panel,
    isActive,
    isMaximized,
    study,
    series,
    slice,
    scoutLines,
    cursor3dPoint,
    bindings,
    exhibit,
    showTextOverlay,
    activeSchwabStep,
    onActivatePanel,
    onUpdatePanel,
    onStepSlice,
    onToggleMaximize,
    onCloseOrClearPanel,
    onDropSeries,
    onAdvanceSchwabStep,
    onHoverPixelValue,
    onJump3DCursor,
  }) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

    const [decoded, setDecoded] = useState<DecodedSlice | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [decodeError, setDecodeError] = useState<string | null>(null);
    const [canvasSize, setCanvasSize] = useState({ w: 640, h: 480 });
    const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);

    const dragRef = useRef<{
      tool: ToolMode | 'moveHandle';
      startClientX: number;
      startClientY: number;
      anchorLocalX: number;
      anchorLocalY: number;
      startWc: number;
      startWw: number;
      startPanX: number;
      startPanY: number;
      startZoom: number;
      startSliceIdx: number;
      draftAnnotationId?: string;
      editAnnId?: string;
      editPointIndex?: number;
    } | null>(null);

    const [multiPointDraft, setMultiPointDraft] = useState<ViewportAnnotation | null>(null);
    const [pendingArrowId, setPendingArrowId] = useState<string | null>(null);
    const [arrowDraftText, setArrowDraftText] = useState('L4-L5 Disc Extrusion');
    const [pendingCalibratePx, setPendingCalibratePx] = useState<{ annId: string; distPx: number } | null>(null);
    const [calibrateMmInput, setCalibrateMmInput] = useState('25.0');

    // ResizeObserver for crisp DPR rendering
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const w = Math.max(120, Math.floor(entry.contentRect.width));
          const h = Math.max(100, Math.floor(entry.contentRect.height));
          setCanvasSize({ w, h });
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    // Delete / Backspace removes ONLY the currently selected annotation
    useEffect(() => {
      if (!isActive || !selectedAnnotationId) return;
      const onKey = (e: KeyboardEvent) => {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          onUpdatePanel(panel.panelIndex, {
            annotations: panel.annotations.filter((a) => a.id !== selectedAnnotationId),
          });
          setSelectedAnnotationId(null);
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [isActive, onUpdatePanel, panel.annotations, panel.panelIndex, selectedAnnotationId]);

    // Decode active DICOM slice with Anti-Leap 6 strict try...finally spinner protection + background prefetch
    useEffect(() => {
      if (!slice) {
        setDecoded(null);
        setDecodeError(null);
        return;
      }
      let cancelled = false;
      setIsLoading(true);
      setDecodeError(null);

      (async () => {
        try {
          const dec = await decodeDicomSlice(slice);
          if (cancelled) return;
          setDecoded(dec);
          if (panel.windowWidth <= 0 || panel.windowCenter === -99999) {
            onUpdatePanel(panel.panelIndex, {
              windowCenter: dec.defaultWindowCenter,
              windowWidth: dec.defaultWindowWidth,
            });
          }
          // RadiAnt-style background prefetch of ±4 neighbor slices
          if (series && series.slices.length > 1) {
            prefetchAdjacentSlices(series.slices, panel.sliceIndex, 4);
          }
        } catch (err: unknown) {
          if (!cancelled) {
            setDecodeError(err instanceof Error ? err.message : 'Failed to decode DICOM frame');
            setDecoded(null);
          }
        } finally {
          if (!cancelled) {
            setIsLoading(false);
          }
        }
      })();

      return () => {
        cancelled = true;
      };
    }, [slice?.id]);

    const getTransform = useCallback(() => {
      const canvas = canvasRef.current;
      if (!canvas || !slice || !decoded) return null;
      const rect = canvas.getBoundingClientRect();
      const tf = computeViewportTransform(
        0,
        0,
        rect.width,
        rect.height,
        decoded,
        slice,
        panel,
        exhibit.enabled,
        1
      );
      return { rect, tf };
    }, [decoded, exhibit.enabled, panel, slice]);

    // Render canvas at devicePixelRatio
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(canvasSize.w * dpr);
      canvas.height = Math.floor(canvasSize.h * dpr);

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const effectivePanel: ViewportState = multiPointDraft
        ? { ...panel, annotations: [...panel.annotations, multiPointDraft] }
        : panel;

      renderPanelToContext(
        ctx,
        0,
        0,
        canvasSize.w,
        canvasSize.h,
        {
          panel: effectivePanel,
          study,
          series,
          slice,
          decoded,
          scoutLines,
          selectedAnnotationId,
          cursor3dPoint,
        },
        exhibit,
        showTextOverlay,
        1
      );
    }, [
      canvasSize,
      cursor3dPoint,
      decoded,
      exhibit,
      multiPointDraft,
      panel,
      scoutLines,
      selectedAnnotationId,
      series,
      showTextOverlay,
      slice,
      study,
    ]);

    const hitTestAnnotation = useCallback(
      (localX: number, localY: number): { ann: ViewportAnnotation; pointIndex: number | null } | null => {
        const res = getTransform();
        if (!res || !slice) return null;
        const { tf } = res;
        const sliceAnns = panel.annotations.filter((a) => a.sliceId === slice.id);
        const clickPt = { x: localX, y: localY };

        // 1. Check endpoint grab handles first (within 11px)
        for (let i = sliceAnns.length - 1; i >= 0; i--) {
          const ann = sliceAnns[i];
          for (let pi = 0; pi < ann.points.length; pi++) {
            const sp = tf.imgToScreen(ann.points[pi]);
            if (Math.hypot(sp.x - localX, sp.y - localY) <= 11) {
              return { ann, pointIndex: pi };
            }
          }
        }

        // 2. Check line segments / annotation body (within 9px)
        for (let i = sliceAnns.length - 1; i >= 0; i--) {
          const ann = sliceAnns[i];
          const spts = ann.points.map(tf.imgToScreen);
          if (spts.length === 1 && Math.hypot(spts[0].x - localX, spts[0].y - localY) <= 18) {
            return { ann, pointIndex: 0 };
          }
          if (spts.length >= 2) {
            if (distPointToSegment(clickPt, spts[0], spts[1]) <= 9) {
              return { ann, pointIndex: null };
            }
            if (spts.length >= 4 && distPointToSegment(clickPt, spts[2], spts[3]) <= 9) {
              return { ann, pointIndex: null };
            }
            if (spts.length === 3 && distPointToSegment(clickPt, spts[1], spts[2]) <= 9) {
              return { ann, pointIndex: null };
            }
          }
        }
        return null;
      },
      [getTransform, panel.annotations, slice]
    );

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      onActivatePanel(panel.panelIndex);
      if (!slice || !decoded) return;

      const res = getTransform();
      if (!res) return;
      const { rect, tf } = res;
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      const pt = tf.screenToImg(localX, localY);

      // 0. RadiAnt 3D Cursor Click-to-Jump (Alt+LeftClick anytime OR cursor3d tool)
      const tool: ToolMode =
        e.button === 1 ? bindings.middle : e.button === 2 ? bindings.right : bindings.left;

      if (e.button === 0 && (e.altKey || tool === 'cursor3d')) {
        const pt3D = pixelToPatient3D(slice, pt.x, pt.y);
        if (pt3D) {
          onJump3DCursor(pt3D, slice.frameOfReferenceUID, panel.panelIndex);
        }
        return;
      }

      // 1. Check if SRS-Schwab guided landmark placement is active on Left Click
      if (e.button === 0 && activeSchwabStep) {
        onUpdatePanel(panel.panelIndex, {
          schwabLandmarks: {
            ...panel.schwabLandmarks,
            [activeSchwabStep]: pt,
          },
        });
        onAdvanceSchwabStep(activeSchwabStep);
        return;
      }

      // 2. Check editable annotation hit-test on Left Click (move handle or select to delete)
      if (e.button === 0 && !multiPointDraft) {
        const hit = hitTestAnnotation(localX, localY);
        if (hit) {
          setSelectedAnnotationId(hit.ann.id);
          if (hit.pointIndex !== null) {
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = {
              tool: 'moveHandle',
              startClientX: e.clientX,
              startClientY: e.clientY,
              anchorLocalX: localX,
              anchorLocalY: localY,
              startWc: panel.windowCenter,
              startWw: panel.windowWidth,
              startPanX: panel.panX,
              startPanY: panel.panY,
              startZoom: panel.zoom,
              startSliceIdx: panel.sliceIndex,
              editAnnId: hit.ann.id,
              editPointIndex: hit.pointIndex,
            };
            return;
          }
          // Clicking an annotation body while on manipulation tools selects it cleanly
          if (tool === 'windowLevel' || tool === 'pan' || tool === 'zoom' || tool === 'stackScroll') {
            return;
          }
        } else {
          setSelectedAnnotationId(null);
        }
      }

      // 3. Multi-click tools: Angle (3 clicks) & Cobb (4 clicks)
      if (e.button === 0 && (tool === 'angle' || tool === 'cobb')) {
        const targetPoints = tool === 'angle' ? 3 : 4;
        if (!multiPointDraft || multiPointDraft.type !== tool) {
          setMultiPointDraft({
            id: `ann-${Date.now()}`,
            sliceId: slice.id,
            type: tool,
            points: [pt, pt],
            color: exhibit.annotationColor,
          });
        } else {
          const committedPts = [...multiPointDraft.points];
          committedPts[committedPts.length - 1] = pt;
          if (committedPts.length >= targetPoints) {
            onUpdatePanel(panel.panelIndex, {
              annotations: [...panel.annotations, { ...multiPointDraft, points: committedPts }],
            });
            setMultiPointDraft(null);
          } else {
            setMultiPointDraft({
              ...multiPointDraft,
              points: [...committedPts, pt],
            });
          }
        }
        return;
      }

      // 4. Single-click tools: Probe & Spine Level Stamp
      if (e.button === 0 && (tool === 'probe' || tool === 'spineLabel')) {
        const id = `ann-${Date.now()}`;
        const newAnn: ViewportAnnotation = {
          id,
          sliceId: slice.id,
          type: tool,
          points: [pt],
          color: exhibit.annotationColor,
          label: tool === 'spineLabel' ? exhibit.activeSpineTag : undefined,
        };
        onUpdatePanel(panel.panelIndex, { annotations: [...panel.annotations, newAnn] });
        setSelectedAnnotationId(id);
        return;
      }

      // Capture pointer so dragging outside canvas NEVER drops pointerup!
      e.currentTarget.setPointerCapture(e.pointerId);

      // 5. Two-point drag tools: Ruler, Ellipse ROI, Courtroom Callout Arrow, Calibrate
      if (
        e.button === 0 &&
        (tool === 'length' || tool === 'ellipse' || tool === 'arrow' || tool === 'calibrate')
      ) {
        const id = `ann-${Date.now()}`;
        const newAnn: ViewportAnnotation = {
          id,
          sliceId: slice.id,
          type: tool,
          points: [pt, pt],
          color: tool === 'calibrate' ? '#4ade80' : exhibit.annotationColor,
          label: tool === 'arrow' ? arrowDraftText : undefined,
        };
        onUpdatePanel(panel.panelIndex, { annotations: [...panel.annotations, newAnn] });
        setSelectedAnnotationId(id);
        dragRef.current = {
          tool,
          startClientX: e.clientX,
          startClientY: e.clientY,
          anchorLocalX: localX,
          anchorLocalY: localY,
          startWc: panel.windowCenter,
          startWw: panel.windowWidth,
          startPanX: panel.panX,
          startPanY: panel.panY,
          startZoom: panel.zoom,
          startSliceIdx: panel.sliceIndex,
          draftAnnotationId: id,
        };
        return;
      }

      // 6. Continuous manipulation tools (Stack Scroll, Window/Level, Pan, Zoom)
      dragRef.current = {
        tool,
        startClientX: e.clientX,
        startClientY: e.clientY,
        anchorLocalX: localX,
        anchorLocalY: localY,
        startWc: panel.windowCenter,
        startWw: panel.windowWidth,
        startPanX: panel.panX,
        startPanY: panel.panY,
        startZoom: panel.zoom,
        startSliceIdx: panel.sliceIndex,
      };
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const res = getTransform();
      if (slice && decoded && res) {
        const localX = e.clientX - res.rect.left;
        const localY = e.clientY - res.rect.top;
        const hoverPt = res.tf.screenToImg(localX, localY);

        if (
          hoverPt.x >= 0 &&
          hoverPt.x < decoded.columns &&
          hoverPt.y >= 0 &&
          hoverPt.y < decoded.rows
        ) {
          const col = Math.floor(hoverPt.x);
          const row = Math.floor(hoverPt.y);
          const val = decoded.scalarData[row * decoded.columns + col];
          const unit = series?.modality === 'CT' ? 'HU' : 'SI';
          onHoverPixelValue(`X:${col} Y:${row} · ${Math.round(val)} ${unit}`);
        }

        if (multiPointDraft) {
          const updated = [...multiPointDraft.points];
          updated[updated.length - 1] = hoverPt;
          setMultiPointDraft({ ...multiPointDraft, points: updated });
        }
      }

      const drag = dragRef.current;
      if (!drag || !slice || !decoded || !res) return;

      const dx = e.clientX - drag.startClientX;
      const dy = e.clientY - drag.startClientY;

      if (drag.tool === 'moveHandle' && drag.editAnnId && drag.editPointIndex !== undefined) {
        const pt = res.tf.screenToImg(e.clientX - res.rect.left, e.clientY - res.rect.top);
        onUpdatePanel(panel.panelIndex, {
          annotations: panel.annotations.map((a) => {
            if (a.id !== drag.editAnnId) return a;
            const nextPts = [...a.points];
            nextPts[drag.editPointIndex!] = pt;
            return { ...a, points: nextPts };
          }),
        });
        return;
      }

      if (drag.draftAnnotationId) {
        const pt = res.tf.screenToImg(e.clientX - res.rect.left, e.clientY - res.rect.top);
        onUpdatePanel(panel.panelIndex, {
          annotations: panel.annotations.map((a) =>
            a.id === drag.draftAnnotationId ? { ...a, points: [a.points[0], pt] } : a
          ),
        });
        return;
      }

      if (drag.tool === 'windowLevel') {
        const sensitivity = Math.max(1, drag.startWw / 250);
        onUpdatePanel(panel.panelIndex, {
          windowWidth: Math.max(1, Math.round(drag.startWw + dx * sensitivity * 2)),
          windowCenter: Math.round(drag.startWc + dy * sensitivity * 1.5),
        });
      } else if (drag.tool === 'pan') {
        onUpdatePanel(panel.panelIndex, {
          panX: drag.startPanX + dx,
          panY: drag.startPanY + dy,
        });
      } else if (drag.tool === 'zoom') {
        const factor = Math.exp(-dy * 0.006);
        const nextZoom = Math.min(12, Math.max(0.2, drag.startZoom * factor));
        const ratio = nextZoom / drag.startZoom;
        const baseCx = res.rect.width / 2;
        const baseCy = res.tf.viewY + res.tf.viewH / 2;
        onUpdatePanel(panel.panelIndex, {
          zoom: nextZoom,
          panX: (drag.anchorLocalX - baseCx) * (1 - ratio) + drag.startPanX * ratio,
          panY: (drag.anchorLocalY - baseCy) * (1 - ratio) + drag.startPanY * ratio,
        });
      } else if (drag.tool === 'stackScroll' && series && series.slices.length > 1) {
        const sliceDelta = Math.round(dy / 10);
        const targetIdx = Math.max(
          0,
          Math.min(series.slices.length - 1, drag.startSliceIdx + sliceDelta)
        );
        if (targetIdx !== panel.sliceIndex) {
          onStepSlice(panel.panelIndex, targetIdx - panel.sliceIndex);
        }
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const drag = dragRef.current;
      dragRef.current = null;
      if (!drag?.draftAnnotationId) return;

      const finished = panel.annotations.find((a) => a.id === drag.draftAnnotationId);
      if (!finished || finished.points.length < 2) return;

      const distPx = Math.hypot(
        finished.points[1].x - finished.points[0].x,
        finished.points[1].y - finished.points[0].y
      );
      if (distPx < 3) {
        onUpdatePanel(panel.panelIndex, {
          annotations: panel.annotations.filter((a) => a.id !== finished.id),
        });
        setSelectedAnnotationId(null);
        return;
      }

      if (finished.type === 'arrow') {
        setPendingArrowId(finished.id);
      } else if (finished.type === 'calibrate') {
        setPendingCalibratePx({ annId: finished.id, distPx });
      }
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const res = getTransform();
      if (!res) return;
      const hit = hitTestAnnotation(e.clientX - res.rect.left, e.clientY - res.rect.top);
      if (hit && (hit.ann.type === 'arrow' || hit.ann.type === 'spineLabel')) {
        setArrowDraftText(hit.ann.label || '');
        setPendingArrowId(hit.ann.id);
      }
    };

    const tabTitle =
      study && series
        ? `${exhibit.scrubPhi ? '[REDACTED]' : study.patientName} — ${study.studyDateFormatted} · ${series.seriesDescription}`
        : `Panel ${panel.panelIndex + 1} — Empty`;

    return (
      <div
        className={`viewport-panel ${isActive ? 'active-panel' : ''}`}
        onClick={() => onActivatePanel(panel.panelIndex)}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('application/x-lexdicom-series')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={(e) => {
          const raw = e.dataTransfer.getData('application/x-lexdicom-series');
          if (raw) {
            e.preventDefault();
            e.stopPropagation();
            try {
              const parsed = JSON.parse(raw) as {
                studyInstanceUID: string;
                seriesInstanceUID: string;
              };
              onDropSeries(panel.panelIndex, parsed.studyInstanceUID, parsed.seriesInstanceUID);
            } catch {
              // Ignore malformed payload
            }
          }
        }}
      >
        {/* RadiAnt-Style Per-Panel Header Tab Bar */}
        <div className="panel-tab-bar">
          <span className="panel-tab-title" title={tabTitle}>
            {tabTitle}
          </span>

          <div className="panel-tab-controls">
            {exhibit.enabled && slice && (
              <input
                type="text"
                className="panel-banner-input"
                placeholder="Panel Exhibit Banner (e.g. PRE-INCIDENT 2022)…"
                value={panel.exhibitBanner}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) =>
                  onUpdatePanel(panel.panelIndex, { exhibitBanner: e.target.value })
                }
              />
            )}

            {selectedAnnotationId && (
              <button
                type="button"
                className="panel-win-btn"
                title="Delete selected annotation (Del)"
                onClick={(e) => {
                  e.stopPropagation();
                  onUpdatePanel(panel.panelIndex, {
                    annotations: panel.annotations.filter((a) => a.id !== selectedAnnotationId),
                  });
                  setSelectedAnnotationId(null);
                }}
              >
                <Trash2 size={12} />
              </button>
            )}

            {panel.annotations.length > 0 && (
              <button
                type="button"
                className="panel-win-btn"
                title="Clear all annotations on this panel"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedAnnotationId(null);
                  onCloseOrClearPanel(panel.panelIndex, true);
                }}
              >
                <Eraser size={12} />
              </button>
            )}

            <button
              type="button"
              className="panel-win-btn"
              title={isMaximized ? 'Restore Grid (Tab)' : 'Maximize Panel (Tab cycles panels)'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleMaximize(panel.panelIndex);
              }}
            >
              {isMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </button>

            <button
              type="button"
              className="panel-win-btn close"
              title="Clear Panel (Ctrl+Click clears annotations only)"
              onClick={(e) => {
                e.stopPropagation();
                onCloseOrClearPanel(panel.panelIndex, e.ctrlKey);
              }}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        {/* Main Viewport Canvas Area */}
        <div ref={containerRef} className="panel-canvas-wrap">
          <canvas
            ref={canvasRef}
            className="dicom-canvas"
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            onWheel={(e) => {
              if (!series) return;
              e.preventDefault();
              if (bindings.wheel === 'zoom' || e.ctrlKey) {
                const res = getTransform();
                const factor = e.deltaY < 0 ? 1.12 : 0.89;
                const nextZoom = Math.min(12, Math.max(0.2, panel.zoom * factor));
                if (res) {
                  const ratio = nextZoom / panel.zoom;
                  const localX = e.clientX - res.rect.left;
                  const localY = e.clientY - res.rect.top;
                  const baseCx = res.rect.width / 2;
                  const baseCy = res.tf.viewY + res.tf.viewH / 2;
                  onUpdatePanel(panel.panelIndex, {
                    zoom: nextZoom,
                    panX: (localX - baseCx) * (1 - ratio) + panel.panX * ratio,
                    panY: (localY - baseCy) * (1 - ratio) + panel.panY * ratio,
                  });
                } else {
                  onUpdatePanel(panel.panelIndex, { zoom: nextZoom });
                }
              } else {
                onStepSlice(panel.panelIndex, e.deltaY > 0 ? 1 : -1);
              }
            }}
          />

          {/* Right-edge RadiAnt Slice Scroll Thumb Track */}
          {series && series.slices.length > 1 && (
            <input
              type="range"
              className="slice-scrubber"
              aria-label="Slice Scrubber"
              min={0}
              max={series.slices.length - 1}
              value={panel.sliceIndex}
              onChange={(e) =>
                onStepSlice(panel.panelIndex, Number(e.target.value) - panel.sliceIndex)
              }
            />
          )}

          {!slice && !isLoading && (
            <div className="panel-empty-hint">
              <span>Click or drag a series from the left rail</span>
            </div>
          )}

          {isLoading && <div className="panel-badge-overlay">Decoding DICOM…</div>}
          {decodeError && <div className="panel-badge-overlay error">{decodeError}</div>}

          {/* Inline Callout Arrow / Label Popover */}
          {pendingArrowId && (
            <div className="inline-popover" onClick={(e) => e.stopPropagation()}>
              <div className="popover-title">Exhibit Callout Label</div>
              <input
                type="text"
                value={arrowDraftText}
                autoFocus
                onChange={(e) => setArrowDraftText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onUpdatePanel(panel.panelIndex, {
                      annotations: panel.annotations.map((a) =>
                        a.id === pendingArrowId ? { ...a, label: arrowDraftText } : a
                      ),
                    });
                    setPendingArrowId(null);
                  } else if (e.key === 'Escape') {
                    setPendingArrowId(null);
                  }
                }}
              />
              <div className="popover-chips">
                {[
                  'L4-L5 Disc Extrusion',
                  'C5-C6 Cord Compression',
                  'Neural Foramen Stenosis',
                  'Annular Fissure / HIZ',
                  'Post-Surgical Hardware',
                ].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      setArrowDraftText(preset);
                      onUpdatePanel(panel.panelIndex, {
                        annotations: panel.annotations.map((a) =>
                          a.id === pendingArrowId ? { ...a, label: preset } : a
                        ),
                      });
                      setPendingArrowId(null);
                    }}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div className="popover-actions">
                <button
                  type="button"
                  className="export-btn"
                  onClick={() => {
                    onUpdatePanel(panel.panelIndex, {
                      annotations: panel.annotations.map((a) =>
                        a.id === pendingArrowId ? { ...a, label: arrowDraftText } : a
                      ),
                    });
                    setPendingArrowId(null);
                  }}
                >
                  Apply Callout
                </button>
              </div>
            </div>
          )}

          {/* Inline Known-Length Calibration Gate Popover */}
          {pendingCalibratePx && (
            <div className="inline-popover" onClick={(e) => e.stopPropagation()}>
              <div className="popover-title">Calibrate Radiograph Reference Length</div>
              <p className="popover-desc">
                Measured <strong>{pendingCalibratePx.distPx.toFixed(1)} px</strong>. Enter known physical length in millimeters (e.g. 25.0 mm marker sphere):
              </p>
              <input
                type="number"
                step="0.1"
                min="1"
                value={calibrateMmInput}
                autoFocus
                onChange={(e) => setCalibrateMmInput(e.target.value)}
              />
              <div className="popover-actions">
                <button
                  type="button"
                  className="export-btn"
                  onClick={() => {
                    const mm = Number.parseFloat(calibrateMmInput);
                    if (Number.isFinite(mm) && mm > 0) {
                      const mmPerPx = mm / pendingCalibratePx.distPx;
                      onUpdatePanel(panel.panelIndex, {
                        manualCalibrationMmPerPx: mmPerPx,
                        annotations: panel.annotations.map((a) =>
                          a.id === pendingCalibratePx.annId ? { ...a, knownMm: mm } : a
                        ),
                      });
                    }
                    setPendingCalibratePx(null);
                  }}
                >
                  Lock Millimeter Calibration
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
);
