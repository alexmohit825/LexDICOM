import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, RotateCcw, Sliders, X } from 'lucide-react';
import { DicomSeries, MprProjectionMode } from '../types/dicom';
import {
  buildMprVolume,
  createInitialMprBasis,
  getPlaneAxes,
  MprBasis,
  MprPlane,
  MprVolume,
  renderObliqueMprPlane,
  rotateMprBasisInPlane,
  stepMprBasisAlongNormal,
} from '../engine/mprEngine';
import { WebGL2MprRenderer } from '../engine/webglRenderer';

interface MprModalProps {
  series: DicomSeries | null;
  onClose: () => void;
}

const SLAB_PRESETS_MM = [0, 3, 5, 10, 15, 25];

const MPR_WL_PRESETS: { key: string; label: string; wc: number; ww: number }[] = [
  { key: '1', label: 'Bone', wc: 400, ww: 1800 },
  { key: '2', label: 'Soft', wc: 50, ww: 350 },
  { key: '3', label: 'Brain', wc: 40, ww: 80 },
  { key: '4', label: 'Angio', wc: 200, ww: 600 },
  { key: '5', label: 'Lung', wc: -600, ww: 1500 },
  { key: '6', label: 'MR T2', wc: 450, ww: 900 },
];

export const MprModal: React.FC<MprModalProps> = ({ series, onClose }) => {
  const [volume, setVolume] = useState<MprVolume | null>(null);
  const [basis, setBasis] = useState<MprBasis | null>(null);
  const [loadingProgress, setLoadingProgress] = useState<string>('Building 3D volume…');
  const [error, setError] = useState<string | null>(null);

  const [wc, setWc] = useState(400);
  const [ww, setWw] = useState(900);
  const [zoom, setZoom] = useState(1.0);
  const [invert, setInvert] = useState(false);
  const [projectionMode, setProjectionMode] = useState<MprProjectionMode>('MPR');
  const [slabThicknessMm, setSlabThicknessMm] = useState<number>(0);

  const axialRef = useRef<HTMLCanvasElement | null>(null);
  const sagRef = useRef<HTMLCanvasElement | null>(null);
  const corRef = useRef<HTMLCanvasElement | null>(null);
  const gpuMprRef = useRef<WebGL2MprRenderer | null>(null);

  useEffect(() => {
    const r = new WebGL2MprRenderer();
    gpuMprRef.current = r;
    return () => {
      r.dispose();
      gpuMprRef.current = null;
    };
  }, []);

  const dragRef = useRef<{
    plane: MprPlane;
    mode: 'crosshair' | 'rotate' | 'wl';
    startX: number;
    startY: number;
    lastAngle: number;
    startWc: number;
    startWw: number;
    mmPerPixel: number;
    startBasis: MprBasis;
  } | null>(null);

  // Track last mmPerPixel per pane for exact crosshair click/drag delta
  const mmPerPxRef = useRef<Record<MprPlane, number>>({ AXIAL: 1, SAGITTAL: 1, CORONAL: 1 });

  useEffect(() => {
    if (!series) return;
    let cancelled = false;
    setVolume(null);
    setBasis(null);
    setError(null);
    setLoadingProgress('Building 3D volume…');

    (async () => {
      try {
        const vol = await buildMprVolume(series, (loaded, total) => {
          if (!cancelled) setLoadingProgress(`Reconstructing 3D volume (${loaded}/${total} slices)…`);
        });
        if (cancelled) return;
        setVolume(vol);
        setBasis(createInitialMprBasis(vol));
        setWc(vol.defaultWc);
        setWw(vol.defaultWw);
        setZoom(1.0);
        setInvert(false);
        setProjectionMode('MPR');
        setSlabThicknessMm(0);
      } catch (err: unknown) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to build MPR volume');
        }
      } finally {
        if (!cancelled) setLoadingProgress('');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [series]);

  // Keyboard shortcuts inside MPR (1-6 presets, I invert, R reset, Esc close)
  useEffect(() => {
    if (!series || !volume) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      const preset = MPR_WL_PRESETS.find((p) => p.key === e.key);
      if (preset) {
        setWc(preset.wc);
        setWw(preset.ww);
      } else if (e.key.toLowerCase() === 'i') {
        setInvert((v) => !v);
      } else if (e.key.toLowerCase() === 'r') {
        setBasis(createInitialMprBasis(volume));
        setWc(volume.defaultWc);
        setWw(volume.defaultWw);
        setZoom(1.0);
        setInvert(false);
        setProjectionMode('MPR');
        setSlabThicknessMm(0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, series, volume]);

  const drawAllPanes = useCallback(() => {
    if (!volume || !basis) return;

    const gpuMpr = gpuMprRef.current;

    const drawPane = (canvas: HTMLCanvasElement | null, plane: MprPlane) => {
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const W = canvas.width;
      const H = canvas.height;
      ctx.fillStyle = '#04060a';
      ctx.fillRect(0, 0, W, H);

      const side = Math.min(W, H);
      const ox = (W - side) / 2;
      const oy = (H - side) / 2;

      // Fast GPU WebGL2 3D Texture path (full-res 512x512 at 60-120 FPS even for thick MIP slabs!)
      const gpuOutSize = 512;
      const gpuRes = gpuMpr?.renderPlane(
        volume,
        basis,
        plane,
        gpuOutSize,
        wc,
        ww,
        zoom,
        projectionMode,
        slabThicknessMm,
        invert
      );

      let edgeLabels: { top: string; bottom: string; left: string; right: string };
      if (gpuRes) {
        mmPerPxRef.current[plane] = (gpuRes.mmPerPixel * gpuOutSize) / side;
        edgeLabels = gpuRes.edgeLabels;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(gpuRes.canvas, ox, oy, side, side);
      } else {
        const cpuSize = projectionMode !== 'MPR' && slabThicknessMm > 0.5 ? 256 : 340;
        const res = renderObliqueMprPlane(
          volume,
          basis,
          plane,
          cpuSize,
          wc,
          ww,
          zoom,
          projectionMode,
          slabThicknessMm,
          invert
        );
        mmPerPxRef.current[plane] = (res.mmPerPixel * cpuSize) / side;
        edgeLabels = res.edgeLabels;
        const off = document.createElement('canvas');
        off.width = res.width;
        off.height = res.height;
        off.getContext('2d')!.putImageData(res.imageData, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(off, ox, oy, side, side);
      }

      const { colorH, colorV, title } = getPlaneAxes(basis, plane);
      const cx = W / 2;
      const cy = H / 2;

      // RadiAnt-style Oblique Crosshairs (with central gap + rotation handles)
      const gap = 14;
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = colorH;
      ctx.beginPath();
      ctx.moveTo(ox, cy);
      ctx.lineTo(cx - gap, cy);
      ctx.moveTo(cx + gap, cy);
      ctx.lineTo(ox + side, cy);
      ctx.stroke();

      ctx.strokeStyle = colorV;
      ctx.beginPath();
      ctx.moveTo(cx, oy);
      ctx.lineTo(cx, cy - gap);
      ctx.moveTo(cx, cy + gap);
      ctx.lineTo(cx, oy + side);
      ctx.stroke();

      // Rotation grab ring hints along outer crosshair arms
      const handleR = side * 0.34;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 1.4;
      for (const [hx, hy] of [
        [cx + handleR, cy],
        [cx - handleR, cy],
        [cx, cy - handleR],
        [cx, cy + handleR],
      ]) {
        ctx.beginPath();
        ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      // Slab thickness indicator lines if slab active
      if (projectionMode !== 'MPR' && slabThicknessMm > 0.5) {
        const halfSlabPx = (slabThicknessMm * 0.5) / mmPerPxRef.current[plane];
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ox, cy - halfSlabPx);
        ctx.lineTo(ox + side, cy - halfSlabPx);
        ctx.moveTo(ox, cy + halfSlabPx);
        ctx.lineTo(ox + side, cy + halfSlabPx);
        ctx.stroke();
        ctx.restore();
      }

      // Plane badge + Projection/Slab overlay
      ctx.fillStyle = '#38bdf8';
      ctx.font = '700 12.5px "Inter", sans-serif';
      const slabTag =
        projectionMode !== 'MPR' && slabThicknessMm > 0.5
          ? ` · ${projectionMode} ${slabThicknessMm.toFixed(0)}mm`
          : ' · Oblique MPR';
      ctx.fillText(`${title}${slabTag}`, 10, 20);

      // Anatomical Edge Orientation Markers (A/P/L/R/H/F)
      ctx.fillStyle = 'rgba(248, 250, 252, 0.88)';
      ctx.font = '700 12px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(edgeLabels.top, cx, 16);
      ctx.fillText(edgeLabels.bottom, cx, H - 8);
      ctx.textAlign = 'left';
      ctx.fillText(edgeLabels.left, 8, cy + 4);
      ctx.textAlign = 'right';
      ctx.fillText(edgeLabels.right, W - 8, cy + 4);
      ctx.textAlign = 'left';

      // Bottom-left coordinates / W/L
      ctx.fillStyle = 'rgba(148, 163, 184, 0.9)';
      ctx.font = '500 10.5px "JetBrains Mono", monospace';
      ctx.fillText(
        `WL ${Math.round(wc)} / WW ${Math.round(ww)} · ${(zoom * 100).toFixed(0)}%`,
        10,
        H - 8
      );
    };

    drawPane(axialRef.current, 'AXIAL');
    drawPane(sagRef.current, 'SAGITTAL');
    drawPane(corRef.current, 'CORONAL');
  }, [basis, invert, projectionMode, slabThicknessMm, volume, wc, ww, zoom]);

  useEffect(() => {
    drawAllPanes();
  }, [drawAllPanes]);

  const handlePointerDown = (plane: MprPlane, e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!volume || !basis) return;
    const canvas = e.currentTarget;
    canvas.setPointerCapture(e.pointerId);
    const rect = canvas.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const distFromCenter = Math.hypot(localX - cx, localY - cy);
    const handleRingR = Math.min(rect.width, rect.height) * 0.34;

    if (e.button === 2) {
      dragRef.current = {
        plane,
        mode: 'wl',
        startX: e.clientX,
        startY: e.clientY,
        lastAngle: 0,
        startWc: wc,
        startWw: ww,
        mmPerPixel: mmPerPxRef.current[plane],
        startBasis: basis,
      };
      return;
    }

    // Shift+Left-Drag or clicking near the outer crosshair rotation handles rotates the oblique axes!
    const nearRotationHandle = Math.abs(distFromCenter - handleRingR) < 22;
    if (e.shiftKey || nearRotationHandle) {
      dragRef.current = {
        plane,
        mode: 'rotate',
        startX: e.clientX,
        startY: e.clientY,
        lastAngle: Math.atan2(localY - cy, localX - cx),
        startWc: wc,
        startWw: ww,
        mmPerPixel: mmPerPxRef.current[plane],
        startBasis: basis,
      };
      return;
    }

    // Otherwise Left-Click/Drag immediately jumps & drags the 3D crosshair to that anatomy!
    const scaleCanvas = canvas.width / rect.width;
    const dxMm = (localX - cx) * scaleCanvas * mmPerPxRef.current[plane];
    const dyMm = (localY - cy) * scaleCanvas * mmPerPxRef.current[plane];
    const { u, v } = getPlaneAxes(basis, plane);
    const nextCenter: [number, number, number] = [
      basis.centerMm[0] + u[0] * dxMm + v[0] * dyMm,
      basis.centerMm[1] + u[1] * dxMm + v[1] * dyMm,
      basis.centerMm[2] + u[2] * dxMm + v[2] * dyMm,
    ];
    const updatedBasis = { ...basis, centerMm: nextCenter };
    setBasis(updatedBasis);

    dragRef.current = {
      plane,
      mode: 'crosshair',
      startX: e.clientX,
      startY: e.clientY,
      lastAngle: 0,
      startWc: wc,
      startWw: ww,
      mmPerPixel: mmPerPxRef.current[plane],
      startBasis: updatedBasis,
    };
  };

  const handlePointerMove = (plane: MprPlane, e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.plane !== plane || !volume || !basis) return;
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();

    if (drag.mode === 'wl') {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      const sens = Math.max(1, drag.startWw / 240);
      setWw(Math.max(1, Math.round(drag.startWw + dx * sens * 2)));
      setWc(Math.round(drag.startWc + dy * sens * 1.5));
      return;
    }

    if (drag.mode === 'rotate') {
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const curAngle = Math.atan2(e.clientY - rect.top - cy, e.clientX - rect.left - cx);
      const deltaRad = curAngle - drag.lastAngle;
      drag.lastAngle = curAngle;
      setBasis((prev) => (prev ? rotateMprBasisInPlane(prev, plane, deltaRad) : prev));
      return;
    }

    if (drag.mode === 'crosshair') {
      const scaleCanvas = canvas.width / rect.width;
      const dxMm = (e.clientX - drag.startX) * scaleCanvas * drag.mmPerPixel;
      const dyMm = (e.clientY - drag.startY) * scaleCanvas * drag.mmPerPixel;
      const { u, v } = getPlaneAxes(drag.startBasis, plane);
      setBasis({
        ...drag.startBasis,
        centerMm: [
          drag.startBasis.centerMm[0] + u[0] * dxMm + v[0] * dyMm,
          drag.startBasis.centerMm[1] + u[1] * dxMm + v[1] * dyMm,
          drag.startBasis.centerMm[2] + u[2] * dxMm + v[2] * dyMm,
        ],
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
  };

  const handleExportMprSnapshot = () => {
    if (!axialRef.current || !sagRef.current || !corRef.current || !series) return;
    const out = document.createElement('canvas');
    out.width = 1440;
    out.height = 520;
    const ctx = out.getContext('2d')!;
    ctx.fillStyle = '#04060a';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 16px "Inter", sans-serif';
    ctx.fillText(
      `LexDICOM Oblique MPR (${projectionMode}${slabThicknessMm > 0 ? ` ${slabThicknessMm}mm` : ''}) — ${series.seriesDescription}`,
      16,
      26
    );
    ctx.drawImage(axialRef.current, 12, 40, 464, 464);
    ctx.drawImage(sagRef.current, 488, 40, 464, 464);
    ctx.drawImage(corRef.current, 964, 40, 464, 464);
    const link = document.createElement('a');
    link.href = out.toDataURL('image/png');
    link.download = `LexDICOM-MPR-${projectionMode}-${new Date().toISOString().slice(0, 10)}.png`;
    link.click();
  };

  if (!series) return null;

  return (
    <div className="mpr-backdrop" role="dialog" aria-modal="true" aria-label="3D Oblique MPR & MIP Slabs">
      <div className="mpr-modal">
        <div className="mpr-header">
          <div>
            <strong>3D Oblique MPR &amp; Slab Projection</strong> — {series.seriesDescription} (
            {series.slices.length} slices)
            <div className="mpr-hint">
              Left-Drag: Move 3D Crosshair · Drag Outer Handles or Shift+Drag: Rotate Oblique Axis · Right-Drag: W/L · Wheel: Scroll · Ctrl+Wheel: Zoom · Keys 1–6: Presets
            </div>
          </div>
          <div className="mpr-controls">
            <div className="layout-pill-group" role="group" aria-label="Projection Mode">
              {(['MPR', 'MIP', 'MINIP', 'AVG'] as MprProjectionMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`mini-pill ${projectionMode === mode ? 'selected' : ''}`}
                  onClick={() => {
                    setProjectionMode(mode);
                    if (mode !== 'MPR' && slabThicknessMm === 0) setSlabThicknessMm(5);
                    if (mode === 'MPR') setSlabThicknessMm(0);
                  }}
                >
                  {mode === 'MINIP' ? 'MinIP' : mode}
                </button>
              ))}
            </div>

            {projectionMode !== 'MPR' && (
              <div className="mpr-slab-control">
                <span>Slab: {slabThicknessMm} mm</span>
                <div className="layout-pill-group">
                  {SLAB_PRESETS_MM.filter((v) => v > 0).map((mm) => (
                    <button
                      key={mm}
                      type="button"
                      className={`mini-pill ${slabThicknessMm === mm ? 'selected' : ''}`}
                      onClick={() => setSlabThicknessMm(mm)}
                    >
                      {mm}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              className={`tool-btn ${invert ? 'active' : ''}`}
              onClick={() => setInvert((v) => !v)}
              title="Invert Grayscale (I)"
            >
              <Sliders size={13} />
              <span>Invert</span>
            </button>

            <button
              type="button"
              className="tool-btn"
              onClick={() => {
                if (!volume) return;
                setBasis(createInitialMprBasis(volume));
                setWc(volume.defaultWc);
                setWw(volume.defaultWw);
                setZoom(1.0);
                setInvert(false);
                setProjectionMode('MPR');
                setSlabThicknessMm(0);
              }}
              title="Reset Oblique Axes & Window/Level (R)"
            >
              <RotateCcw size={13} />
              <span>Reset</span>
            </button>

            <button
              type="button"
              className="tool-btn primary-ingest"
              onClick={handleExportMprSnapshot}
              title="Save 3-Plane Oblique MPR/MIP Snapshot PNG"
            >
              <Camera size={13} />
              <span>Save PNG</span>
            </button>

            <button type="button" className="rail-icon-btn" onClick={onClose} title="Close MPR (Esc)">
              <X size={18} />
            </button>
          </div>
        </div>

        {loadingProgress && <div className="mpr-status">{loadingProgress}</div>}
        {error && <div className="mpr-status error">{error}</div>}

        {volume && basis && (
          <div className="mpr-grid">
            {([
              { plane: 'AXIAL' as MprPlane, ref: axialRef },
              { plane: 'SAGITTAL' as MprPlane, ref: sagRef },
              { plane: 'CORONAL' as MprPlane, ref: corRef },
            ]).map(({ plane, ref }) => (
              <div key={plane} className="mpr-cell">
                <canvas
                  ref={ref}
                  width={440}
                  height={440}
                  onContextMenu={(e) => e.preventDefault()}
                  onPointerDown={(e) => handlePointerDown(plane, e)}
                  onPointerMove={(e) => handlePointerMove(plane, e)}
                  onPointerUp={handlePointerUp}
                  onWheel={(e) => {
                    e.preventDefault();
                    if (e.ctrlKey) {
                      setZoom((z) => Math.min(6, Math.max(0.5, z * (e.deltaY < 0 ? 1.12 : 0.89))));
                    } else {
                      const stepMm = Math.max(0.5, Math.min(volume.spacingX, volume.spacingY, volume.spacingZ));
                      setBasis((prev) =>
                        prev ? stepMprBasisAlongNormal(volume, prev, plane, e.deltaY > 0 ? stepMm : -stepMm) : prev
                      );
                    }
                  }}
                />
                <div className="mpr-pane-footer">
                  <button
                    type="button"
                    className="mini-pill"
                    onClick={() => setBasis((prev) => (prev ? rotateMprBasisInPlane(prev, plane, -Math.PI / 36) : prev))}
                    title="Rotate oblique axis -5°"
                  >
                    ↺ -5°
                  </button>
                  <button
                    type="button"
                    className="mini-pill"
                    onClick={() => setBasis((prev) => (prev ? rotateMprBasisInPlane(prev, plane, Math.PI / 36) : prev))}
                    title="Rotate oblique axis +5°"
                  >
                    ↻ +5°
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
