import { DicomSeries, MprProjectionMode } from '../types/dicom';
import { decodeDicomSlice } from './dicomDecoder';
import { lpsVectorToAnatomicalLabel, Vec3 } from './scoutGeometry';

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function norm3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function unit3(v: Vec3, fallback: Vec3): Vec3 {
  const n = norm3(v);
  if (n < 1e-6) return fallback;
  return [v[0] / n, v[1] / n, v[2] / n];
}

function add3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale3(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

/** Rodrigues' rotation of vector `v` around unit axis `k` by `rad` radians */
export function rotateVecAroundAxis(v: Vec3, k: Vec3, rad: number): Vec3 {
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const kxv = cross3(k, v);
  const kdv = dot3(k, v);
  return [
    v[0] * cos + kxv[0] * sin + k[0] * kdv * (1 - cos),
    v[1] * cos + kxv[1] * sin + k[1] * kdv * (1 - cos),
    v[2] * cos + kxv[2] * sin + k[2] * kdv * (1 - cos),
  ];
}

export interface MprBasis {
  /** Shared 3D crosshair center in DICOM Patient LPS millimeters */
  centerMm: Vec3;
  /** Orthonormal right-handed interactive basis (starts as Patient Left, Posterior, Superior) */
  axisL: Vec3;
  axisP: Vec3;
  axisS: Vec3;
}

export interface MprVolume {
  seriesInstanceUID: string;
  seriesDescription: string;
  modality: string;
  dimX: number;
  dimY: number;
  dimZ: number;
  spacingX: number;
  spacingY: number;
  spacingZ: number;
  /** 3D Patient LPS origin of voxel (0,0,0) */
  originMm: Vec3;
  /** Unit LPS basis of the acquired voxel grid */
  rowDir: Vec3;
  colDir: Vec3;
  sliceDir: Vec3;
  /** Physical bounding diagonal / FOV in mm */
  fovMm: number;
  centerMm: Vec3;
  voxels: Float32Array;
  minVal: number;
  maxVal: number;
  defaultWc: number;
  defaultWw: number;
}

export function createInitialMprBasis(vol: MprVolume): MprBasis {
  return {
    centerMm: [...vol.centerMm] as Vec3,
    axisL: [1, 0, 0],
    axisP: [0, 1, 0],
    axisS: [0, 0, 1],
  };
}

export type MprPlane = 'AXIAL' | 'SAGITTAL' | 'CORONAL';

export function getPlaneAxes(
  basis: MprBasis,
  plane: MprPlane
): { u: Vec3; v: Vec3; n: Vec3; colorH: string; colorV: string; title: string } {
  if (plane === 'AXIAL') {
    return {
      u: basis.axisL,          // Screen Right -> Patient Left
      v: basis.axisP,          // Screen Down  -> Patient Posterior
      n: basis.axisS,          // Out of plane -> Patient Superior
      colorH: '#4ade80',       // Coronal line (horizontal on Axial)
      colorV: '#facc15',       // Sagittal line (vertical on Axial)
      title: 'AXIAL',
    };
  }
  if (plane === 'SAGITTAL') {
    return {
      u: basis.axisP,                // Screen Right -> Patient Posterior
      v: scale3(basis.axisS, -1),    // Screen Down  -> Patient Inferior (Feet)
      n: basis.axisL,                // Out of plane -> Patient Left
      colorH: '#38bdf8',             // Axial line (horizontal on Sagittal)
      colorV: '#4ade80',             // Coronal line (vertical on Sagittal)
      title: 'SAGITTAL',
    };
  }
  return {
    u: basis.axisL,                // Screen Right -> Patient Left
    v: scale3(basis.axisS, -1),    // Screen Down  -> Patient Inferior (Feet)
    n: basis.axisP,                // Out of plane -> Patient Posterior
    colorH: '#38bdf8',             // Axial line (horizontal on Coronal)
    colorV: '#facc15',             // Sagittal line (vertical on Coronal)
    title: 'CORONAL',
  };
}

/** Rotates the 3D oblique frame around the normal of the specified pane */
export function rotateMprBasisInPlane(basis: MprBasis, plane: MprPlane, deltaRad: number): MprBasis {
  const { n } = getPlaneAxes(basis, plane);
  const axisL = unit3(rotateVecAroundAxis(basis.axisL, n, deltaRad), basis.axisL);
  const axisP = unit3(rotateVecAroundAxis(basis.axisP, n, deltaRad), basis.axisP);
  const axisS = unit3(cross3(axisL, axisP), basis.axisS);
  return {
    centerMm: basis.centerMm,
    axisL,
    axisP,
    axisS,
  };
}

/** Moves the 3D crosshair center along a pane's slice normal (scroll wheel) */
export function stepMprBasisAlongNormal(
  vol: MprVolume,
  basis: MprBasis,
  plane: MprPlane,
  deltaMm: number
): MprBasis {
  const { n } = getPlaneAxes(basis, plane);
  const candidate = add3(basis.centerMm, scale3(n, deltaMm));
  // Clamp softly within volume bounding box so the user cannot scroll off into empty space forever
  const d = sub3(candidate, vol.originMm);
  const fx = Math.max(0, Math.min(vol.dimX - 1, dot3(d, vol.rowDir) / vol.spacingX));
  const fy = Math.max(0, Math.min(vol.dimY - 1, dot3(d, vol.colDir) / vol.spacingY));
  const fz = Math.max(0, Math.min(vol.dimZ - 1, dot3(d, vol.sliceDir) / vol.spacingZ));
  const clamped = add3(
    vol.originMm,
    add3(
      scale3(vol.rowDir, fx * vol.spacingX),
      add3(scale3(vol.colDir, fy * vol.spacingY), scale3(vol.sliceDir, fz * vol.spacingZ))
    )
  );
  return { ...basis, centerMm: clamped };
}

export async function buildMprVolume(
  series: DicomSeries,
  onProgress?: (loaded: number, total: number) => void
): Promise<MprVolume> {
  const slices = series.slices;
  if (slices.length < 3) {
    throw new Error('MPR requires a volumetric series with at least 3 slices.');
  }

  const first = slices[0];
  const last = slices[slices.length - 1];
  const dimX = first.columns;
  const dimY = first.rows;
  const dimZ = slices.length;
  const voxels = new Float32Array(dimX * dimY * dimZ);

  const spacingY = first.pixelSpacing?.[0] ?? 1.0;
  const spacingX = first.pixelSpacing?.[1] ?? 1.0;

  const iop = first.imageOrientationPatient;
  const rowDir: Vec3 = iop ? unit3([iop[0], iop[1], iop[2]], [1, 0, 0]) : [1, 0, 0];
  const colDir: Vec3 = iop ? unit3([iop[3], iop[4], iop[5]], [0, 1, 0]) : [0, 1, 0];
  let sliceDir: Vec3 = unit3(cross3(rowDir, colDir), [0, 0, 1]);

  let spacingZ = first.spacingBetweenSlices ?? first.sliceThickness ?? 2.0;
  if (first.imagePositionPatient && last.imagePositionPatient && dimZ > 1) {
    const spanVec = sub3(last.imagePositionPatient, first.imagePositionPatient);
    const totalSpan = norm3(spanVec);
    if (totalSpan > 0.5) {
      spacingZ = totalSpan / (dimZ - 1);
      sliceDir = unit3(spanVec, sliceDir);
    }
  } else if (slices.length >= 2) {
    const dz = Math.abs(slices[1].normalPosition - slices[0].normalPosition);
    if (dz > 0.05) spacingZ = dz;
  }

  const originMm: Vec3 = first.imagePositionPatient ? [...first.imagePositionPatient] : [0, 0, 0];
  const extentX = (dimX - 1) * spacingX;
  const extentY = (dimY - 1) * spacingY;
  const extentZ = (dimZ - 1) * spacingZ;
  const centerMm = add3(
    originMm,
    add3(
      scale3(rowDir, extentX * 0.5),
      add3(scale3(colDir, extentY * 0.5), scale3(sliceDir, extentZ * 0.5))
    )
  );
  const fovMm = Math.max(extentX, extentY, extentZ) * 1.06;

  let minVal = Infinity;
  let maxVal = -Infinity;
  const sliceSize = dimX * dimY;

  for (let z = 0; z < dimZ; z++) {
    const decoded = await decodeDicomSlice(slices[z]);
    const copyLen = Math.min(sliceSize, decoded.scalarData.length);
    voxels.set(decoded.scalarData.subarray(0, copyLen), z * sliceSize);
    if (decoded.minValue < minVal) minVal = decoded.minValue;
    if (decoded.maxValue > maxVal) maxVal = decoded.maxValue;
    onProgress?.(z + 1, dimZ);
  }

  return {
    seriesInstanceUID: series.seriesInstanceUID,
    seriesDescription: series.seriesDescription,
    modality: series.modality,
    dimX,
    dimY,
    dimZ,
    spacingX,
    spacingY,
    spacingZ,
    originMm,
    rowDir,
    colDir,
    sliceDir,
    fovMm,
    centerMm,
    voxels,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 1000,
    defaultWc: first.windowCenter,
    defaultWw: first.windowWidth,
  };
}

export interface ObliqueMprRenderResult {
  imageData: ImageData;
  width: number;
  height: number;
  mmPerPixel: number;
  edgeLabels: { top: string; bottom: string; left: string; right: string };
}

/**
 * Fast Trilinear Oblique MPR & Slab Intensity Projection (MPR / MIP / MinIP / AVG) sampler.
 * Pre-transforms screen axes into voxel index space for smooth interactive 3-plane resampling.
 */
export function renderObliqueMprPlane(
  vol: MprVolume,
  basis: MprBasis,
  plane: MprPlane,
  outSize: number,
  wc: number,
  ww: number,
  zoom: number,
  projectionMode: MprProjectionMode,
  slabThicknessMm: number,
  invert = false
): ObliqueMprRenderResult {
  const { dimX, dimY, dimZ, spacingX, spacingY, spacingZ, originMm, rowDir, colDir, sliceDir, voxels } = vol;
  const { u, v, n } = getPlaneAxes(basis, plane);

  const visibleFovMm = vol.fovMm / Math.max(0.25, zoom);
  const mmPerPixel = visibleFovMm / outSize;

  // Map basis.centerMm and unit vectors u, v, n into continuous voxel coordinates
  const toVoxelDelta = (vecMm: Vec3): Vec3 => [
    dot3(vecMm, rowDir) / spacingX,
    dot3(vecMm, colDir) / spacingY,
    dot3(vecMm, sliceDir) / spacingZ,
  ];

  const centerVox = toVoxelDelta(sub3(basis.centerMm, originMm));
  const duVox = toVoxelDelta(scale3(u, mmPerPixel));
  const dvVox = toVoxelDelta(scale3(v, mmPerPixel));

  // Slab stepping along plane normal `n` (always odd sample count so center plane offset=0 is always sampled!)
  const useSlab = projectionMode !== 'MPR' && slabThicknessMm > 0.5;
  const minVoxelSp = Math.min(spacingX, spacingY, spacingZ);
  const rawSteps = useSlab ? Math.max(3, Math.ceil(slabThicknessMm / Math.max(0.6, minVoxelSp))) : 1;
  const oddSteps = useSlab ? (rawSteps % 2 === 0 ? rawSteps + 1 : rawSteps) : 1;
  const numSlabSteps = Math.min(25, oddSteps);
  const slabStepMm = numSlabSteps > 1 ? slabThicknessMm / (numSlabSteps - 1) : 0;
  const dnVox = toVoxelDelta(scale3(n, slabStepMm));
  const halfSteps = (numSlabSteps - 1) * 0.5;

  const img = new ImageData(outSize, outSize);
  const dst = img.data;
  const span = Math.max(1, ww);
  const low = wc - span * 0.5;
  const invSpan = 255 / span;

  const maxX = dimX - 1.0001;
  const maxY = dimY - 1.0001;
  const maxZ = dimZ - 1.0001;
  const sliceStride = dimX * dimY;
  const halfOut = outSize * 0.5;

  const sampleTrilinear = (fx: number, fy: number, fz: number): number | null => {
    if (fx < 0 || fy < 0 || fz < 0 || fx > maxX || fy > maxY || fz > maxZ) return null;
    const x0 = fx | 0;
    const y0 = fy | 0;
    const z0 = fz | 0;
    const tx = fx - x0;
    const ty = fy - y0;
    const tz = fz - z0;
    const idx000 = z0 * sliceStride + y0 * dimX + x0;
    const idx010 = idx000 + dimX;
    const idx100 = idx000 + sliceStride;
    const idx110 = idx100 + dimX;

    const c00 = voxels[idx000] + (voxels[idx000 + 1] - voxels[idx000]) * tx;
    const c10 = voxels[idx010] + (voxels[idx010 + 1] - voxels[idx010]) * tx;
    const c01 = voxels[idx100] + (voxels[idx100 + 1] - voxels[idx100]) * tx;
    const c11 = voxels[idx110] + (voxels[idx110 + 1] - voxels[idx110]) * tx;

    const c0 = c00 + (c10 - c00) * ty;
    const c1 = c01 + (c11 - c01) * ty;
    return c0 + (c1 - c0) * tz;
  };

  for (let py = 0; py < outSize; py++) {
    const dy = py - halfOut;
    const rowBaseX = centerVox[0] + dy * dvVox[0] - halfOut * duVox[0];
    const rowBaseY = centerVox[1] + dy * dvVox[1] - halfOut * duVox[1];
    const rowBaseZ = centerVox[2] + dy * dvVox[2] - halfOut * duVox[2];

    for (let px = 0; px < outSize; px++) {
      const fx = rowBaseX + px * duVox[0];
      const fy = rowBaseY + px * duVox[1];
      const fz = rowBaseZ + px * duVox[2];

      let val: number | null = null;
      if (!useSlab) {
        val = sampleTrilinear(fx, fy, fz);
      } else if (projectionMode === 'MIP') {
        let best = -Infinity;
        for (let s = 0; s < numSlabSteps; s++) {
          const off = s - halfSteps;
          const vSample = sampleTrilinear(fx + off * dnVox[0], fy + off * dnVox[1], fz + off * dnVox[2]);
          if (vSample !== null && vSample > best) best = vSample;
        }
        if (best > -Infinity) val = best;
      } else if (projectionMode === 'MINIP') {
        let best = Infinity;
        for (let s = 0; s < numSlabSteps; s++) {
          const off = s - halfSteps;
          const vSample = sampleTrilinear(fx + off * dnVox[0], fy + off * dnVox[1], fz + off * dnVox[2]);
          if (vSample !== null && vSample < best) best = vSample;
        }
        if (best < Infinity) val = best;
      } else {
        // AVG
        let sum = 0;
        let cnt = 0;
        for (let s = 0; s < numSlabSteps; s++) {
          const off = s - halfSteps;
          const vSample = sampleTrilinear(fx + off * dnVox[0], fy + off * dnVox[1], fz + off * dnVox[2]);
          if (vSample !== null) {
            sum += vSample;
            cnt++;
          }
        }
        if (cnt > 0) val = sum / cnt;
      }

      const p = (py * outSize + px) * 4;
      if (val === null) {
        dst[p] = 4;
        dst[p + 1] = 6;
        dst[p + 2] = 10;
        dst[p + 3] = 255;
      } else {
        let gray: number;
        if (val <= low) gray = 0;
        else if (val >= low + span) gray = 255;
        else gray = ((val - low) * invSpan) | 0;
        if (invert) gray = 255 - gray;
        dst[p] = gray;
        dst[p + 1] = gray;
        dst[p + 2] = gray;
        dst[p + 3] = 255;
      }
    }
  }

  return {
    imageData: img,
    width: outSize,
    height: outSize,
    mmPerPixel,
    edgeLabels: {
      right: lpsVectorToAnatomicalLabel(u),
      left: lpsVectorToAnatomicalLabel(scale3(u, -1)),
      bottom: lpsVectorToAnatomicalLabel(v),
      top: lpsVectorToAnatomicalLabel(scale3(v, -1)),
    },
  };
}
