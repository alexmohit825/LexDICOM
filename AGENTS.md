---
description: LexDICOM native Windows desktop identity and UI constraints.
---

# LexDICOM Project Rules

- **Product Name:** Strictly `LexDICOM` everywhere (window title, installer, splash screen). Never add "Medicolegal Workstation" or similar subtitles.
- **Primary Target:** Standalone 64-bit native Windows desktop application (`src-tauri/` + Rust NTFS binary IPC + GPU WebGL2 renderer + multi-core workers), built via `.github/workflows/build-windows.yml`. Do not treat LexDICOM as a PWA-first app.
- **UI Philosophy:** Match RadiAnt DICOM Viewer's speed and uncluttered simplicity. Keep the toolbar compact with flyouts, and keep **SRS–Schwab** tucked away behind a single off-by-default toggle.
