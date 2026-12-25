import { ExhibitConfig, GridLayout, LexCaseSession, ViewportState } from '../types/dicom';

export function serializeLexCaseSession(params: {
  gridLayout: GridLayout;
  syncEnabled: boolean;
  showTextOverlay: boolean;
  exhibit: ExhibitConfig;
  panels: ViewportState[];
}): string {
  const payload: LexCaseSession = {
    schema: 'lexdicom-case-v2',
    savedAt: new Date().toISOString(),
    gridLayout: params.gridLayout,
    syncEnabled: params.syncEnabled,
    showTextOverlay: params.showTextOverlay,
    exhibit: params.exhibit,
    panels: params.panels,
  };
  return JSON.stringify(payload, null, 2);
}

export function downloadLexCaseSession(jsonText: string, caseTitle?: string): string {
  const slug = (caseTitle || 'LexDICOM-Session')
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `${slug || 'LexDICOM-Session'}-${stamp}.lexcase.json`;

  const blob = new Blob([jsonText], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  return filename;
}

export function parseLexCaseSession(rawJson: string): LexCaseSession {
  const parsed = JSON.parse(rawJson) as Partial<LexCaseSession>;
  if (parsed.schema !== 'lexdicom-case-v2' || !Array.isArray(parsed.panels)) {
    throw new Error('Invalid .lexcase.json file format.');
  }
  return {
    schema: 'lexdicom-case-v2',
    savedAt: parsed.savedAt || new Date().toISOString(),
    gridLayout: parsed.gridLayout || '1x2',
    syncEnabled: parsed.syncEnabled ?? true,
    showTextOverlay: parsed.showTextOverlay ?? true,
    exhibit: {
      enabled: parsed.exhibit?.enabled ?? false,
      scrubPhi: parsed.exhibit?.scrubPhi ?? false,
      caseCaption: parsed.exhibit?.caseCaption ?? '',
      exhibitTitle: parsed.exhibit?.exhibitTitle ?? '',
      annotationColor: parsed.exhibit?.annotationColor ?? '#facc15',
      activeSpineTag: parsed.exhibit?.activeSpineTag ?? 'L4-L5',
      showScoutLines: parsed.exhibit?.showScoutLines ?? true,
    },
    panels: parsed.panels.map((p, idx) => ({
      panelIndex: p.panelIndex ?? idx,
      studyInstanceUID: p.studyInstanceUID ?? null,
      seriesInstanceUID: p.seriesInstanceUID ?? null,
      sliceIndex: p.sliceIndex ?? 0,
      windowCenter: p.windowCenter ?? -99999,
      windowWidth: p.windowWidth ?? -99999,
      zoom: p.zoom ?? 1,
      panX: p.panX ?? 0,
      panY: p.panY ?? 0,
      rotation: p.rotation ?? 0,
      flipH: p.flipH ?? false,
      flipV: p.flipV ?? false,
      invert: p.invert ?? false,
      exhibitBanner: p.exhibitBanner ?? '',
      manualCalibrationMmPerPx: p.manualCalibrationMmPerPx,
      annotations: Array.isArray(p.annotations) ? p.annotations : [],
      schwabLandmarks: p.schwabLandmarks ?? {},
    })),
  };
}
