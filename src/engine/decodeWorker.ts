import dicomParser from 'dicom-parser';
import { Decoder as JpegLosslessDecoder } from 'jpeg-lossless-decoder-js';

export interface WorkerDecodeRequest {
  id: number;
  buffer: ArrayBuffer;
  transferSyntaxUID: string;
  frameIndex: number;
  numberOfFrames: number;
  rows: number;
  columns: number;
  bitsAllocated: number;
  bitsStored: number;
  pixelRepresentation: number;
  samplesPerPixel: number;
  planarConfiguration: number;
  rescaleSlope: number;
  rescaleIntercept: number;
}

export interface WorkerDecodeResponse {
  id: number;
  ok: boolean;
  error?: string;
  scalarBuffer?: ArrayBuffer;
  rgbBuffer?: ArrayBuffer;
  minVal?: number;
  maxVal?: number;
}

function decodeRle(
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
  const out = new Uint8Array(pixelCount * bytesPerSample * samplesPerPixel);

  for (let s = 0; s < numSegments; s++) {
    const segOffset = view.getUint32((s + 1) * 4, true);
    const nextOffset =
      s + 1 < numSegments ? view.getUint32((s + 2) * 4, true) : rleBytes.byteLength;
    const plane = new Uint8Array(pixelCount);
    let srcIdx = segOffset;
    let dstIdx = 0;
    while (srcIdx < nextOffset && dstIdx < pixelCount) {
      const n = (rleBytes[srcIdx++] << 24) >> 24;
      if (n >= 0 && n <= 127) {
        const count = n + 1;
        for (let k = 0; k < count && srcIdx < nextOffset && dstIdx < pixelCount; k++) {
          plane[dstIdx++] = rleBytes[srcIdx++];
        }
      } else if (n >= -127 && n <= -1) {
        const count = -n + 1;
        const val = srcIdx < nextOffset ? rleBytes[srcIdx++] : 0;
        for (let k = 0; k < count && dstIdx < pixelCount; k++) {
          plane[dstIdx++] = val;
        }
      }
    }
    if (samplesPerPixel === 1 && bytesPerSample === 2) {
      const bytePos = s === 0 ? 1 : 0;
      for (let i = 0; i < pixelCount; i++) out[i * 2 + bytePos] = plane[i];
    } else if (samplesPerPixel === 1 && bytesPerSample === 1) {
      out.set(plane);
    } else {
      for (let i = 0; i < pixelCount; i++) out[i * numSegments + s] = plane[i];
    }
  }
  return out;
}

function extractFrame(
  dataSet: dicomParser.DataSet,
  pixelElement: dicomParser.Element,
  frameIndex: number,
  numberOfFrames: number
): Uint8Array {
  if (pixelElement.fragments && pixelElement.fragments.length > 0) {
    if (pixelElement.basicOffsetTable && pixelElement.basicOffsetTable.length > frameIndex) {
      return dicomParser.readEncapsulatedImageFrame(dataSet, pixelElement, frameIndex);
    }
    if (numberOfFrames > 1 && frameIndex < pixelElement.fragments.length) {
      return dicomParser.readEncapsulatedPixelDataFromFragments(dataSet, pixelElement, frameIndex, 1);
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

self.onmessage = (evt: MessageEvent<WorkerDecodeRequest>) => {
  const req = evt.data;
  try {
    const byteArray = new Uint8Array(req.buffer);
    const dataSet = dicomParser.parseDicom(byteArray);
    const pixelElement = dataSet.elements.x7fe00010;
    if (!pixelElement) throw new Error('Missing PixelData (7FE0,0010)');

    const ts = req.transferSyntaxUID;
    let rawBytes: Uint8Array;
    let bigEndian = false;

    if (ts === '1.2.840.10008.1.2' || ts === '1.2.840.10008.1.2.1' || ts === '1.2.840.10008.1.2.2') {
      bigEndian = ts === '1.2.840.10008.1.2.2';
      const bps = Math.ceil(req.bitsAllocated / 8);
      const frameByteSize = req.rows * req.columns * bps * req.samplesPerPixel;
      const offset = pixelElement.dataOffset + req.frameIndex * frameByteSize;
      const avail = Math.max(0, Math.min(frameByteSize, pixelElement.length - req.frameIndex * frameByteSize));
      rawBytes = new Uint8Array(byteArray.buffer, byteArray.byteOffset + offset, avail);
    } else if (ts === '1.2.840.10008.1.2.4.70' || ts === '1.2.840.10008.1.2.4.57') {
      const frameBytes = extractFrame(dataSet, pixelElement, req.frameIndex, req.numberOfFrames);
      const decoder = new JpegLosslessDecoder();
      const bps = req.bitsAllocated <= 8 ? 1 : 2;
      const decodedBuf = decoder.decode(
        frameBytes.buffer as ArrayBuffer,
        frameBytes.byteOffset,
        frameBytes.byteLength,
        bps
      );
      rawBytes = new Uint8Array(decodedBuf);
    } else if (ts === '1.2.840.10008.1.2.5') {
      const frameBytes = extractFrame(dataSet, pixelElement, req.frameIndex, req.numberOfFrames);
      rawBytes = decodeRle(frameBytes, req.rows, req.columns, req.bitsAllocated, req.samplesPerPixel);
    } else {
      throw new Error(`Worker unsupported syntax: ${ts}`);
    }

    const numPixels = req.rows * req.columns;
    const scalarData = new Float32Array(numPixels);
    const slope = req.rescaleSlope || 1;
    const intercept = req.rescaleIntercept || 0;
    let rgbData: Uint8ClampedArray | undefined;
    let minVal = Infinity;
    let maxVal = -Infinity;

    if (req.samplesPerPixel === 3) {
      rgbData = new Uint8ClampedArray(numPixels * 4);
      const isPlanar = req.planarConfiguration === 1;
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
    } else {
      const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
      const le = !bigEndian;
      if (req.bitsAllocated <= 8) {
        const signed = req.pixelRepresentation === 1;
        for (let i = 0; i < numPixels && i < rawBytes.byteLength; i++) {
          const v = (signed ? view.getInt8(i) : rawBytes[i]) * slope + intercept;
          scalarData[i] = v;
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
        }
      } else if (req.bitsAllocated <= 16) {
        const signed = req.pixelRepresentation === 1;
        const shift = 16 - req.bitsStored;
        const mask = (1 << req.bitsStored) - 1;
        const maxItems = Math.min(numPixels, Math.floor(rawBytes.byteLength / 2));
        for (let i = 0; i < maxItems; i++) {
          let raw: number;
          if (signed) {
            const u = view.getUint16(i * 2, le);
            raw = shift > 0 ? ((u << shift) << 16) >> (16 + shift) : view.getInt16(i * 2, le);
          } else {
            raw = view.getUint16(i * 2, le) & mask;
          }
          const v = raw * slope + intercept;
          scalarData[i] = v;
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
        }
      } else if (req.bitsAllocated === 32) {
        const signed = req.pixelRepresentation === 1;
        const maxItems = Math.min(numPixels, Math.floor(rawBytes.byteLength / 4));
        for (let i = 0; i < maxItems; i++) {
          const raw = signed ? view.getInt32(i * 4, le) : view.getUint32(i * 4, le);
          const v = raw * slope + intercept;
          scalarData[i] = v;
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
        }
      }
    }

    if (!Number.isFinite(minVal)) minVal = 0;
    if (!Number.isFinite(maxVal)) maxVal = 1000;

    const transfers: Transferable[] = [scalarData.buffer as ArrayBuffer];
    if (rgbData) transfers.push(rgbData.buffer as ArrayBuffer);

    const resp: WorkerDecodeResponse = {
      id: req.id,
      ok: true,
      scalarBuffer: scalarData.buffer as ArrayBuffer,
      rgbBuffer: rgbData ? (rgbData.buffer as ArrayBuffer) : undefined,
      minVal,
      maxVal,
    };
    (self as unknown as Worker).postMessage(resp, transfers);
  } catch (err: unknown) {
    const resp: WorkerDecodeResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : 'Worker decode error',
    };
    (self as unknown as Worker).postMessage(resp);
  }
};
