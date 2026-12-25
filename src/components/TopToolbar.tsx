import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  ChevronDown,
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
  Image as ImageIcon,
  Layers,
  Link2,
  LocateFixed,
  Maximize2,
  MoreHorizontal,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Ruler,
  Save,
  Scale,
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
  { key: '0', label: 'Default (0)', wc: -99999, ww: -99999 },
  { key: '1', label: '1 · Bone (1800 / 400)', wc: 400, ww: 1800 },
  { key: '2', label: '2 · Soft Tissue (350 / 50)', wc: 50, ww: 350 },
  { key: '3', label: '3 · Brain (80 / 40)', wc: 40, ww: 80 },
  { key: '4', label: '4 · Angio (600 / 200)', wc: 200, ww: 600 },
  { key: '5', label: '5 · Lung (1500 / -600)', wc: -600, ww: 1500 },
  { key: '6', label: '6 · MR Spine (900 / 450)', wc: 450, ww: 900 },
];

type FlyoutKey = 'measure' | 'transform' | 'more' | null;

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
  const [openFlyout, setOpenFlyout] = useState<FlyoutKey>(null);
  const chromeRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!openFlyout) return;
    const onDocDown = (e: MouseEvent) => {
      if (chromeRef.current && !chromeRef.current.contains(e.target as Node)) {
        setOpenFlyout(null);
      }
    };
    window.addEventListener('mousedown', onDocDown);
    return () => window.removeEventListener('mousedown', onDocDown);
  }, [openFlyout]);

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
        title={`${label}${shortcut ? ` (${shortcut})` : ''} — Left/Middle/Right-click to bind mouse button`}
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

  const isMeasureActive = (['length', 'angle', 'cobb', 'ellipse', 'probe', 'cursor3d'] as ToolMode[]).includes(
    bindings.left
  );

  return (
    <header ref={chromeRef} className="top-chrome">
      <div className="radiant-toolbar">
        {/* Group 1: Minimal Brand, Open, Grid & Sync */}
        <div className="toolbar-group">
          <div className="brand-mark" title="LexDICOM">
            <Layers size={17} className="brand-icon" />
            <span className="brand-name">LexDICOM</span>
          </div>

          <button
            type="button"
            className="tool-btn primary-ingest"
            onClick={onOpenFolder}
            title="Open DICOM Folder"
          >
            <FolderOpen size={15} />
            <span className="tool-label">Open</span>
          </button>

          <button
            type="button"
            className="tool-btn"
            onClick={onOpenFiles}
            title="Open DICOM Files or .ZIP Archive"
          >
            <span className="tool-label">+ Files</span>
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
                title={`Grid ${g}`}
              >
                {g}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`tool-btn ${syncEnabled ? 'active' : ''}`}
            onClick={onToggleSync}
            title="Synchronize Series Scrolling"
          >
            <Link2 size={14} />
          </button>

          <button
            type="button"
            className={`tool-btn ${exhibit.showScoutLines ? 'active' : ''}`}
            onClick={() => onChangeExhibit({ showScoutLines: !exhibit.showScoutLines })}
            title="Reference / Scout Lines"
          >
            <Crosshair size={14} />
          </button>
        </div>

        {/* Group 2: RadiAnt Core Mouse Tools + Compact Flyouts */}
        <div className="toolbar-group">
          {renderToolBtn('stackScroll', 'Browse', <Layers size={14} />, 'B')}
          {renderToolBtn('windowLevel', 'W/L', <SunMedium size={14} />, 'W')}
          {renderToolBtn('pan', 'Pan', <Hand size={14} />, 'P')}
          {renderToolBtn('zoom', 'Zoom', <ZoomIn size={14} />, 'Z')}

          <select
            className="wl-preset-select"
            aria-label="Window/Level Presets"
            defaultValue=""
            title="W/L Presets (Keys 1–6, 0 = Default)"
            onChange={(e) => {
              const idx = Number(e.target.value);
              if (!Number.isNaN(idx) && WL_PRESETS[idx]) {
                onApplyPreset(WL_PRESETS[idx].wc, WL_PRESETS[idx].ww);
              }
              e.target.value = '';
            }}
          >
            <option value="" disabled>
              W/L…
            </option>
            {WL_PRESETS.map((p, idx) => (
              <option key={p.label} value={idx}>
                {p.label}
              </option>
            ))}
          </select>

          {/* RadiAnt-style Measurements Flyout */}
          <div className="flyout-anchor">
            <button
              type="button"
              className={`tool-btn ${isMeasureActive ? 'active' : ''}`}
              onClick={() => setOpenFlyout((cur) => (cur === 'measure' ? null : 'measure'))}
              title="Measurements & 3D Cursor"
            >
              <Ruler size={14} />
              <span className="tool-label">Measure</span>
              <ChevronDown size={12} />
            </button>

            {openFlyout === 'measure' && (
              <div className="toolbar-flyout">
                {([
                  ['length', 'Length Ruler (L)', <Ruler size={14} />],
                  ['cobb', 'Cobb Angle (C)', <Activity size={14} />],
                  ['angle', 'Angle', <Compass size={14} />],
                  ['ellipse', 'Ellipse ROI', <Circle size={13} />],
                  ['probe', 'HU / Signal Probe', <Crosshair size={13} />],
                  ['cursor3d', '3D Cursor Jump (Alt+Click)', <LocateFixed size={14} />],
                ] as [ToolMode, string, React.ReactNode][]).map(([tool, label, icon]) => (
                  <button
                    key={tool}
                    type="button"
                    className={`flyout-item ${bindings.left === tool ? 'selected' : ''}`}
                    onClick={() => {
                      onBindTool(tool, 0);
                      setOpenFlyout(null);
                    }}
                  >
                    {icon}
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* RadiAnt-style Transform Flyout (Rotate / Flip / Invert / 1:1 / Reset) */}
          <div className="flyout-anchor">
            <button
              type="button"
              className="tool-btn"
              onClick={() => setOpenFlyout((cur) => (cur === 'transform' ? null : 'transform'))}
              title="Rotate, Flip, Invert & Reset"
            >
              <RotateCw size={14} />
              <span className="tool-label">Transform</span>
              <ChevronDown size={12} />
            </button>

            {openFlyout === 'transform' && (
              <div className="toolbar-flyout">
                <button type="button" className="flyout-item" onClick={() => { onRotate90(); setOpenFlyout(null); }}>
                  <RotateCw size={14} /> <span>Rotate 90° CW (Shift+R)</span>
                </button>
                <button type="button" className="flyout-item" onClick={() => { onFlipH(); setOpenFlyout(null); }}>
                  <FlipHorizontal2 size={14} /> <span>Flip Horizontal (H)</span>
                </button>
                <button type="button" className="flyout-item" onClick={() => { onFlipV(); setOpenFlyout(null); }}>
                  <FlipVertical2 size={14} /> <span>Flip Vertical (V)</span>
                </button>
                <button type="button" className="flyout-item" onClick={() => { onToggleInvert(); setOpenFlyout(null); }}>
                  <Sliders size={14} /> <span>Invert Grayscale (I)</span>
                </button>
                <button type="button" className="flyout-item" onClick={() => { onToggleActualSize(); setOpenFlyout(null); }}>
                  <ZoomIn size={14} /> <span>Toggle 1:1 / Fit</span>
                </button>
                <div className="flyout-sep" />
                <button type="button" className="flyout-item" onClick={() => { onResetViewport(); setOpenFlyout(null); }}>
                  <RotateCcw size={14} /> <span>Reset View (R)</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Group 3: MPR, Cine, Clean Utilities Flyout, and Tucked SRS-Schwab Toggle */}
        <div className="toolbar-group">
          <button
            type="button"
            className="tool-btn"
            disabled={!canOpenMpr}
            onClick={onOpenMpr}
            title={canOpenMpr ? '3D Oblique MPR & MIP/MinIP Slabs' : 'Select a multi-slice volume (>=8 slices)'}
          >
            <Maximize2 size={14} />
            <span className="tool-label">MPR</span>
          </button>

          <button
            type="button"
            className={`tool-btn ${cinePlaying ? 'active' : ''}`}
            onClick={onToggleCine}
            title="Cine Loop (Space)"
          >
            {cinePlaying ? <Pause size={14} /> : <Play size={14} />}
          </button>

          <div className="flyout-anchor">
            <button
              type="button"
              className={`tool-btn ${exhibit.enabled ? 'active-gold' : ''}`}
              onClick={() => setOpenFlyout((cur) => (cur === 'more' ? null : 'more'))}
              title="Tags, Overlays, Export & Session"
            >
              <MoreHorizontal size={15} />
            </button>

            {openFlyout === 'more' && (
              <div className="toolbar-flyout align-right">
                <button
                  type="button"
                  className="flyout-item"
                  disabled={!canOpenTags}
                  onClick={() => { onOpenTags(); setOpenFlyout(null); }}
                >
                  <FileCode2 size={14} /> <span>DICOM Tags (T)</span>
                </button>
                <button
                  type="button"
                  className={`flyout-item ${showTextOverlay ? 'selected' : ''}`}
                  onClick={() => { onToggleTextOverlay(); setOpenFlyout(null); }}
                >
                  <Eye size={14} /> <span>Overlays &amp; Orientation (A)</span>
                </button>
                <button
                  type="button"
                  className={`flyout-item ${exhibit.enabled ? 'selected' : ''}`}
                  onClick={() => { onChangeExhibit({ enabled: !exhibit.enabled }); setOpenFlyout(null); }}
                >
                  <ImageIcon size={14} /> <span>{exhibit.enabled ? 'Hide Export / Annotate Bar' : 'Export & Annotate Bar'}</span>
                </button>
                <div className="flyout-sep" />
                <button type="button" className="flyout-item" onClick={() => { onSaveSession(); setOpenFlyout(null); }}>
                  <Save size={14} /> <span>Save Session (.lexcase.json)</span>
                </button>
                <button type="button" className="flyout-item" onClick={() => { onLoadSession(); setOpenFlyout(null); }}>
                  <FolderUp size={14} /> <span>Load Session…</span>
                </button>
                <div className="flyout-sep" />
                <button type="button" className="flyout-item" onClick={() => { onLoadSampleCase(); setOpenFlyout(null); }}>
                  <Sparkles size={14} /> <span>Load Sample Case</span>
                </button>
                {installPromptAvailable && (
                  <button type="button" className="flyout-item" onClick={() => { onInstallPwa(); setOpenFlyout(null); }}>
                    <Download size={14} /> <span>Install App</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="toolbar-divider" />

          {/* Tucked-away SRS-Schwab Toggle */}
          <button
            type="button"
            className={`tool-btn schwab-toggle ${schwabOpen ? 'active-cyan' : ''}`}
            onClick={onToggleSchwab}
            title="Toggle SRS–Schwab Spinopelvic Drawer"
          >
            <Scale size={14} />
            <span className="tool-label">SRS–Schwab</span>
          </button>
        </div>
      </div>

      {/* Slim Export & Annotation Ribbon (Hidden Unless Toggled via Menu) */}
      {exhibit.enabled && (
        <div className="exhibit-ribbon">
          <label className="exhibit-check">
            <input
              type="checkbox"
              checked={exhibit.scrubPhi}
              onChange={(e) => onChangeExhibit({ scrubPhi: e.target.checked })}
            />
            <span>Hide Patient Info</span>
          </label>

          <input
            type="text"
            className="exhibit-input"
            placeholder="Header Title (optional)…"
            value={exhibit.exhibitTitle}
            onChange={(e) => onChangeExhibit({ exhibitTitle: e.target.value })}
          />

          <input
            type="text"
            className="exhibit-input"
            placeholder="Subtitle / Caption (optional)…"
            value={exhibit.caseCaption}
            onChange={(e) => onChangeExhibit({ caseCaption: e.target.value })}
          />

          <div className="toolbar-divider" />

          {renderToolBtn('arrow', 'Arrow', <ArrowUpRight size={14} />)}
          {renderToolBtn('spineLabel', 'Level', <Tag size={14} />)}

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

          <div className="color-swatches" role="group" aria-label="Annotation Color">
            {['#facc15', '#38bdf8', '#fb7185', '#4ade80'].map((c) => (
              <button
                key={c}
                type="button"
                className={`color-dot ${exhibit.annotationColor === c ? 'selected' : ''}`}
                style={{ backgroundColor: c }}
                onClick={() => onChangeExhibit({ annotationColor: c })}
                title={`Color ${c}`}
              />
            ))}
          </div>

          <div className="exhibit-export-actions">
            <button
              type="button"
              className="export-btn"
              onClick={() => onExportExhibit('png')}
              title="Export High-DPI PNG"
            >
              <Download size={14} />
              <span>Export PNG</span>
            </button>
            <button
              type="button"
              className="export-btn secondary"
              onClick={() => onExportExhibit('jpeg')}
              title="Export High-DPI JPEG"
            >
              <span>JPG</span>
            </button>
          </div>
        </div>
      )}
    </header>
  );
};
