/* =============================================================================
   Convert — 100% client-side file & data converter
   -----------------------------------------------------------------------------
   Everything in this file runs in the visitor's browser. There is no backend,
   no upload endpoint, no telemetry. Bytes are read with the File API, processed
   in memory (canvas, ffmpeg.wasm, SheetJS, jsPDF, JSZip) and handed back as
   Blob downloads.
   ========================================================================== */

'use strict';

/* ---------------------------------- helpers -------------------------------- */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtBytes(bytes, digits = 1) {
  if (bytes == null || Number.isNaN(Number(bytes))) return '—';
  const n = Number(bytes);
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = clamp(Math.floor(Math.log(Math.abs(n)) / Math.log(1024)), 0, units.length - 1);
  const value = n / Math.pow(1024, i);
  const rounded = i === 0 || value >= 100 ? Math.round(value) : Number(value.toFixed(digits));
  return `${rounded} ${units[i]}`;
}

function fmtDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtNum(n) {
  if (!Number.isFinite(n)) return '';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e15 || abs < 1e-6) return n.toExponential(6).replace(/\.?0+e/, 'e');
  return String(Number(n.toPrecision(9)));
}

function extOf(name) {
  const clean = String(name || '');
  const base = clean.split(/[\\/]/).pop() || clean;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function baseName(name) {
  const clean = String(name || 'file');
  const file = clean.split(/[\\/]/).pop() || clean;
  const dot = file.lastIndexOf('.');
  return (dot > 0 ? file.slice(0, dot) : file) || 'file';
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function debounce(fn, wait = 180) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

function timeAgo(timestamp) {
  const diff = Math.max(0, Date.now() - Number(timestamp || 0));
  const minute = 60000;
  const hour = 3600000;
  const day = 86400000;
  if (diff < minute) return 'just now';
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < day * 7) return `${Math.floor(diff / day)}d ago`;
  return new Date(Number(timestamp)).toLocaleDateString();
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'download';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    try {
      window.lucide.createIcons({ attrs: { 'stroke-width': 1.9 } });
    } catch (_) {
      /* icons are decorative — never break the app over them */
    }
  }
}

async function copyText(text) {
  const value = String(text == null ? '' : text);
  if (!value) {
    toast('Nothing to copy yet', 'warn');
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    toast('Copied to clipboard', 'ok');
  } catch (_) {
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      toast(ok ? 'Copied to clipboard' : 'Copy blocked by the browser', ok ? 'ok' : 'err');
    } catch (err) {
      toast('Copy failed: ' + err.message, 'err');
    }
  }
}

function toast(message, kind = 'info') {
  const wrap = $('#toasts');
  if (!wrap) return;
  const glyph = { ok: '✓', err: '!', warn: '△', info: 'i' }[kind] || 'i';
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.innerHTML = `<span class="toast-ico">${glyph}</span><span>${escapeHtml(message)}</span>`;
  wrap.appendChild(node);
  const life = kind === 'err' ? 7000 : 4000;
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 240);
  }, life);
}

/* -------------------------------- constants -------------------------------- */

const HISTORY_KEY = 'convert.history.v1';
const MAX_FFMPEG_BYTES = 350 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const ALL_SHEETS = '__all__';
const MAX_PDF_BYTES = 250 * 1024 * 1024;
const MAX_PDF_PAGES = 400;
const PDF_THUMB_LIMIT = 36;

const CDN = {
  ffmpegWorker: 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/814.ffmpeg.js',
  ffmpegCore: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js',
  ffmpegWasm: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm',
  pdfWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
};

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'svg', 'ico', 'gif', 'avif', 'heic', 'heif']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'ogv', 'wmv', 'flv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'wma', 'aif', 'aiff', 'mid', 'midi']);
const DATA_EXTS = new Set(['csv', 'tsv', 'json', 'xlsx', 'xls', 'ods', 'yaml', 'yml', 'xml', 'ndjson', 'jsonl', 'pptx']);
const DOC_EXTS = new Set(['md', 'markdown', 'txt', 'html', 'htm', 'docx', 'pdf', 'epub', 'rtf', 'odt']);
const SUB_EXTS = new Set(['srt', 'vtt', 'ass', 'ssa', 'lrc', 'sbv']);
const FONT_EXTS = new Set(['ttf', 'otf', 'woff2']);
const ARCHIVE_EXTS = new Set(['zip', 'tar', '7z']);
const MIDI_EXTS = new Set(['mid', 'midi']);
const MAX_MIDI_BYTES = 8 * 1024 * 1024;
const MIDI_MAX_SECONDS = 180;
const MIDI_VIDEO_SECONDS = 30;
const MIDI_VIDEO_FPS = 15;

const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  gif: 'image/gif',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  json: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  md: 'text/markdown',
  yaml: 'text/yaml',
  xml: 'application/xml',
  ndjson: 'application/x-ndjson',
  sql: 'application/sql',
  html: 'text/html',
  txt: 'text/plain',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  epub: 'application/epub+zip',
  rtf: 'application/rtf',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  ass: 'text/x-ssa',
  ssa: 'text/x-ssa',
  lrc: 'text/plain',
  sbv: 'text/plain',
  targz: 'application/gzip',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff2: 'font/woff2',
  midi: 'audio/midi',
  mid: 'audio/midi',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aiff: 'audio/aiff',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  zip: 'application/zip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  gz: 'application/gzip',
  base64: 'text/plain',
  sha256: 'text/plain',
};

const OUT_EXT = { md: 'md', sql: 'sql', html: 'html', base64: 'txt', sha256: 'txt' };

const CATEGORY_ICON = {
  image: 'image',
  av: 'film',
  data: 'table',
  doc: 'file-text',
  archive: 'archive',
  compressed: 'archive',
  subtitle: 'captions',
  font: 'type',
  other: 'file',
};

const CATEGORY_LABEL = {
  image: 'Image',
  av: 'Media',
  data: 'Data',
  doc: 'Document',
  archive: 'Archive',
  compressed: 'Compressed',
  subtitle: 'Subtitle',
  font: 'Font',
  other: 'File',
};

const TARGETS = {
  image: [
    { id: 'png', label: 'PNG' },
    { id: 'jpg', label: 'JPG' },
    { id: 'webp', label: 'WEBP' },
    { id: 'ico', label: 'ICO' },
    { id: 'bmp', label: 'BMP' },
    { id: 'tiff', label: 'TIFF' },
    { id: 'avif', label: 'AVIF' },
    { id: 'svg', label: 'SVG' },
    { id: 'pdf', label: 'PDF' },
    { id: 'base64', label: 'Base64' },
    { id: 'gzip', label: 'GZIP' },
  ],
  data: [
    { id: 'json', label: 'JSON' },
    { id: 'csv', label: 'CSV' },
    { id: 'tsv', label: 'TSV' },
    { id: 'yaml', label: 'YAML' },
    { id: 'xml', label: 'XML' },
    { id: 'ndjson', label: 'NDJSON' },
    { id: 'xlsx', label: 'XLSX' },
    { id: 'ods', label: 'ODS' },
    { id: 'pptx', label: 'PPTX' },
    { id: 'md', label: 'MD TABLE' },
    { id: 'sql', label: 'SQL' },
    { id: 'html', label: 'HTML' },
    { id: 'gzip', label: 'GZIP' },
  ],
  doc: [
    { id: 'html', label: 'HTML' },
    { id: 'pdf', label: 'PDF' },
    { id: 'txt', label: 'TXT' },
    { id: 'docx', label: 'DOCX' },
    { id: 'odt', label: 'ODT' },
    { id: 'pptx', label: 'PPTX' },
    { id: 'epub', label: 'EPUB' },
    { id: 'rtf', label: 'RTF' },
    { id: 'md', label: 'MD' },
    { id: 'gzip', label: 'GZIP' },
  ],
  av: [
    { id: 'mp3', label: 'MP3' },
    { id: 'm4a', label: 'M4A' },
    { id: 'aac', label: 'AAC' },
    { id: 'wav', label: 'WAV' },
    { id: 'flac', label: 'FLAC' },
    { id: 'aiff', label: 'AIFF' },
    { id: 'ogg', label: 'OGG' },
    { id: 'opus', label: 'OPUS' },
    { id: 'mp4', label: 'MP4' },
    { id: 'mov', label: 'MOV' },
    { id: 'webm', label: 'WEBM' },
    { id: 'mkv', label: 'MKV' },
    { id: 'gif', label: 'GIF' },
    { id: 'gzip', label: 'GZIP' },
  ],
  archive: [
    { id: 'inspect', label: 'Inspect' },
    { id: 'zip', label: 'Re-ZIP' },
    { id: 'tar', label: 'TAR' },
    { id: 'targz', label: 'TAR.GZ' },
    { id: '7z', label: '7Z' },
    { id: 'gzip', label: 'GZIP' },
  ],
  subtitle: [
    { id: 'srt', label: 'SRT' },
    { id: 'vtt', label: 'VTT' },
    { id: 'ass', label: 'ASS' },
    { id: 'lrc', label: 'LRC' },
    { id: 'sbv', label: 'SBV' },
    { id: 'txt', label: 'TXT' },
    { id: 'gzip', label: 'GZIP' },
  ],
  font: [
    { id: 'ttf', label: 'TTF' },
    { id: 'otf', label: 'OTF' },
    { id: 'woff2', label: 'WOFF2' },
    { id: 'gzip', label: 'GZIP' },
  ],
  compressed: [
    { id: 'gunzip', label: 'Un-GZIP' },
    { id: 'sha256', label: 'SHA-256' },
    { id: 'base64', label: 'Base64' },
  ],
  other: [
    { id: 'sha256', label: 'SHA-256' },
    { id: 'base64', label: 'Base64' },
    { id: 'gzip', label: 'GZIP' },
  ],
};

const SAMPLE_JSON = JSON.stringify(
  [
    { id: 1, product: 'Aurora Desk Lamp', category: 'Lighting', price: 89.5, stock: 24, active: true },
    { id: 2, product: 'Slate Mechanical Keyboard', category: 'Peripherals', price: 149, stock: 8, active: true },
    { id: 3, product: 'Teal Cable Organiser', category: 'Accessories', price: 12.75, stock: 132, active: false },
    { id: 4, product: 'Navy Laptop Stand', category: 'Accessories', price: 54.2, stock: 41, active: true },
  ],
  null,
  2
);

const UNIT_GROUPS = {
  storage: { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 },
  duration: { ns: 1e-9, 'µs': 1e-6, ms: 1e-3, s: 1, min: 60, h: 3600, day: 86400 },
  frequency: { Hz: 1, kHz: 1e3, MHz: 1e6, GHz: 1e9, rpm: 1 / 60 },
};

/* symbol, label, factor to the category's base unit */
const UNIT_DEFS = {
  length: { label: 'Length', base: 'm', units: [
    ['nm', 'Nanometre', 1e-9], ['µm', 'Micrometre', 1e-6], ['mm', 'Millimetre', 0.001], ['cm', 'Centimetre', 0.01],
    ['m', 'Metre', 1], ['km', 'Kilometre', 1000], ['in', 'Inch', 0.0254], ['ft', 'Foot', 0.3048],
    ['yd', 'Yard', 0.9144], ['mi', 'Mile', 1609.344], ['nmi', 'Nautical mile', 1852],
  ] },
  mass: { label: 'Mass', base: 'kg', units: [
    ['mg', 'Milligram', 1e-6], ['g', 'Gram', 0.001], ['kg', 'Kilogram', 1], ['t', 'Metric ton', 1000],
    ['oz', 'Ounce', 0.028349523125], ['lb', 'Pound', 0.45359237], ['st', 'Stone', 6.35029318],
    ['US ton', 'US ton', 907.18474], ['UK ton', 'UK ton', 1016.0469088],
  ] },
  area: { label: 'Area', base: 'm²', units: [
    ['mm²', 'Square millimetre', 1e-6], ['cm²', 'Square centimetre', 1e-4], ['m²', 'Square metre', 1],
    ['ha', 'Hectare', 10000], ['km²', 'Square kilometre', 1e6], ['in²', 'Square inch', 0.00064516],
    ['ft²', 'Square foot', 0.09290304], ['yd²', 'Square yard', 0.83612736], ['acre', 'Acre', 4046.8564224],
    ['mi²', 'Square mile', 2589988.110336],
  ] },
  volume: { label: 'Volume', base: 'L', units: [
    ['mL', 'Millilitre', 0.001], ['cm³', 'Cubic centimetre', 0.001], ['L', 'Litre', 1], ['m³', 'Cubic metre', 1000],
    ['tsp', 'Teaspoon (US)', 0.00492892159375], ['tbsp', 'Tablespoon (US)', 0.01478676478125],
    ['fl oz', 'Fluid ounce (US)', 0.0295735295625], ['cup', 'Cup (US)', 0.2365882365],
    ['pt', 'Pint (US)', 0.473176473], ['qt', 'Quart (US)', 0.946352946], ['gal', 'Gallon (US)', 3.785411784],
    ['imp gal', 'Gallon (UK)', 4.54609],
  ] },
  temperature: { label: 'Temperature', base: '°C', special: 'temperature', units: [
    ['°C', 'Celsius', 1], ['°F', 'Fahrenheit', 1], ['K', 'Kelvin', 1], ['°R', 'Rankine', 1],
  ] },
  speed: { label: 'Speed', base: 'm/s', units: [
    ['m/s', 'Metre per second', 1], ['km/h', 'Kilometre per hour', 1 / 3.6], ['mph', 'Mile per hour', 0.44704],
    ['ft/s', 'Foot per second', 0.3048], ['kn', 'Knot', 0.514444444], ['Mach', 'Mach (sea level)', 340.29],
  ] },
  time: { label: 'Time', base: 's', units: [
    ['ns', 'Nanosecond', 1e-9], ['µs', 'Microsecond', 1e-6], ['ms', 'Millisecond', 1e-3], ['s', 'Second', 1],
    ['min', 'Minute', 60], ['h', 'Hour', 3600], ['day', 'Day', 86400], ['week', 'Week', 604800],
    ['month', 'Month (average)', 2629800], ['year', 'Year (365.25 d)', 31557600],
  ] },
  energy: { label: 'Energy', base: 'J', units: [
    ['J', 'Joule', 1], ['kJ', 'Kilojoule', 1000], ['MJ', 'Megajoule', 1e6], ['cal', 'Calorie', 4.184],
    ['kcal', 'Kilocalorie', 4184], ['Wh', 'Watt-hour', 3600], ['kWh', 'Kilowatt-hour', 3.6e6],
    ['BTU', 'British thermal unit', 1055.05585262], ['eV', 'Electronvolt', 1.602176634e-19],
    ['ft·lb', 'Foot-pound', 1.355817948],
  ] },
  power: { label: 'Power', base: 'W', units: [
    ['mW', 'Milliwatt', 0.001], ['W', 'Watt', 1], ['kW', 'Kilowatt', 1000], ['MW', 'Megawatt', 1e6],
    ['hp', 'Horsepower (mechanical)', 745.699871582], ['PS', 'Metric horsepower', 735.49875],
    ['BTU/h', 'BTU per hour', 0.29307107], ['ft·lb/s', 'Foot-pound per second', 1.355817948],
  ] },
  pressure: { label: 'Pressure', base: 'Pa', units: [
    ['Pa', 'Pascal', 1], ['kPa', 'Kilopascal', 1000], ['MPa', 'Megapascal', 1e6], ['bar', 'Bar', 1e5],
    ['mbar', 'Millibar', 100], ['psi', 'Pound per square inch', 6894.757293168],
    ['atm', 'Atmosphere', 101325], ['torr', 'Torr', 133.322368421], ['mmHg', 'Millimetre of mercury', 133.322387415],
    ['inHg', 'Inch of mercury', 3386.389],
  ] },
  force: { label: 'Force', base: 'N', units: [
    ['mN', 'Millinewton', 0.001], ['N', 'Newton', 1], ['kN', 'Kilonewton', 1000], ['dyn', 'Dyne', 1e-5],
    ['kgf', 'Kilogram-force', 9.80665], ['lbf', 'Pound-force', 4.4482216152605], ['ozf', 'Ounce-force', 0.2780138509538],
  ] },
  angle: { label: 'Angle', base: '°', units: [
    ['°', 'Degree', 1], ['rad', 'Radian', 57.295779513082], ['grad', 'Gradian', 0.9], ['turn', 'Turn', 360],
    ['arcmin', 'Arcminute', 1 / 60], ['arcsec', 'Arcsecond', 1 / 3600],
  ] },
  data: { label: 'Data', base: 'B', units: [
    ['bit', 'Bit', 0.125], ['B', 'Byte', 1], ['KB', 'Kilobyte (1000)', 1e3], ['MB', 'Megabyte (1000²)', 1e6],
    ['GB', 'Gigabyte (1000³)', 1e9], ['TB', 'Terabyte (1000⁴)', 1e12], ['KiB', 'Kibibyte', 1024],
    ['MiB', 'Mebibyte', 1024 ** 2], ['GiB', 'Gibibyte', 1024 ** 3], ['TiB', 'Tebibyte', 1024 ** 4],
  ] },
  frequency: { label: 'Frequency', base: 'Hz', units: [
    ['Hz', 'Hertz', 1], ['kHz', 'Kilohertz', 1e3], ['MHz', 'Megahertz', 1e6], ['GHz', 'Gigahertz', 1e9],
    ['rpm', 'Revolutions per minute', 1 / 60], ['BPM', 'Beats per minute', 1 / 60],
  ] },
  flow: { label: 'Flow', base: 'm³/s', units: [
    ['m³/s', 'Cubic metre per second', 1], ['L/s', 'Litre per second', 0.001],
    ['L/min', 'Litre per minute', 1 / 60000], ['m³/h', 'Cubic metre per hour', 1 / 3600],
    ['ft³/min', 'Cubic foot per minute', 0.0004719474432], ['gal/min', 'Gallon (US) per minute', 0.0000630901964],
  ] },
  density: { label: 'Density', base: 'kg/m³', units: [
    ['kg/m³', 'Kilogram per cubic metre', 1], ['g/cm³', 'Gram per cubic centimetre', 1000],
    ['g/mL', 'Gram per millilitre', 1000], ['kg/L', 'Kilogram per litre', 1000],
    ['lb/ft³', 'Pound per cubic foot', 16.01846337], ['lb/in³', 'Pound per cubic inch', 27679.90471],
    ['oz/gal', 'Ounce per US gallon', 7.489151707],
  ] },
  fuel: { label: 'Fuel use', base: 'L/100 km', special: 'fuel', units: [
    ['L/100 km', 'Litres per 100 km', 1], ['km/L', 'Kilometres per litre', 1],
    ['mpg (US)', 'Miles per gallon (US)', 1], ['mpg (UK)', 'Miles per gallon (UK)', 1],
  ] },
  illuminance: { label: 'Illuminance', base: 'lx', units: [
    ['lx', 'Lux', 1], ['fc', 'Foot-candle', 10.763910417], ['phot', 'Phot', 10000], ['nox', 'Nox', 0.001],
  ] },
  torque: { label: 'Torque', base: 'N·m', units: [
    ['dN·m', 'Decinewton metre', 0.1], ['N·m', 'Newton metre', 1], ['kN·m', 'Kilonewton metre', 1000],
    ['kgf·m', 'Kilogram-force metre', 9.80665], ['lbf·ft', 'Pound-force foot', 1.355817948],
    ['lbf·in', 'Pound-force inch', 0.112984829],
  ] },
};

/* ---------------------------------- state ---------------------------------- */

const state = {
  items: [],
  history: [],
  busy: false,
  currentId: null,
  logs: [],
  pretty: true,
  view: 'files',
  cancelRequested: false,
};

const pdfState = {
  sources: [],
  pages: [],
  busy: false,
  resultUrl: '',
};

/* =============================================================================
   FILE INTAKE
   ========================================================================== */

function detectCategory(file) {
  const ext = extOf(file.name);
  if (ext === 'gz' || ext === 'gzip') return 'compressed';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) return 'av';
  if (SUB_EXTS.has(ext)) return 'subtitle';
  if (FONT_EXTS.has(ext)) return 'font';
  if (DATA_EXTS.has(ext)) return 'data';
  if (DOC_EXTS.has(ext)) return 'doc';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';

  const type = String(file.type || '');
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/') || type.startsWith('audio/')) return 'av';
  if (type === 'application/json' || type === 'text/csv') return 'data';
  if (type.startsWith('text/')) return 'doc';
  if (type === 'application/zip' || type === 'application/x-zip-compressed') return 'archive';
  if (type === 'application/gzip' || type === 'application/x-gzip') return 'compressed';
  return 'other';
}

function defaultTarget(item) {
  switch (item.category) {
    case 'image':
      return 'png';
    case 'data':
      return item.ext === 'json' ? 'csv' : 'json';
    case 'doc':
      if (item.ext === 'pdf') return 'txt';
      if (item.ext === 'md' || item.ext === 'markdown') return 'html';
      if (item.ext === 'html' || item.ext === 'htm') return 'md';
      if (item.ext === 'epub' || item.ext === 'odt' || item.ext === 'rtf') return 'html';
      return 'pdf';
    case 'av':
      if (MIDI_EXTS.has(item.ext)) return 'wav';
      return AUDIO_EXTS.has(item.ext) ? 'mp3' : 'mp4';
    case 'archive':
      return 'inspect';
    case 'compressed':
      return 'gunzip';
    case 'subtitle':
      return item.ext === 'vtt' ? 'srt' : 'vtt';
    case 'font':
      return 'woff2';
    default:
      return 'sha256';
  }
}

function makeItem(file) {
  const ext = extOf(file.name) || 'bin';
  const category = detectCategory(file);
  const item = {
    id: uid(),
    file,
    name: file.name || `pasted-${Date.now()}.${ext}`,
    size: file.size,
    ext,
    category,
    target: null,
    status: 'queued',
    progress: 0,
    result: null,
    error: null,
    hash: null,
    meta: {},
    entries: null,
    sheets: null,
    sheet: null,
    mediaKind: MIDI_EXTS.has(ext) ? 'midi' : AUDIO_EXTS.has(ext) ? 'audio' : category === 'av' ? 'video' : null,
  };
  item.target = defaultTarget(item);
  return item;
}

function addFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  let added = 0;
  for (const file of files) {
    if (!file || !file.size) {
      toast(`${file && file.name ? file.name : 'A file'} is empty — skipped`, 'warn');
      continue;
    }
    if (file.size > 2 * 1024 ** 3) {
      toast(`${file.name} is larger than 2 GB and cannot be handled safely in a tab`, 'err');
      continue;
    }
    const item = makeItem(file);
    state.items.push(item);
    added += 1;
    probeMeta(item);
  }

  if (!added) return;
  switchView('files');
  renderQueue();
  toast(`${added} file${added > 1 ? 's' : ''} queued — pick an output format`, 'ok');
}

async function probeMeta(item) {
  try {
    if (item.category === 'image') {
      if (item.ext === 'svg') {
        const text = await item.file.text();
        const viewBox = /viewBox\s*=\s*["']([^"']+)["']/i.exec(text);
        if (viewBox) {
          const parts = viewBox[1].trim().split(/[\s,]+/).map(Number);
          if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
            item.meta.width = Math.round(parts[2]);
            item.meta.height = Math.round(parts[3]);
          }
        }
        if (!item.meta.width) {
          const width = /\swidth\s*=\s*["']([\d.]+)/i.exec(text);
          const height = /\sheight\s*=\s*["']([\d.]+)/i.exec(text);
          if (width) item.meta.width = Math.round(parseFloat(width[1]));
          if (height) item.meta.height = Math.round(parseFloat(height[1]));
        }
      } else if ('createImageBitmap' in window) {
        const bitmap = await createImageBitmap(item.file);
        item.meta.width = bitmap.width;
        item.meta.height = bitmap.height;
        if (typeof bitmap.close === 'function') bitmap.close();
      }
    } else if (isWorkbookItem(item)) {
      if (!window.XLSX) throw new Error('SheetJS is unavailable — check your connection and reload');
      const workbook = XLSX.read(await item.file.arrayBuffer(), { bookSheets: true });
      item.sheets = Array.isArray(workbook.SheetNames) ? workbook.SheetNames.slice() : [];
      if (item.sheets.length) {
        item.sheet = item.sheets[0];
        item.meta.sheets = item.sheets.length;
      }
    } else if (item.category === 'av' && MIDI_EXTS.has(item.ext)) {
      const midi = await parseMidi(item);
      item.meta.duration = midi.duration;
      item.meta.notes = midi.noteCount;
      item.meta.tracks = midi.tracks.length;
      item.meta.tempo = midi.tempoBpm;
      item.meta.instruments = midi.instruments.slice(0, 4).join(', ');
    } else if (item.category === 'av') {
      const url = URL.createObjectURL(item.file);
      const element = document.createElement(AUDIO_EXTS.has(item.ext) ? 'audio' : 'video');
      element.preload = 'metadata';
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const timer = setTimeout(finish, 5000);
        element.onloadedmetadata = () => {
          clearTimeout(timer);
          finish();
        };
        element.onerror = () => {
          clearTimeout(timer);
          finish();
        };
        element.src = url;
      });
      if (Number.isFinite(element.duration) && element.duration > 0) item.meta.duration = element.duration;
      if (element.videoWidth) {
        item.meta.width = element.videoWidth;
        item.meta.height = element.videoHeight;
        item.mediaKind = 'video';
      } else if (AUDIO_EXTS.has(item.ext)) {
        item.mediaKind = 'audio';
      }
      URL.revokeObjectURL(url);
    }
  } catch (_) {
    /* metadata is a nicety, not a requirement */
  }
  renderQueue();
}

/* =============================================================================
   QUEUE RENDERING
   ========================================================================== */

function metaLine(item) {
  const parts = [item.ext ? item.ext.toUpperCase() : 'FILE', fmtBytes(item.size)];
  if (item.meta.width && item.meta.height) parts.push(`${item.meta.width}×${item.meta.height}`);
  if (item.meta.duration) parts.push(fmtDuration(item.meta.duration));
  if (item.meta.notes) parts.push(`${item.meta.notes} notes`);
  if (item.meta.tracks) parts.push(`${item.meta.tracks} tracks`);
  if (item.meta.tempo) parts.push(`${Math.round(item.meta.tempo)} BPM`);
  if (item.meta.sheets) parts.push(`${item.meta.sheets} sheet${item.meta.sheets === 1 ? '' : 's'}`);
  return parts;
}

function targetsFor(item) {
  const targets = TARGETS[item.category] || TARGETS.other;
  if (item.mediaKind === 'midi') {
    return targets.filter((target) => ['wav', 'mp3', 'ogg', 'm4a', 'flac', 'opus', 'mp4', 'webm', 'gif'].includes(target.id));
  }
  return targets;
}

function targetLabel(item) {
  const target = targetsFor(item).find((entry) => entry.id === item.target);
  return target ? target.label : String(item.target || '').toUpperCase();
}

function renderQueue() {
  const section = $('#queueSection');
  const list = $('#queueList');
  if (!section || !list) return;

  const hasItems = state.items.length > 0;
  section.hidden = !hasItems;
  $('#optionsBar').hidden = !hasItems;

  if (!hasItems) {
    list.innerHTML = '';
    updateGlobalButtons();
    return;
  }

  list.innerHTML = state.items.map(fileCardHtml).join('');
  updateGlobalButtons();
  refreshIcons();
}

function fileCardHtml(item) {
  const targets = targetsFor(item);
  const done = item.status === 'done' && item.result;
  const classes = ['file-card', `cat-${item.category}`];
  if (done) classes.push('is-done');
  if (item.status === 'error') classes.push('is-error');

  const downloadButton = done && item.result && item.result.blob
    ? `<a class="btn btn-xs btn-teal" href="${item.result.url}" download="${escapeHtml(item.result.name)}"><i data-lucide="download"></i> Download</a>`
    : `<button class="btn btn-xs btn-primary" type="button" data-act="convert" ${state.busy ? 'disabled' : ''}><i data-lucide="zap"></i> Convert</button>`;

  const copyButton = done && item.result && item.result.text
    ? `<button class="btn btn-xs btn-ghost" type="button" data-act="copy-result"><i data-lucide="copy"></i> Copy</button>`
    : '';

  return `
    <article class="${classes.join(' ')}" data-id="${item.id}">
      <div class="fc-head">
        <div class="fc-badge"><i data-lucide="${CATEGORY_ICON[item.category] || 'file'}"></i></div>
        <div class="fc-title">
          <div class="fc-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
          <div class="fc-meta">
            <span class="cat-tag">${CATEGORY_LABEL[item.category] || 'File'}</span>
            ${metaLine(item).map((part) => `<span>${escapeHtml(part)}</span>`).join('')}
          </div>
        </div>
        <button class="icon-btn" type="button" data-act="remove" aria-label="Remove ${escapeHtml(item.name)}">
          <i data-lucide="x"></i>
        </button>
      </div>

      <div class="fc-targets">
        <span class="targets-label">Convert to</span>
        <div class="pills">
          ${targets.map((target) => `
            <button type="button" class="pill ${target.id === item.target ? 'is-active' : ''}"
              data-act="target" data-target="${target.id}">${target.label}</button>`).join('')}
        </div>
      </div>

      ${sheetPickerHtml(item)}
      ${statusBlock(item)}
      ${done ? resultBlock(item) : ''}
      ${item.hash ? hashBlock(item) : ''}

      <div class="fc-foot">
        <button class="link-btn" type="button" data-act="hash">
          <i data-lucide="fingerprint"></i> SHA-256 / SHA-512
        </button>
        <div class="fc-foot-actions">
          ${copyButton}
          ${downloadButton}
        </div>
      </div>
    </article>`;
}

function sheetPickerHtml(item) {
  if (!item.sheets || !item.sheets.length) return '';
  const all = item.sheet === ALL_SHEETS;
  let hint = '';
  if (['gzip', 'base64', 'sha256'].includes(item.target)) hint = 'This target uses the whole file, not one sheet';
  else if (all) {
    if (item.target === 'xlsx' || item.target === 'ods') hint = 'All sheets → one workbook';
    else if (item.target === 'pptx') hint = 'All sheets → one slide deck';
    else hint = 'All sheets → ZIP, one file per sheet';
  }
  return `
    <div class="fc-sheet">
      <label class="targets-label" for="sheet-${item.id}">Sheet</label>
      <select id="sheet-${item.id}" class="select fc-sheet-select" data-act="sheet" aria-label="Choose a sheet to convert">
        ${item.sheets.map((name) => `<option value="${escapeHtml(name)}" ${name === item.sheet ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
        ${item.sheets.length > 1 ? `<option value="${ALL_SHEETS}" ${all ? 'selected' : ''}>All sheets (${item.sheets.length})</option>` : ''}
      </select>
      ${hint ? `<span class="fc-sheet-hint">${escapeHtml(hint)}</span>` : ''}
    </div>`;
}

function statusBlock(item) {
  if (item.status === 'converting') {
    const label = targetLabel(item);
    return `
      <div class="fc-status is-working">
        <span class="dot"></span>
        <span data-status-text>Converting to ${escapeHtml(label)}${item.category === 'av' ? ' — ffmpeg is working locally' : ''}…</span>
        <button class="btn btn-xs btn-ghost fc-cancel" type="button" data-act="cancel">Cancel</button>
      </div>
      <div class="progress-wrap">
        <div class="progress"><span style="width:${clamp(item.progress, 0, 100)}%"></span></div>
        <span class="progress-label" data-progress-label>${Math.round(item.progress)}%</span>
      </div>`;
  }
  if (item.status === 'error') {
    return `<div class="fc-error"><i data-lucide="triangle-alert"></i><span>${escapeHtml(item.error || 'Conversion failed')}</span></div>`;
  }
  if (item.status === 'done') {
    return `<div class="fc-status"><span class="dot" style="background:#10b981"></span>Done${item.result && item.result.note ? ` · ${escapeHtml(item.result.note)}` : ` · ${escapeHtml(targetLabel(item))}`}</div>`;
  }
  return `<div class="fc-status"><span class="dot"></span>Ready — output set to ${escapeHtml(targetLabel(item))}</div>`;
}

function resultBlock(item) {
  const result = item.result;
  if (!result) return '';

  const saved = result.size != null && item.size ? Math.round((1 - result.size / item.size) * 100) : null;
  const parts = ['<div class="fc-result">'];

  if (result.size != null) {
    parts.push(`
      <div class="res-sizes">
        <span class="from">${fmtBytes(item.size)}</span>
        <i data-lucide="arrow-right"></i>
        <span class="to">${fmtBytes(result.size)}</span>
      </div>`);
  }

  if (saved !== null) {
    if (saved > 0) parts.push(`<span class="badge save">−${saved}% smaller</span>`);
    else if (saved < 0) parts.push(`<span class="badge grow">+${Math.abs(saved)}% larger</span>`);
    else parts.push('<span class="badge ghost">same size</span>');
  }

  if (result.note) parts.push(`<span class="res-note">${escapeHtml(result.note)}</span>`);
  parts.push(`<span class="badge ghost">${escapeHtml(String(item.target || '').toUpperCase())}</span>`);
  parts.push('</div>');

  if (result.kind === 'image' && result.url) {
    parts.push(`<div class="fc-preview"><img class="preview-thumb" src="${result.url}" alt="Preview of ${escapeHtml(result.name)}" loading="lazy" /></div>`);
  }

  if (result.previewHtml) {
    parts.push(`
      <details class="preview-details" ${item.category === 'doc' ? 'open' : ''}>
        <summary>Styled preview</summary>
        <div class="doc-preview md-preview">${result.previewHtml}</div>
      </details>`);
  }

  if (result.preview && !result.previewHtml && !(result.entries && result.entries.length)) {
    parts.push(`
      <details class="preview-details">
        <summary>Preview</summary>
        <pre class="preview-code">${escapeHtml(result.preview)}</pre>
      </details>`);
  }

  if (result.entries && result.entries.length) parts.push(zipEntriesHtml(item));

  return parts.join('');
}

function zipEntriesHtml(item) {
  const entries = (item.result && item.result.entries) || item.entries || [];
  if (!entries.length) return '';

  const rows = entries.map((entry, index) => `
    <div class="zip-row">
      <i data-lucide="file"></i>
      <span class="zip-name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</span>
      <span class="zip-size">${entry.size ? fmtBytes(entry.size) : '—'}</span>
      <button class="icon-btn" type="button" data-act="zip-entry" data-index="${index}" aria-label="Download ${escapeHtml(entry.name)}">
        <i data-lucide="download"></i>
      </button>
    </div>`).join('');

  return `
    <div class="zip-entries">${rows}</div>
    ${entries.length >= MAX_ZIP_ENTRIES ? `<div class="zip-note">Showing the first ${MAX_ZIP_ENTRIES} entries.</div>` : ''}
    <div class="fc-foot">
      <span class="res-note">${entries.length} extracted file${entries.length === 1 ? '' : 's'} available individually</span>
      <button class="btn btn-xs btn-ghost" type="button" data-act="extract-zip">
        <i data-lucide="archive"></i> Extract all (.zip)
      </button>
    </div>`;
}

function hashBlock(item) {
  if (!item.hash) return '';
  if (item.hash.loading) {
    return `<div class="hash-box"><div class="hash-row"><span class="hash-label">Hashing</span><span class="hash-value">computing SHA-256 &amp; SHA-512 locally…</span></div></div>`;
  }
  if (item.hash.error) {
    return `<div class="hash-box"><div class="hash-row"><span class="hash-label">Error</span><span class="hash-value">${escapeHtml(item.hash.error)}</span></div></div>`;
  }
  const copy = (algo) => `<button class="icon-btn" type="button" data-act="copy-hash" data-hash="${algo}" aria-label="Copy ${algo.toUpperCase()}"><i data-lucide="copy"></i></button>`;
  return `
    <div class="hash-box">
      <div class="hash-row">
        <span class="hash-label">SHA-256</span>
        <span class="hash-value" title="${item.hash.sha256}">${item.hash.sha256}</span>
        ${copy('sha256')}
      </div>
      <div class="hash-row">
        <span class="hash-label">SHA-512</span>
        <span class="hash-value" title="${item.hash.sha512}">${item.hash.sha512}</span>
        ${copy('sha512')}
      </div>
    </div>`;
}

function updateGlobalButtons() {
  const pending = state.items.filter((item) => item.status === 'queued' || item.status === 'error');
  const finished = state.items.filter((item) => item.result && item.result.blob);

  $('#queueCount').textContent = String(state.items.length);
  $('#convertAllLabel').textContent = state.busy ? 'Working…' : 'Convert all';
  $('#convertAll').disabled = state.busy || pending.length === 0;
  $('#clearQueue').disabled = state.busy;
  $('#zipOriginals').hidden = state.items.length < 2;
  $('#downloadZip').hidden = finished.length < 2;

  $('#queueSummary').textContent = state.busy
    ? 'Converting locally — ffmpeg jobs can take a while; keep this tab in the foreground.'
    : `${state.items.length} file${state.items.length === 1 ? '' : 's'} in the queue · ${finished.length} converted · nothing uploaded`;
}

function setItemProgress(item, percent) {
  item.progress = clamp(percent, 0, 100);
  const card = document.querySelector(`.file-card[data-id="${item.id}"]`);
  if (!card) return;
  const bar = card.querySelector('.progress > span');
  if (bar) bar.style.width = `${item.progress}%`;
  const label = card.querySelector('[data-progress-label]');
  if (label) label.textContent = `${Math.round(item.progress)}%`;
}

/* =============================================================================
   CONVERSION PIPELINE
   ========================================================================== */

async function convertAll() {
  if (state.busy) return;
  const queue = state.items.filter((item) => item.status !== 'done' && item.status !== 'converting');
  if (!queue.length) {
    toast('Everything in the queue is already converted', 'info');
    return;
  }

  state.busy = true;
  state.cancelRequested = false;
  updateGlobalButtons();
  renderQueue();

  let succeeded = 0;
  let failed = 0;
  let cancelled = false;

  for (const item of queue) {
    item.status = 'converting';
    item.error = null;
    item.result = null;
    item.progress = 0;
    renderQueue();

    try {
      const result = await runConversion(item);
      applyResult(item, result);
      succeeded += 1;
    } catch (err) {
      if (state.cancelRequested || /^Cancelled$/.test((err && err.message) || '')) {
        item.status = 'queued';
        item.error = null;
        item.result = null;
        item.progress = 0;
        cancelled = true;
        renderQueue();
        break;
      }
      console.error('[convert]', item.name, err);
      item.status = 'error';
      item.error = friendlyError(err);
      failed += 1;
      toast(`${item.name}: ${friendlyError(err)}`, 'err');
    }
    renderQueue();
  }

  state.busy = false;
  state.currentId = null;
  state.cancelRequested = false;
  renderQueue();

  if (cancelled) {
    toast('Conversion cancelled', 'info');
  } else if (succeeded) {
    toast(`${succeeded} file${succeeded === 1 ? '' : 's'} converted on this device${failed ? ` · ${failed} failed` : ''}`, 'ok');
  }
}

async function convertSingle(item) {
  if (state.busy) return;
  state.busy = true;
  state.cancelRequested = false;
  item.status = 'converting';
  item.error = null;
  item.result = null;
  item.progress = 0;
  renderQueue();
  try {
    const result = await runConversion(item);
    applyResult(item, result);
    toast(`${item.name} converted`, 'ok');
  } catch (err) {
    if (state.cancelRequested || /^Cancelled$/.test((err && err.message) || '')) {
      item.status = 'queued';
      item.progress = 0;
      toast('Conversion cancelled', 'info');
      return;
    }
    console.error('[convert]', item.name, err);
    item.status = 'error';
    item.error = friendlyError(err);
    toast(`${item.name}: ${friendlyError(err)}`, 'err');
  } finally {
    state.busy = false;
    state.currentId = null;
    state.cancelRequested = false;
    renderQueue();
  }
}

function friendlyError(err) {
  const message = (err && err.message) || String(err) || 'Unknown error';
  if (/memory|allocat|out of bounds|Cannot enlarge/i.test(message)) {
    return `${message} — the tab ran out of memory. Try a smaller file or lower resolution.`;
  }
  return message;
}

async function runConversion(item) {
  const target = item.target;
  if (!target) throw new Error('Pick an output format first');

  if (target === 'sha256') {
    const hashes = await computeHashes(item.file);
    item.hash = hashes;
    const text = `SHA-256  ${hashes.sha256}\nSHA-512  ${hashes.sha512}\nFile     ${item.name}\nSize     ${item.size} bytes\n`;
    return {
      blob: new Blob([text], { type: 'text/plain' }),
      name: `${baseName(item.name)}.hashes.txt`,
      kind: 'text',
      text,
      preview: text,
    };
  }

  if (target === 'base64') return base64Result(item);
  if (target === 'gzip') return gzipResult(item);

  switch (item.category) {
    case 'image':
      return convertImage(item, target);
    case 'data':
      return convertData(item, target);
    case 'doc':
      return convertDoc(item, target);
    case 'av':
      return convertAV(item, target);
    case 'archive':
      return convertArchive(item, target);
    case 'compressed':
      return convertCompressed(item, target);
    case 'subtitle':
      return convertSubtitle(item, target);
    case 'font':
      return convertFont(item, target);
    default:
      return base64Result(item);
  }
}

function applyResult(item, result) {
  item.result = result;
  if (result.blob) result.url = URL.createObjectURL(result.blob);
  item.status = 'done';
  item.progress = 100;

  if (result.blob) {
    pushHistory({
      id: uid(),
      name: result.name,
      from: (item.ext || 'file').toUpperCase(),
      to: String(item.target || '').toUpperCase(),
      inSize: item.size,
      outSize: result.size,
      at: Date.now(),
    });

    const auto = $('#autoDownload');
    if (auto && auto.checked) {
      setTimeout(() => downloadBlob(result.blob, result.name), 250);
    }
  }
}

async function computeHashes(file) {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error('Web Crypto is unavailable — open the page over HTTPS or localhost');
  }
  const buffer = await file.arrayBuffer();
  const [sha256, sha512] = await Promise.all([
    crypto.subtle.digest('SHA-256', buffer),
    crypto.subtle.digest('SHA-512', buffer),
  ]);
  const toHex = (value) => Array.from(new Uint8Array(value)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return { sha256: toHex(sha256), sha512: toHex(sha512) };
}

async function computeHashesForItem(item) {
  item.hash = { loading: true };
  renderQueue();
  try {
    item.hash = await computeHashes(item.file);
    toast('SHA-256 & SHA-512 computed locally', 'ok');
  } catch (err) {
    item.hash = { error: err.message || 'Hash failed' };
    toast(err.message || 'Hash failed', 'err');
  }
  renderQueue();
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('The browser could not read this file'));
    reader.readAsDataURL(file);
  });
}

async function base64Result(item) {
  const dataUrl = await fileToDataUrl(item.file);
  const text = `# ${item.name}\n# ${fmtBytes(item.size)} · ${item.file.type || 'application/octet-stream'}\n# Base64 data URI, generated in the browser\n${dataUrl}\n`;
  const blob = new Blob([text], { type: 'text/plain' });
  return {
    blob,
    name: `${baseName(item.name)}.base64.txt`,
    size: blob.size,
    kind: 'text',
    text,
    preview: text.slice(0, 1400),
  };
}

function uniqueName(name, used) {
  const candidate = String(name || 'file');
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  const dot = candidate.lastIndexOf('.');
  const stem = dot > 0 ? candidate.slice(0, dot) : candidate;
  const ext = dot > 0 ? candidate.slice(dot) : '';
  let index = 2;
  let next = `${stem}-${index}${ext}`;
  while (used.has(next)) {
    index += 1;
    next = `${stem}-${index}${ext}`;
  }
  used.add(next);
  return next;
}

async function bundleZip(kind) {
  if (!window.JSZip) {
    toast('JSZip is unavailable — check your connection and reload', 'err');
    return;
  }
  const source = kind === 'originals'
    ? state.items.map((item) => ({ blob: item.file, name: item.name }))
    : state.items.filter((item) => item.result && item.result.blob).map((item) => ({ blob: item.result.blob, name: item.result.name }));

  if (!source.length) {
    toast('Nothing to bundle yet', 'warn');
    return;
  }

  try {
    const zip = new JSZip();
    const used = new Set();
    for (const entry of source) zip.file(uniqueName(entry.name, used), entry.blob);
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    downloadBlob(blob, `convert-${kind === 'originals' ? 'originals' : 'results'}-${stamp()}.zip`);
    toast(`${source.length} files bundled into one ZIP`, 'ok');
  } catch (err) {
    toast('Could not build the ZIP: ' + err.message, 'err');
  }
}

function removeItem(item) {
  if (state.busy) {
    toast('Wait for the current conversion to finish', 'warn');
    return;
  }
  if (item.result && item.result.url) URL.revokeObjectURL(item.result.url);
  state.items = state.items.filter((candidate) => candidate.id !== item.id);
  renderQueue();
}

/* =============================================================================
   IMAGE CONVERSION (Canvas API)
   ========================================================================== */

function imageOptions() {
  const qualityInput = $('#quality');
  const widthInput = $('#maxWidth');
  const quality = clamp(Number(qualityInput ? qualityInput.value : 92) || 92, 10, 100) / 100;
  const maxWidth = Math.max(0, Number(widthInput ? widthInput.value : 0) || 0);
  return { quality, maxWidth };
}

function loadHtmlImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('The browser could not decode this image'));
    image.src = url;
  });
}

async function drawImageToCanvas(file, maxWidth, extHint) {
  const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
  const extension = String(extHint || extOf(file.name)).toLowerCase();
  let width = 0;
  let height = 0;
  let draw = null;
  let cleanup = null;

  if (isSvg) {
    let text = '';
    try {
      text = await file.text();
    } catch (_) {
      text = '';
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    const image = await loadHtmlImage(url);
    width = image.naturalWidth || 0;
    height = image.naturalHeight || 0;

    if ((!width || !height) && text) {
      const viewBox = /viewBox\s*=\s*["']([^"']+)["']/i.exec(text);
      if (viewBox) {
        const parts = viewBox[1].trim().split(/[\s,]+/).map(Number);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
          width = parts[2];
          height = parts[3];
        }
      }
      const widthAttr = /\swidth\s*=\s*["']([\d.]+)/i.exec(text);
      const heightAttr = /\sheight\s*=\s*["']([\d.]+)/i.exec(text);
      if (!width && widthAttr) width = parseFloat(widthAttr[1]);
      if (!height && heightAttr) height = parseFloat(heightAttr[1]);
    }

    if (!width || !height) {
      width = 1024;
      height = 1024;
    }
    draw = (ctx, w, h) => ctx.drawImage(image, 0, 0, w, h);
    cleanup = () => URL.revokeObjectURL(url);
  } else {
    if (!('createImageBitmap' in window)) {
      throw new Error('This browser cannot decode images into a canvas');
    }
    let bitmap;
    try {
      if (extension === 'heic' || extension === 'heif') {
        const heicTo = await loadHeicEngine();
        bitmap = await heicTo({ blob: file, type: 'bitmap' });
      } else {
        bitmap = await createImageBitmap(file);
      }
    } catch (err) {
      const detail = err && err.message ? ` (${err.message})` : '';
      throw new Error(`Could not decode ${file.name}${detail} — HEIC/RAW and some ICO files need the on-demand decoder`);
    }
    width = bitmap.width;
    height = bitmap.height;
    draw = (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h);
    cleanup = () => {
      if (typeof bitmap.close === 'function') bitmap.close();
    };
  }

  if (maxWidth && width > maxWidth) {
    height = Math.round((height * maxWidth) / width);
    width = maxWidth;
  }

  const limit = 8192;
  if (width > limit || height > limit) {
    const scale = Math.min(limit / width, limit / height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  width = Math.max(1, Math.round(width));
  height = Math.max(1, Math.round(height));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  draw(ctx, width, height);
  if (cleanup) cleanup();
  return canvas;
}

function flattenCanvas(canvas) {
  const flat = document.createElement('canvas');
  flat.width = canvas.width;
  flat.height = canvas.height;
  const ctx = flat.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(canvas, 0, 0);
  return flat;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error(`This browser could not encode ${type}`));
        return;
      }
      if (blob.type && blob.type !== type) {
        reject(new Error(`${type.replace('image/', '').toUpperCase()} export is not supported by this browser — try PNG or JPG`));
        return;
      }
      resolve(blob);
    }, type, quality);
  });
}

function canvasToBmp(canvas) {
  const width = canvas.width;
  const height = canvas.height;
  const ctx = canvas.getContext('2d');
  const pixels = ctx.getImageData(0, 0, width, height).data;
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelSize = rowSize * height;
  const fileSize = 54 + pixelSize;
  const buffer = new ArrayBuffer(fileSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setUint8(0, 0x42);
  view.setUint8(1, 0x4d);
  view.setUint32(2, fileSize, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelSize, true);
  view.setUint32(38, 2835, true);
  view.setUint32(42, 2835, true);

  for (let y = height - 1; y >= 0; y -= 1) {
    let offset = 54 + (height - 1 - y) * rowSize;
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      bytes[offset] = pixels[index + 2];
      bytes[offset + 1] = pixels[index + 1];
      bytes[offset + 2] = pixels[index];
      offset += 3;
    }
  }

  return new Blob([buffer], { type: 'image/bmp' });
}

function canvasToTiff(canvas) {
  const width = canvas.width;
  const height = canvas.height;
  const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const dataSize = width * height * 3;
  const ifdOffset = 8;
  const entryCount = 12;
  const ifdSize = 2 + entryCount * 12 + 4;
  const bitsOffset = ifdOffset + ifdSize;
  const xResOffset = bitsOffset + 6;
  const yResOffset = xResOffset + 8;
  const pixelOffset = yResOffset + 8;
  const buffer = new ArrayBuffer(pixelOffset + dataSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setUint8(0, 0x49);
  view.setUint8(1, 0x49);
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);
  view.setUint16(ifdOffset, entryCount, true);

  let offset = ifdOffset + 2;
  const entry = (tag, type, count, value) => {
    view.setUint16(offset, tag, true);
    view.setUint16(offset + 2, type, true);
    view.setUint32(offset + 4, count, true);
    if (type === 3 && count === 1) view.setUint16(offset + 8, value, true);
    else view.setUint32(offset + 8, value, true);
    offset += 12;
  };

  entry(256, 4, 1, width);
  entry(257, 4, 1, height);
  entry(258, 3, 3, bitsOffset);
  entry(259, 3, 1, 1);
  entry(262, 3, 1, 2);
  entry(273, 4, 1, pixelOffset);
  entry(277, 3, 1, 3);
  entry(278, 4, 1, height);
  entry(279, 4, 1, dataSize);
  entry(282, 5, 1, xResOffset);
  entry(283, 5, 1, yResOffset);
  entry(296, 3, 1, 2);
  view.setUint32(offset, 0, true);

  view.setUint16(bitsOffset, 8, true);
  view.setUint16(bitsOffset + 2, 8, true);
  view.setUint16(bitsOffset + 4, 8, true);
  view.setUint32(xResOffset, 72, true);
  view.setUint32(xResOffset + 4, 1, true);
  view.setUint32(yResOffset, 72, true);
  view.setUint32(yResOffset + 4, 1, true);

  let cursor = pixelOffset;
  for (let index = 0; index < pixels.length; index += 4) {
    bytes[cursor] = pixels[index];
    bytes[cursor + 1] = pixels[index + 1];
    bytes[cursor + 2] = pixels[index + 2];
    cursor += 3;
  }

  return new Blob([buffer], { type: 'image/tiff' });
}

function pngToIco(pngBytes, width, height) {
  const header = new Uint8Array(6);
  const headerView = new DataView(header.buffer);
  headerView.setUint16(2, 1, true);
  headerView.setUint16(4, 1, true);

  const directory = new Uint8Array(16);
  const dirView = new DataView(directory.buffer);
  dirView.setUint8(0, width >= 256 ? 0 : width);
  dirView.setUint8(1, height >= 256 ? 0 : height);
  dirView.setUint8(2, 0);
  dirView.setUint8(3, 0);
  dirView.setUint16(4, 1, true);
  dirView.setUint16(6, 32, true);
  dirView.setUint32(8, pngBytes.length, true);
  dirView.setUint32(12, 6 + 16, true);

  return new Blob([header, directory, pngBytes], { type: 'image/x-icon' });
}

function canvasToPdf(canvas) {
  const JsPdf = window.jspdf && window.jspdf.jsPDF;
  if (!JsPdf) throw new Error('jsPDF is unavailable — check your connection and reload');
  const landscape = canvas.width > canvas.height;
  const pdf = new JsPdf({ orientation: landscape ? 'landscape' : 'portrait', unit: 'pt', format: 'a4', compress: true });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 24;
  const scale = Math.min((pageWidth - margin * 2) / canvas.width, (pageHeight - margin * 2) / canvas.height);
  const drawWidth = canvas.width * scale;
  const drawHeight = canvas.height * scale;
  const data = canvas.toDataURL('image/jpeg', 0.92);
  pdf.addImage(data, 'JPEG', (pageWidth - drawWidth) / 2, (pageHeight - drawHeight) / 2, drawWidth, drawHeight, undefined, 'FAST');
  return pdf.output('blob');
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read the converted image'));
    reader.readAsDataURL(blob);
  });
}

function imageResult(blob, name, canvas) {
  return {
    blob,
    name,
    size: blob.size,
    kind: 'image',
    width: canvas ? canvas.width : null,
    height: canvas ? canvas.height : null,
  };
}

async function convertImage(item, target) {
  const { quality, maxWidth } = imageOptions();
  const canvas = await drawImageToCanvas(item.file, maxWidth, item.ext);
  const base = baseName(item.name);

  switch (target) {
    case 'png':
      return imageResult(await canvasToBlob(canvas, 'image/png'), `${base}.png`, canvas);

    case 'jpg':
      return imageResult(await canvasToBlob(flattenCanvas(canvas), 'image/jpeg', quality), `${base}.jpg`, canvas);

    case 'webp':
      return imageResult(await canvasToBlob(canvas, 'image/webp', quality), `${base}.webp`, canvas);

    case 'bmp':
      return imageResult(canvasToBmp(flattenCanvas(canvas)), `${base}.bmp`, canvas);

    case 'tiff':
      return imageResult(canvasToTiff(flattenCanvas(canvas)), `${base}.tiff`, canvas);

    case 'avif':
      return imageResult(await encodeAvif(canvas, quality), `${base}.avif`, canvas);

    case 'svg': {
      const png = await canvasToBlob(canvas, 'image/png');
      const dataUrl = await blobToDataUrl(png);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${canvas.width} ${canvas.height}"><image width="${canvas.width}" height="${canvas.height}" href="${dataUrl}"/></svg>`;
      const blob = new Blob([svg], { type: 'image/svg+xml' });
      return imageResult(blob, `${base}.svg`, canvas);
    }

    case 'ico': {
      const size = 256;
      const icon = document.createElement('canvas');
      icon.width = size;
      icon.height = size;
      const ctx = icon.getContext('2d');
      const scale = Math.min(size / canvas.width, size / canvas.height);
      const drawWidth = Math.max(1, Math.round(canvas.width * scale));
      const drawHeight = Math.max(1, Math.round(canvas.height * scale));
      ctx.drawImage(canvas, Math.round((size - drawWidth) / 2), Math.round((size - drawHeight) / 2), drawWidth, drawHeight);
      const pngBlob = await canvasToBlob(icon, 'image/png');
      const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
      return imageResult(pngToIco(pngBytes, size, size), `${base}.ico`, icon);
    }

    case 'pdf': {
      const blob = canvasToPdf(flattenCanvas(canvas));
      return { blob, name: `${base}.pdf`, size: blob.size, kind: 'image', width: canvas.width, height: canvas.height };
    }

    case 'base64': {
      const dataUrl = canvas.toDataURL('image/png');
      const text = `# ${item.name}\n# ${fmtBytes(item.size)} · converted to a PNG data URI\n${dataUrl}\n`;
      const blob = new Blob([text], { type: 'text/plain' });
      return { blob, name: `${base}.base64.txt`, size: blob.size, kind: 'text', text, preview: text.slice(0, 1200) };
    }

    default:
      throw new Error(`Unsupported image target: ${target}`);
  }
}

/* =============================================================================
   DATA / SPREADSHEET CONVERSION
   ========================================================================== */

function normalizeRows(rows) {
  const clean = rows.filter((row) => row && typeof row === 'object' && !Array.isArray(row));
  const fields = [];
  for (const row of clean) {
    for (const key of Object.keys(row)) {
      if (!fields.includes(key)) fields.push(key);
    }
  }
  return { rows: clean, fields };
}

function flattenRow(row) {
  const result = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) result[key] = '';
    else if (typeof value === 'object') result[key] = JSON.stringify(value);
    else result[key] = value;
  }
  return result;
}

function normalizeJson(value) {
  let rows;
  if (Array.isArray(value)) {
    rows = value;
  } else if (value && typeof value === 'object') {
    const nestedArrays = Object.values(value).filter((entry) => Array.isArray(entry));
    if (nestedArrays.length === 1 && nestedArrays[0].length && typeof nestedArrays[0][0] === 'object' && !Array.isArray(nestedArrays[0][0])) {
      rows = nestedArrays[0];
    } else {
      rows = [value];
    }
  } else {
    rows = [{ value }];
  }
  const normalized = rows.map((row) => (row && typeof row === 'object' && !Array.isArray(row) ? flattenRow(row) : { value: row }));
  return normalizeRows(normalized);
}

function isWorkbookItem(item) {
  return Boolean(item && item.category === 'data' && ['xlsx', 'xls', 'ods'].includes(item.ext));
}

async function readTable(item) {
  if (!window.Papa) throw new Error('PapaParse is unavailable — check your connection and reload');
  const ext = item.ext;

  if (ext === 'csv' || ext === 'tsv') {
    const text = await item.file.text();
    const parsed = Papa.parse(text.trim(), {
      header: true,
      skipEmptyLines: 'greedy',
      delimiter: ext === 'tsv' ? '\t' : undefined,
    });
    if (parsed.errors && parsed.errors.length && !parsed.data.length) {
      throw new Error('CSV parse error: ' + parsed.errors[0].message);
    }
    return normalizeRows(parsed.data.map(flattenRow));
  }

  if (ext === 'json') {
    const text = await item.file.text();
    let value;
    try {
      value = JSON.parse(text);
    } catch (err) {
      throw new Error('Invalid JSON: ' + err.message);
    }
    return normalizeJson(value);
  }

  if (ext === 'yaml' || ext === 'yml') {
    return normalizeJson(parseYaml(await item.file.text()));
  }

  if (ext === 'xml') {
    return normalizeJson(parseXml(await item.file.text()));
  }

  if (ext === 'ndjson' || ext === 'jsonl') {
    const lines = (await item.file.text()).split(/\r?\n/).filter((line) => line.trim());
    if (!lines.length) throw new Error('This NDJSON file has no records');
    const rows = lines.map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid NDJSON on line ${index + 1}: ${err.message}`);
      }
    });
    return normalizeJson(rows);
  }

  if (ext === 'pptx') {
    if (!window.JSZip) throw new Error('JSZip is unavailable — PPTX import needs it');
    const zip = await JSZip.loadAsync(await item.file.arrayBuffer());
    const slides = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => Number((a.match(/(\d+)\.xml$/) || [])[1]) - Number((b.match(/(\d+)\.xml$/) || [])[1]));
    if (!slides.length) throw new Error('This PPTX file has no slides');
    const rows = [];
    for (const name of slides) {
      const xml = new DOMParser().parseFromString(await zip.file(name).async('string'), 'application/xml');
      const text = Array.from(xml.getElementsByTagNameNS('*', 't')).map((node) => node.textContent.trim()).filter(Boolean).join(' ');
      if (text) rows.push({ slide: Number((name.match(/(\d+)\.xml$/) || [])[1]), text });
    }
    if (!rows.length) throw new Error('This presentation has no text to extract');
    return normalizeRows(rows);
  }

  if (ext === 'xlsx' || ext === 'xls' || ext === 'ods') {
    if (!window.XLSX) throw new Error('SheetJS is unavailable — check your connection and reload');
    const workbook = XLSX.read(await item.file.arrayBuffer());
    if (!workbook.SheetNames.length) throw new Error('This workbook contains no sheets');
    const sheetName = workbook.SheetNames.includes(item.sheet) ? item.sheet : workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = sheet ? XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false }) : [];
    return normalizeRows(rows);
  }

  throw new Error('Unsupported spreadsheet format');
}

async function readWorkbookTables(item) {
  if (!window.XLSX) throw new Error('SheetJS is unavailable — check your connection and reload');
  const workbook = XLSX.read(await item.file.arrayBuffer());
  const names = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
  if (!names.length) throw new Error('This workbook contains no sheets');

  if (!item.sheets || !item.sheets.length) {
    item.sheets = names.slice();
    item.meta.sheets = names.length;
    item.sheet = names[0];
    if (names.length > 1) {
      renderQueue();
      throw new Error('This workbook has several sheets — choose a sheet or All sheets, then convert again');
    }
  }

  const selected = item.sheet === ALL_SHEETS ? names : [names.includes(item.sheet) ? item.sheet : names[0]];
  return selected.map((name) => {
    const worksheet = workbook.Sheets[name];
    const rows = worksheet ? XLSX.utils.sheet_to_json(worksheet, { defval: '', raw: false }) : [];
    const table = normalizeRows(rows);
    return { name, rows: table.rows, fields: table.fields };
  });
}

async function readTables(item) {
  if (isWorkbookItem(item)) return readWorkbookTables(item);
  const table = await readTable(item);
  return [{ name: baseName(item.name), rows: table.rows, fields: table.fields }];
}

function rowsToCsv(rows, fields, delimiter) {
  const matrix = [fields, ...rows.map((row) => fields.map((field) => (row[field] == null ? '' : row[field])))];
  if (window.Papa) return Papa.unparse(matrix, { delimiter });
  return matrix.map((row) => row.map((value) => {
    const text = String(value == null ? '' : value);
    return /[",\n\r]/.test(text) || text.includes(delimiter) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(delimiter)).join('\r\n');
}

function rowsToMarkdown(rows, fields) {
  const escapeCell = (value) => String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const header = `| ${fields.map(escapeCell).join(' | ')} |`;
  const divider = `| ${fields.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${fields.map((field) => escapeCell(row[field])).join(' | ')} |`);
  return [header, divider, ...body].join('\n');
}

function rowsToSql(rows, fields, tableName) {
  const ident = (name) => '`' + String(name).replace(/`/g, '``') + '`';
  const literal = (value) => {
    if (value === null || value === undefined || value === '') return 'NULL';
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'boolean') return value ? '1' : '0';
    return `'${String(value).replace(/'/g, "''")}'`;
  };
  const columns = fields.map(ident).join(', ');
  return rows.map((row) => `INSERT INTO ${ident(tableName)} (${columns}) VALUES (${fields.map((field) => literal(row[field])).join(', ')});`).join('\n');
}

function rowsToHtml(rows, fields, title) {
  const head = fields.map((field) => `<th>${escapeHtml(field)}</th>`).join('');
  const body = rows.map((row) => `<tr>${fields.map((field) => `<td>${escapeHtml(row[field])}</td>`).join('')}</tr>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 40px auto; max-width: 1000px; padding: 0 18px; background:#fff; color:#0f172a;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
  h1 { font-size: 1.4rem; margin-bottom: 14px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; vertical-align: top; }
  th { background: #eef2ff; font-weight: 600; }
  tr:nth-child(even) td { background: #f8fafc; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<table>
<thead><tr>${head}</tr></thead>
<tbody>
${body}
</tbody>
</table>
</body>
</html>`;
}

function xmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeXmlTag(name) {
  const tag = String(name || '').trim().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[^A-Za-z_]+/, '');
  return (tag || 'item').slice(0, 64);
}

function coerceXmlValue(text) {
  const value = String(text == null ? '' : text).trim();
  if (!value) return '';
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/^(true|false)$/i.test(value)) return /^true$/i.test(value);
  return value;
}

function xmlNodeToValue(node) {
  const result = {};
  for (const attribute of Array.from(node.attributes || [])) result[attribute.name] = coerceXmlValue(attribute.value);
  const children = Array.from(node.children || []);
  if (!children.length) {
    const text = coerceXmlValue(node.textContent);
    if (!Object.keys(result).length) return text;
    if (text !== '') result['#text'] = text;
    return result;
  }
  const groups = {};
  for (const child of children) {
    const key = child.tagName;
    (groups[key] = groups[key] || []).push(xmlNodeToValue(child));
  }
  for (const [key, values] of Object.entries(groups)) result[key] = values.length === 1 ? values[0] : values;
  return result;
}

function parseXml(text) {
  const doc = new DOMParser().parseFromString(String(text || ''), 'application/xml');
  const failure = doc.getElementsByTagName('parsererror')[0];
  if (failure) {
    throw new Error('Invalid XML: ' + (failure.textContent || 'could not parse the document').replace(/\s+/g, ' ').trim().slice(0, 120));
  }
  if (!doc.documentElement) throw new Error('This XML document is empty');
  return xmlNodeToValue(doc.documentElement);
}

function rowsToXml(rows, fields, title) {
  const root = safeXmlTag(slugify(title) || 'data');
  const body = rows.map((row) => {
    const cells = fields.map((field) => `    <${safeXmlTag(field)}>${xmlEscape(row[field])}</${safeXmlTag(field)}>`).join('\n');
    return `  <row>\n${cells}\n  </row>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}>\n${body}\n</${root}>\n`;
}

function valueToXml(value, rootName = 'data') {
  const root = safeXmlTag(rootName);
  const render = (name, entry, depth) => {
    const pad = '  '.repeat(depth);
    const tag = safeXmlTag(name);
    if (Array.isArray(entry)) {
      if (!entry.length) return `${pad}<${tag}/>`;
      return entry.map((item) => render(name, item, depth)).join('\n');
    }
    if (entry && typeof entry === 'object') {
      const inner = Object.entries(entry).map(([key, nested]) => render(key, nested, depth + 1)).join('\n');
      return `${pad}<${tag}>\n${inner}\n${pad}</${tag}>`;
    }
    return `${pad}<${tag}>${xmlEscape(entry)}</${tag}>`;
  };
  const body = Array.isArray(value)
    ? value.map((entry) => render('item', entry, 0)).join('\n')
    : value && typeof value === 'object'
      ? Object.entries(value).map(([key, entry]) => render(key, entry, 0)).join('\n')
      : render('value', value, 0);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}>\n${body}\n</${root}>\n`;
}

function safeSheetFile(value) {
  return String(value || 'sheet')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'sheet';
}

function uniqueSheetName(value, used) {
  const clean = String(value || 'Sheet')
    .replace(/[\[\]:*?\/\\]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31) || 'Sheet';
  let name = clean;
  let index = 2;
  while (used.has(name.toLowerCase())) {
    const suffix = ` (${index})`;
    name = clean.slice(0, 31 - suffix.length) + suffix;
    index += 1;
  }
  used.add(name.toLowerCase());
  return name;
}

function dataTextFor(rows, fields, target, label) {
  const title = label || 'data';
  if (target === 'json') return JSON.stringify(rows, null, 2);
  if (target === 'csv') return rowsToCsv(rows, fields, ',');
  if (target === 'tsv') return rowsToCsv(rows, fields, '\t');
  if (target === 'yaml') return toYaml(rows);
  if (target === 'xml') return rowsToXml(rows, fields, title);
  if (target === 'ndjson') return rows.map((row) => JSON.stringify(row)).join('\n');
  if (target === 'md') return rowsToMarkdown(rows, fields);
  if (target === 'sql') return rowsToSql(rows, fields, slugify(title) || 'imported_data');
  if (target === 'html') return rowsToHtml(rows, fields, title);
  throw new Error('Unsupported data target');
}

function sheetSummary(tables) {
  return tables.map((table) => `${table.name} — ${table.rows.length} row${table.rows.length === 1 ? '' : 's'}`).join('\n');
}

async function convertAllSheets(item, target, tables, base) {
  const usable = tables.filter((table) => table.rows.length);
  if (!usable.length) throw new Error('No data rows were found in any sheet');
  const emptyCount = tables.length - usable.length;
  const preview = sheetSummary(tables);

  if (target === 'xlsx' || target === 'ods') {
    if (!window.XLSX) throw new Error('SheetJS is unavailable — check your connection and reload');
    const workbook = XLSX.utils.book_new();
    const used = new Set();
    for (const table of tables) {
      const fields = table.fields.length ? table.fields : ['value'];
      const worksheet = table.rows.length
        ? XLSX.utils.json_to_sheet(table.rows, { header: fields })
        : XLSX.utils.aoa_to_sheet([]);
      if (table.rows.length) worksheet['!cols'] = fields.map((field) => ({ wch: clamp(String(field).length + 4, 10, 42) }));
      XLSX.utils.book_append_sheet(workbook, worksheet, uniqueSheetName(table.name, used));
    }
    const buffer = XLSX.write(workbook, { bookType: target === 'ods' ? 'ods' : 'xlsx', type: 'array' });
    const blob = new Blob([buffer], { type: MIME[target] });
    return {
      blob,
      name: `${base}-all-sheets.${target}`,
      size: blob.size,
      kind: 'data',
      note: `${tables.length} sheets · one workbook`,
      preview,
    };
  }

  if (target === 'pptx') {
    const result = await buildPptxFromSheetTables(usable, base);
    return {
      blob: result.blob,
      name: `${base}-all-sheets.pptx`,
      size: result.size,
      kind: 'data',
      note: `${result.note}${emptyCount ? ` · ${emptyCount} empty skipped` : ''}`,
      preview,
    };
  }

  if (!window.JSZip) throw new Error('JSZip is unavailable — check your connection and reload');
  const zip = new JSZip();
  const used = new Set();
  for (const table of usable) {
    const fields = table.fields.length ? table.fields : ['value'];
    const suffix = OUT_EXT[target] || target;
    const name = uniqueName(`${base}-${safeSheetFile(table.name)}.${suffix}`, used);
    zip.file(name, dataTextFor(table.rows, fields, target, table.name));
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return {
    blob,
    name: `${base}-all-sheets.zip`,
    size: blob.size,
    kind: 'data',
    note: `${usable.length} sheet${usable.length === 1 ? '' : 's'} · ZIP${emptyCount ? ` · ${emptyCount} empty skipped` : ''}`,
    preview,
  };
}

async function convertData(item, target) {
  const base = baseName(item.name);
  const tables = await readTables(item);
  if (item.sheet === ALL_SHEETS && tables.length > 1) {
    return convertAllSheets(item, target, tables, base);
  }
  const table = tables[0];
  if (!table.rows.length) {
    throw new Error(isWorkbookItem(item) ? `Sheet “${table.name}” has no data rows` : 'No data rows were found in this file');
  }
  const fields = table.fields.length ? table.fields : ['value'];
  const rows = table.rows;
  const workbookSheetName = isWorkbookItem(item) ? uniqueSheetName(table.name, new Set()) : 'Converted';

  if (target === 'xlsx') {
    if (!window.XLSX) throw new Error('SheetJS is unavailable — check your connection and reload');
    const worksheet = XLSX.utils.json_to_sheet(rows, { header: fields });
    worksheet['!cols'] = fields.map((field) => ({ wch: clamp(String(field).length + 4, 10, 42) }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, workbookSheetName);
    const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([buffer], { type: MIME.xlsx });
    return {
      blob,
      name: `${base}.xlsx`,
      size: blob.size,
      kind: 'data',
      preview: rowsToMarkdown(rows.slice(0, 8), fields),
    };
  }

  if (target === 'ods') {
    if (!window.XLSX) throw new Error('SheetJS is unavailable — check your connection and reload');
    const worksheet = XLSX.utils.json_to_sheet(rows, { header: fields });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, workbookSheetName);
    const buffer = XLSX.write(workbook, { bookType: 'ods', type: 'array' });
    const blob = new Blob([buffer], { type: MIME.ods });
    return { blob, name: `${base}.ods`, size: blob.size, kind: 'data', preview: rowsToMarkdown(rows.slice(0, 8), fields) };
  }

  if (target === 'pptx') {
    const result = await buildPptxFromRows(rows, fields, base);
    return {
      blob: result.blob,
      name: `${base}.pptx`,
      size: result.size,
      kind: 'data',
      note: result.note,
      preview: rowsToMarkdown(rows.slice(0, 8), fields),
    };
  }

  const text = dataTextFor(rows, fields, target, base);
  const blob = new Blob([text], { type: MIME[target] || 'text/plain' });
  return {
    blob,
    name: `${base}.${OUT_EXT[target] || target}`,
    size: blob.size,
    kind: 'data',
    text,
    preview: text.split('\n').slice(0, 20).join('\n'),
  };
}

/* =============================================================================
   DOCUMENT CONVERSION (Markdown / HTML / TXT / PDF / DOCX)
   ========================================================================== */

function renderMarkdown(markdown) {
  if (!window.marked || typeof window.marked.parse !== 'function') {
    throw new Error('The Markdown renderer is unavailable — check your connection and reload');
  }
  const rendered = window.marked.parse(markdown);
  return typeof rendered === 'string' ? rendered : String(rendered);
}

function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('script, style, iframe, object, embed, link, meta, base, form, input, button, textarea, select').forEach((node) => node.remove());
  doc.querySelectorAll('*').forEach((element) => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on')) element.removeAttribute(attribute.name);
      else if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^\s*(javascript|vbscript|data:text\/html)/i.test(attribute.value)) {
        element.removeAttribute(attribute.name);
      }
    }
  });
  return doc.body.innerHTML;
}

function plainTextToHtml(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br />')}</p>`)
    .join('\n');
}

function docToHtml(raw, source) {
  if (source === 'markdown') return sanitizeHtml(renderMarkdown(raw));
  if (source === 'html') return sanitizeHtml(raw);
  return plainTextToHtml(raw);
}

function buildHtmlDocument(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { max-width: 760px; margin: 48px auto; padding: 0 20px; background: #fff; color: #0f172a;
    font: 16px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.6em 0 .55em; letter-spacing: -.02em; }
  h1 { font-size: 2rem; } h2 { font-size: 1.5rem; } h3 { font-size: 1.22rem; }
  p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
  ul, ol { padding-left: 1.4em; }
  a { color: #4f46e5; }
  code { background: #eef2ff; padding: .15em .35em; border-radius: 4px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; }
  pre { background: #0f172a; color: #e2e8f0; padding: 14px 16px; border-radius: 10px; overflow: auto; }
  pre code { background: none; padding: 0; color: inherit; }
  blockquote { border-left: 4px solid #c7d2fe; padding-left: 16px; color: #475569; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; }
  th { background: #f1f5f9; }
  img { max-width: 100%; height: auto; }
  hr { border: 0; border-top: 1px solid #cbd5e1; margin: 2em 0; }
  @media print { body { margin: 0; } }
</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

function htmlToPlainText(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('br').forEach((node) => node.replaceWith('\n'));
  doc.querySelectorAll('p, div, section, article, h1, h2, h3, h4, h5, h6, li, tr, pre, blockquote, hr').forEach((node) => {
    node.append('\n');
  });
  return doc.body.textContent
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function htmlToMarkdown(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');

  const cellText = (cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');

  const tableToMarkdown = (table) => {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const matrix = rows.map((row) => Array.from(row.querySelectorAll('th, td')).map(cellText));
    const columns = Math.max(...matrix.map((row) => row.length));
    const header = matrix[0].length ? matrix[0].slice() : Array.from({ length: columns }, (_, index) => `Column ${index + 1}`);
    while (header.length < columns) header.push('');
    const body = matrix.slice(1);
    return [
      `| ${header.join(' | ')} |`,
      `| ${header.map(() => '---').join(' | ')} |`,
      ...body.map((row) => `| ${Array.from({ length: columns }, (_, index) => row[index] || '').join(' | ')} |`),
    ].join('\n');
  };

  const convert = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue.replace(/\s+/g, ' ');
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';

    const inner = Array.from(node.childNodes).map(convert).join('');

    switch (tag) {
      case 'h1': return `\n# ${inner.trim()}\n`;
      case 'h2': return `\n## ${inner.trim()}\n`;
      case 'h3': return `\n### ${inner.trim()}\n`;
      case 'h4': return `\n#### ${inner.trim()}\n`;
      case 'h5': return `\n##### ${inner.trim()}\n`;
      case 'h6': return `\n###### ${inner.trim()}\n`;
      case 'p': return `\n${inner.trim()}\n`;
      case 'br': return '  \n';
      case 'strong':
      case 'b': return `**${inner.trim()}**`;
      case 'em':
      case 'i': return `*${inner.trim()}*`;
      case 'del':
      case 's': return `~~${inner.trim()}~~`;
      case 'code': return `\`${node.textContent}\``;
      case 'pre': return `\n\`\`\`\n${node.textContent.replace(/\n$/, '')}\n\`\`\`\n`;
      case 'a': {
        const href = node.getAttribute('href') || '';
        return href ? `[${inner.trim() || href}](${href})` : inner;
      }
      case 'img': return `![${node.getAttribute('alt') || ''}](${node.getAttribute('src') || ''})`;
      case 'blockquote': return `\n> ${inner.trim().replace(/\n/g, '\n> ')}\n`;
      case 'ul':
      case 'ol': {
        const items = Array.from(node.children).filter((child) => child.tagName.toLowerCase() === 'li');
        const lines = items.map((item, index) => {
          const body = Array.from(item.childNodes).map(convert).join('').trim();
          return `${tag === 'ol' ? `${index + 1}.` : '-'} ${body}`;
        });
        return `\n${lines.join('\n')}\n`;
      }
      case 'hr': return '\n---\n';
      case 'table': return `\n${tableToMarkdown(node)}\n`;
      default: return inner;
    }
  };

  return Array.from(doc.body.childNodes)
    .map(convert)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function docBlocksFromHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const blocks = [];

  const push = (tag, text) => {
    const value = String(text || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (value) blocks.push({ tag, text: value });
  };

  const walk = (node) => {
    const tag = node.tagName ? node.tagName.toLowerCase() : '';
    if (['script', 'style', 'noscript', 'iframe', 'object', 'embed'].includes(tag)) return;
    if (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) {
      push(tag, node.textContent);
      return;
    }
    if (tag === 'p') {
      push('p', node.textContent);
      return;
    }
    if (tag === 'li') {
      push('li', node.textContent);
      return;
    }
    if (tag === 'pre') {
      push('pre', node.textContent);
      return;
    }
    if (tag === 'blockquote') {
      push('blockquote', node.textContent);
      return;
    }
    if (tag === 'img') {
      const src = node.getAttribute('src') || '';
      if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src)) {
        blocks.push({ tag: 'img', src, alt: node.getAttribute('alt') || '' });
      }
      return;
    }
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr'))
        .map((row) => Array.from(row.querySelectorAll('th, td')).map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim()))
        .filter((row) => row.length);
      if (rows.length) blocks.push({ tag: 'table', rows });
      return;
    }
    Array.from(node.childNodes).forEach((child) => {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.nodeValue.replace(/\s+/g, ' ').trim();
        if (text) push('p', text);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        walk(child);
      }
    });
  };

  Array.from(doc.body.childNodes).forEach((child) => {
    if (child.nodeType === Node.ELEMENT_NODE) walk(child);
    else if (child.nodeType === Node.TEXT_NODE && child.nodeValue.trim()) push('p', child.nodeValue);
  });

  if (!blocks.length) push('p', doc.body.textContent);
  return blocks;
}

function loadImageSize(src) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth || 480, height: image.naturalHeight || 320 });
    image.onerror = () => resolve(null);
    image.src = src;
  });
}

async function pdfFromHtml(html, title) {
  const JsPdf = window.jspdf && window.jspdf.jsPDF;
  if (!JsPdf) throw new Error('jsPDF is unavailable — check your connection and reload');

  const blocks = docBlocksFromHtml(html);
  const firstBlock = blocks[0];
  const hasOwnTitle = firstBlock && ['h1', 'title'].includes(firstBlock.tag)
    && String(firstBlock.text || '').trim().toLowerCase() === String(title || 'Converted document').trim().toLowerCase();
  const imageSizes = {};
  for (const block of blocks) {
    if (block.tag === 'img' && !imageSizes[block.src]) imageSizes[block.src] = await loadImageSize(block.src);
  }
  const pdf = new JsPdf({ unit: 'pt', format: 'a4', compress: true });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 54;
  const maxWidth = pageWidth - margin * 2;
  let y = margin + 4;

  const ensure = (height) => {
    if (y + height > pageHeight - margin) {
      pdf.addPage();
      y = margin;
    }
  };

  const write = (text, options = {}) => {
    const { size = 11, style = 'normal', family = 'helvetica', lead = 1.55, gap = 7, indent = 0 } = options;
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    pdf.setFont(family, style);
    pdf.setFontSize(size);
    pdf.setTextColor(23, 32, 51);
    const lines = pdf.splitTextToSize(clean, maxWidth - indent);
    const lineHeight = size * lead;
    for (const line of lines) {
      ensure(lineHeight);
      pdf.text(line, margin + indent, y);
      y += lineHeight;
    }
    y += gap;
  };

  if (!hasOwnTitle) write(title || 'Converted document', { size: 20, style: 'bold', gap: 14 });

  for (const block of blocks) {
    const tag = block.tag;
    if (tag === 'h1') write(block.text, { size: 17, style: 'bold', gap: 10 });
    else if (tag === 'h2') write(block.text, { size: 14.5, style: 'bold', gap: 8 });
    else if (tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') write(block.text, { size: 12.5, style: 'bold', gap: 7 });
    else if (tag === 'li') write('•  ' + block.text, { indent: 14, gap: 4 });
    else if (tag === 'blockquote') write(block.text, { style: 'italic', indent: 14 });
    else if (tag === 'pre') {
      pdf.setFont('courier', 'normal');
      pdf.setFontSize(8.5);
      pdf.setTextColor(43, 55, 77);
      for (const rawLine of block.text.split('\n')) {
        const wrapped = pdf.splitTextToSize(rawLine || ' ', maxWidth - 16);
        for (const line of wrapped) {
          ensure(12);
          pdf.text(line, margin + 10, y);
          y += 12;
        }
      }
      y += 8;
    } else if (tag === 'table') {
      const rows = block.rows || [];
      for (let index = 0; index < rows.length; index += 1) {
        write(rows[index].join('   |   '), {
          size: 8.5,
          style: index === 0 ? 'bold' : 'normal',
          lead: 1.4,
          gap: 2,
        });
      }
      y += 6;
    } else if (tag === 'img') {
      const size = imageSizes[block.src];
      if (!size || !size.width || !size.height) continue;
      let width = Math.min(maxWidth, size.width);
      let height = (size.height * width) / size.width;
      const maxHeight = pageHeight - margin * 2;
      if (height > maxHeight) {
        width *= maxHeight / height;
        height = maxHeight;
      }
      ensure(height + 12);
      try {
        pdf.addImage(block.src, /^data:image\/jpe?g/i.test(block.src) ? 'JPEG' : 'PNG', margin, y, width, height);
        y += height + 12;
      } catch (_) {
        /* unsupported image format — skip it rather than failing the document */
      }
    } else {
      write(block.text);
    }
  }

  const total = pdf.getNumberOfPages();
  for (let index = 1; index <= total; index += 1) {
    pdf.setPage(index);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(148, 163, 184);
    pdf.text(`${index} / ${total}`, pageWidth - margin, pageHeight - 22, { align: 'right' });
  }

  return pdf.output('blob');
}

async function buildDocx(html, title) {
  if (!window.JSZip) throw new Error('JSZip is unavailable — DOCX export needs it');

  const escapeXml = (value) => String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const sourceBlocks = docBlocksFromHtml(html);
  const firstBlock = sourceBlocks[0];
  const hasOwnTitle = firstBlock && ['h1', 'title'].includes(firstBlock.tag)
    && String(firstBlock.text || '').trim().toLowerCase() === String(title || 'Converted document').trim().toLowerCase();
  const blocks = hasOwnTitle ? sourceBlocks : [{ tag: 'h1', text: title || 'Converted document' }, ...sourceBlocks];

  const media = [];
  for (const block of blocks) {
    if (block.tag !== 'img') continue;
    const match = /^data:image\/(png|jpe?g|gif|webp);base64,([a-z0-9+/=\s]+)$/i.exec(block.src);
    if (!match) continue;
    const extension = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
    const binary = atob(match[2].replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const size = (await loadImageSize(block.src)) || { width: 480, height: 320 };
    block.media = {
      fileName: `image${media.length + 1}.${extension}`,
      relationship: `rId${media.length + 1}`,
      extension,
      bytes,
      width: size.width,
      height: size.height,
    };
    media.push(block.media);
  }

  const docxTable = (rows) => {
    const borders = '<w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="D3D3D5"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D3D3D5"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="D3D3D5"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D3D3D5"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="D3D3D5"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D3D3D5"/></w:tblBorders>';
    const body = rows.map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p><w:pPr><w:spacing w:after="40"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${borders}</w:tblPr>${body}</w:tbl><w:p><w:pPr><w:spacing w:after="120"/></w:pPr></w:p>`;
  };

  const docxImage = (block) => {
    const image = block.media;
    if (!image) return '';
    const reference = media.indexOf(image) + 1;
    const width = Math.min(480, image.width);
    const height = Math.max(1, Math.round((image.height * width) / image.width));
    const cx = Math.round(width * 9525);
    const cy = Math.round(height * 9525);
    return `<w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${reference}" name="Picture ${reference}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${reference}" name="${image.fileName}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${image.relationship}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  };

  const paragraphs = blocks.map((block) => {
    if (block.tag === 'table') return docxTable(block.rows || []);
    if (block.tag === 'img') return docxImage(block);

    const tag = block.tag;
    const heading = /^h([1-6])$/.exec(tag);
    const isHeading = tag === 'title' || Boolean(heading);
    const sizes = { title: 36, h1: 32, h2: 28, h3: 24, h4: 22, h5: 22, h6: 22 };
    const size = sizes[tag] || 22;
    const bold = '';
    const spacing = isHeading ? 200 : 100;
    const style = isHeading ? `<w:pStyle w:val="${tag === 'title' ? 'Heading1' : `Heading${heading[1]}`}"/>` : '';
    return `<w:p><w:pPr>${style}<w:spacing w:after="${spacing}"/></w:pPr><w:r><w:rPr>${bold}<w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${escapeXml(block.text)}</w:t></w:r></w:p>`;
  }).join('');

  const zip = new JSZip();
  const imageDefaults = [...new Set(media.map((image) => image.extension))]
    .map((extension) => `<Default Extension="${extension}" ContentType="image/${extension === 'jpeg' ? 'jpeg' : extension}"/>`)
    .join('');
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
${imageDefaults}
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);

  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
${media.map((image) => `<Relationship Id="${image.relationship}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${image.fileName}"/>`).join('\n')}
</Relationships>`);
  for (const image of media) zip.file(`word/media/${image.fileName}`, image.bytes);

  const headingStyles = [1, 2, 3, 4, 5, 6].map((level) => `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${[32, 28, 24, 22, 22, 22][level - 1]}"/></w:rPr></w:style>`).join('');
  zip.file('word/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
${headingStyles}
</w:styles>`);

  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
<w:body>
${paragraphs}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>
</w:body>
</w:document>`);

  return zip.generateAsync({ type: 'blob', mimeType: MIME.docx, compression: 'DEFLATE' });
}

function plainTextToMarkdown(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim() + '\n';
}

async function extractPdfText(file) {
  const lib = window.pdfjsLib;
  if (!lib) throw new Error('The PDF reader is unavailable — check your connection and reload');
  lib.GlobalWorkerOptions.workerSrc = CDN.pdfWorker;

  let pdf;
  try {
    pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  } catch (err) {
    throw new Error('This PDF could not be opened: ' + (err && err.message ? err.message : 'invalid file'));
  }

  const pages = [];
  try {
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      let text = '';
      let lastY = null;
      for (const item of content.items) {
        if (!item || typeof item.str !== 'string') continue;
        const y = item.transform ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) text += '\n';
        else if (text && !/\s$/.test(text) && item.str && !/^\s/.test(item.str)) text += ' ';
        text += item.str;
        if (y !== null) lastY = y;
      }
      pages.push(text.trim());
    }
  } finally {
    if (typeof pdf.destroy === 'function') pdf.destroy();
  }

  return pages.join('\n\n');
}

async function epubToHtml(file) {
  if (!window.JSZip) throw new Error('JSZip is unavailable — EPUB import needs it');
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const containerFile = zip.file('META-INF/container.xml');
  let opfPath = '';
  if (containerFile) {
    const container = new DOMParser().parseFromString(await containerFile.async('string'), 'application/xml');
    const rootfile = container.getElementsByTagName('rootfile')[0];
    if (rootfile) opfPath = rootfile.getAttribute('full-path') || '';
  }
  if (!opfPath) {
    opfPath = Object.keys(zip.files).find((name) => /\.opf$/i.test(name)) || '';
  }
  if (!opfPath) throw new Error('This EPUB has no package document (.opf)');
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error('This EPUB package document is missing');
  const opf = new DOMParser().parseFromString(await opfFile.async('string'), 'application/xml');
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const manifest = new Map();
  for (const item of Array.from(opf.getElementsByTagName('item'))) {
    manifest.set(item.getAttribute('id'), item.getAttribute('href'));
  }
  const spine = Array.from(opf.getElementsByTagName('itemref')).map((entry) => manifest.get(entry.getAttribute('idref'))).filter(Boolean);
  const titleNode = opf.getElementsByTagName('dc:title')[0] || opf.getElementsByTagName('title')[0];
  const title = titleNode ? titleNode.textContent.trim() : '';
  const parts = [];
  for (const href of spine) {
    const clean = decodeURIComponent(href.split('#')[0]);
    const entry = zip.file(baseDir + clean) || zip.file(clean);
    if (!entry) continue;
    const doc = new DOMParser().parseFromString(await entry.async('string'), 'text/html');
    const body = doc.body ? doc.body.innerHTML : '';
    if (body.trim()) parts.push(`<section class="epub-chapter">${sanitizeHtml(body)}</section>`);
  }
  if (!parts.length) throw new Error('This EPUB has no readable chapters');
  return { html: (title ? `<h1>${escapeHtml(title)}</h1>` : '') + parts.join('\n'), title };
}

function rtfToText(bytes) {
  const source = new TextDecoder('windows-1252').decode(bytes);
  const skipDestinations = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'footnote', 'annotation', 'field', 'listtable', 'listoverridetable', 'rsidtbl', 'generator']);
  let output = '';
  let depth = 0;
  let skipDepth = -1;
  let index = 0;

  const decodeByte = (hex) => {
    const value = parseInt(hex, 16);
    if (!Number.isFinite(value)) return '';
    return new TextDecoder('windows-1252').decode(Uint8Array.of(value));
  };

  while (index < source.length) {
    const char = source[index];
    if (char === '{') {
      depth += 1;
      index += 1;
      if (source[index] === '\\' && source[index + 1] === '*') {
        skipDepth = depth;
        index += 2;
      }
      continue;
    }
    if (char === '}') {
      if (skipDepth === depth) skipDepth = -1;
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (skipDepth >= 0) {
      index += 1;
      continue;
    }
    if (char !== '\\') {
      if (char !== '\n' && char !== '\r') output += char;
      index += 1;
      continue;
    }

    index += 1;
    const control = /^([a-zA-Z]+)(-?\d+)? ?/.exec(source.slice(index));
    if (!control) {
      const escaped = source[index];
      if (escaped === '\\' || escaped === '{' || escaped === '}') output += escaped;
      else if (escaped === '~') output += ' ';
      else if (escaped === '\n' || escaped === '\r') output += '\n';
      else if (escaped !== "'") output += escaped || '';
      index += 1;
      if (escaped === "'") {
        output += decodeByte(source.slice(index, index + 2));
        index += 2;
      }
      continue;
    }

    const word = control[1].toLowerCase();
    const parameter = control[2] ? Number(control[2]) : null;
    index += control[0].length;
    if (skipDestinations.has(word)) {
      skipDepth = Math.max(skipDepth, depth);
      continue;
    }
    if (word === 'par' || word === 'sect' || word === 'row') output += '\n\n';
    else if (word === 'line') output += '\n';
    else if (word === 'tab') output += '\t';
    else if (word === 'u' && parameter != null) {
      output += String.fromCharCode(parameter < 0 ? parameter + 65536 : parameter);
      if (source[index] === '?') index += 1;
    } else if (word === 'emdash') output += '—';
    else if (word === 'endash') output += '–';
    else if (word === 'lquote') output += '‘';
    else if (word === 'rquote') output += '’';
    else if (word === 'ldblquote') output += '“';
    else if (word === 'rdblquote') output += '”';
  }
  return output.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+\n/g, '\n').trim();
}

function rtfEscape(text) {
  let out = '';
  for (const char of String(text || '')) {
    const code = char.codePointAt(0);
    if (char === '\\' || char === '{' || char === '}') out += '\\' + char;
    else if (char === '\n') out += '\\par\n';
    else if (char === '\t') out += '\\tab ';
    else if (code > 127) out += `\\u${code > 32767 ? code - 65536 : code}?`;
    else out += char;
  }
  return out;
}

function rtfFromText(text, title) {
  const body = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/).map((paragraph) => rtfEscape(paragraph.trim())).filter(Boolean).join('\\par\n');
  return `{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\fswiss Helvetica;}}\\fs24\\pard ${rtfEscape(title || 'Converted document')}\\par\n${body}\n}`;
}

async function odtToHtml(file) {
  if (!window.JSZip) throw new Error('JSZip is unavailable — ODT import needs it');
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const content = zip.file('content.xml');
  if (!content) throw new Error('This ODT file has no content.xml');
  const xml = new DOMParser().parseFromString(await content.async('string'), 'application/xml');
  const root = xml.getElementsByTagNameNS('*', 'text')[0] || xml.documentElement;
  const parts = [];

  const tableHtml = (table) => {
    const rows = [];
    for (const row of Array.from(table.getElementsByTagNameNS('*', 'table-row'))) {
      const cells = Array.from(row.getElementsByTagNameNS('*', 'table-cell')).map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim());
      if (cells.length) rows.push(cells);
    }
    return rows.length ? `<table>${rows.map((row, index) => `<tr>${row.map((cell) => index === 0 ? `<th>${escapeHtml(cell)}</th>` : `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</table>` : '';
  };

  const walk = (node) => {
    for (const child of Array.from(node.children || [])) {
      const name = child.localName;
      if (name === 'table') {
        const html = tableHtml(child);
        if (html) parts.push(html);
        continue;
      }
      if (name === 'h' || name === 'p') {
        const text = (child.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) {
          if (name === 'h') {
            const level = Math.min(6, Math.max(1, Number(child.getAttributeNS('urn:oasis:names:tc:opendocument:xmlns:text:1.0', 'outline-level')) || Number(child.getAttribute('text:outline-level')) || 1));
            parts.push(`<h${level}>${escapeHtml(text)}</h${level}>`);
          } else {
            parts.push(`<p>${escapeHtml(text)}</p>`);
          }
        }
        continue;
      }
      walk(child);
    }
  };
  walk(root);
  if (!parts.length) throw new Error('This ODT file has no readable text');
  return parts.join('\n');
}

async function odtFromHtml(html, title) {
  if (!window.JSZip) throw new Error('JSZip is unavailable — ODT export needs it');
  const blocks = docBlocksFromHtml(html);
  const body = blocks.map((block) => {
    if (block.tag === 'table') {
      return `<table:table table:name="Converted">${(block.rows || []).map((row) => `<table:table-row>${row.map((cell) => `<table:table-cell office:value-type="string"><text:p>${escapeHtml(cell)}</text:p></table:table-cell>`).join('')}</table:table-row>`).join('')}</table:table>`;
    }
    if (block.tag === 'img') return '';
    const heading = /^h([1-6])$/.exec(block.tag);
    const text = escapeHtml(block.text || '');
    if (heading) return `<text:h text:outline-level="${heading[1]}">${text}</text:h>`;
    return `<text:p>${text}</text:p>`;
  }).join('\n');
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" office:version="1.2"><office:body><office:text>${body}</office:text></office:body></office:document-content>`;
  const styles = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2"><office:styles><style:default-style style:family="paragraph"><style:paragraph-properties fo:margin-top="0cm" fo:margin-bottom="0.25cm"/></style:default-style></office:styles></office:document-styles>`;
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/></manifest:manifest>`;
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.text', { compression: 'STORE' });
  zip.file('META-INF/manifest.xml', manifest);
  zip.file('content.xml', content);
  zip.file('styles.xml', styles);
  const blob = await zip.generateAsync({ type: 'blob', mimeType: MIME.odt, compression: 'DEFLATE' });
  return { blob, name: `${baseName(title)}.odt`, size: blob.size };
}

async function epubFromHtml(html, title) {
  if (!window.JSZip) throw new Error('JSZip is unavailable — EPUB export needs it');
  const body = sanitizeHtml(docToHtml(html, 'html'));
  const safeTitle = escapeHtml(title || 'Converted document');
  const id = `urn:uuid:${uid()}${uid()}`;
  const chapter = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en"><head><meta charset="utf-8"/><title>${safeTitle}</title><style>body{font-family:serif;line-height:1.6;margin:5%}h1,h2,h3{line-height:1.25}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #999;padding:.3em .5em}</style></head><body>${body}</body></html>`;
  const nav = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><meta charset="utf-8"/><title>Contents</title></head><body><nav epub:type="toc" id="toc"><h1>Contents</h1><ol><li><a href="chapter.xhtml">${safeTitle}</a></li></ol></nav></body></html>`;
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="bookid">${id}</dc:identifier><dc:title>${safeTitle}</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`;
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/content.opf', opf);
  zip.file('OEBPS/nav.xhtml', nav);
  zip.file('OEBPS/chapter.xhtml', chapter);
  const blob = await zip.generateAsync({ type: 'blob', mimeType: MIME.epub, compression: 'DEFLATE' });
  return { blob, name: `${baseName(title)}.epub`, size: blob.size };
}

/* =============================================================================
   POWERPOINT EXPORT (PptxGenJS, loaded only when PPTX is chosen)
   ========================================================================== */

function pptxText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .slice(0, 4000);
}

async function newPptx(title) {
  const PptxGenJS = await loadPptxEngine();
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'Convert';
  pptx.company = 'Convert';
  pptx.title = pptxText(title) || 'Converted presentation';
  return pptx;
}

function pptxCover(pptx, title, subtitle) {
  const slide = pptx.addSlide();
  slide.background = { color: '0F172A' };
  slide.addText(pptxText(title) || 'Converted presentation', {
    x: 0.75, y: 2.05, w: 11.8, h: 1.3, fontSize: 40, bold: true, color: 'FFFFFF', fit: 'shrink', valign: 'middle',
  });
  slide.addText(pptxText(subtitle), {
    x: 0.78, y: 3.42, w: 11.6, h: 0.5, fontSize: 15, color: '9FB0C7', fit: 'shrink',
  });
}

function pptxTextSlide(pptx, title, lines) {
  const slide = pptx.addSlide();
  slide.addText(pptxText(title) || 'Overview', {
    x: 0.6, y: 0.35, w: 12.1, h: 0.72, fontSize: 26, bold: true, color: '0F172A', fit: 'shrink', valign: 'middle',
  });
  slide.addText(pptxText(lines.join('\n')), {
    x: 0.7, y: 1.32, w: 11.95, h: 5.6, fontSize: 17, color: '1F2937', valign: 'top', fit: 'shrink', paraSpaceAfterPt: 9,
  });
}

function pptxTableSlide(pptx, title, rows, caption) {
  const columns = Math.max(1, ...rows.map((row) => row.length));
  const matrix = rows.map((row, rowIndex) => Array.from({ length: columns }, (_, columnIndex) => {
    const text = pptxText(row[columnIndex]);
    return rowIndex === 0
      ? { text, options: { bold: true, color: 'FFFFFF', fill: { color: '1E3A8A' }, fontSize: 9.5 } }
      : { text, options: { fontSize: 9 } };
  }));
  const slide = pptx.addSlide();
  slide.addText(pptxText(title) || 'Table', {
    x: 0.45, y: 0.28, w: 12.4, h: 0.55, fontSize: 22, bold: true, color: '0F172A', fit: 'shrink', valign: 'middle',
  });
  if (caption) {
    slide.addText(pptxText(caption), { x: 0.47, y: 0.82, w: 12.4, h: 0.3, fontSize: 10, color: '64748B' });
  }
  slide.addTable(matrix, {
    x: 0.4, y: caption ? 1.18 : 0.98, w: 12.55, colW: Array(columns).fill(12.55 / columns),
    border: { pt: 0.5, color: 'D1D5DB' }, fontSize: 9, valign: 'top', margin: 2, autoPage: false,
  });
}

function pptxTableChunks(pptx, title, rows, columns, perSlide, captionPrefix) {
  const header = rows[0].slice(0, columns);
  const body = rows.slice(1);
  if (!body.length) {
    pptxTableSlide(pptx, title, [header], captionPrefix);
    return;
  }
  for (let start = 0; start < body.length; start += perSlide) {
    const chunk = body.slice(start, start + perSlide);
    const caption = `${captionPrefix ? captionPrefix + ' · ' : ''}rows ${start + 1}–${start + chunk.length}`;
    pptxTableSlide(pptx, title, [header, ...chunk], caption);
  }
}

async function pptxImageSlide(pptx, title, src) {
  const size = await loadImageSize(src);
  if (!size || !size.width || !size.height) return;
  const slide = pptx.addSlide();
  slide.addText(pptxText(title) || 'Image', { x: 0.6, y: 0.35, w: 12.1, h: 0.7, fontSize: 26, bold: true, color: '0F172A', fit: 'shrink' });
  const maxWidth = 11.2;
  const maxHeight = 5.55;
  let width = Math.min(maxWidth, size.width / 96);
  let height = (size.height * width) / size.width;
  if (height > maxHeight) {
    width *= maxHeight / height;
    height = maxHeight;
  }
  slide.addImage({ data: src, x: (13.333 - width) / 2, y: 1.2 + (5.9 - height) / 2, w: width, h: height });
}

async function pptxFinish(pptx) {
  let output;
  try {
    output = await pptx.write({ outputType: 'blob' });
  } catch (_) {
    output = await pptx.write({ outputType: 'arraybuffer' });
  }
  let blob;
  if (output instanceof Blob) blob = output;
  else if (output instanceof ArrayBuffer) blob = new Blob([output], { type: MIME.pptx });
  else if (output && output.buffer instanceof ArrayBuffer) blob = new Blob([output.buffer], { type: MIME.pptx });
  else throw new Error('The PowerPoint writer produced no data');
  if (blob.type !== MIME.pptx) blob = new Blob([blob], { type: MIME.pptx });
  return { blob, size: blob.size };
}

async function buildPptxFromBlocks(blocks, title) {
  const pptx = await newPptx(title);
  pptxCover(pptx, title, 'Made locally in the browser · editable text and tables');
  let section = title || 'Overview';
  let lines = [];

  const flush = () => {
    if (!lines.length) return;
    pptxTextSlide(pptx, section, lines);
    lines = [];
  };

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block.tag === 'h1' || block.tag === 'h2') {
      const text = pptxText(block.text);
      if (index === 0 && text.toLowerCase() === pptxText(title).toLowerCase()) {
        section = text;
        continue;
      }
      flush();
      section = text || section;
      continue;
    }
    if (block.tag === 'table') {
      flush();
      const rows = (block.rows || []).slice(0, 61);
      if (rows.length) {
        const columns = Math.max(1, Math.min(9, Math.max(...rows.map((row) => row.length))));
        pptxTableChunks(pptx, section, rows, columns, 8, '');
      }
      continue;
    }
    if (block.tag === 'img') {
      flush();
      await pptxImageSlide(pptx, section, block.src);
      continue;
    }
    let text = pptxText(block.text);
    if (!text) continue;
    if (block.tag === 'li') text = '• ' + text;
    if (block.tag === 'blockquote') text = '“' + text + '”';
    lines.push(text);
    if (lines.length >= 6 || lines.join('\n').length > 850) flush();
  }
  flush();

  const result = await pptxFinish(pptx);
  return { ...result, note: 'PowerPoint · editable text and tables' };
}

async function buildPptxFromRows(rows, fields, title) {
  const columns = fields.slice(0, 9);
  const usedRows = rows.slice(0, 240);
  const pptx = await newPptx(title);
  pptxCover(pptx, title, `${rows.length} rows · ${fields.length} columns · made locally`);
  const tableRows = [columns, ...usedRows.map((row) => columns.map((field) => row[field]))];
  pptxTableChunks(pptx, title, tableRows, columns.length, 9, 'Data');
  const result = await pptxFinish(pptx);
  const notes = ['PowerPoint'];
  if (fields.length > columns.length) notes.push(`first ${columns.length} of ${fields.length} columns`);
  if (rows.length > usedRows.length) notes.push(`first ${usedRows.length} of ${rows.length} rows`);
  return { ...result, note: notes.join(' · ') };
}

async function buildPptxFromSheetTables(tables, title) {
  const pptx = await newPptx(title);
  pptxCover(pptx, title, `${tables.length} sheet${tables.length === 1 ? '' : 's'} · made locally`);
  let cropped = false;
  for (const table of tables) {
    const fields = table.fields.length ? table.fields : ['value'];
    const columns = Math.min(9, fields.length);
    if (fields.length > columns) cropped = true;
    const rows = [
      fields.slice(0, columns),
      ...table.rows.map((row) => fields.slice(0, columns).map((field) => row[field])),
    ];
    pptxTableChunks(pptx, table.name || 'Sheet', rows, columns, 9, '');
  }
  const result = await pptxFinish(pptx);
  return { ...result, note: `PowerPoint · ${tables.length} sheets${cropped ? ' · first 9 columns' : ''}` };
}

async function convertDoc(item, target) {
  const base = baseName(item.name);
  let source;
  let raw;

  if (item.ext === 'epub') {
    const book = await epubToHtml(item.file);
    raw = book.html;
    source = 'html';
  } else if (item.ext === 'odt') {
    raw = await odtToHtml(item.file);
    source = 'html';
  } else if (item.ext === 'rtf') {
    raw = rtfToText(new Uint8Array(await item.file.arrayBuffer()));
    source = 'text';
  } else if (item.ext === 'docx') {
    if (!window.mammoth || typeof window.mammoth.convertToHtml !== 'function') {
      throw new Error('The DOCX reader is unavailable — check your connection and reload');
    }
    const result = await window.mammoth.convertToHtml({ arrayBuffer: await item.file.arrayBuffer() });
    raw = sanitizeHtml(result.value || '<p></p>');
    source = 'html';
  } else if (item.ext === 'pdf') {
    const text = await extractPdfText(item.file);
    if (!text.trim()) {
      throw new Error('This PDF has no text layer — it looks like a scan, and OCR is not available in this browser build');
    }
    raw = text;
    source = 'text';
  } else {
    raw = await item.file.text();
    source = ['md', 'markdown'].includes(item.ext) ? 'markdown' : ['html', 'htm'].includes(item.ext) ? 'html' : 'text';
  }

  const body = docToHtml(raw, source);
  const title = base;

  switch (target) {
    case 'html': {
      const html = buildHtmlDocument(title, body);
      const blob = new Blob([html], { type: 'text/html' });
      return { blob, name: `${base}.html`, size: blob.size, kind: 'doc', text: html, previewHtml: sanitizeHtml(body) };
    }

    case 'md': {
      const markdown = source === 'markdown' ? raw : source === 'html' ? htmlToMarkdown(raw) : plainTextToMarkdown(raw);
      const blob = new Blob([markdown], { type: 'text/markdown' });
      return {
        blob,
        name: `${base}.md`,
        size: blob.size,
        kind: 'doc',
        text: markdown,
        previewHtml: sanitizeHtml(docToHtml(markdown, 'markdown')),
      };
    }

    case 'txt': {
      const text = source === 'text' ? raw : htmlToPlainText(body);
      const blob = new Blob([text], { type: 'text/plain' });
      return { blob, name: `${base}.txt`, size: blob.size, kind: 'doc', text, preview: text.slice(0, 1600) };
    }

    case 'pdf': {
      const blob = await pdfFromHtml(body, title);
      return { blob, name: `${base}.pdf`, size: blob.size, kind: 'doc', preview: htmlToPlainText(body).slice(0, 900) };
    }

    case 'docx': {
      const blob = await buildDocx(body, title);
      return { blob, name: `${base}.docx`, size: blob.size, kind: 'doc', preview: htmlToPlainText(body).slice(0, 900) };
    }

    case 'epub': {
      const result = await epubFromHtml(body, title);
      return { blob: result.blob, name: `${base}.epub`, size: result.size, kind: 'doc', note: 'EPUB 3 · one chapter', preview: htmlToPlainText(body).slice(0, 900) };
    }

    case 'odt': {
      const result = await odtFromHtml(body, title);
      return { blob: result.blob, name: `${base}.odt`, size: result.size, kind: 'doc', preview: htmlToPlainText(body).slice(0, 900) };
    }

    case 'rtf': {
      const text = source === 'text' ? raw : htmlToPlainText(body);
      const rtf = rtfFromText(text, title);
      const blob = new Blob([rtf], { type: MIME.rtf });
      return { blob, name: `${base}.rtf`, size: blob.size, kind: 'doc', text: rtf, preview: text.slice(0, 900) };
    }

    case 'pptx': {
      const result = await buildPptxFromBlocks(docBlocksFromHtml(body), title);
      return {
        blob: result.blob,
        name: `${base}.pptx`,
        size: result.size,
        kind: 'doc',
        note: result.note,
        preview: htmlToPlainText(body).slice(0, 900),
      };
    }

    default:
      throw new Error(`Unsupported document target: ${target}`);
  }
}

/* =============================================================================
   ON-DEMAND ENGINES (only downloaded when a format needs them)
   ========================================================================== */

const ENGINE_URLS = {
  avif: 'https://cdn.jsdelivr.net/npm/@jsquash/avif@2.1.1/+esm',
  heic: 'https://cdn.jsdelivr.net/npm/heic-to@1.6.7/+esm',
  woff2: 'https://cdn.jsdelivr.net/npm/woff2-encoder@2.0.0/+esm',
  sevenZip: 'https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/+esm',
  pptx: 'https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/+esm',
  pdfLib: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm',
};

const engineModules = new Map();

async function cacheEngineAssets(urls) {
  if (!('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    const worker = registration.active || registration.waiting || registration.installing;
    if (worker) worker.postMessage({ type: 'cache-urls', urls });
  } catch (_) {
    /* the service worker fills its cache during normal fetches too */
  }
}

async function loadEngine(name) {
  if (engineModules.has(name)) return engineModules.get(name);
  const url = ENGINE_URLS[name];
  if (!url) throw new Error(`Unknown engine: ${name}`);
  const module = await import(/* @vite-ignore */ url);
  engineModules.set(name, module);
  cacheEngineAssets([url]);
  return module;
}

async function encodeAvif(canvas, quality) {
  try {
    return await canvasToBlob(flattenCanvas(canvas), 'image/avif', quality);
  } catch (_) {
    const module = await loadEngine('avif');
    const encode = module.encode || module.default?.encode;
    if (typeof encode !== 'function') throw new Error('The AVIF encoder did not load correctly');
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const buffer = await encode(data, { quality: Math.round(quality * 100), speed: 7 });
    return new Blob([buffer], { type: 'image/avif' });
  }
}

async function loadHeicEngine() {
  const module = await loadEngine('heic');
  const heicTo = module.heicTo || (module.default && module.default.heicTo) || module.default;
  if (typeof heicTo !== 'function') throw new Error('The HEIC decoder did not load correctly');
  return heicTo;
}

async function loadWoff2Engine() {
  const module = await loadEngine('woff2');
  const compress = module.compress || module.default?.compress;
  const decompress = module.decompress || module.default?.decompress;
  if (typeof compress !== 'function' || typeof decompress !== 'function') {
    throw new Error('The WOFF2 engine did not load correctly');
  }
  return { compress, decompress };
}

async function loadSevenZip() {
  const module = await loadEngine('sevenZip');
  const factory = module.default || module.SevenZip || module;
  if (typeof factory !== 'function') throw new Error('The 7-Zip engine did not load correctly');
  return factory;
}

async function loadPptxEngine() {
  const module = await loadEngine('pptx');
  const PptxGenJS = module.default || module.PptxGenJS || module;
  if (typeof PptxGenJS !== 'function') throw new Error('The PowerPoint writer did not load correctly');
  return PptxGenJS;
}

async function loadPdfLib() {
  const module = await loadEngine('pdfLib');
  if (!module.PDFDocument) throw new Error('The PDF writer did not load correctly');
  return module;
}

/* =============================================================================
   MIDI (Standard MIDI File parser + small software synth)
   ========================================================================== */

const GM_FAMILIES = [
  'Piano', 'Chromatic percussion', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble', 'Brass',
  'Reed', 'Pipe', 'Synth lead', 'Synth pad', 'Synth effects', 'Ethnic', 'Percussive', 'Sound effects',
];

function midiTickReader(bytes) {
  let position = 0;
  const readU8 = () => bytes[position++];
  const readU16 = () => (readU8() << 8) | readU8();
  const readU32 = () => ((readU8() << 24) >>> 0) + (readU8() << 16) + (readU8() << 8) + readU8();
  const readVar = () => {
    let value = 0;
    for (let count = 0; count < 4; count += 1) {
      const byte = readU8();
      value = (value << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    return value;
  };
  return {
    readU8, readU16, readU32, readVar,
    get position() { return position; },
    set position(value) { position = value; },
    get remaining() { return bytes.length - position; },
  };
}

function parseMidiBytes(bytes) {
  if (!bytes || bytes.length < 14) throw new Error('This file is too short to be a MIDI file');
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'MThd') {
    throw new Error('This is not a Standard MIDI File (missing MThd header)');
  }
  const reader = midiTickReader(bytes);
  reader.position = 4;
  const headerLength = reader.readU32();
  const format = reader.readU16();
  const trackCount = reader.readU16();
  const division = reader.readU16();
  reader.position = 8 + headerLength;

  let ppq = division & 0x8000 ? 480 : division || 480;
  let smpte = null;
  if (division & 0x8000) {
    const fps = 256 - (division >> 8);
    const ticksPerFrame = division & 0xff;
    smpte = fps * ticksPerFrame;
  }

  const tracks = [];
  const tempoEvents = [{ tick: 0, usPerQuarter: 500000 }];
  const rawNotes = [];
  let maxTick = 0;

  const readTrack = () => {
    if (reader.remaining < 8) return null;
    const start = reader.position;
    const id = String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
    if (id !== 'MTrk') {
      reader.position = start + 8 + reader.readU32();
      return null;
    }
    const length = (bytes[start + 4] << 24 >>> 0) + (bytes[start + 5] << 16) + (bytes[start + 6] << 8) + bytes[start + 7];
    reader.position = start + 8;
    const end = Math.min(bytes.length, reader.position + length);
    const track = { name: '', notes: 0, programs: new Set(), channels: new Set() };
    const active = new Map();
    let tick = 0;
    let running = 0;

    while (reader.position < end) {
      tick += reader.readVar();
      maxTick = Math.max(maxTick, tick);
      let status = reader.readU8();
      if (status < 0x80) {
        if (!running) break;
        reader.position -= 1;
        status = running;
      }
      if (status >= 0x80 && status < 0xf0) running = status;

      const type = status & 0xf0;
      const channel = status & 0x0f;

      if (status === 0xff) {
        const metaType = reader.readU8();
        const metaLength = reader.readVar();
        const dataStart = reader.position;
        if (metaType === 0x03) {
          let text = '';
          for (let i = 0; i < metaLength; i += 1) text += String.fromCharCode(bytes[dataStart + i]);
          track.name = text.replace(/\u0000/g, '').trim();
        } else if (metaType === 0x51 && metaLength === 3) {
          const usPerQuarter = (bytes[dataStart] << 16) | (bytes[dataStart + 1] << 8) | bytes[dataStart + 2];
          tempoEvents.push({ tick, usPerQuarter: usPerQuarter || 500000 });
        } else if (metaType === 0x2f) {
          break;
        }
        reader.position = dataStart + metaLength;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const length = reader.readVar();
        reader.position += length;
        continue;
      }

      const data1 = reader.readU8();
      const data2 = (type === 0xc0 || type === 0xd0) ? 0 : reader.readU8();

      if (type === 0x90 && data2 > 0) {
        const key = `${channel}:${data1}`;
        active.set(key, { tick, velocity: data2, channel, midi: data1 });
      } else if (type === 0x80 || (type === 0x90 && data2 === 0)) {
        const key = `${channel}:${data1}`;
        const started = active.get(key);
        if (started) {
          active.delete(key);
          const duration = Math.max(1, tick - started.tick);
          rawNotes.push({
            midi: data1,
            startTick: started.tick,
            durationTicks: duration,
            velocity: started.velocity / 127,
            channel,
            track: tracks.length,
          });
          track.notes += 1;
          track.channels.add(channel);
        }
      } else if (type === 0xc0) {
        track.programs.add(data1);
        track.channels.add(channel);
      }
    }

    for (const [, started] of active) {
      rawNotes.push({
        midi: started.midi,
        startTick: started.tick,
        durationTicks: Math.max(1, maxTick - started.tick),
        velocity: started.velocity / 127,
        channel: started.channel,
        track: tracks.length,
      });
      track.notes += 1;
    }

    reader.position = end;
    tracks.push(track);
    return track;
  };

  for (let index = 0; index < trackCount && reader.remaining >= 8; index += 1) readTrack();

  const sortedTempos = tempoEvents
    .slice()
    .sort((a, b) => a.tick - b.tick)
    .filter((event, index, list) => index === 0 || event.tick !== list[index - 1].tick);

  const secondsPerTick = smpte ? 1 / smpte : null;
  const segments = [];
  let time = 0;
  let lastTick = 0;
  let lastTempo = sortedTempos[0].usPerQuarter;
  for (const event of sortedTempos) {
    time += (event.tick - lastTick) * (secondsPerTick || lastTempo / 1e6 / ppq);
    segments.push({ tick: event.tick, time, secPerTick: secondsPerTick || event.usPerQuarter / 1e6 / ppq });
    lastTick = event.tick;
    lastTempo = event.usPerQuarter;
  }
  if (!segments.length) segments.push({ tick: 0, time: 0, secPerTick: secondsPerTick || 0.5 / ppq });

  const tickToSeconds = (target) => {
    let segment = segments[0];
    for (const entry of segments) {
      if (entry.tick <= target) segment = entry;
      else break;
    }
    return segment.time + (target - segment.tick) * segment.secPerTick;
  };

  const notes = rawNotes.map((note) => ({
    midi: note.midi,
    start: tickToSeconds(note.startTick),
    duration: Math.max(0.03, tickToSeconds(note.startTick + note.durationTicks) - tickToSeconds(note.startTick)),
    velocity: note.velocity,
    channel: note.channel,
    track: note.track,
  }));

  const duration = Math.max(
    notes.reduce((max, note) => Math.max(max, note.start + note.duration), 0),
    tickToSeconds(maxTick)
  );

  const programs = new Set();
  for (const track of tracks) for (const program of track.programs) programs.add(program);
  const instruments = Array.from(programs).sort((a, b) => a - b).map((program) => `${GM_FAMILIES[Math.floor(program / 8)] || 'Instrument'} ${program + 1}`);

  const tempos = sortedTempos.filter((event) => event.usPerQuarter > 0);
  const averageTempo = tempos.length
    ? 60e6 / (tempos.reduce((sum, event) => sum + event.usPerQuarter, 0) / tempos.length)
    : 120;

  return {
    format,
    ppq: smpte ? null : ppq,
    trackCount,
    tracks,
    notes,
    noteCount: notes.length,
    duration,
    tempoBpm: Math.round(averageTempo),
    instruments,
    secondsPerTick,
  };
}

async function parseMidi(item) {
  if (item.midi) return item.midi;
  if (item.file.size > MAX_MIDI_BYTES) throw new Error('This MIDI file is larger than 8 MB');
  const bytes = new Uint8Array(await item.file.arrayBuffer());
  item.midi = parseMidiBytes(bytes);
  return item.midi;
}

function midiWaveform(program) {
  const family = Math.floor(program / 8);
  if (family === 0) return { harmonics: [1, 0.42, 0.2, 0.1], decay: 2.6, sustain: 0.08 };
  if (family === 1) return { harmonics: [1, 0.1, 0.35], decay: 2.2, sustain: 0.03 };
  if (family === 2) return { harmonics: [1, 0.6, 0.35, 0.22, 0.12], decay: 0.5, sustain: 0.7 };
  if (family === 3) return { harmonics: [1, 0.55, 0.3, 0.18], decay: 1.5, sustain: 0.18 };
  if (family === 4) return { harmonics: [1, 0.32, 0.12], decay: 1.1, sustain: 0.45 };
  if (family === 5) return { harmonics: [1, 0.72, 0.45, 0.26, 0.14], decay: 0.8, sustain: 0.5 };
  if (family === 6) return { harmonics: [1, 0.6, 0.4, 0.24], decay: 0.7, sustain: 0.55 };
  if (family === 7) return { harmonics: [1, 0.85, 0.55, 0.3, 0.16], decay: 0.55, sustain: 0.6 };
  if (family === 8) return { harmonics: [1, 0.5, 0.3, 0.2], decay: 0.6, sustain: 0.5 };
  if (family === 9) return { harmonics: [1, 0.25, 0.12], decay: 0.4, sustain: 0.75 };
  if (family === 10) return { harmonics: [1, 0.65, 0.42, 0.2], decay: 1.0, sustain: 0.3 };
  if (family === 11) return { harmonics: [1, 0.75, 0.5, 0.3, 0.2], decay: 1.4, sustain: 0.4 };
  return { harmonics: [1, 0.5, 0.25], decay: 1.0, sustain: 0.35 };
}

function floatToWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeText = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
  writeText(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let index = 0; index < samples.length; index += 1) {
    const value = clamp(samples[index], -1, 1);
    view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function synthMidi(midi, onProgress, isCancelled) {
  const sampleRate = 44100;
  const limit = Math.min(midi.duration || 0, MIDI_MAX_SECONDS);
  const total = Math.max(1, Math.floor(limit * sampleRate) + Math.floor(sampleRate * 0.5));
  const mix = new Float32Array(total);
  const notes = midi.notes.filter((note) => note.start < limit);
  const programs = new Map();
  for (const track of midi.tracks) {
    for (const program of track.programs) programs.set(track, program);
  }

  for (let index = 0; index < notes.length; index += 1) {
    if (isCancelled && isCancelled()) throw new Error('Cancelled');
    const note = notes[index];
    const track = midi.tracks[note.track] || { programs: new Set() };
    const program = track.programs.size ? Array.from(track.programs)[0] : 0;
    const isDrum = note.channel === 9;
    const start = Math.floor(note.start * sampleRate);
    const length = Math.max(32, Math.floor(note.duration * sampleRate));
    const end = Math.min(total, start + length);
    const frequency = 440 * Math.pow(2, (note.midi - 69) / 12);
    const waveform = midiWaveform(isDrum ? 112 : program);
    const attack = Math.max(0.004, Math.min(0.06, 0.02 + 0.2 / Math.max(80, frequency)));
    const release = isDrum ? 0.08 : Math.max(0.05, Math.min(0.5, 0.15 + note.duration * 0.08));
    let noiseState = (note.midi * 9301 + note.start * 49297) % 233280;

    for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
      const t = (sampleIndex - start) / sampleRate;
      const remaining = (end - sampleIndex) / sampleRate;
      let envelope = Math.min(1, t / attack);
      envelope *= waveform.sustain + (1 - waveform.sustain) * Math.exp(-t / waveform.decay);
      if (remaining < release) envelope *= Math.max(0, remaining / release);
      let value = 0;
      if (isDrum) {
        noiseState = (noiseState * 16807) % 2147483647;
        value = ((noiseState / 2147483647) * 2 - 1) * Math.exp(-t * 22);
      } else {
        for (let harmonic = 0; harmonic < waveform.harmonics.length; harmonic += 1) {
          const multiple = harmonic + 1;
          if (frequency * multiple > sampleRate / 2.2) break;
          value += Math.sin(2 * Math.PI * frequency * multiple * t) * waveform.harmonics[harmonic];
        }
      }
      mix[sampleIndex] += value * envelope * (0.08 + note.velocity * 0.16);
    }

    if (index % 64 === 0) {
      if (onProgress) onProgress(5 + (index / Math.max(1, notes.length)) * 55);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  let peak = 0;
  for (let index = 0; index < total; index += 1) peak = Math.max(peak, Math.abs(mix[index]));
  const gain = peak > 0.9 ? 0.9 / peak : 1.4;
  for (let index = 0; index < total; index += 1) mix[index] = Math.tanh(mix[index] * gain);

  if (onProgress) onProgress(62);
  const blob = floatToWav(mix, sampleRate);
  return {
    blob,
    samples: mix,
    sampleRate,
    duration: Math.min(limit, total / sampleRate),
    truncated: (midi.duration || 0) > MIDI_MAX_SECONDS,
    notes: notes.length,
  };
}

/* =============================================================================
   AUDIO / VIDEO CONVERSION (ffmpeg.wasm single-thread core)
   ========================================================================== */

async function fetchAsBlobURL(url, mimeType) {
  const response = await fetch(url, { mode: 'cors' });
  if (!response.ok) throw new Error(`Could not download ${url.split('/').pop()} (HTTP ${response.status})`);
  const blob = await response.blob();
  return URL.createObjectURL(new Blob([blob], { type: mimeType }));
}

const FFmpegRunner = {
  instance: null,
  loading: null,
  lastProgressAt: 0,

  async cancel() {
    const instance = this.instance;
    this.instance = null;
    this.loading = null;
    if (instance) {
      try {
        await instance.terminate();
        appendLog('ffmpeg stopped by user.');
      } catch (_) {
        /* already stopped */
      }
    }
  },

  async ensure() {
    if (this.instance && this.instance.loaded) return this.instance;
    if (this.loading) return this.loading;

    if (!window.FFmpegWASM || !window.FFmpegWASM.FFmpeg) {
      throw new Error('ffmpeg.wasm could not load. Audio and video conversion needs one online visit to fetch the engine (~32 MB)');
    }

    this.loading = (async () => {
      const { FFmpeg } = window.FFmpegWASM;
      const ffmpeg = new FFmpeg();

      ffmpeg.on('log', ({ message }) => appendLog(message));
      ffmpeg.on('progress', ({ progress }) => {
        const item = state.items.find((candidate) => candidate.id === state.currentId);
        if (!item) return;
        const percent = clamp(Math.max(item.progress, Math.round((Number(progress) || 0) * 100)), 1, 99);
        const now = performance.now();
        if (now - this.lastProgressAt > 180) {
          this.lastProgressAt = now;
          setItemProgress(item, percent);
        }
      });

      showLog(true);
      appendLog('Loading ffmpeg.wasm single-thread core (~32 MB, cached after first run)…');

      try {
        const [workerURL, coreURL, wasmURL] = await Promise.all([
          fetchAsBlobURL(CDN.ffmpegWorker, 'text/javascript'),
          fetchAsBlobURL(CDN.ffmpegCore, 'text/javascript'),
          fetchAsBlobURL(CDN.ffmpegWasm, 'application/wasm'),
        ]);

        await ffmpeg.load({ classWorkerURL: workerURL, coreURL, wasmURL });
        appendLog('ffmpeg core ready. No SharedArrayBuffer required.');
        this.instance = ffmpeg;
        return ffmpeg;
      } catch (err) {
        appendLog('ffmpeg load failed: ' + (err && err.message ? err.message : err));
        throw new Error('Could not start ffmpeg.wasm (' + (err && err.message ? err.message : 'unknown error') + '). Video/audio conversion needs a network connection for the first load');
      }
    })().catch((err) => {
      this.loading = null;
      throw err;
    });

    return this.loading;
  },
};

function appendLog(line) {
  const output = $('#logOutput');
  if (!output) return;
  const text = String(line == null ? '' : line).replace(/\u001b\[[0-9;]*m/g, '').trim();
  if (!text) return;
  state.logs.push(text);
  if (state.logs.length > 400) state.logs.shift();
  output.textContent = state.logs.join('\n');
  output.scrollTop = output.scrollHeight;
}

function showLog(open = true) {
  const panel = $('#logPanel');
  if (!panel) return;
  panel.hidden = !open;
}

function buildFfmpegArgs(item, target) {
  const inputName = `input.${item.ext || 'bin'}`;
  const outputName = `output.${target}`;
  const audioOnly = item.mediaKind === 'audio';
  const args = ['-i', inputName];

  switch (target) {
    case 'mp3':
      args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k');
      break;
    case 'm4a':
      args.push('-vn', '-c:a', 'aac', '-b:a', '192k');
      break;
    case 'aac':
      args.push('-vn', '-c:a', 'aac', '-b:a', '192k');
      break;
    case 'wav':
      args.push('-vn', '-c:a', 'pcm_s16le', '-ar', '44100');
      break;
    case 'flac':
      args.push('-vn', '-c:a', 'flac');
      break;
    case 'aiff':
      args.push('-vn', '-c:a', 'pcm_s16be');
      break;
    case 'ogg':
      args.push('-vn', '-c:a', 'libvorbis', '-q:a', '5');
      break;
    case 'opus':
      args.push('-vn', '-c:a', 'libopus', '-b:a', '128k');
      break;
    case 'mp4':
      if (audioOnly) {
        args.push('-vn', '-c:a', 'aac', '-b:a', '160k');
      } else {
        args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart');
      }
      break;
    case 'webm':
      if (audioOnly) {
        args.push('-vn', '-c:a', 'libvorbis', '-q:a', '5');
      } else {
        args.push('-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '6', '-crf', '32', '-b:v', '1M', '-c:a', 'libvorbis', '-q:a', '5');
      }
      break;
    case 'mov':
      if (audioOnly) {
        args.push('-vn', '-c:a', 'aac', '-b:a', '160k');
      } else {
        args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k');
      }
      break;
    case 'mkv':
      if (audioOnly) {
        args.push('-vn', '-c:a', 'aac', '-b:a', '160k');
      } else {
        args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k');
      }
      break;
    case 'gif':
      args.push('-vf', 'fps=10,scale=720:-1:flags=lanczos', '-loop', '0');
      break;
    default:
      throw new Error(`Unsupported media target: ${target}`);
  }

  args.push('-y', outputName);
  return { args, inputName, outputName };
}

async function convertAV(item, target) {
  if (item.mediaKind === 'midi') return convertMidi(item, target);
  if (item.file.size > MAX_FFMPEG_BYTES) {
    throw new Error(`This ${fmtBytes(item.size)} file is beyond the safe in-browser ffmpeg limit (~${fmtBytes(MAX_FFMPEG_BYTES)}). Trim or compress it first`);
  }

  const ffmpeg = await FFmpegRunner.ensure();
  const { args, inputName, outputName } = buildFfmpegArgs(item, target);

  state.currentId = item.id;
  item.progress = 2;
  setItemProgress(item, 2);
  appendLog(`$ ffmpeg ${args.filter((value) => value !== '-y').join(' ')}`);

  try {
    const inputData = new Uint8Array(await item.file.arrayBuffer());
    await ffmpeg.writeFile(inputName, inputData);

    const code = await ffmpeg.exec(args);
    if (code !== 0) {
      throw new Error(`ffmpeg exited with code ${code}. Try a different target or a smaller clip`);
    }

    const data = await ffmpeg.readFile(outputName);
    const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    if (!bytes || !bytes.length) {
      throw new Error('ffmpeg produced an empty file — the source codec may not be supported by this build');
    }

    const blob = new Blob([bytes], { type: MIME[target] || 'application/octet-stream' });
    appendLog(`Done: ${outputName} (${fmtBytes(blob.size)})`);
    return {
      blob,
      name: `${baseName(item.name)}.${target}`,
      size: blob.size,
      kind: 'av',
    };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    if (/memory|allocat|out of bounds|OOM/i.test(message)) {
      throw new Error('The browser ran out of memory while transcoding. Try a shorter clip, a smaller resolution, or convert to audio only');
    }
    throw err;
  } finally {
    state.currentId = null;
    try {
      await ffmpeg.deleteFile(inputName);
    } catch (_) {
      /* already gone */
    }
    try {
      await ffmpeg.deleteFile(outputName);
    } catch (_) {
      /* already gone */
    }
  }
}

function canvasToJpeg(canvas, quality = 0.86) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) reject(new Error('The browser could not create video frames'));
      else resolve(blob);
    }, 'image/jpeg', quality);
  });
}

async function encodeMidiAudio(wavBlob, target, item) {
  const ffmpeg = await FFmpegRunner.ensure();
  const inputName = 'midi.wav';
  const outputName = `midi.${target}`;
  const codecs = {
    mp3: ['-vn', '-c:a', 'libmp3lame', '-b:a', '192k'],
    m4a: ['-vn', '-c:a', 'aac', '-b:a', '192k'],
    aac: ['-vn', '-c:a', 'aac', '-b:a', '192k'],
    ogg: ['-vn', '-c:a', 'libvorbis', '-q:a', '5'],
    opus: ['-vn', '-c:a', 'libopus', '-b:a', '128k'],
    flac: ['-vn', '-c:a', 'flac'],
    aiff: ['-vn', '-c:a', 'pcm_s16be'],
  };
  if (!codecs[target]) throw new Error(`Unsupported MIDI audio target: ${target}`);
  state.currentId = item.id;
  try {
    await ffmpeg.writeFile(inputName, new Uint8Array(await wavBlob.arrayBuffer()));
    const code = await ffmpeg.exec(['-i', inputName, ...codecs[target], '-y', outputName]);
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code} while encoding audio`);
    const data = await ffmpeg.readFile(outputName);
    const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    if (!bytes.length) throw new Error('ffmpeg produced an empty audio file');
    const blob = new Blob([bytes], { type: MIME[target] || 'audio/mpeg' });
    return { blob, name: `${baseName(item.name)}.${target}`, size: blob.size, kind: 'av' };
  } finally {
    state.currentId = null;
    for (const name of [inputName, outputName]) {
      try { await ffmpeg.deleteFile(name); } catch (_) { /* gone */ }
    }
  }
}

function midiTrackColor(track) {
  return ['#2383e2', '#2dd4bf', '#f59e0b', '#a78bfa', '#fb7185', '#84cc16'][track % 6];
}

function drawMidiFrame(ctx, midi, audio, time, duration, title) {
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;
  const background = ctx.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, '#0f1115');
  background.addColorStop(1, '#191d24');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#f2f4f8';
  ctx.font = '600 20px Inter, system-ui, sans-serif';
  ctx.fillText((title || 'MIDI').slice(0, 60), 32, 42);
  ctx.fillStyle = '#8f98a8';
  ctx.font = '500 12px Inter, system-ui, sans-serif';
  ctx.fillText(`${midi.noteCount.toLocaleString()} notes · ${midi.tracks.length} tracks · ${Math.round(midi.tempoBpm)} BPM`, 32, 64);

  const top = 88;
  const rollHeight = height - top - 118;
  const notes = midi.notes;
  let low = 127;
  let high = 0;
  for (const note of notes) {
    low = Math.min(low, note.midi);
    high = Math.max(high, note.midi);
  }
  if (low > high) { low = 48; high = 72; }
  low = Math.max(0, low - 2);
  high = Math.min(127, high + 2);
  const rows = Math.max(1, high - low + 1);
  const rowHeight = rollHeight / rows;
  const windowSeconds = 8;
  const pixelsPerSecond = width / windowSeconds;
  const playheadX = width * 0.28;
  const windowStart = time - windowSeconds * 0.28;

  ctx.fillStyle = 'rgba(255,255,255,0.03)';
  ctx.fillRect(0, top, width, rollHeight);
  ctx.strokeStyle = 'rgba(255,255,255,0.05)';
  ctx.lineWidth = 1;
  for (let second = Math.ceil(windowStart); second <= windowStart + windowSeconds; second += 1) {
    const x = playheadX + (second - time) * pixelsPerSecond;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + rollHeight);
    ctx.stroke();
  }

  for (const note of notes) {
    const noteEnd = note.start + note.duration;
    if (noteEnd < windowStart || note.start > windowStart + windowSeconds) continue;
    const x = playheadX + (note.start - time) * pixelsPerSecond;
    const noteWidth = Math.max(2, note.duration * pixelsPerSecond);
    const y = top + (high - note.midi) * rowHeight;
    ctx.fillStyle = midiTrackColor(note.track);
    ctx.globalAlpha = 0.55 + note.velocity * 0.45;
    ctx.fillRect(x, y + 1, noteWidth, Math.max(2, rowHeight - 2));
    ctx.globalAlpha = 1;
  }

  ctx.strokeStyle = '#f2f4f8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(playheadX, top - 8);
  ctx.lineTo(playheadX, top + rollHeight + 8);
  ctx.stroke();

  const waveTop = top + rollHeight + 14;
  const waveHeight = 52;
  ctx.fillStyle = 'rgba(35,131,226,0.16)';
  ctx.fillRect(0, waveTop, width, waveHeight);
  ctx.strokeStyle = '#2383e2';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  const step = Math.max(1, Math.floor(audio.samples.length / width));
  for (let x = 0; x < width; x += 1) {
    let peak = 0;
    const from = x * step;
    const to = Math.min(audio.samples.length, from + step);
    for (let index = from; index < to; index += 8) peak = Math.max(peak, Math.abs(audio.samples[index]));
    const y = waveTop + waveHeight / 2 - peak * waveHeight * 0.45;
    if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();

  const progress = clamp(time / Math.max(0.001, duration), 0, 1);
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.fillRect(32, height - 34, width - 64, 4);
  ctx.fillStyle = '#2383e2';
  ctx.fillRect(32, height - 34, (width - 64) * progress, 4);
  ctx.fillStyle = '#8f98a8';
  ctx.font = '500 11px Inter, system-ui, sans-serif';
  ctx.fillText(`${fmtDuration(time)} / ${fmtDuration(duration)}`, 32, height - 44);
}

async function renderMidiVideo(item, midi, audio, target) {
  const ffmpeg = await FFmpegRunner.ensure();
  const width = 960;
  const height = 540;
  const fps = MIDI_VIDEO_FPS;
  const seconds = Math.min(audio.duration, MIDI_VIDEO_SECONDS);
  const frames = Math.max(1, Math.ceil(seconds * fps));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const audioName = 'visualiser.wav';
  const outputName = `visualiser.${target}`;
  state.currentId = item.id;
  setItemProgress(item, 3);

  try {
    await ffmpeg.writeFile(audioName, new Uint8Array(await audio.blob.arrayBuffer()));
    for (let frame = 0; frame < frames; frame += 1) {
      if (state.cancelRequested) throw new Error('Cancelled');
      drawMidiFrame(ctx, midi, audio, frame / fps, seconds, baseName(item.name));
      const jpeg = await canvasToJpeg(canvas);
      await ffmpeg.writeFile(`frame${String(frame).padStart(5, '0')}.jpg`, new Uint8Array(await jpeg.arrayBuffer()));
      if (frame % 3 === 0) {
        setItemProgress(item, 5 + (frame / frames) * 58);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    const args = ['-framerate', String(fps), '-i', 'frame%05d.jpg'];
    if (target !== 'gif') args.push('-i', audioName);
    if (target === 'webm') {
      args.push('-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '6', '-crf', '32', '-b:v', '1M', '-c:a', 'libvorbis', '-q:a', '5');
    } else if (target === 'gif') {
      args.push('-vf', 'fps=10,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse', '-loop', '0', '-an', '-t', String(seconds));
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart');
    }
    if (target !== 'gif') args.push('-shortest');
    args.push('-y', outputName);
    appendLog(`$ ffmpeg ${args.join(' ')}`);
    const code = await ffmpeg.exec(args);
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code} while making the video`);
    const data = await ffmpeg.readFile(outputName);
    const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    if (!bytes.length) throw new Error('ffmpeg produced an empty video');
    const blob = new Blob([bytes], { type: MIME[target] || 'video/mp4' });
    return {
      blob,
      name: `${baseName(item.name)}.${target}`,
      size: blob.size,
      kind: 'av',
      note: target === 'gif'
        ? `720 px wide · 10 fps · no audio${midi.duration > MIDI_VIDEO_SECONDS ? ` · first ${MIDI_VIDEO_SECONDS}s` : ''}`
        : `${width}×${height} · ${fps} fps${midi.duration > MIDI_VIDEO_SECONDS ? ` · first ${MIDI_VIDEO_SECONDS}s` : ''}`,
    };
  } finally {
    state.currentId = null;
    try { await ffmpeg.deleteFile(audioName); } catch (_) { /* gone */ }
    try { await ffmpeg.deleteFile(outputName); } catch (_) { /* gone */ }
    for (let frame = 0; frame < frames; frame += 1) {
      try { await ffmpeg.deleteFile(`frame${String(frame).padStart(5, '0')}.jpg`); } catch (_) { /* gone */ }
    }
  }
}

async function convertMidi(item, target) {
  const midi = await parseMidi(item);
  if (!midi.noteCount) throw new Error('This MIDI file has no notes to render');
  if (midi.duration > MIDI_MAX_SECONDS) {
    toast(`Long MIDI (${fmtDuration(midi.duration)}) — rendering the first ${MIDI_MAX_SECONDS / 60} minutes`, 'warn');
  }

  item.progress = 1;
  setItemProgress(item, 1);
  const audio = await synthMidi(midi, (percent) => setItemProgress(item, percent), () => state.cancelRequested);
  if (target === 'wav') {
    return {
      blob: audio.blob,
      name: `${baseName(item.name)}.wav`,
      size: audio.blob.size,
      kind: 'av',
      note: `${midi.noteCount} notes · ${midi.tracks.length} tracks${audio.truncated ? ` · first ${MIDI_MAX_SECONDS / 60} min` : ''}`,
    };
  }
  if (target === 'mp4' || target === 'webm' || target === 'gif') {
    return renderMidiVideo(item, midi, audio, target);
  }
  return encodeMidiAudio(audio.blob, target, item);
}

async function gzipBlob(blob) {
  if (typeof CompressionStream !== 'function') {
    throw new Error('This browser cannot create GZIP files — Chrome, Edge, Firefox 113+ or Safari 16.4+ are required');
  }
  try {
    const stream = blob.stream().pipeThrough(new CompressionStream('gzip'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Blob([buffer], { type: MIME.gz });
  } catch (err) {
    throw new Error('GZIP compression failed: ' + (err && err.message ? err.message : err));
  }
}

async function gzipResult(item) {
  const blob = await gzipBlob(item.file);
  return {
    blob,
    name: `${item.name}.gz`,
    size: blob.size,
    kind: 'archive',
    note: `${fmtBytes(item.size)} → ${fmtBytes(blob.size)}`,
  };
}

async function convertCompressed(item, target) {
  if (target !== 'gunzip') throw new Error('Unsupported compressed-file action');
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This browser cannot extract GZIP files — Chrome, Edge, Firefox 113+ or Safari 16.4+ are required');
  }
  let buffer;
  try {
    const stream = item.file.stream().pipeThrough(new DecompressionStream('gzip'));
    buffer = await new Response(stream).arrayBuffer();
  } catch (err) {
    throw new Error('This file could not be decompressed — it may be corrupt or not a GZIP archive');
  }
  const name = item.name.replace(/\.(gz|gzip)$/i, '') || `${baseName(item.name)}.out`;
  const ext = extOf(name);
  const blob = new Blob([buffer], { type: MIME[ext] || 'application/octet-stream' });
  return {
    blob,
    name,
    size: blob.size,
    kind: 'file',
    note: `${fmtBytes(item.size)} → ${fmtBytes(blob.size)} decompressed`,
  };
}

/* =============================================================================
   SUBTITLES (SRT / VTT / ASS)
   ========================================================================== */

function subtitleSeconds(value) {
  const clean = String(value || '').trim().replace(',', '.');
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(clean);
  if (!match) return NaN;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const fraction = Number((match[4] || '0').padEnd(3, '0').slice(0, 3)) / 1000;
  return hours * 3600 + minutes * 60 + seconds + fraction;
}

function parseSubtitles(text, ext) {
  const source = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const cues = [];

  if (ext === 'lrc') {
    const timed = [];
    for (const line of source.split('\n')) {
      const stamps = Array.from(line.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g));
      if (!stamps.length) continue;
      const body = line.replace(/\[[^\]]*\]/g, '').trim();
      if (!body) continue;
      for (const stamp of stamps) {
        const minutes = Number(stamp[1]);
        const seconds = Number(stamp[2]);
        const fraction = Number((stamp[3] || '0').padEnd(3, '0').slice(0, 3)) / 1000;
        timed.push({ start: minutes * 60 + seconds + fraction, text: body });
      }
    }
    timed.sort((a, b) => a.start - b.start);
    return timed.map((entry, index) => {
      const next = timed[index + 1];
      const inferred = next && next.start > entry.start ? Math.min(next.start, entry.start + 10) : entry.start + 4;
      return { start: entry.start, end: inferred, text: entry.text };
    });
  }

  if (ext === 'sbv') {
    for (const block of source.split(/\n{2,}/)) {
      const lines = block.split('\n').filter((line) => line.trim());
      const timingIndex = lines.findIndex((line) => /^\d{1,2}:\d{2}:\d{2}\.\d{1,3},\d{1,2}:\d{2}:\d{2}\.\d{1,3}$/.test(line.trim()));
      if (timingIndex < 0) continue;
      const [from, to] = lines[timingIndex].split(',');
      const start = subtitleSeconds(from);
      const end = subtitleSeconds(to);
      const body = lines.slice(timingIndex + 1).join('\n').trim();
      if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
    }
    return cues;
  }

  if (ext === 'ass' || ext === 'ssa') {
    const section = source.split(/\[Events\]/i)[1] || '';
    const formatLine = /^Format:\s*(.+)$/im.exec(section);
    const fields = formatLine ? formatLine[1].split(',').map((field) => field.trim().toLowerCase()) : [];
    const startIndex = Math.max(0, fields.indexOf('start'));
    const endIndex = Math.max(1, fields.indexOf('end'));
    const textIndex = Math.max(2, fields.indexOf('text'));
    for (const line of section.split('\n')) {
      const match = /^Dialogue:\s*(.+)$/i.exec(line.trim());
      if (!match) continue;
      const parts = match[1].split(',');
      if (parts.length <= textIndex) continue;
      const start = subtitleSeconds(parts[startIndex]);
      const end = subtitleSeconds(parts[endIndex]);
      const body = parts.slice(textIndex).join(',').replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').trim();
      if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
    }
    return cues;
  }

  const blocks = source.split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim());
    if (!lines.length || /^WEBVTT/i.test(lines[0])) continue;
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const [from, to] = lines[timingIndex].split('-->');
    const start = subtitleSeconds(from);
    const end = subtitleSeconds(String(to || '').trim().split(/\s+/)[0]);
    const body = lines.slice(timingIndex + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
  }
  return cues;
}

function subtitleStamp(seconds, comma = false) {
  const value = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const whole = Math.floor(value % 60);
  const millis = Math.round((value - Math.floor(value)) * 1000);
  const fraction = String(millis).padStart(3, '0');
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(whole).padStart(2, '0')}${comma ? ',' : '.'}${fraction}`;
}

function serializeSubtitles(cues, target, title) {
  if (target === 'txt') return cues.map((cue) => cue.text).join('\n\n');
  if (target === 'lrc') {
    const lrcStamp = (value) => {
      const total = Math.max(0, Number(value) || 0);
      const minutes = Math.floor(total / 60);
      const seconds = Math.floor(total % 60);
      const centis = Math.min(99, Math.round((total - Math.floor(total)) * 100));
      return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
    };
    return cues.map((cue) => `[${lrcStamp(cue.start)}]${cue.text.replace(/\n/g, ' / ')}`).join('\n') + '\n';
  }
  if (target === 'sbv') {
    const sbvStamp = (value) => subtitleStamp(value).replace(/^00:/, '0:');
    return cues.map((cue, index) => `${index + 1}\n${sbvStamp(cue.start)},${sbvStamp(cue.end)}\n${cue.text}`).join('\n\n') + '\n';
  }
  if (target === 'srt') {
    return cues.map((cue, index) => `${index + 1}\n${subtitleStamp(cue.start, true)} --> ${subtitleStamp(cue.end, true)}\n${cue.text}`).join('\n\n') + '\n';
  }
  if (target === 'vtt') {
    return `WEBVTT\n\n${cues.map((cue) => `${subtitleStamp(cue.start)} --> ${subtitleStamp(cue.end)}\n${cue.text}`).join('\n\n')}\n`;
  }
  if (target === 'ass') {
    const header = `[Script Info]\nTitle: ${title || 'Converted subtitles'}\nScriptType: v4.00+\nWrapStyle: 0\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,30,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    const assStamp = (value) => {
      const total = Math.max(0, Number(value) || 0);
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const seconds = Math.floor(total % 60);
      const centis = Math.min(99, Math.round((total - Math.floor(total)) * 100));
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
    };
    return header + cues.map((cue) => `Dialogue: 0,${assStamp(cue.start)},${assStamp(cue.end)},Default,,0,0,0,,${cue.text.replace(/\n/g, '\\N')}`).join('\n') + '\n';
  }
  throw new Error('Unsupported subtitle target');
}

async function convertSubtitle(item, target) {
  const text = await item.file.text();
  const cues = parseSubtitles(text, item.ext);
  if (!cues.length) throw new Error('No subtitle cues were found in this file');
  const output = serializeSubtitles(cues, target, baseName(item.name));
  const blob = new Blob([output], { type: MIME[target] || 'text/plain' });
  return {
    blob,
    name: `${baseName(item.name)}.${target}`,
    size: blob.size,
    kind: 'subtitle',
    text: output,
    preview: output.split('\n').slice(0, 18).join('\n'),
    note: `${cues.length} cues`,
  };
}

/* =============================================================================
   FONTS (TTF / OTF / WOFF2)
   ========================================================================== */

function sfntInfo(bytes) {
  if (!bytes || bytes.length < 12) return { flavor: 'unknown', family: '', subfamily: '' };
  const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  let flavor = 'OpenType (CFF)';
  if (signature === '\u0000\u0001\u0000\u0000') flavor = 'TrueType';
  else if (signature === 'true' || signature === 'typ1') flavor = 'TrueType';
  else if (signature === 'OTTO') flavor = 'OpenType (CFF)';
  else if (signature === 'wOF2') flavor = 'WOFF2';

  let family = '';
  let subfamily = '';
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tableCount = view.getUint16(4);
    let nameOffset = -1;
    let nameLength = 0;
    for (let index = 0; index < tableCount; index += 1) {
      const offset = 12 + index * 16;
      const tag = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
      if (tag === 'name') {
        nameOffset = view.getUint32(offset + 8);
        nameLength = view.getUint32(offset + 12);
        break;
      }
    }
    if (nameOffset >= 0 && nameOffset + nameLength <= bytes.length) {
      const count = view.getUint16(nameOffset + 2);
      const strings = nameOffset + view.getUint16(nameOffset + 4);
      const names = new Map();
      for (let index = 0; index < count; index += 1) {
        const record = nameOffset + 6 + index * 12;
        if (record + 12 > bytes.length) break;
        const platform = view.getUint16(record);
        const nameId = view.getUint16(record + 6);
        const length = view.getUint16(record + 8);
        const offset = strings + view.getUint16(record + 10);
        if (offset + length > bytes.length) continue;
        if (nameId !== 1 && nameId !== 2 && nameId !== 6) continue;
        let value = '';
        if (platform === 3) {
          for (let i = 0; i < length; i += 2) value += String.fromCharCode((bytes[offset + i] << 8) | bytes[offset + i + 1]);
        } else {
          for (let i = 0; i < length; i += 1) value += String.fromCharCode(bytes[offset + i]);
        }
        if (!names.has(nameId)) names.set(nameId, value.replace(/\u0000/g, ''));
      }
      family = names.get(1) || names.get(6) || '';
      subfamily = names.get(2) || '';
    }
  } catch (_) {
    /* a damaged name table should not block conversion */
  }
  return { flavor, family, subfamily };
}

async function convertFont(item, target) {
  let bytes = new Uint8Array(await item.file.arrayBuffer());
  let info = sfntInfo(bytes);
  let flavor = info.flavor;

  if (item.ext === 'woff2' || bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32) {
    const { decompress } = await loadWoff2Engine();
    const raw = await decompress(bytes);
    bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    info = sfntInfo(bytes);
    flavor = info.flavor;
  }

  if (target === 'woff2') {
    const { compress } = await loadWoff2Engine();
    const compressed = await compress(bytes);
    const output = compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed);
    return {
      blob: new Blob([output], { type: MIME.woff2 }),
      name: `${baseName(item.name)}.woff2`,
      size: output.length,
      kind: 'font',
      note: `${info.family || 'Font'}${info.subfamily ? ` ${info.subfamily}` : ''} · WOFF2`,
    };
  }

  if (target === 'ttf' && flavor !== 'TrueType') {
    throw new Error('This font uses CFF outlines. Browsers can repackage it as OTF or WOFF2, but cannot rebuild CFF outlines as TrueType');
  }

  const output = bytes;
  const blob = new Blob([output], { type: MIME[target] || 'font/ttf' });
  return {
    blob,
    name: `${baseName(item.name)}.${target}`,
    size: output.length,
    kind: 'font',
    note: `${info.family || 'Font'}${info.subfamily ? ` ${info.subfamily}` : ''} · ${flavor}`,
  };
}

/* =============================================================================
   ARCHIVES (JSZip)
   ========================================================================== */

function parseTar(bytes) {
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  let offset = 0;
  let longName = '';
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => decoder.decode(header.subarray(start, start + length)).replace(/\u0000.*$/s, '').trim();
    const size = parseInt(field(124, 12) || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const name = longName || field(0, 100);
    const prefix = field(345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const dataStart = offset + 512;
    const dataEnd = Math.min(bytes.length, dataStart + size);
    if (type === 'L') {
      longName = decoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\u0000.*$/s, '').trim();
    } else {
      longName = '';
      if ((type === '0' || type === '\u0000' || type === '7') && fullName) {
        entries.push({ name: fullName, size, bytes: bytes.slice(dataStart, dataEnd) });
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function buildTar(entries) {
  const blocks = [];
  const encoder = new TextEncoder();
  const octal = (value, length) => Math.max(0, Math.floor(Number(value) || 0)).toString(8).padStart(length - 1, '0') + '\u0000';
  for (const entry of entries) {
    const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || []);
    const header = new Uint8Array(512);
    let name = entry.name.replace(/^\/+/, '');
    let prefix = '';
    if (encoder.encode(name).length > 100) {
      const parts = name.split('/');
      prefix = parts.slice(0, -1).join('/');
      name = parts[parts.length - 1];
    }
    header.set(encoder.encode(name).subarray(0, 100), 0);
    header.set(encoder.encode(prefix).subarray(0, 155), 345);
    header.set(encoder.encode(octal(0o644, 8)), 100);
    header.set(encoder.encode(octal(0, 8)), 108);
    header.set(encoder.encode(octal(0, 8)), 116);
    header.set(encoder.encode(octal(data.length, 12)), 124);
    header.set(encoder.encode(octal(Math.floor(Date.now() / 1000), 12)), 136);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.set(encoder.encode('ustar\u000000'), 257);
    header.set(encoder.encode('00'), 263);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.set(encoder.encode(checksum.toString(8).padStart(6, '0') + '\u0000 '), 148);
    blocks.push(header, data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding) blocks.push(new Uint8Array(padding));
  }
  blocks.push(new Uint8Array(1024));
  return new Blob(blocks, { type: MIME.tar });
}

async function read7z(item) {
  const factory = await loadSevenZip();
  const sevenZip = await factory({
    locateFile: (file) => new URL(file, 'https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/').href,
    print: () => {},
    printErr: () => {},
  });
  cacheEngineAssets(['https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm']);
  const input = new Uint8Array(await item.file.arrayBuffer());
  const stream = sevenZip.FS.open('input.7z', 'w+');
  sevenZip.FS.write(stream, input, 0, input.length);
  sevenZip.FS.close(stream);
  sevenZip.FS.mkdir('out');
  try {
    sevenZip.callMain(['x', 'input.7z', '-oout', '-y']);
  } catch (err) {
    if (!/ExitStatus|exit/i.test(String(err && err.message))) throw err;
  }
  const entries = [];
  const walk = (directory, prefix = '') => {
    for (const name of sevenZip.FS.readdir(directory)) {
      if (name === '.' || name === '..') continue;
      const path = `${directory}/${name}`;
      const stat = sevenZip.FS.stat(path);
      if (sevenZip.FS.isDir(stat.mode)) walk(path, `${prefix}${name}/`);
      else entries.push({ name: `${prefix}${name}`, size: stat.size, bytes: sevenZip.FS.readFile(path) });
    }
  };
  walk('out');
  return entries;
}

async function build7z(entries) {
  const factory = await loadSevenZip();
  const sevenZip = await factory({
    locateFile: (file) => new URL(file, 'https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/').href,
    print: () => {},
    printErr: () => {},
  });
  cacheEngineAssets(['https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm']);
  sevenZip.FS.mkdir('work');
  const names = [];
  const used = new Set();
  for (const entry of entries) {
    const clean = String(entry.name || 'file').replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..').join('/') || 'file';
    let name = clean;
    let counter = 1;
    while (used.has(name)) {
      const dot = clean.lastIndexOf('.');
      name = dot > 0 ? `${clean.slice(0, dot)}-${counter}${clean.slice(dot)}` : `${clean}-${counter}`;
      counter += 1;
    }
    used.add(name);
    const path = `work/${name}`;
    const parts = name.split('/');
    let directory = 'work';
    for (const part of parts.slice(0, -1)) {
      directory += `/${part}`;
      try { sevenZip.FS.mkdir(directory); } catch (_) { /* exists */ }
    }
    const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || []);
    sevenZip.FS.writeFile(path, data);
    names.push(name);
  }
  try {
    sevenZip.FS.chdir('work');
    sevenZip.callMain(['a', '../output.7z', ...names, '-t7z', '-mx=5', '-y']);
    sevenZip.FS.chdir('/');
  } catch (err) {
    sevenZip.FS.chdir('/');
    if (!/ExitStatus|exit/i.test(String(err && err.message))) throw err;
  }
  const bytes = sevenZip.FS.readFile('output.7z');
  if (!bytes || !bytes.length) throw new Error('7-Zip could not create the archive');
  return new Blob([bytes], { type: MIME['7z'] });
}

async function readArchiveEntries(item) {
  if (item.ext === '7z') {
    const entries = await read7z(item);
    return entries.map((entry) => ({ ...entry, file: null }));
  }
  if (item.ext === 'tar') {
    const entries = parseTar(new Uint8Array(await item.file.arrayBuffer()));
    return entries.map((entry) => ({ ...entry, file: null }));
  }
  if (!window.JSZip) throw new Error('JSZip is unavailable — check your connection and reload');
  let zip;
  try {
    zip = await JSZip.loadAsync(await item.file.arrayBuffer());
  } catch (err) {
    throw new Error('This archive could not be read: ' + (err.message || 'invalid ZIP data'));
  }
  return Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => ({ name: entry.name, size: Number(entry._data && entry._data.uncompressedSize) || 0, file: entry }));
}

async function archiveEntryBytes(entry) {
  if (entry.bytes instanceof Uint8Array) return entry.bytes;
  if (entry.file && typeof entry.file.async === 'function') return entry.file.async('uint8array');
  throw new Error('That archive entry is no longer available');
}

async function convertArchive(item, target) {
  const files = await readArchiveEntries(item);
  if (!files.length) throw new Error('This archive contains no files');

  if (target === 'inspect') {
    const entries = files.slice(0, MAX_ZIP_ENTRIES);
    const total = files.reduce((sum, entry) => sum + (entry.size || 0), 0);
    item.entries = entries;
    return {
      blob: null,
      name: item.name,
      size: null,
      kind: 'archive',
      note: `${files.length} file${files.length === 1 ? '' : 's'} · ${fmtBytes(total)} uncompressed`,
      entries,
    };
  }

  if (target === 'zip') {
    if (!window.JSZip) throw new Error('JSZip is unavailable — check your connection and reload');
    const output = new JSZip();
    const used = new Set();
    for (const entry of files) output.file(uniqueName(entry.name, used), await archiveEntryBytes(entry));
    const blob = await output.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    return { blob, name: `${baseName(item.name)}.zip`, size: blob.size, kind: 'archive', preview: `${files.length} entries recompressed locally` };
  }

  if (target === 'tar' || target === 'targz') {
    const loaded = [];
    for (const entry of files) loaded.push({ name: entry.name, bytes: await archiveEntryBytes(entry) });
    const tar = buildTar(loaded);
    const blob = target === 'targz' ? await gzipBlob(tar) : tar;
    const suffix = target === 'targz' ? '.tar.gz' : '.tar';
    return { blob, name: `${baseName(item.name)}${suffix}`, size: blob.size, kind: 'archive', preview: `${files.length} entries packed as ${target === 'targz' ? 'TAR.GZ' : 'TAR'}` };
  }

  if (target === '7z') {
    const loaded = [];
    for (const entry of files) loaded.push({ name: entry.name, bytes: await archiveEntryBytes(entry) });
    const blob = await build7z(loaded);
    return { blob, name: `${baseName(item.name)}.7z`, size: blob.size, kind: 'archive', preview: `${files.length} entries packed as 7Z` };
  }

  throw new Error('Unsupported archive action');
}

async function downloadZipEntry(item, index) {
  const entries = (item.result && item.result.entries) || item.entries || [];
  const entry = entries[index];
  if (!entry) {
    toast('That archive entry is no longer available — inspect the archive again', 'warn');
    return;
  }
  try {
    const bytes = await archiveEntryBytes(entry);
    downloadBlob(new Blob([bytes]), entry.name.split('/').pop() || 'file');
  } catch (err) {
    toast('Could not extract that entry: ' + err.message, 'err');
  }
}

async function extractArchive(item) {
  const entries = (item.result && item.result.entries) || item.entries || [];
  if (!entries.length) {
    toast('Inspect the archive first', 'warn');
    return;
  }
  if (!window.JSZip) {
    toast('JSZip is unavailable', 'err');
    return;
  }
  try {
    const zip = new JSZip();
    const used = new Set();
    for (const entry of entries) {
      const data = await archiveEntryBytes(entry);
      zip.file(uniqueName(entry.name, used), data);
    }
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    downloadBlob(blob, `${baseName(item.name)}-extracted.zip`);
    toast(`${entries.length} files extracted into a new ZIP`, 'ok');
  } catch (err) {
    toast('Extraction failed: ' + err.message, 'err');
  }
}

/* =============================================================================
   HISTORY (localStorage)
   ========================================================================== */

function loadHistory() {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    state.history = Array.isArray(parsed) ? parsed.slice(0, 40) : [];
  } catch (_) {
    state.history = [];
  }
}

function saveHistory() {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, 40)));
  } catch (_) {
    /* private mode or quota — history is a nicety */
  }
}

function pushHistory(entry) {
  state.history.unshift(entry);
  if (state.history.length > 40) state.history.length = 40;
  saveHistory();
  renderHistory();
}

function historyIcon(extension) {
  const ext = String(extension || '').toLowerCase();
  if (ext === 'gz' || ext === 'gzip') return 'archive';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'film';
  if (AUDIO_EXTS.has(ext)) return 'music';
  if (DATA_EXTS.has(ext)) return 'table';
  if (DOC_EXTS.has(ext) || ext === 'pdf' || ext === 'docx') return 'file-text';
  if (SUB_EXTS.has(ext)) return 'captions';
  if (FONT_EXTS.has(ext)) return 'type';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  return 'file';
}

function renderHistory() {
  const list = $('#historyList');
  const summary = $('#historySummary');
  if (!list) return;

  if (!state.history.length) {
    list.innerHTML = `<div class="history-empty"><i data-lucide="history"></i>No conversions yet. Drop a file to start — this log never leaves your browser.</div>`;
    if (summary) summary.textContent = 'Stored only in this browser.';
    refreshIcons();
    return;
  }

  list.innerHTML = state.history.map((entry) => {
    const saved = entry.inSize && entry.outSize ? Math.round((1 - entry.outSize / entry.inSize) * 100) : null;
    const savings = saved === null ? '' : saved > 0 ? `−${saved}%` : saved < 0 ? `+${Math.abs(saved)}%` : '0%';
    return `
      <div class="history-row">
        <span class="hi-icon"><i data-lucide="${historyIcon(entry.to)}"></i></span>
        <div class="hi-main">
          <div class="hi-name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</div>
          <div class="hi-sub">${escapeHtml(entry.from)} → ${escapeHtml(entry.to)} · ${escapeHtml(timeAgo(entry.at))}</div>
        </div>
        <div class="hi-sizes">
          <span>${fmtBytes(entry.inSize)} → ${fmtBytes(entry.outSize)}</span>
          ${savings ? `<span class="badge ${saved > 0 ? 'save' : saved < 0 ? 'grow' : 'ghost'}">${savings}</span>` : ''}
        </div>
      </div>`;
  }).join('');

  if (summary) {
    summary.textContent = `${state.history.length} recent conversion${state.history.length === 1 ? '' : 's'} · stored in localStorage only.`;
  }
  refreshIcons();
}

/* =============================================================================
   DATA & TEXT TOOL
   ========================================================================== */

function b64ToUtf8(base64) {
  const normalized = String(base64 || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function utf8ToB64(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function parseScalar(raw) {
  const value = String(raw).trim();
  if (!value) return '';

  if (value.startsWith('"') && value.endsWith('"') && value.length > 1) {
    try {
      return JSON.parse(value);
    } catch (_) {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length > 1) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('[') || value.startsWith('{')) {
    try {
      return JSON.parse(value.replace(/'/g, '"'));
    } catch (_) {
      return value;
    }
  }
  if (/^(true|yes|on)$/i.test(value)) return true;
  if (/^(false|no|off)$/i.test(value)) return false;
  if (/^(null|~)$/i.test(value)) return null;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) return Number(value);
  return value.replace(/\s+#.*$/, '');
}

function parseYaml(source) {
  const lines = String(source || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.trim() && !/^\s*#/.test(line));

  if (!lines.length) return {};

  let index = 0;
  const indentOf = (line) => (/^\s*/.exec(line) || [''])[0].length;
  const nextMoreIndented = (baseIndent) => index < lines.length && indentOf(lines[index]) > baseIndent;

  const parseBlock = (indent) => {
    const first = lines[index];
    const isList = /^\s*-(\s|$)/.test(first) && indentOf(first) === indent;

    if (isList) {
      const list = [];
      while (index < lines.length) {
        const line = lines[index];
        const match = /^(\s*)-(\s*)(.*)$/.exec(line);
        if (!match || match[1].length !== indent) break;
        const rest = match[3].trim();
        index += 1;

        if (!rest) {
          list.push(nextMoreIndented(indent) ? parseBlock(indentOf(lines[index])) : null);
          continue;
        }

        const keyValue = /^([^:]+):(?:\s+(.*))?$/.exec(rest);
        if (keyValue) {
          const object = {};
          const key = keyValue[1].trim().replace(/^["']|["']$/g, '');
          if (keyValue[2] === undefined || keyValue[2] === '') {
            object[key] = nextMoreIndented(indent) ? parseBlock(indentOf(lines[index])) : null;
          } else {
            object[key] = parseScalar(keyValue[2]);
          }
          while (index < lines.length) {
            const nestedLine = lines[index];
            const nestedMatch = /^(\s*)([^:]+):(?:\s+(.*))?$/.exec(nestedLine);
            if (!nestedMatch || nestedMatch[1].length <= indent) break;
            index += 1;
            const nestedKey = nestedMatch[2].trim().replace(/^["']|["']$/g, '');
            if (nestedMatch[3] === undefined || nestedMatch[3] === '') {
              object[nestedKey] = nextMoreIndented(indent) ? parseBlock(indentOf(lines[index])) : null;
            } else {
              object[nestedKey] = parseScalar(nestedMatch[3]);
            }
          }
          list.push(object);
        } else {
          list.push(parseScalar(rest));
        }
      }
      return list;
    }

    const object = {};
    while (index < lines.length) {
      const line = lines[index];
      const match = /^(\s*)([^:]+):(?:\s+(.*))?$/.exec(line);
      if (!match || match[1].length !== indent) break;
      index += 1;
      const key = match[2].trim().replace(/^["']|["']$/g, '');
      if (match[3] === undefined || match[3] === '') {
        object[key] = nextMoreIndented(indent) ? parseBlock(indentOf(lines[index])) : null;
      } else {
        object[key] = parseScalar(match[3]);
      }
    }
    return object;
  };

  const result = parseBlock(indentOf(lines[0]));
  if (index < lines.length) {
    throw new Error('Could not parse YAML near: ' + lines[index].trim().slice(0, 48));
  }
  return result;
}

function yamlScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const text = String(value);
  if (!text) return '""';
  if (/^[\s]|[\s]$|[:#\-?&*!|>'"%@`{}\[\],]|^(true|false|yes|no|null|~|-?\d)/i.test(text) || text.includes('\n')) {
    return JSON.stringify(text);
  }
  return text;
}

function toYaml(value, depth = 0) {
  const pad = '  '.repeat(depth);

  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return value.map((entry) => {
      if (entry && typeof entry === 'object') {
        if (Array.isArray(entry)) return `${pad}- ${toYaml(entry, depth + 1).trimStart()}`;
        const keys = Object.keys(entry);
        if (!keys.length) return `${pad}- {}`;
        const [firstKey, ...restKeys] = keys;
        const firstValue = entry[firstKey];
        const firstLine = firstValue && typeof firstValue === 'object'
          ? `${pad}- ${firstKey}:\n${toYaml(firstValue, depth + 2)}`
          : `${pad}- ${firstKey}: ${yamlScalar(firstValue)}`;
        const rest = restKeys.map((key) => {
          const nested = entry[key];
          return nested && typeof nested === 'object'
            ? `${pad}  ${key}:\n${toYaml(nested, depth + 2)}`
            : `${pad}  ${key}: ${yamlScalar(nested)}`;
        }).join('\n');
        return rest ? `${firstLine}\n${rest}` : firstLine;
      }
      return `${pad}- ${yamlScalar(entry)}`;
    }).join('\n');
  }

  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (!keys.length) return '{}';
    return keys.map((key) => {
      const nested = value[key];
      if (nested && typeof nested === 'object') {
        return `${pad}${key}:\n${toYaml(nested, depth + 1)}`;
      }
      return `${pad}${key}: ${yamlScalar(nested)}`;
    }).join('\n');
  }

  return `${pad}${yamlScalar(value)}`;
}

function decodeJwt(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length < 2) throw new Error('This does not look like a JWT (expected header.payload.signature)');

  let header;
  let payload;
  try {
    header = JSON.parse(b64ToUtf8(parts[0]));
  } catch (_) {
    throw new Error('The JWT header is not valid base64url JSON');
  }
  try {
    payload = JSON.parse(b64ToUtf8(parts[1]));
  } catch (_) {
    throw new Error('The JWT payload is not valid base64url JSON');
  }

  const result = { header, payload, signature: parts[2] || '' };

  if (payload && typeof payload === 'object' && payload.exp) {
    const expiresAt = new Date(payload.exp * 1000);
    result.expiresAt = expiresAt.toISOString();
    result.expired = expiresAt.getTime() < Date.now();
  }
  if (payload && typeof payload === 'object' && payload.iat) {
    result.issuedAt = new Date(payload.iat * 1000).toISOString();
  }

  return result;
}

function parseDataText(raw, format) {
  switch (format) {
    case 'json': {
      const value = JSON.parse(raw);
      const count = Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 1;
      return { value, note: Array.isArray(value) ? `${count} items` : `${count} keys` };
    }
    case 'csv':
    case 'tsv': {
      if (!window.Papa) throw new Error('PapaParse is unavailable — check your connection');
      const parsed = Papa.parse(raw.trim(), {
        header: true,
        skipEmptyLines: 'greedy',
        delimiter: format === 'tsv' ? '\t' : undefined,
      });
      if (parsed.errors && parsed.errors.length && !parsed.data.length) {
        throw new Error(parsed.errors[0].message);
      }
      const table = normalizeRows(parsed.data.map(flattenRow));
      return { value: table.rows, note: `${table.rows.length} rows × ${table.fields.length} cols` };
    }
    case 'yaml': {
      const value = parseYaml(raw);
      const count = Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 1;
      return { value, note: `${count} ${Array.isArray(value) ? 'items' : 'keys'}` };
    }
    case 'xml': {
      const value = parseXml(raw);
      const count = value && typeof value === 'object' ? Object.keys(value).length : 1;
      return { value, note: `${count} node${count === 1 ? '' : 's'}` };
    }
    case 'ndjson': {
      const lines = raw.split(/\r?\n/).filter((line) => line.trim());
      if (!lines.length) throw new Error('This NDJSON input has no records');
      const rows = lines.map((line, index) => {
        try {
          return JSON.parse(line);
        } catch (err) {
          throw new Error(`Invalid NDJSON on line ${index + 1}: ${err.message}`);
        }
      });
      return { value: rows, note: `${rows.length} record${rows.length === 1 ? '' : 's'}` };
    }
    case 'base64': {
      const decoded = b64ToUtf8(raw);
      try {
        return { value: JSON.parse(decoded), note: 'base64 → JSON' };
      } catch (_) {
        return { value: decoded, note: `${decoded.length} chars` };
      }
    }
    case 'url': {
      const decoded = decodeURIComponent(raw.trim());
      try {
        return { value: JSON.parse(decoded), note: 'URL-decoded JSON' };
      } catch (_) {
        return { value: decoded, note: `${decoded.length} chars` };
      }
    }
    case 'jwt': {
      const value = decodeJwt(raw);
      return { value, note: value.expired ? 'decoded · token expired' : 'decoded locally' };
    }
    default:
      throw new Error('Unsupported input format');
  }
}

function toDelimited(value, delimiter) {
  if (Array.isArray(value)) {
    if (!value.length) return '';
    if (value.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
      const table = normalizeRows(value.map(flattenRow));
      return rowsToCsv(table.rows, table.fields, delimiter);
    }
    return value.map((entry) => (entry && typeof entry === 'object' ? JSON.stringify(entry) : String(entry == null ? '' : entry)))
      .map((cell) => (/[",\n\r]/.test(cell) || cell.includes(delimiter) ? `"${cell.replace(/"/g, '""')}"` : cell))
      .join(delimiter);
  }
  if (value && typeof value === 'object') {
    return rowsToCsv(
      Object.entries(value).map(([key, entry]) => ({ key, value: entry && typeof entry === 'object' ? JSON.stringify(entry) : entry })),
      ['key', 'value'],
      delimiter
    );
  }
  return String(value == null ? '' : value);
}

function stringifyDataValue(value, format, pretty) {
  switch (format) {
    case 'json':
      return JSON.stringify(value, null, pretty ? 2 : 0);
    case 'yaml':
      return toYaml(value);
    case 'xml':
      return valueToXml(value, 'data');
    case 'ndjson':
      return Array.isArray(value)
        ? value.map((entry) => JSON.stringify(entry)).join('\n')
        : JSON.stringify(value);
    case 'csv':
      return toDelimited(value, ',');
    case 'tsv':
      return toDelimited(value, '\t');
    case 'base64':
      return utf8ToB64(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    case 'url':
      return encodeURIComponent(typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 2 : 0));
    case 'sql': {
      if (Array.isArray(value) && value.length && value.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
        const table = normalizeRows(value.map(flattenRow));
        return rowsToSql(table.rows, table.fields.length ? table.fields : ['value'], 'converted_data');
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rows = Object.entries(value).map(([key, entry]) => ({
          key,
          value: entry && typeof entry === 'object' ? JSON.stringify(entry) : entry,
        }));
        return rowsToSql(rows, ['key', 'value'], 'converted_data');
      }
      return rowsToSql([{ value }], ['value'], 'converted_data');
    }
    case 'html': {
      if (Array.isArray(value) && value.length && value.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
        const table = normalizeRows(value.map(flattenRow));
        return rowsToHtml(table.rows, table.fields.length ? table.fields : ['value'], 'Converted data');
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rows = Object.entries(value).map(([key, entry]) => ({
          key,
          value: entry && typeof entry === 'object' ? JSON.stringify(entry) : entry,
        }));
        return rowsToHtml(rows, ['key', 'value'], 'Converted data');
      }
      return rowsToHtml([{ value }], ['value'], 'Converted data');
    }
    default:
      throw new Error('Unsupported output format');
  }
}

function convertDataTool() {
  const input = $('#dataInput');
  const output = $('#dataOutput');
  const status = $('#dataStatus');
  if (!input || !output || !status) return;

  const raw = input.value;
  $('#dataInMeta').textContent = fmtBytes(new Blob([raw]).size);

  if (!raw.trim()) {
    output.value = '';
    $('#dataOutMeta').textContent = '';
    status.textContent = 'Ready';
    status.style.color = '';
    return;
  }

  const inFormat = $('#dataInFmt').value;
  const outFormat = $('#dataOutFmt').value;

  try {
    const parsed = parseDataText(raw, inFormat);
    const text = stringifyDataValue(parsed.value, outFormat, state.pretty);
    output.value = text;
    $('#dataOutMeta').textContent = `${fmtBytes(new Blob([text]).size)} · ${outFormat.toUpperCase()}`;
    status.textContent = `✓ ${inFormat.toUpperCase()} → ${outFormat.toUpperCase()}${parsed.note ? ` · ${parsed.note}` : ''}`;
    status.style.color = '#5eead4';
  } catch (err) {
    output.value = '';
    $('#dataOutMeta').textContent = '';
    status.textContent = '✕ ' + (err.message || 'Could not convert this input');
    status.style.color = '#fca5a5';
  }
}

/* =============================================================================
   UNIT & COLOUR TOOLS
   ========================================================================== */

function cssPxPerUnit(unit) {
  const remBase = clamp(parseFloat($('#cssRemBase').value) || 16, 1, 200);
  const viewport = clamp(parseFloat($('#cssViewport').value) || 1440, 1, 100000);
  switch (unit) {
    case 'px':
      return 1;
    case 'rem':
    case 'em':
      return remBase;
    case 'pt':
      return 96 / 72;
    case 'vw':
      return viewport / 100;
    case '%':
      return remBase / 100;
    default:
      return 1;
  }
}

function syncCss(sourceUnit, value, sourceElement) {
  const px = value * cssPxPerUnit(sourceUnit);
  $$('.unit-input[data-group="css"]').forEach((element) => {
    if (element === sourceElement) return;
    element.value = Number.isFinite(px) ? fmtNum(px / cssPxPerUnit(element.dataset.unit)) : '';
  });
}

function initUnits() {
  $$('.unit-input').forEach((input) => {
    input.addEventListener('input', () => {
      const group = input.dataset.group;
      const unit = input.dataset.unit;
      const value = parseFloat(String(input.value).replace(',', '.'));
      if (!Number.isFinite(value)) {
        $$(`.unit-input[data-group="${group}"]`).forEach((other) => {
          if (other !== input) other.value = '';
        });
        return;
      }
      if (group === 'css') {
        syncCss(unit, value, input);
        return;
      }
      const factors = UNIT_GROUPS[group];
      if (!factors) return;
      const base = value * factors[unit];
      $$(`.unit-input[data-group="${group}"]`).forEach((other) => {
        if (other === input) return;
        other.value = fmtNum(base / factors[other.dataset.unit]);
      });
    });
  });

  ['#cssRemBase', '#cssViewport'].forEach((selector) => {
    const input = $(selector);
    if (!input) return;
    input.addEventListener('input', () => {
      const pxInput = $('.unit-input[data-group="css"][data-unit="px"]');
      const value = parseFloat(pxInput && pxInput.value);
      if (Number.isFinite(value)) syncCss('px', value, pxInput);
    });
  });

  const megabyte = $('.unit-input[data-group="storage"][data-unit="MB"]');
  if (megabyte) {
    megabyte.value = '1';
    megabyte.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const pixels = $('.unit-input[data-group="css"][data-unit="px"]');
  if (pixels) {
    pixels.value = '16';
    pixels.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function unitToBase(category, unit, value) {
  const def = UNIT_DEFS[category];
  if (!def) return NaN;
  if (def.special === 'temperature') {
    if (unit === '°F') return (value - 32) * 5 / 9;
    if (unit === 'K') return value - 273.15;
    if (unit === '°R') return (value - 491.67) * 5 / 9;
    return value;
  }
  if (def.special === 'fuel') {
    if (value === 0) return 0;
    if (unit === 'km/L') return 100 / value;
    if (unit === 'mpg (US)') return 235.214583 / value;
    if (unit === 'mpg (UK)') return 282.480936 / value;
    return value;
  }
  const factor = (def.units.find((entry) => entry[0] === unit) || [])[2];
  return value * factor;
}

function unitFromBase(category, unit, base) {
  const def = UNIT_DEFS[category];
  if (!def) return NaN;
  if (def.special === 'temperature') {
    if (unit === '°F') return base * 9 / 5 + 32;
    if (unit === 'K') return base + 273.15;
    if (unit === '°R') return (base + 273.15) * 9 / 5;
    return base;
  }
  if (def.special === 'fuel') {
    if (base === 0) return 0;
    if (unit === 'km/L') return 100 / base;
    if (unit === 'mpg (US)') return 235.214583 / base;
    if (unit === 'mpg (UK)') return 282.480936 / base;
    return base;
  }
  const factor = (def.units.find((entry) => entry[0] === unit) || [])[2];
  return base / factor;
}

function initUniversalUnits() {
  const select = $('#unitCategory');
  const search = $('#unitSearch');
  const rows = $('#unitRows');
  const note = $('#unitNote');
  if (!select || !search || !rows) return;

  select.innerHTML = '<option value="">All categories</option>' + Object.entries(UNIT_DEFS)
    .map(([key, def]) => `<option value="${key}">${escapeHtml(def.label)}</option>`)
    .join('');
  select.value = 'length';

  const totalUnits = Object.values(UNIT_DEFS).reduce((sum, def) => sum + def.units.length, 0);
  if (note) note.textContent = `${Object.keys(UNIT_DEFS).length} categories · ${totalUnits} units · SI, US and imperial`;

  const render = (seed = false) => {
    const query = search.value.trim().toLowerCase();
    const selected = select.value;
    const visible = [];
    for (const [key, def] of Object.entries(UNIT_DEFS)) {
      if (!query && selected && key !== selected) continue;
      for (const unit of def.units) {
        const haystack = `${unit[0]} ${unit[1]} ${def.label}`.toLowerCase();
        if (query && !haystack.includes(query)) continue;
        visible.push({ category: key, def, unit });
      }
    }

    if (!visible.length) {
      rows.innerHTML = '<p class="unit-empty">No units match that search.</p>';
      return;
    }

    rows.innerHTML = visible.map(({ category, def, unit }) => `
      <label class="unit-row" data-cat="${category}" data-unit="${escapeHtml(unit[0])}">
        <span class="unit-label">${escapeHtml(unit[1])}${query ? ` <span class="unit-cat-tag">${escapeHtml(def.label)}</span>` : ''}</span>
        <input class="unit-input" data-uconv="1" inputmode="decimal" placeholder="0" autocomplete="off" />
        <span class="unit-suffix">${escapeHtml(unit[0])}</span>
      </label>`).join('');

    if (seed) {
      const category = visible[0].category;
      const def = UNIT_DEFS[category];
      const baseRow = visible.find((entry) => entry.unit[0] === def.base) || visible[0];
      const input = rows.querySelector(`.unit-row[data-cat="${category}"][data-unit="${CSS.escape(baseRow.unit[0])}"] input`);
      if (input) {
        const seedValue = def.special === 'temperature' ? 20 : def.special === 'fuel' ? 5 : 1;
        input.value = String(seedValue);
        const base = unitToBase(category, baseRow.unit[0], seedValue);
        rows.querySelectorAll(`.unit-row[data-cat="${category}"]`).forEach((row) => {
          const field = row.querySelector('input');
          if (field && field !== input) field.value = fmtNum(unitFromBase(category, row.dataset.unit, base));
        });
      }
    }
  };

  rows.addEventListener('input', (event) => {
    const input = event.target.closest('input[data-uconv]');
    if (!input) return;
    const row = input.closest('.unit-row');
    const category = row.dataset.cat;
    const value = parseFloat(String(input.value).replace(',', '.'));
    if (!Number.isFinite(value)) {
      rows.querySelectorAll(`.unit-row[data-cat="${category}"] input`).forEach((other) => {
        if (other !== input) other.value = '';
      });
      return;
    }
    const base = unitToBase(category, row.dataset.unit, value);
    rows.querySelectorAll(`.unit-row[data-cat="${category}"]`).forEach((other) => {
      if (other === row) return;
      const field = other.querySelector('input');
      if (field) field.value = fmtNum(unitFromBase(category, other.dataset.unit, base));
    });
  });

  select.addEventListener('change', () => {
    search.value = '';
    render(true);
  });
  search.addEventListener('input', debounce(() => render(false), 90));
  render(true);
}

function parseHexColor(value) {
  let hex = String(value || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split('').map((character) => character + character).join('');
  if (/^[0-9a-f]{4}$/i.test(hex)) hex = hex.slice(0, 3).split('').map((character) => character + character).join('');
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  if (/^[0-9a-f]{8}$/i.test(hex)) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  return null;
}

function rgbToHex(r, g, b) {
  const toHex = (channel) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToHsl(r, g, b) {
  const red = clamp(r, 0, 255) / 255;
  const green = clamp(g, 0, 255) / 255;
  const blue = clamp(b, 0, 255) / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  let hue = 0;
  let saturation = 0;

  if (max !== min) {
    const delta = max - min;
    saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    if (max === red) hue = ((green - blue) / delta + (green < blue ? 6 : 0)) * 60;
    else if (max === green) hue = ((blue - red) / delta + 2) * 60;
    else hue = ((red - green) / delta + 4) * 60;
  }

  return { h: hue, s: saturation * 100, l: lightness * 100 };
}

function hslToRgb(hue, saturation, lightness) {
  const h = (((hue % 360) + 360) % 360) / 360;
  const s = clamp(saturation, 0, 100) / 100;
  const l = clamp(lightness, 0, 100) / 100;

  if (s === 0) {
    const channel = Math.round(l * 255);
    return { r: channel, g: channel, b: channel };
  }

  const hueToChannel = (p, q, t) => {
    let value = t;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  };

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;

  return {
    r: Math.round(hueToChannel(p, q, h + 1 / 3) * 255),
    g: Math.round(hueToChannel(p, q, h) * 255),
    b: Math.round(hueToChannel(p, q, h - 1 / 3) * 255),
  };
}

function relativeLuminance(r, g, b) {
  const channels = [r, g, b].map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function initColor() {
  const hexInput = $('#colorHex');
  const rInput = $('#colorR');
  const gInput = $('#colorG');
  const bInput = $('#colorB');
  const hInput = $('#colorH');
  const sInput = $('#colorS');
  const lInput = $('#colorL');
  const picker = $('#colorPicker');
  if (!hexInput || !rInput || !hInput || !picker) return;

  const apply = (r, g, b, source) => {
    const red = clamp(Math.round(r), 0, 255);
    const green = clamp(Math.round(g), 0, 255);
    const blue = clamp(Math.round(b), 0, 255);
    const hsl = rgbToHsl(red, green, blue);
    const hex = rgbToHex(red, green, blue);

    if (source !== 'hex') hexInput.value = hex.toUpperCase();
    if (source !== 'rgb') {
      rInput.value = red;
      gInput.value = green;
      bInput.value = blue;
    }
    if (source !== 'hsl') {
      hInput.value = String(Math.round(hsl.h));
      sInput.value = String(Math.round(hsl.s));
      lInput.value = String(Math.round(hsl.l));
    }

    picker.value = hex;
    $('#colorSwatch').style.background = `rgb(${red}, ${green}, ${blue})`;
    const label = $('#colorHexLabel');
    label.textContent = hex.toUpperCase();
    label.style.color = relativeLuminance(red, green, blue) > 0.5 ? '#0f172a' : '#f8fafc';
    $('#colorCss').textContent = `rgb(${red} ${green} ${blue}) · hsl(${Math.round(hsl.h)} ${Math.round(hsl.s)}% ${Math.round(hsl.l)}%)`;
  };

  hexInput.addEventListener('input', () => {
    const rgb = parseHexColor(hexInput.value);
    if (rgb) apply(rgb.r, rgb.g, rgb.b, 'hex');
  });
  hexInput.addEventListener('blur', () => {
    const rgb = parseHexColor(hexInput.value);
    if (rgb) hexInput.value = rgbToHex(rgb.r, rgb.g, rgb.b).toUpperCase();
  });

  [rInput, gInput, bInput].forEach((input) => input.addEventListener('input', () => {
    apply(Number(rInput.value) || 0, Number(gInput.value) || 0, Number(bInput.value) || 0, 'rgb');
  }));

  [hInput, sInput, lInput].forEach((input) => input.addEventListener('input', () => {
    const rgb = hslToRgb(Number(hInput.value) || 0, Number(sInput.value) || 0, Number(lInput.value) || 0);
    apply(rgb.r, rgb.g, rgb.b, 'hsl');
  }));

  picker.addEventListener('input', () => {
    const rgb = parseHexColor(picker.value);
    if (rgb) apply(rgb.r, rgb.g, rgb.b, 'picker');
  });

  const copyButton = $('#colorCopy');
  if (copyButton) {
    copyButton.addEventListener('click', () => copyText($('#colorCss').textContent));
  }

  apply(35, 131, 226, 'init');
}

/* =============================================================================
   PDF TOOLKIT
   ========================================================================== */

function pdfBaseName() {
  const first = pdfState.sources[0];
  return first ? baseName(first.name) : 'converted';
}

function pdfSetStatus(text, isError = false) {
  const node = $('#pdfStatus');
  if (!node) return;
  node.textContent = text;
  node.classList.toggle('is-error', Boolean(isError));
}

function pdfUpdateButtons() {
  $$('#view-pdf [data-pdf-action]').forEach((button) => {
    button.disabled = pdfState.busy;
  });
}

function pdfParsePages(value, total) {
  const raw = String(value || '').trim();
  if (!raw || /^all$/i.test(raw)) return Array.from({ length: total }, (_, index) => index + 1);
  const picked = new Set();
  raw.split(',').forEach((part) => {
    const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) return;
    let start = Number(match[1]);
    let end = match[2] ? Number(match[2]) : start;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    if (start < 1 || end < 1 || start > total) return;
    start = clamp(start, 1, total);
    end = clamp(end, 1, total);
    if (start > end) [start, end] = [end, start];
    for (let page = start; page <= end; page += 1) picked.add(page);
  });
  return Array.from(picked).sort((a, b) => a - b);
}

function pdfSelectedPages() {
  const positions = pdfParsePages($('#pdfRange')?.value, pdfState.pages.length);
  return positions.map((position) => pdfState.pages[position - 1]).filter(Boolean);
}

function pdfSelectedSet() {
  return new Set(pdfParsePages($('#pdfRange')?.value, pdfState.pages.length));
}

function pdfUpdateSelection() {
  const selected = pdfSelectedSet();
  $$('#pdfPages .pdf-page').forEach((card, index) => {
    card.classList.toggle('is-selected', selected.has(index + 1));
  });
  const total = $('#pdfTotal');
  if (total) {
    total.textContent = `${pdfState.pages.length} ${pdfState.pages.length === 1 ? 'page' : 'pages'} · ${selected.size} selected`;
  }
}

function pdfRenderSources() {
  const list = $('#pdfDocs');
  if (!list) return;
  if (!pdfState.sources.length) {
    list.innerHTML = '';
    const clear = $('#pdfClear');
    if (clear) clear.disabled = true;
    return;
  }
  list.innerHTML = pdfState.sources.map((source) => {
    const count = pdfState.pages.filter((page) => page.source === source).length;
    return `
      <div class="pdf-doc">
        <i data-lucide="${source.kind === 'image' ? 'image' : 'file-text'}"></i>
        <div class="pdf-doc-main">
          <span class="pdf-doc-name" title="${escapeHtml(source.name)}">${escapeHtml(source.name)}</span>
          <span class="pdf-doc-meta">${count} ${count === 1 ? 'page' : 'pages'} · ${fmtBytes(source.file.size)}</span>
        </div>
        <button class="icon-btn" type="button" data-pdf-remove-source="${source.id}" title="Remove ${escapeHtml(source.name)}" aria-label="Remove ${escapeHtml(source.name)}"><i data-lucide="x"></i></button>
      </div>`;
  }).join('');
  const clear = $('#pdfClear');
  if (clear) clear.disabled = false;
  refreshIcons();
}

function pdfPageCard(page, index, total, selected) {
  const thumb = page.thumb
    ? `<img src="${page.thumb}" alt="" loading="lazy" />`
    : '<i data-lucide="file-text"></i>';
  return `
    <article class="pdf-page${selected.has(index + 1) ? ' is-selected' : ''}" data-page-id="${page.id}" style="--pdf-rot:${page.rotation || 0}deg">
      <div class="pdf-thumb" data-page-id="${page.id}">${thumb}</div>
      <div class="pdf-page-meta"><strong>Page ${index + 1}</strong><span>${page.kind === 'pdf' ? `p.${page.pageIndex + 1}` : 'image'}</span></div>
      <div class="pdf-page-tools">
        <button class="icon-btn" type="button" data-pdf-page-act="rotate" data-page-id="${page.id}" title="Rotate this page 90°" aria-label="Rotate page ${index + 1}"><i data-lucide="rotate-cw"></i></button>
        <button class="icon-btn" type="button" data-pdf-page-act="up" data-page-id="${page.id}" title="Move this page up" aria-label="Move page ${index + 1} up"${index === 0 ? ' disabled' : ''}><i data-lucide="arrow-up"></i></button>
        <button class="icon-btn" type="button" data-pdf-page-act="down" data-page-id="${page.id}" title="Move this page down" aria-label="Move page ${index + 1} down"${index === total - 1 ? ' disabled' : ''}><i data-lucide="arrow-down"></i></button>
        <button class="icon-btn" type="button" data-pdf-page-act="remove" data-page-id="${page.id}" title="Remove this page" aria-label="Remove page ${index + 1}"><i data-lucide="trash-2"></i></button>
      </div>
    </article>`;
}

function pdfRenderPages() {
  const wrap = $('#pdfPages');
  if (!wrap) return;
  if (!pdfState.pages.length) {
    wrap.innerHTML = '<div class="pdf-empty"><i data-lucide="file-text"></i><p>Add a PDF or an image to start.</p></div>';
    const total = $('#pdfTotal');
    if (total) total.textContent = '0 pages';
    pdfUpdateButtons();
    refreshIcons();
    return;
  }
  const selected = pdfSelectedSet();
  wrap.innerHTML = pdfState.pages.map((page, index) => pdfPageCard(page, index, pdfState.pages.length, selected)).join('');
  pdfUpdateSelection();
  pdfUpdateButtons();
  refreshIcons();
}

function pdfDisposeSource(source) {
  try {
    if (source.pdfjsDoc) source.pdfjsDoc.destroy();
  } catch (_) {
    /* the source is already gone */
  }
  if (source.thumbUrl) {
    try {
      URL.revokeObjectURL(source.thumbUrl);
    } catch (_) {
      /* ignore */
    }
    source.thumbUrl = '';
  }
}

async function pdfRenderThumbs() {
  if (!window.pdfjsLib) return;
  const pending = pdfState.pages.filter((page) => page.kind === 'pdf' && !page.thumb).slice(0, PDF_THUMB_LIMIT);
  for (const page of pending) {
    try {
      const source = page.source;
      const pdfPage = await source.pdfjsDoc.getPage(page.pageIndex + 1);
      const baseViewport = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(1.1, 120 / baseViewport.width);
      const viewport = pdfPage.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      // pdf.js yields with requestAnimationFrame; a hidden tab would otherwise
      // hold every thumbnail forever. Timer yields keep background tabs working.
      const originalRaf = window.requestAnimationFrame;
      window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(performance.now()), 0);
      try {
        await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      } finally {
        window.requestAnimationFrame = originalRaf;
      }
      page.thumb = canvas.toDataURL('image/jpeg', 0.72);
      const holder = document.querySelector(`.pdf-thumb[data-page-id="${page.id}"]`);
      if (holder) holder.innerHTML = `<img src="${page.thumb}" alt="" loading="lazy" />`;
    } catch (_) {
      /* a missing thumbnail does not block the page */
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function pdfAddFiles(fileList) {
  if (pdfState.busy) {
    toast('Wait for the current PDF job to finish', 'warn');
    return;
  }
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let added = 0;
  for (const file of files) {
    if (file.size > MAX_PDF_BYTES) {
      toast(`${file.name} is larger than ${fmtBytes(MAX_PDF_BYTES)}`, 'warn');
      continue;
    }
    const ext = extOf(file.name);
    const isPdf = file.type === 'application/pdf' || ext === 'pdf';
    const isImage = IMAGE_EXTS.has(ext) || String(file.type || '').startsWith('image/');
    if (!isPdf && !isImage) {
      toast(`${file.name}: choose a PDF or image`, 'warn');
      continue;
    }
    if (pdfState.pages.length >= MAX_PDF_PAGES) {
      toast(`The toolkit holds up to ${MAX_PDF_PAGES} pages at a time`, 'warn');
      break;
    }
    try {
      if (isPdf) {
        if (!window.pdfjsLib) throw new Error('The PDF reader did not load');
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = CDN.pdfWorker;
        const doc = await window.pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
        const numPages = doc.numPages;
        if (pdfState.pages.length + numPages > MAX_PDF_PAGES) {
          doc.destroy();
          throw new Error(`adds ${numPages} pages; the limit is ${MAX_PDF_PAGES}`);
        }
        const source = { id: uid(), name: file.name, file, ext, kind: 'pdf', pageCount: numPages, pdfjsDoc: doc };
        pdfState.sources.push(source);
        for (let pageIndex = 0; pageIndex < numPages; pageIndex += 1) {
          pdfState.pages.push({ id: uid(), source, kind: 'pdf', pageIndex, rotation: 0, thumb: null });
        }
      } else {
        const source = { id: uid(), name: file.name, file, ext, kind: 'image', pageCount: 1, pdfjsDoc: null, thumbUrl: URL.createObjectURL(file) };
        pdfState.sources.push(source);
        pdfState.pages.push({ id: uid(), source, kind: 'image', pageIndex: 0, rotation: 0, thumb: source.thumbUrl });
      }
      added += 1;
    } catch (error) {
      const message = String(error?.message || 'could not be opened');
      const friendly = /password/i.test(message) ? 'this PDF needs a password' : message;
      toast(`${file.name}: ${friendly}`, 'err');
    }
  }
  if (!added) return;
  pdfClearResult();
  pdfRenderSources();
  pdfRenderPages();
  pdfSetStatus(`${added} ${added === 1 ? 'file' : 'files'} ready`);
  pdfRenderThumbs();
}

function pdfRemoveSource(source) {
  if (pdfState.busy) return;
  pdfDisposeSource(source);
  pdfState.sources = pdfState.sources.filter((entry) => entry !== source);
  pdfState.pages = pdfState.pages.filter((page) => page.source !== source);
  pdfClearResult();
  pdfRenderSources();
  pdfRenderPages();
  pdfSetStatus(`${source.name} removed`);
}

function pdfRemovePage(page) {
  if (pdfState.busy) return;
  const index = pdfState.pages.indexOf(page);
  if (index < 0) return;
  pdfState.pages.splice(index, 1);
  const source = page.source;
  if (!pdfState.pages.some((entry) => entry.source === source)) {
    pdfState.sources = pdfState.sources.filter((entry) => entry !== source);
    pdfDisposeSource(source);
  }
  pdfClearResult();
  pdfRenderSources();
  pdfRenderPages();
  pdfSetStatus('Page removed');
}

function pdfMovePage(page, direction) {
  if (pdfState.busy) return;
  const index = pdfState.pages.indexOf(page);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= pdfState.pages.length) return;
  [pdfState.pages[index], pdfState.pages[next]] = [pdfState.pages[next], pdfState.pages[index]];
  pdfClearResult();
  pdfRenderPages();
  pdfSetStatus(`Moved page ${index + 1} ${direction < 0 ? 'up' : 'down'}`);
}

function pdfRotatePage(page) {
  if (pdfState.busy) return;
  page.rotation = (page.rotation + 90) % 360;
  pdfClearResult();
  pdfRenderPages();
  pdfSetStatus(`Page ready to save at ${page.rotation || 0}°`);
}

function pdfClearAll() {
  if (pdfState.busy) return;
  pdfState.sources.forEach(pdfDisposeSource);
  pdfState.sources = [];
  pdfState.pages = [];
  pdfClearResult();
  pdfRenderSources();
  pdfRenderPages();
  pdfSetStatus('Add files to start.');
}

function pdfClearResult() {
  if (pdfState.resultUrl) {
    try {
      URL.revokeObjectURL(pdfState.resultUrl);
    } catch (_) {
      /* ignore */
    }
    pdfState.resultUrl = '';
  }
  const node = $('#pdfResult');
  if (node) {
    node.hidden = true;
    node.innerHTML = '';
  }
}

function pdfShowResult(blob, name, note) {
  pdfClearResult();
  pdfState.resultUrl = URL.createObjectURL(blob);
  const node = $('#pdfResult');
  if (!node) return;
  node.hidden = false;
  node.innerHTML = `
    <span class="pdf-result-note">${escapeHtml(note)}</span>
    <span class="pdf-result-size">${fmtBytes(blob.size)}</span>
    <a class="btn btn-xs btn-primary" href="${pdfState.resultUrl}" download="${escapeHtml(name)}"><i data-lucide="download"></i> Download</a>`;
  refreshIcons();
}

async function pdfGetLibSource(source) {
  if (source.libDoc) return source.libDoc;
  if (!source.libDocPromise) {
    source.libDocPromise = (async () => {
      const lib = await loadPdfLib();
      const doc = await lib.PDFDocument.load(await source.file.arrayBuffer(), { updateMetadata: false });
      source.libDoc = doc;
      return doc;
    })().catch((error) => {
      source.libDocPromise = null;
      throw error;
    });
  }
  return source.libDocPromise;
}

async function pdfImagePageData(page) {
  const source = page.source;
  if (source.imageData) return source.imageData;
  const canvas = await drawImageToCanvas(source.file, 0, source.ext);
  const jpeg = await canvasToBlob(flattenCanvas(canvas), 'image/jpeg', 0.92);
  source.imageData = {
    bytes: new Uint8Array(await jpeg.arrayBuffer()),
    width: canvas.width,
    height: canvas.height,
  };
  return source.imageData;
}

async function pdfAddImagePage(output, page, lib) {
  const data = await pdfImagePageData(page);
  const image = await output.embedJpg(data.bytes);
  const mode = $('#pdfPageSize')?.value || 'fit';
  let width;
  let height;
  let x;
  let y;
  let drawWidth;
  let drawHeight;
  if (mode === 'fit') {
    let scale = 612 / Math.max(1, Math.min(data.width, data.height));
    const maxSide = 1440;
    scale = Math.min(scale, maxSide / Math.max(data.width, data.height));
    width = data.width * scale;
    height = data.height * scale;
    x = 0;
    y = 0;
    drawWidth = width;
    drawHeight = height;
  } else {
    const base = mode === 'letter' ? [612, 792] : [595.28, 841.89];
    const landscape = data.width > data.height;
    width = landscape ? base[1] : base[0];
    height = landscape ? base[0] : base[1];
    const margin = 24;
    const scale = Math.min((width - margin * 2) / data.width, (height - margin * 2) / data.height);
    drawWidth = data.width * scale;
    drawHeight = data.height * scale;
    x = (width - drawWidth) / 2;
    y = (height - drawHeight) / 2;
  }
  const outputPage = output.addPage([width, height]);
  outputPage.drawImage(image, { x, y, width: drawWidth, height: drawHeight });
  if (page.rotation) outputPage.setRotation(lib.degrees(page.rotation));
}

async function pdfBuildDocument(pages, onProgress) {
  if (!pages.length) throw new Error('Choose at least one page');
  const lib = await loadPdfLib();
  const output = await lib.PDFDocument.create();
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (page.kind === 'pdf') {
      let source;
      try {
        source = await pdfGetLibSource(page.source);
        const [copied] = await output.copyPages(source, [page.pageIndex]);
        const baseRotation = Number(copied.getRotation?.().angle || 0);
        const rotation = (((baseRotation + Number(page.rotation || 0)) % 360) + 360) % 360;
        copied.setRotation(lib.degrees(rotation));
        output.addPage(copied);
      } catch (error) {
        const detail = /password|encrypt/i.test(String(error?.message)) ? 'needs a password' : 'could not be read';
        throw new Error(`${page.source.name} ${detail}`);
      }
    } else {
      await pdfAddImagePage(output, page, lib);
    }
    if (onProgress) onProgress(index + 1, pages.length);
    if (index % 3 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const bytes = await output.save();
  return new Blob([bytes], { type: 'application/pdf' });
}

async function pdfRun(label, worker) {
  if (pdfState.busy) return;
  pdfState.busy = true;
  pdfClearResult();
  pdfUpdateButtons();
  pdfSetStatus(label);
  try {
    await worker();
  } catch (error) {
    const message = String(error?.message || 'The PDF job failed');
    console.error('[pdf]', error);
    pdfSetStatus(message, true);
    toast(message, 'err');
  } finally {
    pdfState.busy = false;
    pdfUpdateButtons();
  }
}

async function pdfMergeAll() {
  const pages = [...pdfState.pages];
  if (!pages.length) {
    toast('Add a PDF or image first', 'warn');
    return;
  }
  await pdfRun('Preparing merge…', async () => {
    const blob = await pdfBuildDocument(pages, (done, total) => pdfSetStatus(`Building page ${done} of ${total}…`));
    pdfShowResult(blob, `${pdfBaseName()}-merged.pdf`, `${pages.length} pages merged`);
    pdfSetStatus(`Merged ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`);
  });
}

async function pdfExtractSelected() {
  const pages = pdfSelectedPages();
  if (!pages.length) {
    pdfSetStatus('Enter a range such as 1-3,5', true);
    toast('That range has no pages', 'warn');
    return;
  }
  await pdfRun('Preparing extract…', async () => {
    const blob = await pdfBuildDocument(pages, (done, total) => pdfSetStatus(`Building page ${done} of ${total}…`));
    pdfShowResult(blob, `${pdfBaseName()}-pages.pdf`, `${pages.length} ${pages.length === 1 ? 'page' : 'pages'} extracted`);
    pdfSetStatus(`Extracted ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`);
  });
}

function pdfRotateSelected() {
  if (pdfState.busy) return;
  const pages = pdfSelectedPages();
  if (!pages.length) {
    pdfSetStatus('Enter a range such as 1-3,5', true);
    toast('That range has no pages', 'warn');
    return;
  }
  const angle = Number($('#pdfAngle')?.value) || 90;
  pages.forEach((page) => {
    page.rotation = (page.rotation + angle) % 360;
  });
  pdfClearResult();
  pdfRenderPages();
  pdfSetStatus(`Rotated ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} by ${angle}°`);
}

async function pdfSplitSelected() {
  const pages = pdfSelectedPages();
  if (!pages.length) {
    pdfSetStatus('Enter a range such as 1-3,5', true);
    toast('That range has no pages', 'warn');
    return;
  }
  const mode = $('#pdfSplitMode')?.value === 'each' ? 'each' : 'every';
  const size = clamp(Number($('#pdfSplitSize')?.value) || 2, 1, 999);
  const groups = [];
  if (mode === 'each') {
    pages.forEach((page) => groups.push([page]));
  } else {
    for (let index = 0; index < pages.length; index += size) groups.push(pages.slice(index, index + size));
  }
  await pdfRun('Preparing split…', async () => {
    const outputs = [];
    for (let index = 0; index < groups.length; index += 1) {
      pdfSetStatus(`Building part ${index + 1} of ${groups.length}…`);
      outputs.push(await pdfBuildDocument(groups[index]));
    }
    if (outputs.length === 1) {
      pdfShowResult(outputs[0], `${pdfBaseName()}-split.pdf`, `${pages.length} ${pages.length === 1 ? 'page' : 'pages'} in one PDF`);
    } else {
      if (!window.JSZip) throw new Error('The ZIP writer did not load');
      const zip = new window.JSZip();
      outputs.forEach((blob, index) => zip.file(`${pdfBaseName()}-part-${index + 1}.pdf`, blob));
      const blob = await zip.generateAsync({ type: 'blob' });
      pdfShowResult(blob, `${pdfBaseName()}-split.zip`, `${outputs.length} PDFs in a ZIP`);
    }
    pdfSetStatus(`Split ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} into ${outputs.length} ${outputs.length === 1 ? 'file' : 'files'}`);
  });
}

async function pdfImagesToPdf() {
  const images = pdfState.pages.filter((page) => page.kind === 'image');
  if (!images.length) {
    toast('Add an image first', 'warn');
    return;
  }
  await pdfRun('Preparing image PDF…', async () => {
    const blob = await pdfBuildDocument(images, (done, total) => pdfSetStatus(`Placing image ${done} of ${total}…`));
    pdfShowResult(blob, `${pdfBaseName()}-images.pdf`, `${images.length} ${images.length === 1 ? 'image' : 'images'} in one PDF`);
    pdfSetStatus(`Made a PDF from ${images.length} ${images.length === 1 ? 'image' : 'images'}`);
  });
}

function pdfBindTool() {
  const drop = $('#pdfDrop');
  const input = $('#pdfInput');
  if (!drop || !input) return;

  const choose = () => input.click();
  drop.addEventListener('click', choose);
  drop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      choose();
    }
  });
  input.addEventListener('change', () => {
    pdfAddFiles(input.files);
    input.value = '';
  });

  ['dragenter', 'dragover'].forEach((type) => {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      event.stopPropagation();
      drop.classList.add('is-dragover');
    });
  });
  ['dragleave', 'drop'].forEach((type) => {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      event.stopPropagation();
      drop.classList.remove('is-dragover');
    });
  });
  drop.addEventListener('drop', (event) => {
    pdfAddFiles(event.dataTransfer?.files);
  });

  $('#pdfClear')?.addEventListener('click', pdfClearAll);
  $('#pdfRange')?.addEventListener('input', pdfUpdateSelection);
  $('#pdfMerge')?.addEventListener('click', pdfMergeAll);
  $('#pdfExtract')?.addEventListener('click', pdfExtractSelected);
  $('#pdfRotate')?.addEventListener('click', pdfRotateSelected);
  $('#pdfSplit')?.addEventListener('click', pdfSplitSelected);
  $('#pdfImages')?.addEventListener('click', pdfImagesToPdf);

  const splitMode = $('#pdfSplitMode');
  const splitSize = $('#pdfSplitSize');
  const syncSplit = () => {
    if (!splitMode || !splitSize) return;
    const each = splitMode.value === 'each';
    splitSize.disabled = each;
    splitSize.title = each ? 'One file per page' : 'Pages per split file';
  };
  splitMode?.addEventListener('change', syncSplit);
  syncSplit();

  $('#pdfDocs')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pdf-remove-source]');
    if (!button) return;
    const source = pdfState.sources.find((entry) => entry.id === button.dataset.pdfRemoveSource);
    if (source) pdfRemoveSource(source);
  });

  $('#pdfPages')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pdf-page-act]');
    if (!button || pdfState.busy) return;
    const page = pdfState.pages.find((entry) => entry.id === button.dataset.pageId);
    if (!page) return;
    const action = button.dataset.pdfPageAct;
    if (action === 'rotate') pdfRotatePage(page);
    else if (action === 'up') pdfMovePage(page, -1);
    else if (action === 'down') pdfMovePage(page, 1);
    else if (action === 'remove') pdfRemovePage(page);
  });

  pdfRenderSources();
  pdfRenderPages();
}

/* =============================================================================
   VIEW SWITCHING & EVENT WIRING
   ========================================================================== */

function switchView(view) {
  const changed = state.view !== view;
  state.view = view;
  $$('.mode-btn').forEach((button) => button.classList.toggle('is-active', button.dataset.view === view));
  $$('.view').forEach((section) => {
    section.hidden = section.id !== `view-${view}`;
  });
  if (changed) window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function pasteFromClipboard() {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    toast('Clipboard API unavailable — press Ctrl+V instead', 'warn');
    return;
  }
  try {
    const items = await navigator.clipboard.read();
    const files = [];
    const extensions = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
      'image/svg+xml': 'svg',
    };
    for (const item of items) {
      for (const type of item.types) {
        if (!type.startsWith('image/')) continue;
        const blob = await item.getType(type);
        files.push(new File([blob], `pasted-${Date.now()}.${extensions[type] || 'png'}`, { type }));
      }
    }
    if (!files.length) throw new Error('No image found on the clipboard');
    addFiles(files);
  } catch (_) {
    toast('Clipboard read failed — press Ctrl+V to paste an image instead', 'warn');
  }
}

function bindNavigation() {
  $$('.mode-btn').forEach((button) => {
    button.addEventListener('click', () => switchView(button.dataset.view));
  });
}

function bindDropzone() {
  const dropzone = $('#dropzone');
  const input = $('#fileInput');
  if (!dropzone || !input) return;

  $('#browseBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    input.click();
  });
  $('#pasteBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    pasteFromClipboard();
  });

  dropzone.addEventListener('click', (event) => {
    if (event.target.closest('button, a, input')) return;
    input.click();
  });
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });

  input.addEventListener('change', () => {
    addFiles(input.files);
    input.value = '';
  });

  const isFileDrag = (event) => Array.from((event.dataTransfer && event.dataTransfer.types) || []).includes('Files');
  let dragDepth = 0;

  window.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth += 1;
    document.body.classList.add('is-dragging');
    dropzone.classList.add('is-dragover');
  });

  window.addEventListener('dragover', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (event) => {
    if (!isFileDrag(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      document.body.classList.remove('is-dragging');
      dropzone.classList.remove('is-dragover');
    }
  });

  window.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('is-dragging');
    dropzone.classList.remove('is-dragover');
    if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
      addFiles(event.dataTransfer.files);
    }
  });
}

function bindPaste() {
  window.addEventListener('paste', (event) => {
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;

    const files = Array.from(clipboard.files || []);
    if (!files.length) {
      Array.from(clipboard.items || []).forEach((item) => {
        if (item.kind !== 'file') return;
        const file = item.getAsFile();
        if (file) files.push(file);
      });
    }
    if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  });
}

function bindQueue() {
  const list = $('#queueList');
  if (!list) return;

  list.addEventListener('click', async (event) => {
    const card = event.target.closest('.file-card');
    if (!card) return;
    const item = state.items.find((entry) => entry.id === card.dataset.id);
    if (!item) return;
    const button = event.target.closest('[data-act]');
    if (!button) return;

    switch (button.dataset.act) {
      case 'remove':
        removeItem(item);
        break;

      case 'target': {
        if (state.busy) {
          toast('Wait for the current conversion to finish', 'warn');
          break;
        }
        if (item.result && item.result.url) URL.revokeObjectURL(item.result.url);
        item.target = button.dataset.target;
        item.status = 'queued';
        item.result = null;
        item.error = null;
        item.progress = 0;
        renderQueue();
        break;
      }

      case 'cancel':
        state.cancelRequested = true;
        await FFmpegRunner.cancel();
        toast('Stopping the current job…', 'info');
        break;

      case 'convert':
        await convertSingle(item);
        break;

      case 'hash':
        await computeHashesForItem(item);
        break;

      case 'copy-hash':
        if (item.hash) await copyText(item.hash[button.dataset.hash]);
        break;

      case 'copy-result':
        if (item.result) await copyText(item.result.text || item.result.preview || '');
        break;

      case 'zip-entry':
        await downloadZipEntry(item, Number(button.dataset.index));
        break;

      case 'extract-zip':
        await extractArchive(item);
        break;

      default:
        break;
    }
  });

  list.addEventListener('change', (event) => {
    const select = event.target.closest('select[data-act="sheet"]');
    if (!select) return;
    const card = select.closest('.file-card');
    if (!card) return;
    const item = state.items.find((entry) => entry.id === card.dataset.id);
    if (!item) return;
    if (state.busy) {
      toast('Wait for the current conversion to finish', 'warn');
      renderQueue();
      return;
    }
    if (item.result && item.result.url) URL.revokeObjectURL(item.result.url);
    item.sheet = select.value;
    item.status = 'queued';
    item.result = null;
    item.error = null;
    item.progress = 0;
    renderQueue();
  });
}

function syncQualityUI() {
  const range = $('#quality');
  const output = $('#qualityVal');
  if (!range || !output) return;
  const value = Number(range.value);
  output.textContent = `${value}%`;
  range.style.background = `linear-gradient(90deg, #2383e2 0%, #2383e2 ${value}%, #373737 ${value}%)`;
}

function bindOptions() {
  const quality = $('#quality');
  if (quality) quality.addEventListener('input', syncQualityUI);

  const convertButton = $('#convertAll');
  if (convertButton) convertButton.addEventListener('click', convertAll);

  const clearQueue = $('#clearQueue');
  if (clearQueue) {
    clearQueue.addEventListener('click', () => {
      if (state.busy) {
        toast('Wait for the current conversion to finish', 'warn');
        return;
      }
      state.items.forEach((item) => {
        if (item.result && item.result.url) URL.revokeObjectURL(item.result.url);
      });
      state.items = [];
      renderQueue();
      toast('Queue cleared', 'info');
    });
  }

  const zipOriginals = $('#zipOriginals');
  if (zipOriginals) zipOriginals.addEventListener('click', () => bundleZip('originals'));

  const downloadZip = $('#downloadZip');
  if (downloadZip) downloadZip.addEventListener('click', () => bundleZip('results'));
}

function bindLogControls() {
  const toggle = $('#logToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      const panel = $('#logPanel');
      showLog(Boolean(panel && panel.hidden));
    });
  }

  const close = $('#logClose');
  if (close) close.addEventListener('click', () => showLog(false));

  const clear = $('#logClear');
  if (clear) {
    clear.addEventListener('click', () => {
      state.logs = [];
      const output = $('#logOutput');
      if (output) output.textContent = '';
    });
  }
}

function bindDataTool() {
  const input = $('#dataInput');
  if (!input) return;

  input.addEventListener('input', debounce(convertDataTool, 160));
  $('#dataInFmt').addEventListener('change', convertDataTool);
  $('#dataOutFmt').addEventListener('change', convertDataTool);

  $('#dataFormat').addEventListener('click', () => {
    state.pretty = true;
    convertDataTool();
  });
  $('#dataMinify').addEventListener('click', () => {
    state.pretty = false;
    convertDataTool();
  });

  $('#dataSample').addEventListener('click', () => {
    input.value = SAMPLE_JSON;
    $('#dataInFmt').value = 'json';
    $('#dataOutFmt').value = 'csv';
    convertDataTool();
  });

  $('#dataClear').addEventListener('click', () => {
    input.value = '';
    $('#dataOutput').value = '';
    $('#dataOutMeta').textContent = '';
    $('#dataInMeta').textContent = '0 B';
    $('#dataStatus').textContent = 'Ready';
    $('#dataStatus').style.color = '';
    input.focus();
  });

  $('#dataCopy').addEventListener('click', () => copyText($('#dataOutput').value));

  $('#dataDownload').addEventListener('click', () => {
    const text = $('#dataOutput').value;
    if (!text) {
      toast('Nothing to download yet', 'warn');
      return;
    }
    const format = $('#dataOutFmt').value;
    const extension = { json: 'json', csv: 'csv', tsv: 'tsv', yaml: 'yml', base64: 'txt', url: 'txt', sql: 'sql', html: 'html' }[format] || 'txt';
    downloadBlob(new Blob([text], { type: MIME[format] || 'text/plain' }), `converted.${extension}`);
  });

  $('#dataSwap').addEventListener('click', () => {
    const inSelect = $('#dataInFmt');
    const outSelect = $('#dataOutFmt');
    const previousIn = inSelect.value;
    const previousOut = outSelect.value;
    const canBeInput = Array.from(inSelect.options).some((option) => option.value === previousOut);
    if (!canBeInput) {
      toast(`${previousOut.toUpperCase()} cannot be used as input`, 'warn');
      return;
    }
    inSelect.value = previousOut;
    outSelect.value = Array.from(outSelect.options).some((option) => option.value === previousIn) ? previousIn : 'json';
    if ($('#dataOutput').value) input.value = $('#dataOutput').value;
    convertDataTool();
  });
}

function bindHistoryControls() {
  const clear = $('#clearHistory');
  if (!clear) return;
  clear.addEventListener('click', () => {
    state.history = [];
    saveHistory();
    renderHistory();
    toast('Local conversion history cleared', 'ok');
  });
}

/* =============================================================================
   THEME
   ========================================================================== */

const THEME_KEY = 'convert.theme.v1';

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  const button = $('#themeToggle');
  if (button) {
    button.innerHTML = `<i data-lucide="${next === 'light' ? 'moon' : 'sun'}"></i>`;
    button.title = next === 'light' ? 'Switch to dark theme' : 'Switch to light theme';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(next === 'light'));
  }
  refreshIcons();
}

function initTheme() {
  let saved = 'dark';
  try {
    saved = localStorage.getItem(THEME_KEY) || 'dark';
  } catch (_) {
    saved = 'dark';
  }
  applyTheme(saved === 'light' ? 'light' : 'dark');

  const button = $('#themeToggle');
  if (!button) return;
  button.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (_) {
      /* private mode — theme is a nicety */
    }
    applyTheme(next);
  });
}

/* =============================================================================
   BOOT
   ========================================================================== */

function registerOfflineWorker() {
  if (!('serviceWorker' in navigator)) return;
  const secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (!secure) return;
  const register = () => {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {
      /* offline support is optional; conversion still works online */
    });
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

function init() {
  loadHistory();
  renderHistory();

  bindNavigation();
  bindDropzone();
  bindPaste();
  bindQueue();
  bindOptions();
  bindLogControls();
  bindDataTool();
  pdfBindTool();
  bindHistoryControls();
  initTheme();

  initUnits();
  initUniversalUnits();
  initColor();
  syncQualityUI();

  refreshIcons();
  renderQueue();
  registerOfflineWorker();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}

