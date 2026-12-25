#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::Response;
use tauri::State;
use walkdir::WalkDir;

struct LaunchState {
    paths: Mutex<Vec<String>>,
}

#[derive(Serialize)]
struct NativeDiscoveredFile {
    path: String,
    name: String,
    relative_path: String,
    size: u64,
}

fn should_skip_filename(name: &str) -> bool {
    let upper = name.to_uppercase();
    if upper == "DICOMDIR" || upper == "AUTORUN.INF" || upper == "THUMBS.DB" || upper == ".DS_STORE"
    {
        return true;
    }
    if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
        let lower = ext.to_lowercase();
        matches!(
            lower.as_str(),
            "exe"
                | "dll"
                | "inf"
                | "ini"
                | "bat"
                | "cmd"
                | "msi"
                | "cab"
                | "html"
                | "htm"
                | "js"
                | "css"
                | "pdf"
                | "txt"
                | "xml"
                | "xsl"
                | "jpg"
                | "jpeg"
                | "png"
                | "gif"
                | "bmp"
                | "ico"
                | "db"
        )
    } else {
        false
    }
}

#[tauri::command]
fn get_launch_paths(state: State<'_, LaunchState>) -> Vec<String> {
    let mut guard = state.paths.lock().unwrap();
    let out = guard.clone();
    guard.clear();
    out
}

#[tauri::command]
fn pick_dicom_folder() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("Open DICOM Folder")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn pick_dicom_files() -> Vec<String> {
    rfd::FileDialog::new()
        .set_title("Open DICOM Files or ZIP Archive")
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

#[tauri::command]
fn scan_native_paths(paths: Vec<String>) -> Vec<NativeDiscoveredFile> {
    let mut discovered = Vec::new();

    for raw in paths {
        let p = PathBuf::from(&raw);
        if !p.exists() {
            continue;
        }
        if p.is_file() {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if should_skip_filename(&name) {
                continue;
            }
            let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            discovered.push(NativeDiscoveredFile {
                path: p.to_string_lossy().to_string(),
                relative_path: name.clone(),
                name,
                size,
            });
        } else if p.is_dir() {
            for entry in WalkDir::new(&p).into_iter().filter_map(|e| e.ok()) {
                if !entry.file_type().is_file() {
                    continue;
                }
                let fp = entry.path();
                let name = fp
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                if should_skip_filename(&name) {
                    continue;
                }
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                if size < 140 {
                    continue;
                }
                let rel = fp
                    .strip_prefix(&p)
                    .unwrap_or(fp)
                    .to_string_lossy()
                    .replace('\\', "/");
                discovered.push(NativeDiscoveredFile {
                    path: fp.to_string_lossy().to_string(),
                    name,
                    relative_path: rel,
                    size,
                });
            }
        }
    }

    discovered
}

/// Fast NTFS header-only read (first 128 KB) via zero-JSON raw binary IPC
#[tauri::command]
fn read_native_file_header(path: String, max_bytes: usize) -> Result<Response, String> {
    let mut file = File::open(&path).map_err(|e| e.to_string())?;
    let cap = max_bytes.min(524_288);
    let mut buf = vec![0u8; cap];
    let n = file.read(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(n);
    Ok(Response::new(buf))
}

/// Full binary DICOM file read directly from NTFS via raw binary IPC
#[tauri::command]
fn read_native_file_bytes(path: String) -> Result<Response, String> {
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

fn main() {
    // Capture CLI args from Windows Explorer double-click (.dcm) or drag-onto-EXE
    let mut initial_paths: Vec<String> = Vec::new();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 1 {
        let p = PathBuf::from(&args[0]);
        if p.is_file() {
            let is_zip = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("zip"))
                .unwrap_or(false);
            if !is_zip {
                // RadiAnt behavior: double-clicking a single .dcm opens its study folder
                if let Some(parent) = p.parent() {
                    initial_paths.push(parent.to_string_lossy().to_string());
                } else {
                    initial_paths.push(args[0].clone());
                }
            } else {
                initial_paths.push(args[0].clone());
            }
        } else if p.exists() {
            initial_paths.push(args[0].clone());
        }
    } else {
        for a in args {
            let p = PathBuf::from(&a);
            if p.exists() {
                initial_paths.push(a);
            }
        }
    }

    tauri::Builder::default()
        .manage(LaunchState {
            paths: Mutex::new(initial_paths),
        })
        .invoke_handler(tauri::generate_handler![
            get_launch_paths,
            pick_dicom_folder,
            pick_dicom_files,
            scan_native_paths,
            read_native_file_header,
            read_native_file_bytes
        ])
        .run(tauri::generate_context!())
        .expect("error while running LexDICOM");
}
