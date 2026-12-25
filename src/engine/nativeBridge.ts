import { CandidateFileEntry } from './folderScanner';

interface TauriCore {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriCore;
  }
}

export function isNativeDesktop(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!window.__TAURI_INTERNALS__?.invoke) {
    throw new Error('Not running in LexDICOM Native Desktop runtime');
  }
  return window.__TAURI_INTERNALS__.invoke<T>(cmd, args);
}

export interface NativeDiscoveredFile {
  path: string;
  name: string;
  relative_path: string;
  size: number;
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (raw instanceof Uint8Array) return raw;
  if (Array.isArray(raw)) return new Uint8Array(raw);
  return new Uint8Array(0);
}

/** Wraps a native NTFS file path as a lazy CandidateFileEntry backed by Rust binary IPC */
export function nativeFileToCandidate(info: NativeDiscoveredFile): CandidateFileEntry {
  let cachedFile: File | null = null;
  return {
    name: info.name,
    relativePath: info.relative_path,
    size: info.size,
    getHeaderBytes: (maxBytes: number) => readNativeHeaderBytes(info.path, maxBytes),
    getFile: async () => {
      if (cachedFile) return cachedFile;
      const raw = await tauriInvoke<ArrayBuffer | Uint8Array | number[]>('read_native_file_bytes', {
        path: info.path,
      });
      const bytes = toUint8Array(raw);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      cachedFile = new File([copy.buffer], info.name, { type: 'application/dicom' });
      return cachedFile;
    },
  };
}

/** Fast header-only read (first 128 KB) directly from NTFS via Rust zero-copy binary IPC */
export async function readNativeHeaderBytes(path: string, maxBytes = 131072): Promise<Uint8Array> {
  const raw = await tauriInvoke<ArrayBuffer | Uint8Array | number[]>('read_native_file_header', {
    path,
    maxBytes,
  });
  return toUint8Array(raw);
}

export async function nativeOpenFolderDialog(): Promise<string | null> {
  return tauriInvoke<string | null>('pick_dicom_folder');
}

export async function nativeOpenFilesDialog(): Promise<string[]> {
  return tauriInvoke<string[]>('pick_dicom_files');
}

export async function nativeScanPaths(paths: string[]): Promise<NativeDiscoveredFile[]> {
  return tauriInvoke<NativeDiscoveredFile[]>('scan_native_paths', { paths });
}

export async function nativeGetLaunchPaths(): Promise<string[]> {
  return tauriInvoke<string[]>('get_launch_paths');
}
