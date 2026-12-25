import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, Sparkles } from 'lucide-react';
import {
  DicomSeries,
  DicomSliceRef,
  DicomStudy,
  ExhibitConfig,
  GridLayout,
  MouseButtonBindings,
  Point2D,
  SchwabStepKey,
  ToolMode,
  ViewportState,
} from './types/dicom';
import {
  CandidateFileEntry,
  collectFromDataTransfer,
  collectFromDirectoryHandle,
  collectFromFileList,
  indexDicomEntries,
  ScanProgress,
} from './engine/folderScanner';
import {
  clearDecodeCache,
  evictSeriesFromCache,
  generateSeriesThumbnail,
  getCacheStats,
} from './engine/dicomDecoder';
import {
  computeScoutIntersectionLine,
  findClosestSliceTo3DPoint,
  findSynchronizedSliceIndex,
  Vec3,
} from './engine/scoutGeometry';
import { exportCourtExhibitImage } from './engine/exhibitExporter';
import { buildSampleLegalCaseEntries } from './engine/sampleCaseGenerator';
import {
  downloadLexCaseSession,
  parseLexCaseSession,
  serializeLexCaseSession,
} from './engine/sessionSerializer';
import {
  isNativeDesktop,
  nativeFileToCandidate,
  nativeGetLaunchPaths,
  nativeOpenFilesDialog,
  nativeOpenFolderDialog,
  nativeScanPaths,
} from './engine/nativeBridge';
import { TopToolbar, WL_PRESETS } from './components/TopToolbar';
import { SeriesRail } from './components/SeriesRail';
import { ViewportPanel } from './components/ViewportPanel';
import { SrsSchwabDrawer } from './components/SrsSchwabDrawer';
import { MprModal } from './components/MprModal';
import { DicomTagsModal } from './components/DicomTagsModal';

const MAX_PANELS = 6;

function createEmptyPanel(panelIndex: number): ViewportState {
  return {
    panelIndex,
    studyInstanceUID: null,
    seriesInstanceUID: null,
    sliceIndex: 0,
    windowCenter: -99999,
    windowWidth: -99999,
    zoom: 1,
    panX: 0,
    panY: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
    invert: false,
    exhibitBanner: '',
    annotations: [],
    schwabLandmarks: {},
  };
}

const SCHWAB_SEQUENCE: SchwabStepKey[] = [
  'femoralHead',
  's1Post',
  's1Ant',
  'l1SupPost',
  'l1SupAnt',
  't1SupPost',
  't1SupAnt',
  'c7Centroid',
];

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export const App: React.FC = () => {
  const [studies, setStudies] = useState<DicomStudy[]>([]);
  const [panels, setPanels] = useState<ViewportState[]>(() =>
    Array.from({ length: MAX_PANELS }, (_, i) => createEmptyPanel(i))
  );
  const [activePanelIdx, setActivePanelIdx] = useState(0);
  const [maximizedPanelIdx, setMaximizedPanelIdx] = useState<number | null>(null);
  const [gridLayout, setGridLayout] = useState<GridLayout>('1x2');

  const [bindings, setBindings] = useState<MouseButtonBindings>({
    left: 'windowLevel',
    middle: 'pan',
    right: 'zoom',
    wheel: 'stackScroll',
  });

  const [syncEnabled, setSyncEnabled] = useState(true);
  const [showTextOverlay, setShowTextOverlay] = useState(true);
  const [cinePlaying, setCinePlaying] = useState(false);

  const [exhibit, setExhibit] = useState<ExhibitConfig>({
    enabled: false,
    scrubPhi: false,
    caseCaption: '',
    exhibitTitle: '',
    annotationColor: '#facc15',
    activeSpineTag: 'L4-L5',
    showScoutLines: true,
  });

  // On-Demand SRS-Schwab Drawer (strictly hidden by default!)
  const [schwabOpen, setSchwabOpen] = useState(false);
  const [activeSchwabStep, setActiveSchwabStep] = useState<SchwabStepKey | null>(null);

  // 3D Oblique MPR / MIP Modal & DICOM Tag Inspector Modal
  const [mprSeries, setMprSeries] = useState<DicomSeries | null>(null);
  const [tagsSlice, setTagsSlice] = useState<DicomSliceRef | null>(null);

  // Brief 3D Cursor reticle highlights per panel when jumping via Alt+Click / 3D Cursor
  const [cursor3dReticles, setCursor3dReticles] = useState<Record<number, Point2D>>({});
  const reticleTimerRef = useRef<number | null>(null);

  // Folder scanning & telemetry state
  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState(
    isNativeDesktop()
      ? 'Ready — LexDICOM Native Desktop (GPU WebGL2)'
      : 'Ready — LexDICOM Local Mode (GPU WebGL2)'
  );
  const [hoverTelemetry, setHoverTelemetry] = useState('');
  const [dragOverlayActive, setDragOverlayActive] = useState(false);
  const [deferredInstallPrompt, setDeferredInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);

  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const sessionInputRef = useRef<HTMLInputElement | null>(null);

  const gridDims = useMemo(() => {
    if (gridLayout === '1x1') return { cols: 1, rows: 1, count: 1 };
    if (gridLayout === '1x2') return { cols: 2, rows: 1, count: 2 };
    if (gridLayout === '2x2') return { cols: 2, rows: 2, count: 4 };
    return { cols: 3, rows: 2, count: 6 };
  }, [gridLayout]);

  const seriesLookup = useMemo(() => {
    const map = new Map<string, { study: DicomStudy; series: DicomSeries }>();
    for (const st of studies) {
      for (const ser of st.series) {
        map.set(ser.seriesInstanceUID, { study: st, series: ser });
      }
    }
    return map;
  }, [studies]);

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  const populateThumbnailsInBackground = useCallback((loadedStudies: DicomStudy[]) => {
    (async () => {
      for (const st of loadedStudies) {
        for (const ser of st.series) {
          if (ser.thumbnailDataUrl || ser.slices.length === 0) continue;
          const midSlice = ser.slices[Math.floor(ser.slices.length / 2)];
          try {
            const dataUrl = await generateSeriesThumbnail(midSlice);
            setStudies((prev) =>
              prev.map((pst) =>
                pst.studyInstanceUID !== st.studyInstanceUID
                  ? pst
                  : {
                      ...pst,
                      series: pst.series.map((pser) =>
                        pser.seriesInstanceUID === ser.seriesInstanceUID
                          ? { ...pser, thumbnailDataUrl: dataUrl }
                          : pser
                      ),
                    }
              )
            );
          } catch {
            // Non-fatal thumbnail skip
          }
        }
      }
    })();
  }, []);

  const ingestCandidates = useCallback(
    async (candidates: CandidateFileEntry[]) => {
      if (candidates.length === 0) return;
      setIsScanning(true);
      setScanProgress({
        scannedFiles: 0,
        totalCandidateFiles: candidates.length,
        validDicomSlices: 0,
        skippedJunkFiles: 0,
        currentPath: '',
      });

      try {
        const merged = await indexDicomEntries(candidates, studies, (p) => setScanProgress(p));
        setStudies(merged);
        populateThumbnailsInBackground(merged);

        const totalSlices = merged.reduce(
          (acc, st) => acc + st.series.reduce((sa, ser) => sa + ser.slices.length, 0),
          0
        );
        setStatusMessage(
          `Indexed ${merged.length} chronological stud${merged.length === 1 ? 'y' : 'ies'} (${totalSlices} DICOM frames)`
        );

        if (merged.length >= 2 && merged[0].series[0] && merged[1].series[0]) {
          setGridLayout('1x2');
          setPanels((prev) => {
            const next = [...prev];
            const s0 = merged[0].series[0];
            const s1 = merged[1].series[0];
            next[0] = {
              ...createEmptyPanel(0),
              studyInstanceUID: merged[0].studyInstanceUID,
              seriesInstanceUID: s0.seriesInstanceUID,
              sliceIndex: Math.floor(s0.slices.length / 2),
              windowCenter: s0.slices[0].windowCenter,
              windowWidth: s0.slices[0].windowWidth,
              exhibitBanner: `PRE-INCIDENT — ${merged[0].studyDateFormatted}`,
            };
            next[1] = {
              ...createEmptyPanel(1),
              studyInstanceUID: merged[1].studyInstanceUID,
              seriesInstanceUID: s1.seriesInstanceUID,
              sliceIndex: Math.floor(s1.slices.length / 2),
              windowCenter: s1.slices[0].windowCenter,
              windowWidth: s1.slices[0].windowWidth,
              exhibitBanner: `POST-INCIDENT — ${merged[1].studyDateFormatted}`,
            };
            return next;
          });
        } else if (merged.length === 1 && merged[0].series.length > 0) {
          const st = merged[0];
          if (st.series.length >= 2) {
            setGridLayout('1x2');
            setPanels((prev) => {
              const next = [...prev];
              next[0] = {
                ...createEmptyPanel(0),
                studyInstanceUID: st.studyInstanceUID,
                seriesInstanceUID: st.series[0].seriesInstanceUID,
                sliceIndex: Math.floor(st.series[0].slices.length / 2),
                windowCenter: st.series[0].slices[0].windowCenter,
                windowWidth: st.series[0].slices[0].windowWidth,
              };
              next[1] = {
                ...createEmptyPanel(1),
                studyInstanceUID: st.studyInstanceUID,
                seriesInstanceUID: st.series[1].seriesInstanceUID,
                sliceIndex: Math.floor(st.series[1].slices.length / 2),
                windowCenter: st.series[1].slices[0].windowCenter,
                windowWidth: st.series[1].slices[0].windowWidth,
              };
              return next;
            });
          } else {
            setGridLayout('1x1');
            const s0 = st.series[0];
            setPanels((prev) => {
              const next = [...prev];
              next[0] = {
                ...createEmptyPanel(0),
                studyInstanceUID: st.studyInstanceUID,
                seriesInstanceUID: s0.seriesInstanceUID,
                sliceIndex: Math.floor(s0.slices.length / 2),
                windowCenter: s0.slices[0].windowCenter,
                windowWidth: s0.slices[0].windowWidth,
              };
              return next;
            });
          }
        }
      } catch (err: unknown) {
        setStatusMessage(
          `Folder scan error: ${err instanceof Error ? err.message : 'Unknown error'}`
        );
      } finally {
        setIsScanning(false);
        setScanProgress(null);
      }
    },
    [populateThumbnailsInBackground, studies]
  );

  const ingestNativePaths = useCallback(
    async (paths: string[]) => {
      if (!paths || paths.length === 0) return;
      setIsScanning(true);
      setStatusMessage('Scanning disk via native NTFS reader…');
      try {
        const discovered = await nativeScanPaths(paths);
        const candidates = discovered.map(nativeFileToCandidate);
        await ingestCandidates(candidates);
      } catch (err: unknown) {
        setIsScanning(false);
        setStatusMessage(`Native scan error: ${err instanceof Error ? err.message : 'Unknown error'}`);
      }
    },
    [ingestCandidates]
  );

  // Auto-open files/folders passed via Windows Explorer double-click or "Open with LexDICOM"
  useEffect(() => {
    if (!isNativeDesktop()) return;
    nativeGetLaunchPaths()
      .then((paths) => {
        if (paths && paths.length > 0) {
          void ingestNativePaths(paths);
        }
      })
      .catch(() => {});
  }, [ingestNativePaths]);

  const handleOpenFolder = useCallback(async () => {
    if (isNativeDesktop()) {
      try {
        const picked = await nativeOpenFolderDialog();
        if (picked) await ingestNativePaths([picked]);
      } catch {
        // User cancelled dialog
      }
      return;
    }
    const winWithPicker = window as unknown as {
      showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
    };
    if (typeof winWithPicker.showDirectoryPicker === 'function') {
      try {
        const dirHandle = await winWithPicker.showDirectoryPicker();
        setIsScanning(true);
        setStatusMessage(`Scanning folder "${dirHandle.name}"…`);
        const entries = await collectFromDirectoryHandle(dirHandle);
        await ingestCandidates(entries);
        return;
      } catch (err: unknown) {
        setIsScanning(false);
        if ((err as { name?: string })?.name === 'AbortError') return;
      }
    }
    folderInputRef.current?.click();
  }, [ingestCandidates, ingestNativePaths]);

  const handleOpenFiles = useCallback(async () => {
    if (isNativeDesktop()) {
      try {
        const picked = await nativeOpenFilesDialog();
        if (picked && picked.length > 0) await ingestNativePaths(picked);
      } catch {
        // User cancelled
      }
      return;
    }
    filesInputRef.current?.click();
  }, [ingestNativePaths]);

  const hangSeriesInPanel = useCallback(
    (panelIndex: number, studyUID: string, seriesUID: string) => {
      const found = seriesLookup.get(seriesUID);
      if (!found || found.series.slices.length === 0) return;
      const mid = Math.floor(found.series.slices.length / 2);
      setPanels((prev) =>
        prev.map((p, idx) =>
          idx === panelIndex
            ? {
                ...createEmptyPanel(idx),
                studyInstanceUID: studyUID,
                seriesInstanceUID: seriesUID,
                sliceIndex: mid,
                windowCenter: found.series.slices[mid].windowCenter,
                windowWidth: found.series.slices[mid].windowWidth,
              }
            : p
        )
      );
      setActivePanelIdx(panelIndex);
    },
    [seriesLookup]
  );

  const handleUpdatePanel = useCallback((panelIndex: number, patch: Partial<ViewportState>) => {
    setPanels((prev) =>
      prev.map((item, idx) => (idx === panelIndex ? { ...item, ...patch } : item))
    );
  }, []);

  const stepPanelSlice = useCallback(
    (panelIndex: number, delta: number) => {
      setPanels((prev) => {
        const srcPanel = prev[panelIndex];
        if (!srcPanel?.seriesInstanceUID) return prev;
        const srcFound = seriesLookup.get(srcPanel.seriesInstanceUID);
        if (!srcFound || srcFound.series.slices.length <= 1) return prev;

        const nextSliceIdx = Math.max(
          0,
          Math.min(srcFound.series.slices.length - 1, srcPanel.sliceIndex + delta)
        );
        if (nextSliceIdx === srcPanel.sliceIndex) return prev;

        return prev.map((p, idx) => {
          if (idx === panelIndex) {
            return { ...p, sliceIndex: nextSliceIdx };
          }
          if (syncEnabled && idx < gridDims.count && p.seriesInstanceUID) {
            const tgtFound = seriesLookup.get(p.seriesInstanceUID);
            if (tgtFound) {
              const synced = findSynchronizedSliceIndex(
                srcFound.series,
                nextSliceIdx,
                tgtFound.series
              );
              if (synced !== null) {
                return { ...p, sliceIndex: synced };
              }
            }
          }
          return p;
        });
      });
    },
    [gridDims.count, seriesLookup, syncEnabled]
  );

  const handleToggleMaximize = useCallback((panelIndex: number) => {
    setActivePanelIdx(panelIndex);
    setMaximizedPanelIdx((cur) => (cur === panelIndex ? null : panelIndex));
  }, []);

  const handleCloseOrClearPanel = useCallback(
    (panelIndex: number, clearAnnotationsOnly: boolean) => {
      setPanels((prev) => {
        const target = prev[panelIndex];
        if (!clearAnnotationsOnly && target?.seriesInstanceUID) {
          evictSeriesFromCache(target.seriesInstanceUID);
        }
        return prev.map((item, idx) => {
          if (idx !== panelIndex) return item;
          return clearAnnotationsOnly
            ? { ...item, annotations: [], schwabLandmarks: {} }
            : createEmptyPanel(idx);
        });
      });
    },
    []
  );

  const handleAdvanceSchwabStep = useCallback((placedKey: SchwabStepKey) => {
    const idx = SCHWAB_SEQUENCE.indexOf(placedKey);
    if (idx >= 0 && idx + 1 < SCHWAB_SEQUENCE.length) {
      setActiveSchwabStep(SCHWAB_SEQUENCE[idx + 1]);
    } else {
      setActiveSchwabStep(null);
    }
  }, []);

  /** RadiAnt 3D Cursor Click-to-Jump across all visible panels in same FrameOfReference */
  const handleJump3DCursor = useCallback(
    (pt3D: Vec3, frameOfRef: string, sourcePanelIdx: number) => {
      const newReticles: Record<number, Point2D> = {};
      let jumpedCount = 0;

      setPanels((prev) =>
        prev.map((p, idx) => {
          if (idx === sourcePanelIdx || idx >= gridDims.count || !p.seriesInstanceUID) return p;
          const tgtFound = seriesLookup.get(p.seriesInstanceUID);
          if (!tgtFound) return p;
          const match = findClosestSliceTo3DPoint(pt3D, frameOfRef, tgtFound.series);
          if (!match) return p;
          jumpedCount++;
          if (match.projectedPoint) {
            newReticles[idx] = match.projectedPoint;
          }
          return { ...p, sliceIndex: match.sliceIndex };
        })
      );

      if (Object.keys(newReticles).length > 0) {
        setCursor3dReticles(newReticles);
        if (reticleTimerRef.current) window.clearTimeout(reticleTimerRef.current);
        reticleTimerRef.current = window.setTimeout(() => setCursor3dReticles({}), 1800);
        setStatusMessage(
          `3D Cursor synced ${jumpedCount} linked panel${jumpedCount === 1 ? '' : 's'} to LPS (${pt3D.map((v) => v.toFixed(1)).join(', ')} mm)`
        );
      } else {
        setStatusMessage('3D Cursor: No linked series sharing the same FrameOfReferenceUID in visible grid.');
      }
    },
    [gridDims.count, seriesLookup]
  );

  // Cine Playback Timer
  useEffect(() => {
    if (!cinePlaying) return;
    const timer = window.setInterval(() => {
      setPanels((prev) => {
        const active = prev[activePanelIdx];
        if (!active?.seriesInstanceUID) return prev;
        const found = seriesLookup.get(active.seriesInstanceUID);
        if (!found || found.series.slices.length <= 1) return prev;
        const nextIdx = (active.sliceIndex + 1) % found.series.slices.length;
        return prev.map((p, i) => (i === activePanelIdx ? { ...p, sliceIndex: nextIdx } : p));
      });
    }, 95);
    return () => window.clearInterval(timer);
  }, [activePanelIdx, cinePlaying, seriesLookup]);

  const activePanel = panels[activePanelIdx] ?? panels[0];
  const activeFound = activePanel?.seriesInstanceUID
    ? seriesLookup.get(activePanel.seriesInstanceUID)
    : undefined;
  const activeSlice = activeFound
    ? activeFound.series.slices[activePanel.sliceIndex] ?? null
    : null;

  // RadiAnt Keyboard Shortcuts (1-6 instant presets, H/V flip, Shift+R rotate, T tags, Tab maximize)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (mprSeries || tagsSlice) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.key === 'Tab') {
        e.preventDefault();
        if (maximizedPanelIdx !== null) {
          const next = (maximizedPanelIdx + 1) % gridDims.count;
          setMaximizedPanelIdx(next);
          setActivePanelIdx(next);
        } else {
          setMaximizedPanelIdx(activePanelIdx);
        }
        return;
      }

      // RadiAnt 0-6 instant W/L presets
      const wlPreset = WL_PRESETS.find((p) => p.key === e.key);
      if (wlPreset) {
        setPanels((prev) =>
          prev.map((p, idx) =>
            idx === activePanelIdx ? { ...p, windowCenter: wlPreset.wc, windowWidth: wlPreset.ww } : p
          )
        );
        return;
      }

      const k = e.key.toLowerCase();
      if (k === 'b') setBindings((b) => ({ ...b, left: 'stackScroll' }));
      else if (k === 'w') setBindings((b) => ({ ...b, left: 'windowLevel' }));
      else if (k === 'p') setBindings((b) => ({ ...b, left: 'pan' }));
      else if (k === 'z') setBindings((b) => ({ ...b, left: 'zoom' }));
      else if (k === 'l') setBindings((b) => ({ ...b, left: 'length' }));
      else if (k === 'c') setBindings((b) => ({ ...b, left: 'cobb' }));
      else if (k === 'a') setShowTextOverlay((v) => !v);
      else if (k === 't' && activeSlice) setTagsSlice(activeSlice);
      else if (k === 'h') {
        setPanels((prev) =>
          prev.map((p, idx) => (idx === activePanelIdx ? { ...p, flipH: !p.flipH } : p))
        );
      } else if (k === 'v') {
        setPanels((prev) =>
          prev.map((p, idx) => (idx === activePanelIdx ? { ...p, flipV: !p.flipV } : p))
        );
      } else if (k === 'i') {
        setPanels((prev) =>
          prev.map((p, idx) => (idx === activePanelIdx ? { ...p, invert: !p.invert } : p))
        );
      } else if (k === 'r' && e.shiftKey) {
        setPanels((prev) =>
          prev.map((p, idx) =>
            idx === activePanelIdx ? { ...p, rotation: ((p.rotation || 0) + 90) % 360 } : p
          )
        );
      } else if (k === 'r') {
        setPanels((prev) =>
          prev.map((p, idx) =>
            idx === activePanelIdx
              ? {
                  ...p,
                  zoom: 1,
                  panX: 0,
                  panY: 0,
                  rotation: 0,
                  flipH: false,
                  flipV: false,
                  invert: false,
                  windowCenter: -99999,
                  windowWidth: -99999,
                }
              : p
          )
        );
      } else if (e.key === ' ') {
        e.preventDefault();
        setCinePlaying((v) => !v);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        stepPanelSlice(activePanelIdx, 1);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        stepPanelSlice(activePanelIdx, -1);
      } else if (e.key === 'Escape' && maximizedPanelIdx !== null) {
        setMaximizedPanelIdx(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePanelIdx, activeSlice, gridDims.count, maximizedPanelIdx, mprSeries, stepPanelSlice, tagsSlice]);

  const handleSaveSession = () => {
    const json = serializeLexCaseSession({
      gridLayout,
      syncEnabled,
      showTextOverlay,
      exhibit,
      panels,
    });
    const filename = downloadLexCaseSession(json, exhibit.exhibitTitle || exhibit.caseCaption);
    setStatusMessage(`Saved case session to ${filename}`);
  };

  const handleRestoreSessionFile = async (file: File) => {
    try {
      const text = await file.text();
      const session = parseLexCaseSession(text);
      setGridLayout(session.gridLayout);
      setSyncEnabled(session.syncEnabled);
      setShowTextOverlay(session.showTextOverlay);
      setExhibit(session.exhibit);
      setMaximizedPanelIdx(null);

      let matched = 0;
      let missing = 0;
      setPanels(() => {
        const next = Array.from({ length: MAX_PANELS }, (_, i) => createEmptyPanel(i));
        for (let i = 0; i < Math.min(MAX_PANELS, session.panels.length); i++) {
          const sp = session.panels[i];
          if (!sp.seriesInstanceUID) continue;
          const found = seriesLookup.get(sp.seriesInstanceUID);
          if (found) {
            matched++;
            next[i] = {
              ...sp,
              panelIndex: i,
              sliceIndex: Math.min(found.series.slices.length - 1, Math.max(0, sp.sliceIndex)),
            };
          } else {
            missing++;
          }
        }
        return next;
      });

      setStatusMessage(
        missing > 0
          ? `Restored ${matched} panel(s) from ${file.name} (${missing} panel(s) referenced studies not currently loaded — open their DICOM folder first).`
          : `Restored full case session from ${file.name} (${matched} panel${matched === 1 ? '' : 's'}).`
      );
    } catch (err: unknown) {
      setStatusMessage(`Session load error: ${err instanceof Error ? err.message : 'Invalid file'}`);
    }
  };

  const visiblePanels =
    maximizedPanelIdx !== null
      ? [panels[maximizedPanelIdx]]
      : panels.slice(0, gridDims.count);

  const cacheInfo = getCacheStats();

  return (
    <div
      className="workstation-shell"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('application/x-lexdicom-series')) {
          e.preventDefault();
          setDragOverlayActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOverlayActive(false);
      }}
      onDrop={async (e) => {
        setDragOverlayActive(false);
        if (e.dataTransfer.types.includes('application/x-lexdicom-series')) return;
        e.preventDefault();
        const droppedFiles = Array.from(e.dataTransfer.files || []);
        if (droppedFiles.length === 1 && droppedFiles[0].name.toLowerCase().endsWith('.lexcase.json')) {
          await handleRestoreSessionFile(droppedFiles[0]);
          return;
        }
        const candidates = await collectFromDataTransfer(e.dataTransfer.items);
        await ingestCandidates(candidates);
      }}
    >
      {/* Hidden Folder, File/ZIP, and Session Inputs */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        // @ts-expect-error standard Chromium directory attribute
        webkitdirectory=""
        style={{ display: 'none' }}
        onChange={async (e) => {
          if (e.target.files && e.target.files.length > 0) {
            await ingestCandidates(collectFromFileList(e.target.files));
          }
          e.target.value = '';
        }}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept=".dcm,.dicom,.zip,*/*"
        style={{ display: 'none' }}
        onChange={async (e) => {
          if (e.target.files && e.target.files.length > 0) {
            await ingestCandidates(collectFromFileList(e.target.files));
          }
          e.target.value = '';
        }}
      />
      <input
        ref={sessionInputRef}
        type="file"
        accept=".json,.lexcase.json"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (f) await handleRestoreSessionFile(f);
          e.target.value = '';
        }}
      />

      <TopToolbar
        bindings={bindings}
        onBindTool={(tool: ToolMode, mouseButton: 0 | 1 | 2) => {
          setActiveSchwabStep(null);
          setBindings((prev) => ({
            ...prev,
            [mouseButton === 1 ? 'middle' : mouseButton === 2 ? 'right' : 'left']: tool,
          }));
        }}
        gridLayout={gridLayout}
        onChangeGridLayout={(g) => {
          setMaximizedPanelIdx(null);
          setGridLayout(g);
        }}
        syncEnabled={syncEnabled}
        onToggleSync={() => setSyncEnabled((v) => !v)}
        showTextOverlay={showTextOverlay}
        onToggleTextOverlay={() => setShowTextOverlay((v) => !v)}
        cinePlaying={cinePlaying}
        onToggleCine={() => setCinePlaying((v) => !v)}
        onOpenFolder={handleOpenFolder}
        onOpenFiles={handleOpenFiles}
        onLoadSampleCase={() => ingestCandidates(buildSampleLegalCaseEntries())}
        onApplyPreset={(wc, ww) => {
          setPanels((prev) =>
            prev.map((p, idx) =>
              idx === activePanelIdx ? { ...p, windowCenter: wc, windowWidth: ww } : p
            )
          );
        }}
        onToggleInvert={() => {
          setPanels((prev) =>
            prev.map((p, idx) => (idx === activePanelIdx ? { ...p, invert: !p.invert } : p))
          );
        }}
        onRotate90={() => {
          setPanels((prev) =>
            prev.map((p, idx) =>
              idx === activePanelIdx ? { ...p, rotation: ((p.rotation || 0) + 90) % 360 } : p
            )
          );
        }}
        onFlipH={() => {
          setPanels((prev) =>
            prev.map((p, idx) => (idx === activePanelIdx ? { ...p, flipH: !p.flipH } : p))
          );
        }}
        onFlipV={() => {
          setPanels((prev) =>
            prev.map((p, idx) => (idx === activePanelIdx ? { ...p, flipV: !p.flipV } : p))
          );
        }}
        onToggleActualSize={() => {
          setPanels((prev) =>
            prev.map((p, idx) =>
              idx === activePanelIdx
                ? { ...p, zoom: Math.abs(p.zoom - 1) < 0.05 ? 2.0 : 1.0, panX: 0, panY: 0 }
                : p
            )
          );
        }}
        onResetViewport={() => {
          setPanels((prev) =>
            prev.map((p, idx) =>
              idx === activePanelIdx
                ? {
                    ...p,
                    zoom: 1,
                    panX: 0,
                    panY: 0,
                    rotation: 0,
                    flipH: false,
                    flipV: false,
                    invert: false,
                    windowCenter: -99999,
                    windowWidth: -99999,
                  }
                : p
            )
          );
        }}
        onOpenMpr={() => {
          if (activeFound?.series.isMprCapable) {
            setMprSeries(activeFound.series);
          }
        }}
        canOpenMpr={Boolean(activeFound?.series.isMprCapable)}
        onOpenTags={() => {
          if (activeSlice) setTagsSlice(activeSlice);
        }}
        canOpenTags={Boolean(activeSlice)}
        onSaveSession={handleSaveSession}
        onLoadSession={() => sessionInputRef.current?.click()}
        exhibit={exhibit}
        onChangeExhibit={(patch) => setExhibit((prev) => ({ ...prev, ...patch }))}
        onExportExhibit={async (format) => {
          try {
            setStatusMessage('Rendering High-DPI 4K Courtroom Exhibit…');
            const exported = await exportCourtExhibitImage({
              format,
              gridCols: maximizedPanelIdx !== null ? 1 : gridDims.cols,
              gridRows: maximizedPanelIdx !== null ? 1 : gridDims.rows,
              panels: maximizedPanelIdx !== null ? [panels[maximizedPanelIdx]] : panels,
              studies,
              exhibit,
              showTextOverlay,
            });
            setStatusMessage(
              `Exported ${exported.filename} (${exported.width}×${exported.height} px)`
            );
          } catch (err: unknown) {
            setStatusMessage(
              `Export error: ${err instanceof Error ? err.message : 'Failed to export'}`
            );
          }
        }}
        schwabOpen={schwabOpen}
        onToggleSchwab={() => {
          setSchwabOpen((v) => {
            if (v) setActiveSchwabStep(null);
            return !v;
          });
        }}
        installPromptAvailable={Boolean(deferredInstallPrompt)}
        onInstallPwa={async () => {
          if (!deferredInstallPrompt) return;
          await deferredInstallPrompt.prompt();
          setDeferredInstallPrompt(null);
        }}
      />

      <main className="workspace-body">
        <SeriesRail
          studies={studies}
          activeSeriesUID={activePanel?.seriesInstanceUID ?? null}
          scrubPhi={exhibit.scrubPhi}
          onSelectSeries={(st, ser) =>
            hangSeriesInPanel(activePanelIdx, st.studyInstanceUID, ser.seriesInstanceUID)
          }
          onAutoCompareTimepoints={() => {
            if (studies.length < 2) return;
            const first = studies[0];
            const firstSeries = first.series[0];
            if (!firstSeries) return;
            let targetStudy = studies[studies.length - 1];
            let targetSeries = targetStudy.series[0];
            for (let i = studies.length - 1; i >= 1; i--) {
              const candidate = studies[i].series.find(
                (s) =>
                  s.modality === firstSeries.modality &&
                  s.orientationPlane === firstSeries.orientationPlane
              );
              if (candidate) {
                targetStudy = studies[i];
                targetSeries = candidate;
                break;
              }
            }
            if (!targetSeries) return;
            setMaximizedPanelIdx(null);
            setGridLayout('1x2');
            hangSeriesInPanel(0, first.studyInstanceUID, firstSeries.seriesInstanceUID);
            hangSeriesInPanel(1, targetStudy.studyInstanceUID, targetSeries.seriesInstanceUID);
          }}
          onClearAllStudies={() => {
            clearDecodeCache();
            setStudies([]);
            setPanels(Array.from({ length: MAX_PANELS }, (_, i) => createEmptyPanel(i)));
            setStatusMessage('Cleared all studies and released memory.');
          }}
          onOpenFolder={handleOpenFolder}
        />

        {/* Central RadiAnt Multi-Panel Viewport Grid */}
        <section
          className={`viewport-grid layout-${maximizedPanelIdx !== null ? '1x1' : gridLayout}`}
          aria-label="Diagnostic Viewport Grid"
        >
          {studies.length === 0 ? (
            <div className="welcome-hero">
              <div className="hero-card">
                <h1>LexDICOM</h1>
                <p>
                  Drop any DICOM folder, file, or <strong>.ZIP</strong> archive anywhere to open.
                </p>
                <div className="hero-actions">
                  <button type="button" className="hero-btn primary" onClick={handleOpenFolder}>
                    <FolderOpen size={18} />
                    <span>Open DICOM Folder</span>
                  </button>
                  <button
                    type="button"
                    className="hero-btn secondary"
                    onClick={() => ingestCandidates(buildSampleLegalCaseEntries())}
                  >
                    <Sparkles size={16} />
                    <span>Load Sample Study</span>
                  </button>
                </div>
                <div className="hero-shortcuts">
                  <span><strong>1–6</strong> W/L Presets</span>
                  <span>·</span>
                  <span><strong>Alt+Click</strong> 3D Cursor</span>
                  <span>·</span>
                  <span><strong>Tab</strong> Maximize Cycle</span>
                  <span>·</span>
                  <span><strong>T</strong> DICOM Tags</span>
                </div>
              </div>
            </div>
          ) : (
            visiblePanels.map((p) => {
              const found = p.seriesInstanceUID ? seriesLookup.get(p.seriesInstanceUID) : undefined;
              const sl = found ? found.series.slices[p.sliceIndex] ?? null : null;

              const scoutLines: { p1: { x: number; y: number }; p2: { x: number; y: number }; label: string }[] = [];
              if (sl && exhibit.showScoutLines) {
                for (const other of panels.slice(0, gridDims.count)) {
                  if (other.panelIndex === p.panelIndex || !other.seriesInstanceUID) continue;
                  const otherFound = seriesLookup.get(other.seriesInstanceUID);
                  const otherSlice = otherFound?.series.slices[other.sliceIndex];
                  if (!otherFound || !otherSlice) continue;
                  const seg = computeScoutIntersectionLine(otherSlice, sl);
                  if (seg) {
                    scoutLines.push({
                      p1: seg[0],
                      p2: seg[1],
                      label: `${otherFound.series.seriesDescription} (#${other.sliceIndex + 1})`,
                    });
                  }
                }
              }

              return (
                <ViewportPanel
                  key={p.panelIndex}
                  panel={p}
                  isActive={p.panelIndex === activePanelIdx}
                  isMaximized={maximizedPanelIdx === p.panelIndex}
                  study={found?.study ?? null}
                  series={found?.series ?? null}
                  slice={sl}
                  scoutLines={scoutLines}
                  cursor3dPoint={cursor3dReticles[p.panelIndex] ?? null}
                  bindings={bindings}
                  exhibit={exhibit}
                  showTextOverlay={showTextOverlay}
                  activeSchwabStep={p.panelIndex === activePanelIdx ? activeSchwabStep : null}
                  onActivatePanel={setActivePanelIdx}
                  onUpdatePanel={handleUpdatePanel}
                  onStepSlice={stepPanelSlice}
                  onToggleMaximize={handleToggleMaximize}
                  onCloseOrClearPanel={handleCloseOrClearPanel}
                  onDropSeries={hangSeriesInPanel}
                  onAdvanceSchwabStep={handleAdvanceSchwabStep}
                  onHoverPixelValue={setHoverTelemetry}
                  onJump3DCursor={handleJump3DCursor}
                />
              );
            })
          )}
        </section>

        {/* On-Demand SRS-Schwab Spinopelvic Drawer */}
        <SrsSchwabDrawer
          open={schwabOpen}
          onClose={() => {
            setSchwabOpen(false);
            setActiveSchwabStep(null);
          }}
          landmarks={activePanel?.schwabLandmarks ?? {}}
          activeStep={activeSchwabStep}
          onSelectStep={setActiveSchwabStep}
          onClearLandmarks={() => {
            setPanels((prev) =>
              prev.map((p, idx) => (idx === activePanelIdx ? { ...p, schwabLandmarks: {} } : p))
            );
          }}
          activeSlice={activeSlice}
          manualCalibrationMmPerPx={activePanel?.manualCalibrationMmPerPx}
          onActivateCalibrationTool={(tool) => setBindings((b) => ({ ...b, left: tool }))}
          onClearManualCalibration={() => {
            setPanels((prev) =>
              prev.map((p, idx) =>
                idx === activePanelIdx ? { ...p, manualCalibrationMmPerPx: undefined } : p
              )
            );
          }}
        />
      </main>

      {/* Bottom Compact RadiAnt Status Bar */}
      <footer className="status-bar">
        <div className="status-left">
          <span className="status-dot" />
          <span>{statusMessage}</span>
        </div>
        <div className="status-right">
          {hoverTelemetry && <span className="telemetry-chip">{hoverTelemetry}</span>}
          <span className="telemetry-chip">
            Mouse: L={bindings.left} · M={bindings.middle} · R={bindings.right}
          </span>
          <span className="telemetry-chip">
            {cacheInfo.gpuActive ? 'GPU WebGL2' : 'CPU'} · {cacheInfo.cachedSlices} slices ({cacheInfo.usedMegabytes} / {cacheInfo.maxMegabytes} MB)
          </span>
          <span>© 2026 A. Alex Mohit</span>
        </div>
      </footer>

      {/* Folder / ZIP Ingestion Progress Modal */}
      {isScanning && scanProgress && (
        <div className="scan-overlay">
          <div className="scan-modal">
            <h3>Scanning DICOM Folder…</h3>
            <p>
              Checked {scanProgress.scannedFiles} / {scanProgress.totalCandidateFiles} files ·{' '}
              <strong>{scanProgress.validDicomSlices} valid DICOM frames</strong> (skipped{' '}
              {scanProgress.skippedJunkFiles} non-DICOM files)
            </p>
            <div className="scan-bar-bg">
              <div
                className="scan-bar-fill"
                style={{
                  width: `${Math.round(
                    (scanProgress.scannedFiles / Math.max(1, scanProgress.totalCandidateFiles)) * 100
                  )}%`,
                }}
              />
            </div>
            <div className="scan-path">{scanProgress.currentPath}</div>
          </div>
        </div>
      )}

      {dragOverlayActive && (
        <div className="drop-zone-overlay">
          <div className="drop-card">
            <FolderOpen size={36} />
            <h2>Drop DICOM Folder, .ZIP Archive, or .lexcase.json</h2>
            <p>Automatic ZIP unpacking, multi-frame decoding &amp; chronological sorting</p>
          </div>
        </div>
      )}

      <MprModal series={mprSeries} onClose={() => setMprSeries(null)} />
      <DicomTagsModal slice={tagsSlice} onClose={() => setTagsSlice(null)} />
    </div>
  );
};
