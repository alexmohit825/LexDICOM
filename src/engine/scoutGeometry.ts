import { DicomSeries, DicomSliceRef, Point2D } from '../types/dicom';

export type Vec3 = [number, number, number];

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scale(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

export function pixelToPatient3D(slice: DicomSliceRef, col: number, row: number): Vec3 | null {
  const ipp = slice.imagePositionPatient;
  const iop = slice.imageOrientationPatient;
  const ps = slice.pixelSpacing;
  if (!ipp || !iop || !ps) return null;

  const rowDir: Vec3 = [iop[0], iop[1], iop[2]]; // X direction along columns
  const colDir: Vec3 = [iop[3], iop[4], iop[5]]; // Y direction along rows
  const [rowSpacing, colSpacing] = ps;

  return add(add(ipp, scale(rowDir, col * colSpacing)), scale(colDir, row * rowSpacing));
}

export function patient3DToPixel(target: DicomSliceRef, pt: Vec3): Point2D | null {
  const ipp = target.imagePositionPatient;
  const iop = target.imageOrientationPatient;
  const ps = target.pixelSpacing;
  if (!ipp || !iop || !ps) return null;

  const rowDir: Vec3 = [iop[0], iop[1], iop[2]];
  const colDir: Vec3 = [iop[3], iop[4], iop[5]];
  const [rowSpacing, colSpacing] = ps;

  const rel = sub(pt, ipp);
  const x = dot(rel, rowDir) / colSpacing;
  const y = dot(rel, colDir) / rowSpacing;
  return { x, y };
}

/**
 * Converts a 3D unit direction vector in DICOM LPS coordinates (+X=L, +Y=P, +Z=H/S)
 * into RadiAnt-style anatomical orientation labels (e.g. "L", "R", "A", "P", "H", "F", "LA").
 */
export function lpsVectorToAnatomicalLabel(v: Vec3): string {
  const len = norm(v);
  if (len < 1e-6) return '';
  const ux = v[0] / len;
  const uy = v[1] / len;
  const uz = v[2] / len;

  const parts: { mag: number; letter: string }[] = [
    { mag: Math.abs(ux), letter: ux >= 0 ? 'L' : 'R' },
    { mag: Math.abs(uy), letter: uy >= 0 ? 'P' : 'A' },
    { mag: Math.abs(uz), letter: uz >= 0 ? 'H' : 'F' },
  ];
  parts.sort((a, b) => b.mag - a.mag);

  let label = parts[0].letter;
  if (parts[1].mag > 0.38) label += parts[1].letter;
  if (parts[2].mag > 0.38) label += parts[2].letter;
  return label;
}

export interface OrientationEdgeLabels {
  top: string;
  bottom: string;
  left: string;
  right: string;
}

/**
 * Computes RadiAnt-style anatomical edge orientation markers (A/P/L/R/H/F)
 * respecting user viewport flips (flipH/flipV) and clockwise rotation (0/90/180/270).
 */
export function computeOrientationEdgeLabels(
  slice: DicomSliceRef,
  rotationDeg = 0,
  flipH = false,
  flipV = false
): OrientationEdgeLabels | null {
  const iop = slice.imageOrientationPatient;
  if (!iop || iop.length !== 6) return null;

  // Base image-space axes: +rightDir = increasing column, +downDir = increasing row
  let rightVec: Vec3 = [iop[0], iop[1], iop[2]];
  let downVec: Vec3 = [iop[3], iop[4], iop[5]];

  // Apply flips first (in image space before screen rotation, matching canvas transform)
  if (flipH) rightVec = scale(rightVec, -1);
  if (flipV) downVec = scale(downVec, -1);

  // Apply clockwise screen rotation:
  // If image rotates +90 deg CW: screen right = old -downVec, screen down = old +rightVec
  const rotSteps = ((((Math.round(rotationDeg / 90) % 4) + 4) % 4)) as 0 | 1 | 2 | 3;
  for (let i = 0; i < rotSteps; i++) {
    const prevRight = rightVec;
    const prevDown = downVec;
    rightVec = scale(prevDown, -1);
    downVec = prevRight;
  }

  return {
    right: lpsVectorToAnatomicalLabel(rightVec),
    left: lpsVectorToAnatomicalLabel(scale(rightVec, -1)),
    bottom: lpsVectorToAnatomicalLabel(downVec),
    top: lpsVectorToAnatomicalLabel(scale(downVec, -1)),
  };
}

/**
 * RadiAnt 3D Cursor Click-to-Jump:
 * Given a 3D Patient LPS coordinate clicked in one viewport (e.g., Sagittal L4-L5 disc),
 * finds the closest intersecting slice in `targetSeries` and projects the 2D target point onto it.
 */
export function findClosestSliceTo3DPoint(
  pt3D: Vec3,
  sourceFrameOfRef: string,
  targetSeries: DicomSeries
): { sliceIndex: number; distanceMm: number; projectedPoint: Point2D | null } | null {
  if (targetSeries.slices.length === 0) return null;
  if (
    sourceFrameOfRef &&
    targetSeries.frameOfReferenceUID &&
    sourceFrameOfRef !== targetSeries.frameOfReferenceUID
  ) {
    return null;
  }

  let bestIdx = -1;
  let bestDist = Infinity;

  for (let i = 0; i < targetSeries.slices.length; i++) {
    const sl = targetSeries.slices[i];
    const ipp = sl.imagePositionPatient;
    const iop = sl.imageOrientationPatient;
    if (!ipp || !iop) continue;
    const n = cross([iop[0], iop[1], iop[2]], [iop[3], iop[4], iop[5]]);
    const nLen = norm(n);
    if (nLen < 1e-6) continue;
    const dist = Math.abs(dot(sub(pt3D, ipp), n)) / nLen;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }

  if (bestIdx < 0) return null;
  const bestSlice = targetSeries.slices[bestIdx];
  const projectedPoint = patient3DToPixel(bestSlice, pt3D);
  return { sliceIndex: bestIdx, distanceMm: bestDist, projectedPoint };
}

/**
 * Computes the exact 2D Scout Reference Line segment on `targetSlice` (e.g. Sagittal T2)
 * representing the intersection with `sourceSlice` (e.g. Axial L4-L5 disc slice).
 */
export function computeScoutIntersectionLine(
  sourceSlice: DicomSliceRef,
  targetSlice: DicomSliceRef
): [Point2D, Point2D] | null {
  if (sourceSlice.seriesInstanceUID === targetSlice.seriesInstanceUID) return null;
  if (
    sourceSlice.frameOfReferenceUID &&
    targetSlice.frameOfReferenceUID &&
    sourceSlice.frameOfReferenceUID !== targetSlice.frameOfReferenceUID
  ) {
    return null;
  }

  const tIpp = targetSlice.imagePositionPatient;
  const tIop = targetSlice.imageOrientationPatient;
  const sIop = sourceSlice.imageOrientationPatient;
  if (!tIpp || !tIop || !sIop) return null;

  const tNormal = cross([tIop[0], tIop[1], tIop[2]], [tIop[3], tIop[4], tIop[5]]);
  const sNormal = cross([sIop[0], sIop[1], sIop[2]], [sIop[3], sIop[4], sIop[5]]);

  const parallelDot = Math.abs(dot(tNormal, sNormal)) / Math.max(1e-6, norm(tNormal) * norm(sNormal));
  if (parallelDot > 0.92) return null;

  const c0 = pixelToPatient3D(sourceSlice, 0, 0);
  const c1 = pixelToPatient3D(sourceSlice, sourceSlice.columns, 0);
  const c2 = pixelToPatient3D(sourceSlice, sourceSlice.columns, sourceSlice.rows);
  const c3 = pixelToPatient3D(sourceSlice, 0, sourceSlice.rows);
  if (!c0 || !c1 || !c2 || !c3) return null;

  const edges: [Vec3, Vec3][] = [
    [c0, c1],
    [c1, c2],
    [c2, c3],
    [c3, c0],
  ];

  const hits3D: Vec3[] = [];
  for (const [pA, pB] of edges) {
    const dA = dot(sub(pA, tIpp), tNormal);
    const dB = dot(sub(pB, tIpp), tNormal);
    if ((dA <= 0 && dB >= 0) || (dA >= 0 && dB <= 0)) {
      const denom = dA - dB;
      if (Math.abs(denom) > 1e-6) {
        const t = dA / denom;
        if (t >= 0 && t <= 1) {
          hits3D.push(add(pA, scale(sub(pB, pA), t)));
        }
      }
    }
  }

  if (hits3D.length < 2) return null;
  const pt1 = patient3DToPixel(targetSlice, hits3D[0]);
  const pt2 = patient3DToPixel(targetSlice, hits3D[hits3D.length - 1]);
  if (!pt1 || !pt2) return null;
  if (Math.hypot(pt2.x - pt1.x, pt2.y - pt1.y) < 4) return null;

  return [pt1, pt2];
}

/**
 * Synchronizes slice scrolling across longitudinal timepoints (e.g. 2022 Sagittal T2 vs 2024 Sagittal T2)
 * when orientation planes match.
 */
export function findSynchronizedSliceIndex(
  sourceSeries: DicomSeries,
  sourceSliceIndex: number,
  targetSeries: DicomSeries
): number | null {
  if (targetSeries.slices.length <= 1 || sourceSeries.slices.length <= 1) return null;
  if (sourceSeries.orientationPlane !== targetSeries.orientationPlane) return null;

  const srcSlice = sourceSeries.slices[sourceSliceIndex];
  if (!srcSlice) return null;

  if (
    sourceSeries.frameOfReferenceUID &&
    sourceSeries.frameOfReferenceUID === targetSeries.frameOfReferenceUID
  ) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < targetSeries.slices.length; i++) {
      const d = Math.abs(targetSeries.slices[i].normalPosition - srcSlice.normalPosition);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  const frac = sourceSliceIndex / Math.max(1, sourceSeries.slices.length - 1);
  return Math.min(
    targetSeries.slices.length - 1,
    Math.max(0, Math.round(frac * (targetSeries.slices.length - 1)))
  );
}
