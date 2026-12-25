import React from 'react';
import {
  Activity,
  ArrowUpRight,
  Circle,
  Compass,
  Crosshair,
  Download,
  Eye,
  FileCode2,
  FlipHorizontal2,
  FlipVertical2,
  FolderOpen,
  FolderUp,
  Grid2x2,
  Hand,
  Layers,
  Link2,
  LocateFixed,
  Maximize2,
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Ruler,
  Save,
  Scale,
  ShieldCheck,
  Sliders,
  Sparkles,
  SunMedium,
  Tag,
  ZoomIn,
} from 'lucide-react';
import { ExhibitConfig, GridLayout, MouseButtonBindings, ToolMode } from '../types/dicom';

interface TopToolbarProps {
  bindings: MouseButtonBindings;
  onBindTool: (tool: ToolMode, mouseButton: 0 | 1 | 2) => void;
  gridLayout: GridLayout;
  onChangeGridLayout: (layout: GridLayout) => void;
  syncEnabled: boolean;
  onToggleSync: () => void;
  showTextOverlay: boolean;
  onToggleTextOverlay: () => void;
  cinePlaying: boolean;
  onToggleCine: () => void;
  onOpenFolder: () => void;
  onOpenFiles: () => void;
  onLoadSampleCase: () => void;
  onApplyPreset: (wc: number, ww: number) => void;
  onToggleInvert: () => void;
  onRotate90: () => void;
  onFlipH: () => void;
  onFlipV: () => void;
  onToggleActualSize: () => void;
  onResetViewport: () => void;
  onOpenMpr: () => void;
  canOpenMpr: boolean;
  onOpenTags: () => void;
  canOpenTags: boolean;
  onSaveSession: () => void;
  onLoadSession: () => void;
  exhibit: ExhibitConfig;
  onChangeExhibit: (patch: Partial<ExhibitConfig>) => void;
  onExportExhibit: (format: 'png' | 'jpeg') => void;
  schwabOpen: boolean;
  onToggleSchwab: () => void;
  installPromptAvailable: boolean;
  onInstallPwa: () => void;
}

const SPINE_LEVELS = [
  'C2-C3', 'C3-C4', 'C4-C5', 'C5-C6', 'C6-C7', 'C7-T1',
  'T11-T12', 'T12-L1', 'L1-L2', 'L2-L3', 'L3-L4', 'L4-L5', 'L5-S1',
];

export const WL_PRESETS = [
  { key: '0', label: 'Auto Slice (0)', wc: -99999, ww: -99999 },
  { key: '1', label: '1 · CT Spine Bone (1800 / 400)', wc: 400, ww: 1800 },
  { key: '2', label: '2 · CT Soft Tissue (350 / 50)', wc: 50, ww: 350 },
  { key: '3', label: '3 · CT Brain (80 / 40)', wc: 40, ww: 80 },
  { key: '4', label: '4 · CT Angio (600 / 200)', wc: 200, ww: 600 },
  { key: '5', label: '5 · CT Lung (1500 / -600)', wc: -600, ww: 1500 },
  { key: '6', label: '6 · MR Spine T2 (900 / 450)', wc: 450, ww: 900 },
];

export const TopToolbar: React.FC<TopToolbarProps> = ({
  bindings,
  onBindTool,
  gridLayout,
  onChangeGridLayout,
  syncEnabled,
  onToggleSync,
  showTextOverlay,
  onToggleTextOverlay,
  cinePlaying,
  onToggleCine,
  onOpenFolder,
  onOpenFiles,
  onLoadSampleCase,
  onApplyPreset,
  onToggleInvert,
  onRotate90,
  onFlipH,
  onFlipV,
  onToggleActualSize,
  onResetViewport,
  onOpenMpr,
  canOpenMpr,
  onOpenTags,
  canOpenTags,
  onSaveSession,
  onLoadSession,
  exhibit,
  onChangeExhibit,
  onExportExhibit,
  schwabOpen,
  onToggleSchwab,
  installPromptAvailable,
  onInstallPwa,
}) => {
  const getMouseBadges = (tool: ToolMode): string[] => {
    const out: string[] = [];
    if (bindings.left === tool) out.push('L');
    if (bindings.middle === tool) out.push('M');
    if (bindings.right === tool) out.push('R');
    return out;
  };

  const renderToolBtn = (
    tool: ToolMode,
    label: string,
    icon: React.ReactNode,
    shortcut?: string
  ) => {
    const badges = getMouseBadges(tool);
    const active = badges.length > 0;
    return (
      <button
        key={tool}
        type="button"
        className={`tool-btn ${active ? 'active' : ''}`}
        title={`${label}${shortcut ? ` (${shortcut})` : ''} — Left/Middle/Right-click to bind to that mouse button`}
        onClick={() => onBindTool(tool, 0)}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onBindTool(tool, 1);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onBindTool(tool, 2);
        }}
      >
        <span className="tool-icon">{icon}</span>
        <span className="tool-label">{label}</span>
        {badges.length > 0 && (
          <span className="mouse-badges">
            {badges.map((b) => (
              <span key={b} className={`mouse-badge badge-${b.toLowerCase()}`}>
                {b}
              </span>
            ))}
          </span>
        )}
      </button>
    );
  };

  return (
    <header className="top-chrome">
      <div className="radiant-toolbar">
        {/* Group 1: Chaotic Folder / ZIP Ingestion & Multi-Panel Grid */}
        <div className="toolbar-group">
          <div className="brand-mark" title="LexDICOM — Local-First Medicolegal DICOM Workstation">
            <Layers size={18} className="brand-icon" />
            <span className="brand-name">LexDICOM</span>
          </div>

          <button
            type="button"
            className="tool-btn primary-ingest"
            onClick={onOpenFolder}
            title="Recursively scan an entire unsorted legal-firm DICOM folder"
          >
            <FolderOpen size={15} />
            <span className="tool-label">Open Folder</span>
          </button>

          <button
            type="button"
            className="tool-btn"
            onClick={onOpenFiles}
            title="Open DICOM files or PowerShare/Ambra .zip archives"
          >
            <span className="tool-label">+ Files/ZIP</span>
          </button>

          <button
            type="button"
            className="tool-btn subtle"
            onClick={onLoadSampleCase}
            title="Load built-in Multi-Timepoint Lumbar MRI + Standing Spine X-Ray verification case"
          >
            <Sparkles size={14} />
            <span className="tool-label">Sample</span>
          </button>

          <div className="toolbar-divider" />

          <div className="layout-pill-group" role="group" aria-label="Viewport Grid Split">
            <Grid2x2 size={14} className="muted-icon" />
            {(['1x1', '1x2', '2x2', '2x3'] as GridLayout[]).map((g) => (
              <button
                key={g}
                type="button"
                className={`mini-pill ${gridLayout === g ? 'selected' : ''}`}
                onClick={() => onChangeGridLayout(g)}
                title={`Switch panel grid to ${g}`}
              >
                {g}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`tool-btn ${syncEnabled ? 'active' : ''}`}
            onClick={onToggleSync}
            title="Synchronize longitudinal slice scrolling across matching planes"
          >
            <Link2 size={14} />
            <span className="tool-label">Sync</span>
          </button>

          <button
            type="button"
            className={`tool-btn ${exhibit.showScoutLines ? 'active' : ''}`}
            onClick={() => onChangeExhibit({ showScoutLines: !exhibit.showScoutLines })}
            title="Toggle 3D Sagittal ↔ Axial Scout Cross-Reference Lines"
          >
            <Crosshair size={14} />
            <span className="tool-label">Scout</span>
          </button>

          <button
            type="button"
            className={`tool-btn ${showTextOverlay ? 'active' : ''}`}
            onClick={onToggleTextOverlay}
            title="Toggle DICOM Overlays & A/P/L/R/H/F Orientation Markers (A)"
          >
            <Eye size={14} />
            <span className="tool-label">A</span>
          </button>
        </div>

        {/* Group 2: RadiAnt Mouse-Mapped Tools, Orientation, Presets & Calipers */}
        <div className="toolbar-group">
          {renderToolBtn('stackScroll', 'Browse', <Layers size={14} />, 'B')}
          {renderToolBtn('windowLevel', 'W/L', <SunMedium size={14} />, 'W')}
          {renderToolBtn('pan', 'Pan', <Hand size={14} />, 'P')}
          {renderToolBtn('zoom', 'Zoom', <ZoomIn size={14} />, 'Z')}
          {renderToolBtn('cursor3d', '3D Jump', <LocateFixed size={14} />, 'Alt+Click')}

          <select
            className="wl-preset-select"
            aria-label="Window/Level Presets"
            defaultValue=""
            title="Instant RadiAnt Presets (Keys 1-6, 0 for Auto)"
            onChange={(e) => {
              const idx = Number(e.target.value);
              if (!Number.isNaN(idx) && WL_PRESETS[idx]) {
                onApplyPreset(WL_PRESETS[idx].wc, WL_PRESETS[idx].ww);
              }
              e.target.value = '';
            }}
          >
            <option value="" disabled>
              Presets (1–6)…
            </option>
            {WL_PRESETS.map((p, idx) => (
              <option key={p.label} value={idx}>
                {p.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onRotate90}
            title="Rotate 90° Clockwise (Shift+R)"
          >
            <RotateCw size={14} />
          </button>
          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onFlipH}
            title="Flip Horizontal (H)"
          >
            <FlipHorizontal2 size={14} />
          </button>
          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onFlipV}
            title="Flip Vertical (V)"
          >
            <FlipVertical2 size={14} />
          </button>
          <button
            type="button"
            className="tool-btn"
            onClick={onToggleActualSize}
            title="Toggle 1:1 Actual Pixel Size vs Fit-to-Window"
          >
            <span className="tool-label">1:1</span>
          </button>
          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onToggleInvert}
            title="Invert Grayscale Polarity (I)"
          >
            <Sliders size={14} />
          </button>
          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onResetViewport}
            title="Reset Active Panel Zoom, Pan, Rotate, Flip & W/L (R)"
          >
            <RotateCcw size={14} />
          </button>

          <div className="toolbar-divider" />

          {renderToolBtn('length', 'Ruler', <Ruler size={14} />, 'L')}
          {renderToolBtn('angle', 'Angle', <Compass size={14} />)}
          {renderToolBtn('cobb', 'Cobb', <Activity size={14} />, 'C')}
          {renderToolBtn('ellipse', 'ROI', <Circle size={13} />)}
          {renderToolBtn('probe', 'HU', <Crosshair size={13} />)}
        </div>

        {/* Group 3: Oblique MPR/MIP, Tags, Case Sessions, Exhibit Studio & SRS-Schwab */}
        <div className="toolbar-group">
          <button
            type="button"
            className="tool-btn"
            disabled={!canOpenMpr}
            onClick={onOpenMpr}
            title={
              canOpenMpr
                ? 'Launch 3D Oblique MPR + MIP/MinIP/Avg Slab Reconstruction'
                : 'Select a volumetric multi-slice CT/MR series (>=8 slices) to enable Oblique MPR'
            }
          >
            <Maximize2 size={14} />
            <span className="tool-label">MPR/MIP</span>
          </button>

          <button
            type="button"
            className="tool-btn"
            disabled={!canOpenTags}
            onClick={onOpenTags}
            title="Inspect searchable DICOM Header Tags (Magnet Field, Slice Thickness, Dates, Contrast) (T)"
          >
            <FileCode2 size={14} />
            <span className="tool-label">Tags</span>
          </button>

          <button
            type="button"
            className={`tool-btn ${cinePlaying ? 'active' : ''}`}
            onClick={onToggleCine}
            title="Cine Loop Stack Playback (Space)"
          >
            {cinePlaying ? <Pause size={14} /> : <Play size={14} />}
          </button>

          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onSaveSession}
            title="Save Case Session (.lexcase.json — preserves layout, W/L, annotations, banners & Schwab landmarks)"
          >
            <Save size={14} />
          </button>

          <button
            type="button"
            className="tool-btn icon-only"
            onClick={onLoadSession}
            title="Restore Saved Case Session (.lexcase.json)"
          >
            <FolderUp size={14} />
          </button>

          <button
            type="button"
            className={`tool-btn exhibit-toggle ${exhibit.enabled ? 'active-gold' : ''}`}
            onClick={() => onChangeExhibit({ enabled: !exhibit.enabled })}
            title="Toggle Court & Deposition Exhibit Mode (PHI Scrubber, Banners, Callouts & 4K Export)"
          >
            <ShieldCheck size={14} />
            <span className="tool-label">Exhibit</span>
          </button>

          <button
            type="button"
            className={`tool-btn schwab-toggle ${schwabOpen ? 'active-cyan' : ''}`}
            onClick={onToggleSchwab}
            title="Toggle On-Demand SRS-Schwab & Spinopelvic Deformity Drawer"
          >
            <Scale size={14} />
            <span className="tool-label">Schwab</span>
          </button>

          {installPromptAvailable && (
            <button
              type="button"
              className="tool-btn primary-ingest"
              onClick={onInstallPwa}
              title="Install LexDICOM to Windows Taskbar / Desktop for standalone offline use"
            >
              <Download size={14} />
              <span className="tool-label">Install</span>
            </button>
          )}
        </div>
      </div>

      {/* Slim Context-Sensitive Courtroom Exhibit Ribbon */}
      {exhibit.enabled && (
        <div className="exhibit-ribbon">
          <label className="exhibit-check">
            <input
              type="checkbox"
              checked={exhibit.scrubPhi}
              onChange={(e) => onChangeExhibit({ scrubPhi: e.target.checked })}
            />
            <span>Scrub Hospital PHI</span>
          </label>

          <input
            type="text"
            className="exhibit-input"
            placeholder="Case Caption (e.g. DOE v. ACME FREIGHT — CASE 24-CV-1082)"
            value={exhibit.caseCaption}
            onChange={(e) => onChangeExhibit({ caseCaption: e.target.value })}
          />

          <input
            type="text"
            className="exhibit-input"
            placeholder="Exhibit Header (e.g. EXHIBIT 4 — PRE- vs. POST-INCIDENT LUMBAR MRI)"
            value={exhibit.exhibitTitle}
            onChange={(e) => onChangeExhibit({ exhibitTitle: e.target.value })}
          />

          <div className="toolbar-divider" />

          {renderToolBtn('arrow', 'Callout Arrow', <ArrowUpRight size={14} />)}
          {renderToolBtn('spineLabel', 'Spine Level', <Tag size={14} />)}

          <select
            className="wl-preset-select"
            value={exhibit.activeSpineTag}
            onChange={(e) => onChangeExhibit({ activeSpineTag: e.target.value })}
            title="Spinal Level Stamp"
          >
            {SPINE_LEVELS.map((lv) => (
              <option key={lv} value={lv}>
                {lv}
              </option>
            ))}
          </select>

          <div className="color-swatches" role="group" aria-label="Exhibit Callout Color">
            {['#facc15', '#38bdf8', '#fb7185', '#4ade80'].map((c) => (
              <button
                key={c}
                type="button"
                className={`color-dot ${exhibit.annotationColor === c ? 'selected' : ''}`}
                style={{ backgroundColor: c }}
                onClick={() => onChangeExhibit({ annotationColor: c })}
                title={`Callout color ${c}`}
              />
            ))}
          </div>

          <div className="exhibit-export-actions">
            <button
              type="button"
              className="export-btn"
              onClick={() => onExportExhibit('png')}
              title="Export High-DPI Lossless 4K PNG Exhibit"
            >
              <Download size={14} />
              <span>Export 4K PNG</span>
            </button>
            <button
              type="button"
              className="export-btn secondary"
              onClick={() => onExportExhibit('jpeg')}
              title="Export High-DPI Courtroom JPEG Exhibit"
            >
              <span>Export JPG</span>
            </button>
          </div>
        </div>
      )}
    </header>
  );
};
