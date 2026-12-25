import dicomParser from 'dicom-parser';
import { Decoder as JpegLosslessDecoder } from 'jpeg-lossless-decoder-js';
import { DecodedSlice, DicomSliceRef, DicomTagEntry } from '../types/dicom';
import { gpuSliceRenderer } from './webglRenderer';
import { isNativeDesktop } from './nativeBridge';
import type { WorkerDecodeRequest, WorkerDecodeResponse } from './decodeWorker';

// Native Desktop uses 1 GB LRU slice cache; browser PWA stays at 384 MB to avoid tab OOM
const MAX_CACHE_BYTES = (isNativeDesktop() ? 1024 : 384) * 1024 * 1024;
const sliceCache = new Map<string, DecodedSlice>();
const inFlightDecodes = new Map<string, Promise<DecodedSlice>>();
let currentCacheBytes = 0;

// Small CPU fallback canvas cache (only used if WebGL2 is unavailable or for RGB slices)
const MAX_RENDER_CANVAS_CACHE = 18;
const renderedCanvasCache = new Map<string, HTMLCanvasElement>();

// ============================================================================
// Multi-Core Web Worker Pool (Offloads JPEG-Lossless / RLE / Uncompressed)
// ============================================================================
class DecodeWorkerPool {
  private workers: Worker[] = [];
  private rrIdx = 0;
  private reqId = 1;
  private pending = new Map<number, { resolve: (r: WorkerDecodeResponse) => void; reject: (e: Error) => void }>();
  private initialized = false;
  private disabled = false;

  private init(): boolean {
    if (this.disabled) return false;
    if (this.initialized) return this.workers.length > 0;
    this.initialized = true;
    if (typeof Worker === 'undefined') {
      this.disabled = true;
      return false;
    }
    try {
      const count = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
      for (let i = 0; i < count; i++) {
        const w = new Worker(new URL('./decodeWorker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (evt: MessageEvent<WorkerDecodeResponse>) => {
          const item = this.pending.get(evt.data.id);
          if (!item) return;
          this.pending.delete(evt.data.id);
          item.resolve(evt.data);
        };
        w.onerror = () => {
          this.disabled = true;
        };
        this.workers.push(w);
      }
      return this.workers.length > 0;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  public decode(req: Omit<WorkerDecodeRequest, 'id'>): Promise<WorkerDecodeResponse> | null {
    if (!this.init() || this.workers.length === 0) return null;
    const id = this.reqId++;
    const worker = this.workers[this.rrIdx++ % this.workers.length];
    return new Promise<WorkerDecodeResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ ...req, id } as WorkerDecodeRequest, [req.buffer]);
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error('Worker postMessage failed'));
      }
    });
  }
}

const workerPool = new DecodeWorkerPool();

let cornerstoneInitialized = false;
let cornerstoneLoaderPromise: Promise<typeof import('@cornerstonejs/dicom-image-loader') | null> | null = null;

async function getCornerstoneLoader() {
  if (!cornerstoneLoaderPromise) {
    cornerstoneLoaderPromise = (async () => {
      try {
        const csCore = await import('@cornerstonejs/core');
        const csLoader = await import('@cornerstonejs/dicom-image-loader');
        if (!cornerstoneInitialized) {
          await csCore.init();
          csLoader.init({ maxWebWorkers: Math.min(4, navigator.hardwareConcurrency || 2) });
          cornerstoneInitialized = true;
        }
        return csLoader;
      } catch {
        return null;
      }
    })();
  }
  return cornerstoneLoaderPromise;
}

export function evictSeriesFromCache(seriesInstanceUID: string): void {
  const prefix = `${seriesInstanceUID}::`;
  for (const [key, val] of sliceCache.entries()) {
    if (key.startsWith(prefix)) {
      currentCacheBytes = Math.max(0, currentCacheBytes - val.byteLength);
      sliceCache.delete(key);
    }
  }
  for (const key of Array.from(renderedCanvasCache.keys())) {
    if (key.startsWith(prefix)) renderedCanvasCache.delete(key);
  }
}

export function clearDecodeCache(): void {
  sliceCache.clear();
  inFlightDecodes.clear();
  renderedCanvasCache.clear();
  gpuSliceRenderer.clearCache();
  currentCacheBytes = 0;
}

export function getCacheStats(): { cachedSlices: number; usedMegabytes: number; maxMegabytes: number; gpuActive: boolean } {
  return {
    cachedSlices: sliceCache.size,
    usedMegabytes: Math.round((currentCacheBytes / (1024 * 1024)) * 10) / 10,
    maxMegabytes: Math.round(MAX_CACHE_BYTES / (1024 * 1024)),
    gpuActive: gpuSliceRenderer.isAvailable(),
  };
}

function putInCache(key: string, decoded: DecodedSlice): void {
  if (sliceCache.has(key)) {
    const prev = sliceCache.get(key)!;
    currentCacheBytes = Math.max(0, currentCacheBytes - prev.byteLength);
    sliceCache.delete(key);
  }
  while (currentCacheBytes + decoded.byteLength > MAX_CACHE_BYTES && sliceCache.size > 0) {
    const oldestKey = sliceCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = sliceCache.get(oldestKey)!;
    currentCacheBytes = Math.max(0, currentCacheBytes - oldest.byteLength);
    sliceCache.delete(oldestKey);
  }
  sliceCache.set(key, decoded);
  currentCacheBytes += decoded.byteLength;
}

/** DICOM PS3.5 Annex G PackBits RLE Lossless Decoder (1.2.840.10008.1.2.5) */
export function decodeRleFrame(
  rleBytes: Uint8Array,
  rows: number,
  columns: number,
  bitsAllocated: number,
  samplesPerPixel: number
): Uint8Array {
  const view = new DataView(rleBytes.buffer, rleBytes.byteOffset, rleBytes.byteLength);
  const numSegments = view.getUint32(0, true);
  const pixelCount = rows * columns;
  const bytesPerSample = Math.ceil(bitsAllocated / 8);
  const totalBytes = pixelCount * bytesPerSample * samplesPerPixel;
  const out = new Uint8Array(totalBytes);

  for (let s = 0; s < numSegments; s++) {
    const segOffset = view.getUint32((s + 1) * 4, true);
    const nextOffset =
      s + 1 < numSegments ? view.getUint32((s + 2) * 4, true) : rleBytes.byteLength;

    const decodedPlane = new Uint8Array(pixelCount);
    let srcIdx = segOffset;
    let dstIdx = 0;

    while (srcIdx < nextOffset && dstIdx < pixelCount) {
      const n = (rleBytes[srcIdx++] << 24) >> 24;
      if (n >= 0 && n <= 127) {
        const count = n + 1;
        for (let k = 0; k < count && srcIdx < nextOffset && dstIdx < pixelCount; k++) {
          decodedPlane[dstIdx++] = rleBytes[srcIdx++];
        }
      } else if (n >= -127 && n <= -1) {
        const count = -n + 1;
        const val = srcIdx < nextOffset ? rleBytes[srcIdx++] : 0;
        for (let k = 0; k < count && dstIdx < pixelCount; k++) {
          decodedPlane[dstIdx++] = val;
        }
      }
    }

    if (samplesPerPixel === 1 && bytesPerSample === 2) {
      const bytePos = s === 0 ? 1 : 0;
      for (let i = 0; i < pixelCount; i++) {
        out[i * 2 + bytePos] = decodedPlane[i];
      }
    } else if (samplesPerPixel === 1 && bytesPerSample === 1) {
      out.set(decodedPlane.subarray(0, pixelCount));
    } else {
      for (let i = 0; i < pixelCount; i++) {
        out[i * numSegments + s] = decodedPlane[i];
      }
    }
  }
  return out;
}

function extractEncapsulatedFrame(
  dataSet: dicomParser.DataSet,
  pixelElement: dicomParser.Element,
  frameIndex = 0,
  numberOfFrames = 1
): Uint8Array {
  if (pixelElement.fragments && pixelElement.fragments.length > 0) {
    if (pixelElement.basicOffsetTable && pixelElement.basicOffsetTable.length > frameIndex) {
      return dicomParser.readEncapsulatedImageFrame(dataSet, pixelElement, frameIndex);
    }
    if (numberOfFrames > 1 && pixelElement.fragments.length === numberOfFrames) {
      return dicomParser.readEncapsulatedPixelDataFromFragments(
        dataSet,
        pixelElement,
        frameIndex,
        1
      );
    }
    if (numberOfFrames > 1 && frameIndex < pixelElement.fragments.length) {
      return dicomParser.readEncapsulatedPixelDataFromFragments(
        dataSet,
        pixelElement,
        frameIndex,
        1
      );
    }
    return dicomParser.readEncapsulatedPixelDataFromFragments(
      dataSet,
      pixelElement,
      0,
      pixelElement.fragments.length
    );
  }
  return new Uint8Array(
    dataSet.byteArray.buffer,
    dataSet.byteArray.byteOffset + pixelElement.dataOffset,
    pixelElement.length
  );
}

function convertRawBytesToScalar(
  rawBytes: Uint8Array,
  slice: DicomSliceRef,
  bigEndian = false
): { scalarData: Float32Array; rgbData?: Uint8ClampedArray; minVal: number; maxVal: number } {
  const numPixels = slice.rows * slice.columns;
  const scalarData = new Float32Array(numPixels);
  const slope = slice.rescaleSlope || 1;
  const intercept = slice.rescaleIntercept || 0;

  if (slice.samplesPerPixel === 3) {
    const rgbData = new Uint8ClampedArray(numPixels * 4);
    let minVal = Infinity;
    let maxVal = -Infinity;
    const isPlanar = slice.planarConfiguration === 1;
    for (let i = 0; i < numPixels; i++) {
      const r = isPlanar ? rawBytes[i] : rawBytes[i * 3];
      const g = isPlanar ? rawBytes[i + numPixels] : rawBytes[i * 3 + 1];
      const b = isPlanar ? rawBytes[i + numPixels * 2] : rawBytes[i * 3 + 2];
      rgbData[i * 4] = r;
      rgbData[i * 4 + 1] = g;
      rgbData[i * 4 + 2] = b;
      rgbData[i * 4 + 3] = 255;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      scalarData[i] = lum;
      if (lum < minVal) minVal = lum;
      if (lum > maxVal) maxVal = lum;
    }
    return { scalarData, rgbData, minVal: minVal === Infinity ? 0 : minVal, maxVal: maxVal === -Infinity ? 255 : maxVal };
  }

  let minVal = Infinity;
  let maxVal = -Infinity;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const littleEndian = !bigEndian;

  if (slice.bitsAllocated <= 8) {
    const signed = slice.pixelRepresentation === 1;
    for (let i = 0; i < numPixels && i < rawBytes.byteLength; i++) {
      const raw = signed ? view.getInt8(i) : rawBytes[i];
      const val = raw * slope + intercept;
      scalarData[i] = val;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }
  } else if (slice.bitsAllocated <= 16) {
    const signed = slice.pixelRepresentation === 1;
    const shift = 16 - slice.bitsStored;
    const mask = (1 << slice.bitsStored) - 1;
    const maxBytes = Math.min(numPixels, Math.floor(rawBytes.byteLength / 2));
    for (let i = 0; i < maxBytes; i++) {
      let raw: number;
      if (signed) {
        const u = view.getUint16(i * 2, littleEndian);
        raw = shift > 0 ? ((u << shift) << 16) >> (16 + shift) : view.getInt16(i * 2, littleEndian);
      } else {
        raw = view.getUint16(i * 2, littleEndian) & mask;
      }
      const val = raw * slope + intercept;
      scalarData[i] = val;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }
  } else if (slice.bitsAllocated === 32) {
    const signed = slice.pixelRepresentation === 1;
    const maxItems = Math.min(numPixels, Math.floor(rawBytes.byteLength / 4));
    for (let i = 0; i < maxItems; i++) {
      const raw = signed ? view.getInt32(i * 4, littleEndian) : view.getUint32(i * 4, littleEndian);
      const val = raw * slope + intercept;
      scalarData[i] = val;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }
  }

  if (!Number.isFinite(minVal)) minVal = 0;
  if (!Number.isFinite(maxVal)) maxVal = 1000;
  return { scalarData, minVal, maxVal };
}

/** Decodes any hospital DICOM slice (single or multi-frame) into a rescaled Float32 buffer */
export async function decodeDicomSlice(slice: DicomSliceRef): Promise<DecodedSlice> {
  const cached = sliceCache.get(slice.id);
  if (cached) {
    sliceCache.delete(slice.id);
    sliceCache.set(slice.id, cached);
    return cached;
  }

  const existingPromise = inFlightDecodes.get(slice.id);
  if (existingPromise) return existingPromise;

  const promise = (async () => {
    const file = await slice.getFile();
    const arrayBuffer = await file.arrayBuffer();
    const byteArray = new Uint8Array(arrayBuffer);
    const ts = slice.transferSyntaxUID;
    const frameIndex = slice.frameIndex ?? 0;
    const numberOfFrames = slice.numberOfFrames ?? 1;

    const isUncompressed =
      ts === '1.2.840.10008.1.2' ||
      ts === '1.2.840.10008.1.2.1' ||
      ts === '1.2.840.10008.1.2.2';

    const isJpegLossless =
      ts === '1.2.840.10008.1.2.4.70' ||
      ts === '1.2.840.10008.1.2.4.57';

    const isRle = ts === '1.2.840.10008.1.2.5';
    const isJpegBaseline8 = ts === '1.2.840.10008.1.2.4.50';

    let scalarData: Float32Array | null = null;
    let rgbData: Uint8ClampedArray | undefined;
    let minVal = 0;
    let maxVal = 1000;

    // Fast path: Multi-core Web Worker pool for Uncompressed, JPEG Lossless & RLE (keeps UI at 120 FPS!)
    if (isUncompressed || isJpegLossless || isRle) {
      const workerPromise = workerPool.decode({
        buffer: arrayBuffer.slice(0),
        transferSyntaxUID: ts,
        frameIndex,
        numberOfFrames,
        rows: slice.rows,
        columns: slice.columns,
        bitsAllocated: slice.bitsAllocated,
        bitsStored: slice.bitsStored,
        pixelRepresentation: slice.pixelRepresentation,
        samplesPerPixel: slice.samplesPerPixel,
        planarConfiguration: slice.planarConfiguration,
        rescaleSlope: slice.rescaleSlope,
        rescaleIntercept: slice.rescaleIntercept,
      });
      if (workerPromise) {
        try {
          const wRes = await workerPromise;
          if (wRes.ok && wRes.scalarBuffer) {
            scalarData = new Float32Array(wRes.scalarBuffer);
            if (wRes.rgbBuffer) rgbData = new Uint8ClampedArray(wRes.rgbBuffer);
            minVal = wRes.minVal ?? 0;
            maxVal = wRes.maxVal ?? 1000;
          }
        } catch {
          // Fall through cleanly to main-thread decoder
        }
      }
    }

    if (!scalarData) {
      const dataSet = dicomParser.parseDicom(byteArray);
      const pixelElement = dataSet.elements.x7fe00010;
      if (!pixelElement) {
        throw new Error(`Missing PixelData (7FE0,0010) in ${slice.fileName}`);
      }

      if (isUncompressed) {
        const bytesPerSample = Math.ceil(slice.bitsAllocated / 8);
        const frameByteSize = slice.rows * slice.columns * bytesPerSample * slice.samplesPerPixel;
        const frameOffset = pixelElement.dataOffset + frameIndex * frameByteSize;
        const available = Math.max(0, Math.min(frameByteSize, pixelElement.length - frameIndex * frameByteSize));
        const rawBytes = new Uint8Array(byteArray.buffer, byteArray.byteOffset + frameOffset, available);
        const res = convertRawBytesToScalar(rawBytes, slice, ts === '1.2.840.10008.1.2.2');
        scalarData = res.scalarData;
        rgbData = res.rgbData;
        minVal = res.minVal;
        maxVal = res.maxVal;
      } else if (isJpegLossless) {
        const frameBytes = extractEncapsulatedFrame(dataSet, pixelElement, frameIndex, numberOfFrames);
        const decoder = new JpegLosslessDecoder();
        const bytesPerSample = slice.bitsAllocated <= 8 ? 1 : 2;
        const decodedBuf = decoder.decode(
          frameBytes.buffer as ArrayBuffer,
          frameBytes.byteOffset,
          frameBytes.byteLength,
          bytesPerSample
        );
        const res = convertRawBytesToScalar(new Uint8Array(decodedBuf), slice, false);
        scalarData = res.scalarData;
        rgbData = res.rgbData;
        minVal = res.minVal;
        maxVal = res.maxVal;
      } else if (isRle) {
        const frameBytes = extractEncapsulatedFrame(dataSet, pixelElement, frameIndex, numberOfFrames);
        const rawBytes = decodeRleFrame(
          frameBytes,
          slice.rows,
          slice.columns,
          slice.bitsAllocated,
          slice.samplesPerPixel
        );
        const res = convertRawBytesToScalar(rawBytes, slice, false);
        scalarData = res.scalarData;
        rgbData = res.rgbData;
        minVal = res.minVal;
        maxVal = res.maxVal;
      } else if (isJpegBaseline8 && typeof createImageBitmap === 'function') {
        const frameBytes = extractEncapsulatedFrame(dataSet, pixelElement, frameIndex, numberOfFrames);
        const frameCopy = new Uint8Array(frameBytes.byteLength);
        frameCopy.set(frameBytes);
        const blob = new Blob([frameCopy.buffer], { type: 'image/jpeg' });
        const bmp = await createImageBitmap(blob);
        const off = new OffscreenCanvas(bmp.width, bmp.height);
        const ctx = off.getContext('2d')!;
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
        const imgData = ctx.getImageData(0, 0, slice.columns, slice.rows).data;
        const numPixels = slice.rows * slice.columns;
        scalarData = new Float32Array(numPixels);
        if (slice.samplesPerPixel === 3) {
          rgbData = new Uint8ClampedArray(imgData);
        }
        minVal = Infinity;
        maxVal = -Infinity;
        const slope = slice.rescaleSlope || 1;
        const intercept = slice.rescaleIntercept || 0;
        for (let i = 0; i < numPixels; i++) {
          const lum =
            slice.samplesPerPixel === 3
              ? 0.299 * imgData[i * 4] + 0.587 * imgData[i * 4 + 1] + 0.114 * imgData[i * 4 + 2]
              : imgData[i * 4] * slope + intercept;
          scalarData[i] = lum;
          if (lum < minVal) minVal = lum;
          if (lum > maxVal) maxVal = lum;
        }
      } else {
        const csLoader = await getCornerstoneLoader();
        if (!csLoader) {
          throw new Error(`Unsupported compressed Transfer Syntax ${ts}`);
        }
        const baseImageId = csLoader.wadouri.fileManager.add(file);
        const imageId = numberOfFrames > 1 ? `${baseImageId}?frame=${frameIndex + 1}` : baseImageId;
        const csCore = await import('@cornerstonejs/core');
        const image = await csCore.imageLoader.loadImage(imageId);
        const pixData = image.getPixelData();
        const numPixels = slice.rows * slice.columns;
        scalarData = new Float32Array(numPixels);
        const slope = image.slope ?? slice.rescaleSlope ?? 1;
        const intercept = image.intercept ?? slice.rescaleIntercept ?? 0;
        minVal = Infinity;
        maxVal = -Infinity;
        for (let i = 0; i < numPixels; i++) {
          const val = Number(pixData[i]) * slope + intercept;
          scalarData[i] = val;
          if (val < minVal) minVal = val;
          if (val > maxVal) maxVal = val;
        }
      }
    }

    let defaultWc = slice.windowCenter;
    let defaultWw = slice.windowWidth;
    if (
      !Number.isFinite(defaultWc) ||
      !Number.isFinite(defaultWw) ||
      defaultWw <= 1 ||
      (defaultWc === 400 && defaultWw === 800 && maxVal < 300)
    ) {
      defaultWc = (minVal + maxVal) / 2;
      defaultWw = Math.max(1, maxVal - minVal);
    }

    const decoded: DecodedSlice = {
      sliceId: slice.id,
      rows: slice.rows,
      columns: slice.columns,
      samplesPerPixel: slice.samplesPerPixel,
      photometricInterpretation: slice.photometricInterpretation,
      scalarData: scalarData!,
      rgbData,
      minValue: minVal,
      maxValue: maxVal,
      defaultWindowCenter: Math.round(defaultWc),
      defaultWindowWidth: Math.round(defaultWw),
      byteLength: scalarData!.byteLength + (rgbData ? rgbData.byteLength : 0),
    };

    putInCache(slice.id, decoded);
    return decoded;
  })();

  inFlightDecodes.set(slice.id, promise);
  try {
    return await promise;
  } finally {
    inFlightDecodes.delete(slice.id);
  }
}

/**
 * RadiAnt-style non-blocking background neighbor prefetcher.
 * Pre-decodes ±radius adjacent slices during idle windows so scrolling feels instantaneous.
 */
let activePrefetchToken = 0;
export function prefetchAdjacentSlices(
  slices: DicomSliceRef[],
  centerIndex: number,
  radius = 4
): void {
  const token = ++activePrefetchToken;
  const targets: DicomSliceRef[] = [];
  for (let offset = 1; offset <= radius; offset++) {
    if (centerIndex + offset < slices.length) targets.push(slices[centerIndex + offset]);
    if (centerIndex - offset >= 0) targets.push(slices[centerIndex - offset]);
  }
  const pending = targets.filter((s) => !sliceCache.has(s.id) && !inFlightDecodes.has(s.id));
  if (pending.length === 0) return;

  let idx = 0;
  const step = () => {
    if (token !== activePrefetchToken || idx >= pending.length) return;
    const sl = pending[idx++];
    decodeDicomSlice(sl)
      .catch(() => {})
      .finally(() => {
        if (token === activePrefetchToken && idx < pending.length) {
          window.setTimeout(step, 12);
        }
      });
  };
  window.setTimeout(step, 24);
}

/** Renders a decoded Float32 slice into RGBA pixels applying DICOM PS3.3 Linear VOI LUT (WW/WL) */
export function renderSliceToImageData(
  decoded: DecodedSlice,
  windowCenter: number,
  windowWidth: number,
  invert: boolean
): ImageData {
  const { rows, columns, scalarData, rgbData, photometricInterpretation } = decoded;
  const imgData = new ImageData(columns, rows);
  const dst = imgData.data;
  const numPixels = rows * columns;

  if (rgbData) {
    if (!invert) {
      dst.set(rgbData);
    } else {
      for (let i = 0; i < numPixels * 4; i += 4) {
        dst[i] = 255 - rgbData[i];
        dst[i + 1] = 255 - rgbData[i + 1];
        dst[i + 2] = 255 - rgbData[i + 2];
        dst[i + 3] = 255;
      }
    }
    return imgData;
  }

  const ww = Math.max(1, windowWidth);
  const low = windowCenter - 0.5 - (ww - 1) / 2;
  const high = windowCenter - 0.5 + (ww - 1) / 2;
  const invSpan = 255 / Math.max(1e-5, ww - 1);
  const flipPolarity = (photometricInterpretation === 'MONOCHROME1') !== invert;

  for (let i = 0; i < numPixels; i++) {
    const v = scalarData[i];
    let gray: number;
    if (v <= low) gray = 0;
    else if (v > high) gray = 255;
    else gray = ((v - (windowCenter - 0.5)) * invSpan + 127.5) | 0;

    if (flipPolarity) gray = 255 - gray;
    const p = i * 4;
    dst[p] = gray;
    dst[p + 1] = gray;
    dst[p + 2] = gray;
    dst[p + 3] = 255;
  }

  return imgData;
}

/**
 * Hardware-accelerated GPU WebGL2 VOI-LUT canvas (<0.3 ms even on 4K spine X-rays),
 * falling back seamlessly to cached CPU ImageData for RGB or non-WebGL2 environments.
 */
export function getRenderedSliceCanvas(
  decoded: DecodedSlice,
  windowCenter: number,
  windowWidth: number,
  invert: boolean
): HTMLCanvasElement {
  // Fast GPU WebGL2 path for grayscale clinical images (120 FPS W/L drag!)
  const gpuCanvas = gpuSliceRenderer.renderSlice(decoded, windowCenter, windowWidth, invert);
  if (gpuCanvas) return gpuCanvas;

  const key = `${decoded.sliceId}|${Math.round(windowCenter)}|${Math.round(windowWidth)}|${invert ? 1 : 0}`;
  const hit = renderedCanvasCache.get(key);
  if (hit) {
    renderedCanvasCache.delete(key);
    renderedCanvasCache.set(key, hit);
    return hit;
  }

  const imgData = renderSliceToImageData(decoded, windowCenter, windowWidth, invert);
  const canvas = document.createElement('canvas');
  canvas.width = decoded.columns;
  canvas.height = decoded.rows;
  canvas.getContext('2d')!.putImageData(imgData, 0, 0);

  if (renderedCanvasCache.size >= MAX_RENDER_CANVAS_CACHE) {
    const oldest = renderedCanvasCache.keys().next().value;
    if (oldest) renderedCanvasCache.delete(oldest);
  }
  renderedCanvasCache.set(key, canvas);
  return canvas;
}

export async function generateSeriesThumbnail(slice: DicomSliceRef): Promise<string> {
  const decoded = await decodeDicomSlice(slice);
  const srcCanvas = getRenderedSliceCanvas(
    decoded,
    decoded.defaultWindowCenter,
    decoded.defaultWindowWidth,
    false
  );

  const thumbSize = 96;
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = thumbSize;
  thumbCanvas.height = thumbSize;
  const tctx = thumbCanvas.getContext('2d')!;
  tctx.fillStyle = '#05070b';
  tctx.fillRect(0, 0, thumbSize, thumbSize);

  const scale = Math.min(thumbSize / decoded.columns, thumbSize / decoded.rows);
  const drawW = decoded.columns * scale;
  const drawH = decoded.rows * scale;
  tctx.drawImage(srcCanvas, (thumbSize - drawW) / 2, (thumbSize - drawH) / 2, drawW, drawH);
  return thumbCanvas.toDataURL('image/jpeg', 0.85);
}

// ============================================================================
// DICOM Header & Tag Inspector Dictionary (Medicolegal Verification)
// ============================================================================
const TRANSFER_SYNTAX_NAMES: Record<string, string> = {
  '1.2.840.10008.1.2': 'Implicit VR Little Endian',
  '1.2.840.10008.1.2.1': 'Explicit VR Little Endian',
  '1.2.840.10008.1.2.2': 'Explicit VR Big Endian',
  '1.2.840.10008.1.2.4.50': 'JPEG Baseline (8-bit)',
  '1.2.840.10008.1.2.4.51': 'JPEG Extended (12-bit)',
  '1.2.840.10008.1.2.4.57': 'JPEG Lossless Non-Hierarchical (Process 14)',
  '1.2.840.10008.1.2.4.70': 'JPEG Lossless First-Order Prediction (Process 14 SV1)',
  '1.2.840.10008.1.2.4.80': 'JPEG-LS Lossless',
  '1.2.840.10008.1.2.4.81': 'JPEG-LS Near-Lossless',
  '1.2.840.10008.1.2.4.90': 'JPEG 2000 Lossless',
  '1.2.840.10008.1.2.4.91': 'JPEG 2000 Lossy',
  '1.2.840.10008.1.2.5': 'RLE Lossless (PackBits)',
};

const DICOM_TAG_DICT: Record<string, { name: string; cat: DicomTagEntry['category'] }> = {
  x00020010: { name: 'Transfer Syntax UID', cat: 'pixel' },
  x00020012: { name: 'Implementation Class UID', cat: 'other' },
  x00020013: { name: 'Implementation Version Name', cat: 'other' },
  x00080005: { name: 'Specific Character Set', cat: 'other' },
  x00080008: { name: 'Image Type', cat: 'acquisition' },
  x00080016: { name: 'SOP Class UID', cat: 'other' },
  x00080018: { name: 'SOP Instance UID', cat: 'other' },
  x00080020: { name: 'Study Date', cat: 'patient' },
  x00080021: { name: 'Series Date', cat: 'acquisition' },
  x00080022: { name: 'Acquisition Date', cat: 'acquisition' },
  x00080023: { name: 'Content Date', cat: 'acquisition' },
  x00080030: { name: 'Study Time', cat: 'patient' },
  x00080031: { name: 'Series Time', cat: 'acquisition' },
  x00080032: { name: 'Acquisition Time', cat: 'acquisition' },
  x00080050: { name: 'Accession Number', cat: 'patient' },
  x00080060: { name: 'Modality', cat: 'acquisition' },
  x00080070: { name: 'Manufacturer', cat: 'acquisition' },
  x00080080: { name: 'Institution Name', cat: 'patient' },
  x00080081: { name: 'Institution Address', cat: 'patient' },
  x00080090: { name: 'Referring Physician Name', cat: 'patient' },
  x00081010: { name: 'Station Name', cat: 'acquisition' },
  x00081030: { name: 'Study Description', cat: 'patient' },
  x0008103e: { name: 'Series Description', cat: 'acquisition' },
  x00081090: { name: 'Manufacturer Model Name', cat: 'acquisition' },
  x00100010: { name: 'Patient Name', cat: 'patient' },
  x00100020: { name: 'Patient ID', cat: 'patient' },
  x00100030: { name: 'Patient Birth Date', cat: 'patient' },
  x00100040: { name: 'Patient Sex', cat: 'patient' },
  x00101010: { name: 'Patient Age', cat: 'patient' },
  x00101020: { name: 'Patient Size', cat: 'patient' },
  x00101030: { name: 'Patient Weight', cat: 'patient' },
  x00180010: { name: 'Contrast/Bolus Agent', cat: 'acquisition' },
  x00180015: { name: 'Body Part Examined', cat: 'acquisition' },
  x00180020: { name: 'Scanning Sequence (MR)', cat: 'acquisition' },
  x00180021: { name: 'Sequence Variant (MR)', cat: 'acquisition' },
  x00180022: { name: 'Scan Options', cat: 'acquisition' },
  x00180023: { name: 'MR Acquisition Type', cat: 'acquisition' },
  x00180024: { name: 'Sequence Name', cat: 'acquisition' },
  x00180050: { name: 'Slice Thickness (mm)', cat: 'geometry' },
  x00180060: { name: 'KVP (CT Peak Voltage)', cat: 'acquisition' },
  x00180080: { name: 'Repetition Time TR (ms)', cat: 'acquisition' },
  x00180081: { name: 'Echo Time TE (ms)', cat: 'acquisition' },
  x00180082: { name: 'Inversion Time TI (ms)', cat: 'acquisition' },
  x00180087: { name: 'Magnetic Field Strength (T)', cat: 'acquisition' },
  x00180088: { name: 'Spacing Between Slices (mm)', cat: 'geometry' },
  x00181020: { name: 'Software Versions', cat: 'acquisition' },
  x00181030: { name: 'Protocol Name', cat: 'acquisition' },
  x00181110: { name: 'Distance Source to Detector', cat: 'geometry' },
  x00181111: { name: 'Distance Source to Patient', cat: 'geometry' },
  x00181120: { name: 'Gantry/Detector Tilt', cat: 'geometry' },
  x00181150: { name: 'Exposure Time (ms)', cat: 'acquisition' },
  x00181151: { name: 'X-Ray Tube Current (mA)', cat: 'acquisition' },
  x00181164: { name: 'Imager Pixel Spacing', cat: 'geometry' },
  x00181210: { name: 'Convolution Kernel (CT)', cat: 'acquisition' },
  x00181314: { name: 'Flip Angle (MR)', cat: 'acquisition' },
  x00185100: { name: 'Patient Position', cat: 'geometry' },
  x0020000d: { name: 'Study Instance UID', cat: 'patient' },
  x0020000e: { name: 'Series Instance UID', cat: 'acquisition' },
  x00200010: { name: 'Study ID', cat: 'patient' },
  x00200011: { name: 'Series Number', cat: 'acquisition' },
  x00200012: { name: 'Acquisition Number', cat: 'acquisition' },
  x00200013: { name: 'Instance Number', cat: 'geometry' },
  x00200020: { name: 'Patient Orientation', cat: 'geometry' },
  x00200032: { name: 'Image Position (Patient)', cat: 'geometry' },
  x00200037: { name: 'Image Orientation (Patient)', cat: 'geometry' },
  x00200052: { name: 'Frame of Reference UID', cat: 'geometry' },
  x00201040: { name: 'Position Reference Indicator', cat: 'geometry' },
  x00201041: { name: 'Slice Location', cat: 'geometry' },
  x00280002: { name: 'Samples per Pixel', cat: 'pixel' },
  x00280004: { name: 'Photometric Interpretation', cat: 'pixel' },
  x00280006: { name: 'Planar Configuration', cat: 'pixel' },
  x00280008: { name: 'Number of Frames', cat: 'pixel' },
  x00280010: { name: 'Rows', cat: 'pixel' },
  x00280011: { name: 'Columns', cat: 'pixel' },
  x00280030: { name: 'Pixel Spacing (mm)', cat: 'geometry' },
  x00280100: { name: 'Bits Allocated', cat: 'pixel' },
  x00280101: { name: 'Bits Stored', cat: 'pixel' },
  x00280102: { name: 'High Bit', cat: 'pixel' },
  x00280103: { name: 'Pixel Representation', cat: 'pixel' },
  x00281050: { name: 'Window Center', cat: 'pixel' },
  x00281051: { name: 'Window Width', cat: 'pixel' },
  x00281052: { name: 'Rescale Intercept', cat: 'pixel' },
  x00281053: { name: 'Rescale Slope', cat: 'pixel' },
  x00281054: { name: 'Rescale Type', cat: 'pixel' },
};

export async function extractAllDicomTags(slice: DicomSliceRef): Promise<DicomTagEntry[]> {
  const file = await slice.getFile();
  const sliceBlob = file.slice(0, Math.min(file.size, 262144));
  const bytes = new Uint8Array(await sliceBlob.arrayBuffer());

  let dataSet: dicomParser.DataSet;
  try {
    dataSet = dicomParser.parseDicom(bytes, { untilTag: 'x7fe00010' });
  } catch (err: unknown) {
    const partial = (err as { dataSet?: dicomParser.DataSet })?.dataSet;
    if (!partial) return [];
    dataSet = partial;
  }

  const entries: DicomTagEntry[] = [];
  for (const key of Object.keys(dataSet.elements).sort()) {
    if (key === 'x7fe00010') continue;
    const el = dataSet.elements[key];
    if (!el || el.length > 4096) continue;

    const group = key.slice(1, 5).toUpperCase();
    const elem = key.slice(5, 9).toUpperCase();
    const tagStr = `(${group},${elem})`;
    const vr = el.vr || '';
    const dict = DICOM_TAG_DICT[key.toLowerCase()];

    let val = '';
    try {
      if (vr === 'US') {
        val = String(dataSet.uint16(key) ?? '');
      } else if (vr === 'SS') {
        val = String(dataSet.int16(key) ?? '');
      } else if (vr === 'UL') {
        val = String(dataSet.uint32(key) ?? '');
      } else if (vr === 'SL') {
        val = String(dataSet.int32(key) ?? '');
      } else if (vr === 'FL') {
        val = String(dataSet.float(key) ?? '');
      } else if (vr === 'FD') {
        val = String(dataSet.double(key) ?? '');
      } else if (vr === 'OB' || vr === 'OW' || vr === 'UN' || vr === 'SQ') {
        val = `[${vr} · ${el.length} bytes]`;
      } else {
        const s = dataSet.string(key);
        if (s !== undefined) {
          val = s.replace(/\0/g, '').trim();
        } else if (el.length === 2) {
          val = String(dataSet.uint16(key) ?? '');
        }
      }
    } catch {
      val = `[binary · ${el.length} bytes]`;
    }

    if (key.toLowerCase() === 'x00020010' && TRANSFER_SYNTAX_NAMES[val]) {
      val = `${val} (${TRANSFER_SYNTAX_NAMES[val]})`;
    }

    const isPrivate = parseInt(group, 16) % 2 === 1;
    const defaultCat: DicomTagEntry['category'] =
      group === '0010'
        ? 'patient'
        : group === '0018'
          ? 'acquisition'
          : group === '0020'
            ? 'geometry'
            : group === '0028'
              ? 'pixel'
              : 'other';

    entries.push({
      tag: tagStr,
      rawKey: key,
      vr: vr || '--',
      name: dict?.name ?? (isPrivate ? 'Private Vendor Tag' : 'DICOM Element'),
      value: val || '—',
      category: dict?.cat ?? defaultCat,
    });
  }

  return entries;
}
