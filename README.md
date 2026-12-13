# Convert

A private, browser-only file converter. Drop a file, pick a format, convert — everything runs locally with Canvas, WebAssembly and JavaScript. No uploads, no accounts, no server.

v1.0 out now!
https://mh-studioz.github.io/convert/

## Features

| Category | What you can do |
| --- | --- |
| Images | PNG, JPG, WebP, AVIF, SVG, ICO, BMP, TIFF, PDF, Base64 and GZIP output; PNG, JPG, WebP, AVIF, HEIC/HEIF, SVG, ICO, GIF, BMP and TIFF input; resize by max width; quality control |
| MIDI | Parse `.mid` / `.midi` files (tempo, tracks, notes, instruments), preview length and note count, render with a built-in synth to WAV, MP3, OGG, M4A, FLAC or OPUS |
| MIDI video | Render the synth audio with a scrolling piano-roll and waveform visualiser to MP4/WebM at 960×540 or animated GIF at 720 px (first 30 s), with progress and cancel |
| Data | CSV/TSV, JSON, YAML, XML, NDJSON, XLSX, ODS and PPTX input, with a sheet picker and all-sheets export; JSON, CSV, TSV, YAML, XML, NDJSON, XLSX, ODS, PPTX, Markdown, SQL, HTML and Base64 output |
| Documents | Markdown, TXT, HTML, DOCX, PDF, EPUB, RTF and ODT input; DOCX, PDF, EPUB, RTF, ODT, PPTX, HTML, TXT and Markdown output |
| PDF toolkit | Merge PDFs and images, split by page or every N pages, extract a range, rotate selected pages, reorder pages, remove pages and turn images into a PDF — all locally, with page thumbnails |
| Audio | MP3, M4A, AAC, WAV, FLAC, AIFF, OGG and OPUS (ffmpeg.wasm) |
| Video | MP4, MOV, WebM, MKV and animated GIF (ffmpeg.wasm) |
| Subtitles | SRT, VTT, ASS/SSA, LRC and SBV in and out; plain-text transcripts |
| Fonts | TTF, OTF and WOFF2 in and out; WOFF2 compression and decompression; font family and style preview |
| Archives | ZIP, TAR, TAR.GZ and 7Z: inspect entries, extract, and repack between formats; gzip and un-gzip any file |
| Any file | SHA-256 / SHA-512 hashes, Base64 data URI, GZIP |
| Tools | Spreadsheet/text converter, 19-category unit converter with search, colour converter, conversion log |
| Workflow | Batch queue, per-file or batch conversion, progress bars, cancel, drag-and-drop, paste from clipboard, dark/light theme |

Workbook input lists every sheet. Choose one sheet, or choose All sheets for one workbook (XLSX/ODS), one slide deck (PPTX), or a ZIP with one file per sheet (the text formats). Empty sheets stay in workbook output and are skipped in ZIP/deck output. DOCX export writes real Word tables and embedded images, and imports use mammoth so headings, tables and images survive round trips. PDF import uses pdf.js; scanned PDFs without a text layer are reported as such (no OCR). The PDF toolkit keeps one ordered page list across every file you add. A range such as `1-3,5` selects pages in that current order for extract, rotate and split; merge and images-to-PDF use all pages. Up/down buttons reorder pages, and each page has its own rotate and remove control. Encrypted PDFs must be unlocked before they can be added, and one session holds up to 400 pages / 250 MB per file. EPUB, ODT and RTF import and export cover headings, paragraphs, tables (ODT/EPUB), lists and inline text; complex page layout is flattened. PPTX export builds editable slides from document headings, paragraphs, tables and images, or one data table per slide from CSV/JSON/XLSX input.

MIDI is parsed locally (Standard MIDI File format 0/1, tempo maps, running status, meta events) and rendered by a small oscillator synth. No soundfont, sample library or network request is needed. The visualiser draws each frame on a canvas, feeds the frames to ffmpeg.wasm as an image sequence, and yields to the browser between frames so the page stays responsive. Long MIDI files are limited to 180 seconds of audio and 30 seconds of video.

The unit converter has 19 categories: length, mass, area, volume, temperature, speed, time, energy, power, pressure, force, angle, data, frequency, flow, density, fuel use, illuminance and torque. It includes SI, US and imperial units, with a search box that filters across every category.

## Privacy

There is no backend, no analytics, no cookies and no account. Files never leave the tab; conversion history is text metadata kept in `localStorage` and can be cleared from the UI. Conversion engines load from public CDNs, so those requests are the only network traffic. Files are never sent anywhere: every engine reads the file through the browser File API.

Large or rare engines (HEIC decoder, AVIF encoder, WOFF2 codec, 7-Zip, PowerPoint writer, PDF writer) are loaded on demand with a dynamic import only when a conversion needs them. They are not part of the first page load.

## Offline use

Convert is an installable PWA. After the first online visit, a service worker caches the app shell and every conversion engine, so it opens and works offline. Use the browser's **Install** action (or **Add to Home Screen**) for a standalone window.

- Images, MIDI, data, documents, subtitles and hashing work fully offline after the first load.
- On-demand engines (HEIC, AVIF, WOFF2, 7-Zip, PowerPoint, PDF writer) are added to the service-worker cache when they first load, so they also work offline afterward.
- Audio/video and archive conversion with 7-Zip also need their first online run: ffmpeg's ~32 MB core and the 7-Zip WASM are cached then.
- Updates are fetched in the background on the next online load; a reload picks up a new version.

## Run locally

No build step, no dependencies. Serve the folder over HTTP (not `file://`) so the service worker and module-free scripts behave normally:

```sh
cd convert
python -m http.server 8000
# open http://localhost:8000/
```

Any static server works: `npx serve`, `php -S`, nginx, etc.

## Deploy

The app is plain static files. This repository is published with GitHub Pages from `main` at the repository root:

1. Push to `main`.
2. Pages rebuilds automatically (Settings → Pages → Source: Deploy from a branch → `main` / root).

Because all asset paths are relative, it also works from any subdirectory or static host without configuration.

## Project structure

```
index.html    app shell, panels and engine script tags
styles.css    design system, dark and light themes, responsive layout
app.js        detection, conversion pipelines, queue, tools and UI logic
sw.js         offline cache (shell + engines, runtime caching for fonts/ffmpeg core)
manifest.json PWA metadata
icon-*.png/svg app icons
```

## Engines

All client-side, loaded from jsDelivr and pinned by version:

- [JSZip](https://stuk.github.io/jszip/) — ZIP, EPUB, ODT and DOCX read/write
- [PapaParse](https://www.papaparse.com/) — CSV/TSV
- [SheetJS](https://sheetjs.com/) — XLSX and ODS
- [marked](https://marked.js.org/) — Markdown rendering
- [jsPDF](https://github.com/parallax/jsPDF) — PDF generation
- [mammoth](https://github.com/mwilliamson/mammoth.js) — DOCX import
- [pdf.js](https://mozilla.github.io/pdf.js/) — PDF text extraction, page counts and thumbnails
- [pdf-lib](https://pdf-lib.js.org/) — PDF merge, split, extract, rotate and image pages (on demand)
- [ffmpeg.wasm](https://ffmpegwasm.netlify.app/) — audio/video, MIDI encoding and MIDI video
- [heic-to](https://github.com/hoppergee/heic-to) — HEIC/HEIF decode (on demand)
- [@jsquash/avif](https://github.com/jamsinclair/jSquash) — AVIF encode fallback (on demand)
- [woff2-encoder](https://github.com/fontello/woff2-encoder) — WOFF2 compress/decompress (on demand)
- [7z-wasm](https://github.com/nnsee/7z-wasm) — 7Z archives (on demand)
- [PptxGenJS](https://gitbrent.github.io/PptxGenJS/) — PowerPoint export (on demand)
- [Lucide](https://lucide.dev/) — icons

## Known limits

- Audio/video depends on WebAssembly and SharedArrayBuffer availability; the ffmpeg core is a one-time ~32 MB download.
- Media conversion is best-effort for unusual codecs and very large files.
- DOCX/PDF export covers common structure (headings, paragraphs, lists, tables, images); complex Word/PDF layout is flattened.
- No OCR for scanned PDFs, and no RAW image decoding beyond what the browser provides.
- Encrypted PDFs must be unlocked first. The PDF toolkit holds up to 400 pages and takes PDF/image files up to 250 MB; very large jobs can be slow on low-memory devices.
- HEIC/HEIF **input** is supported by an on-demand WASM decoder. HEIC **output** is not: browsers have no HEIC encoder and the available WASM decoders are decode-only. Use AVIF or WebP for modern compressed images.
- PPTX import extracts text per slide. PPTX export writes editable slides with text, tables and images, but complex layouts are flattened. A large data table is limited to the first 9 columns and 240 rows; a document table is limited to 60 rows.
- OTF export repackages TrueType outlines with the `.otf` extension. Fonts with CFF outlines can go to OTF or WOFF2, but cannot be rebuilt as TTF.
- PPTX output, 7Z support and HEIC/AVIF/WOFF2 codecs are downloaded on first use, so the first conversion needs a network connection.
- Font WOFF2 compression is CPU-heavy for large fonts and runs on the main thread; the page may pause briefly on a very large font.
- Format support ultimately depends on the browser's Canvas encoders and WebAssembly support (current Chrome, Edge, Firefox and Safari).

## License

No license has been declared for this project.
