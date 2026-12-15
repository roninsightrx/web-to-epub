// web-to-epub server: turns a web page into an EPUB using the same extraction and EPUB code
// as the Chrome extension (../extension/extract.js and ../extension/build.js).
//
//   POST /epub   Authorization: Bearer <API_TOKEN>
//                JSON body: { "url": "...", "html": "<optional page HTML as the browser saw it>",
//                             "settings": { optional overrides, see DEFAULT_SETTINGS } }
//                → 200 application/epub+zip (filename in Content-Disposition)
//   GET  /health → 200 "ok"
//
// Env: API_TOKEN (required), PORT (default 8080), ALLOW_PRIVATE_HOSTS=1 (tests only).

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const sharp = require('sharp');
globalThis.JSZip = require('jszip');

// Small-instance tuning: no libvips operation cache, one libvips thread per image.
sharp.cache(false);
sharp.concurrency(1);

const EXT_DIR = process.env.EXTENSION_DIR || path.join(__dirname, '..', 'extension');
const { buildEpub } = require(path.join(EXT_DIR, 'build.js'));
// Fail fast at startup if the shared extension files are missing.
for (const f of ['extract.js', path.join('lib', 'Readability.js')]) fs.accessSync(path.join(EXT_DIR, f));

const PORT = Number(process.env.PORT) || 8080;
const API_TOKEN = process.env.API_TOKEN || '';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_HOSTS === '1';
const MAX_BODY = 15 * 1024 * 1024;      // request body (page HTML)
const MAX_PAGE = 10 * 1024 * 1024;      // fetched page
const MAX_IMAGE = 15 * 1024 * 1024;     // fetched image
const USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
// Some sites (Wikimedia, for one) reject browser-looking requests from datacenter IPs but accept
// an honest, identifiable bot User-Agent. Used as a retry on 403/429.
const BOT_USER_AGENT = 'web-to-epub/1.0 (+https://github.com/roninsightrx/web-to-epub)';

const DEFAULT_SETTINGS = {
  textSize: 140, includeImages: true, grayscale: false, maxImageWidth: 1404, cover: true
};

if (!API_TOKEN || API_TOKEN.length < 16) {
  console.error('API_TOKEN must be set (at least 16 characters).');
  process.exit(1);
}

// ---------- fetching with basic SSRF protection ----------

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

async function assertPublicUrl(u) {
  if (!/^https?:$/.test(u.protocol)) throw new Error(`Unsupported URL scheme: ${u.protocol}`);
  if (ALLOW_PRIVATE) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => isPrivateAddress(a.address))) throw new Error(`Refusing to fetch ${u.hostname}`);
}

// fetch() that checks every redirect hop and caps the response size.
async function safeFetch(urlString, { accept, maxBytes, timeoutMs = 20000 }) {
  let url = new URL(urlString);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    for (let hop = 0; hop < 6; hop++) {
      await assertPublicUrl(url);
      const get = ua => fetch(url, {
        redirect: 'manual', signal: ctrl.signal,
        headers: { 'User-Agent': ua, Accept: accept, 'Accept-Language': 'en-US,en;q=0.9' }
      });
      let res = await get(USER_AGENT);
      if (res.status === 403 || res.status === 429) {
        res.body?.cancel().catch(() => {});
        res = await get(BOT_USER_AGENT);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = new URL(res.headers.get('location'), url);
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`Site returned HTTP ${res.status} for ${url.href}`), { upstream: true });
      const len = Number(res.headers.get('content-length') || 0);
      if (len > maxBytes) throw new Error('Response too large');
      const chunks = [];
      let total = 0;
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > maxBytes) throw new Error('Response too large');
        chunks.push(chunk);
      }
      return { buffer: Buffer.concat(chunks), type: (res.headers.get('content-type') || '').toLowerCase(), finalUrl: url.href };
    }
    throw new Error('Too many redirects');
  } finally {
    clearTimeout(timer);
  }
}

// ---------- extraction (same code as the extension, run inside jsdom) ----------

function extract(html, url, settings) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'extract-worker.js'), {
      workerData: { html, url, includeImages: !!settings.includeImages, maxImageWidth: settings.maxImageWidth, extDir: EXT_DIR },
      resourceLimits: { maxOldGenerationSizeMb: 256 }
    });
    const timer = setTimeout(() => { worker.terminate(); reject(new Error('Extraction timed out')); }, 45000);
    worker.once('message', result => { clearTimeout(timer); worker.terminate(); resolve(result); });
    worker.once('error', e => { clearTimeout(timer); reject(new Error('Extraction failed: ' + e.message)); });
    worker.once('exit', code => { clearTimeout(timer); if (code !== 0 && code !== 1) reject(new Error(`Extractor exited (${code})`)); });
  });
}

// ---------- image + cover processing with sharp (replaces the browser canvas code) ----------

async function processImageNode(item, index, settings) {
  let buffer, type;
  if (item.url.startsWith('data:')) {
    const m = item.url.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
    if (!m) throw new Error('bad data URL');
    buffer = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
    type = m[1].toLowerCase();
  } else {
    ({ buffer, type } = await safeFetch(item.url, { accept: 'image/*,*/*;q=0.5', maxBytes: MAX_IMAGE }));
  }
  const meta = await sharp(buffer).metadata();   // throws if not an image
  if (meta.format === 'svg') {
    if (buffer.length > 3e6) throw new Error('SVG too large');
    return { token: item.token, path: `images/img-${index}.svg`, mediaType: 'image/svg+xml', data: buffer };
  }
  if ((meta.width || 0) < 8 || (meta.height || 0) < 8) throw new Error('tracking pixel');
  const lossless = meta.format === 'png' || meta.format === 'gif' || type.includes('png') || type.includes('gif');
  let img = sharp(buffer, { animated: false, sequentialRead: true })
    .rotate()
    .resize({ width: settings.maxImageWidth, withoutEnlargement: true })
    .flatten({ background: '#ffffff' });
  if (settings.grayscale) img = img.grayscale();
  const data = lossless ? await img.png({ compressionLevel: 9 }).toBuffer() : await img.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
  return {
    token: item.token, path: `images/img-${index}.${lossless ? 'png' : 'jpg'}`,
    mediaType: lossless ? 'image/png' : 'image/jpeg', data
  };
}

const xmlEsc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// Greedy word wrap using an average glyph width (no canvas measureText on the server).
function wrapText(text, fontSize, maxWidth, avgCharEm) {
  const maxChars = Math.max(4, Math.floor(maxWidth / (fontSize * avgCharEm)));
  const lines = [];
  let line = '';
  for (let word of String(text).split(/\s+/).filter(Boolean)) {
    while (word.length > maxChars) { if (line) { lines.push(line); line = ''; } lines.push(word.slice(0, maxChars)); word = word.slice(maxChars); }
    const tryLine = line ? `${line} ${word}` : word;
    if (tryLine.length <= maxChars) line = tryLine;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines;
}

async function makeCoverNode(article) {
  const W = 1404, H = 1872, M = 120, inner = W - 2 * M;
  let size = 112, lines;
  do {
    lines = wrapText(article.title, size, inner, 0.56);
    if (lines.length * size * 1.18 <= H * 0.5) break;
    size -= 6;
  } while (size > 54);
  lines = lines.slice(0, 10);
  let host = '';
  try { host = new URL(article.url).hostname; } catch (e) { /* ignore */ }
  const date = article.publishedTime ? new Date(article.publishedTime) : null;
  const dateText = date && !isNaN(date) ? date.toISOString().slice(0, 10) : '';

  const parts = [];
  let y = M + 220 + size;
  for (const l of lines) { parts.push(`<text x="${M}" y="${y}" class="title" font-size="${size}">${xmlEsc(l)}</text>`); y += size * 1.18; }
  if (article.byline) {
    for (const l of wrapText(article.byline, 52, inner, 0.5).slice(0, 2)) { y += 30; parts.push(`<text x="${M}" y="${y + 20}" class="byline">${xmlEsc(l)}</text>`); y += 52; }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <style>
    .site { font: 600 44px 'DejaVu Sans', sans-serif; }
    .title { font-family: 'DejaVu Serif', serif; font-weight: 700; }
    .byline { font: italic 52px 'DejaVu Serif', serif; }
    .foot { font: 36px 'DejaVu Sans', sans-serif; }
  </style>
  <rect width="${W}" height="${H}" fill="#fff"/>
  <rect x="${M}" y="${M}" width="${inner}" height="8" fill="#000"/>
  <rect x="${M}" y="${H - M - 8}" width="${inner}" height="8" fill="#000"/>
  <text x="${M}" y="${M + 104}" class="site">${xmlEsc((article.siteName || '').toUpperCase().slice(0, 48))}</text>
  ${parts.join('\n  ')}
  <text x="${M}" y="${H - M - 50}" class="foot">${xmlEsc([host, dateText].filter(Boolean).join('  ·  '))}</text>
</svg>`;
  const data = await sharp(Buffer.from(svg)).png({ compressionLevel: 9, palette: true }).toBuffer();
  return { path: 'images/cover.png', mediaType: 'image/png', data };
}

// ---------- HTTP ----------

function filenameFor(title) {
  const name = String(title || 'article')
    .replace(/[\\/:*?"<>|~\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120).trim() || 'article';
  return `${name}.epub`;
}

function tokenOk(req) {
  const header = req.headers.authorization || '';
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(API_TOKEN);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > MAX_BODY) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Accepts JSON, or form-encoded fields (url, html), which is what iOS Shortcuts sends for "Form".
function parseBody(raw, contentType) {
  if ((contentType || '').includes('application/x-www-form-urlencoded')) {
    const p = new URLSearchParams(raw);
    return { url: p.get('url'), html: p.get('html') || undefined };
  }
  return JSON.parse(raw || '{}');
}

async function handleEpub(req, res) {
  if (!tokenOk(req)) return sendJson(res, 401, { error: 'Unauthorized' });
  let body;
  try { body = parseBody(await readBody(req), req.headers['content-type']); }
  catch (e) { return sendJson(res, e.status || 400, { error: e.status ? e.message : 'Body must be JSON: {"url": "...", "html": "..."}' }); }

  let url = typeof body.url === 'string' ? body.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: 'Missing or invalid "url"' });
  const settings = { ...DEFAULT_SETTINGS, ...(body.settings || {}) };
  settings.maxImageWidth = Math.min(4000, Math.max(300, parseInt(settings.maxImageWidth, 10) || 1404));

  const started = Date.now();
  try {
    let html = typeof body.html === 'string' && body.html.length > 100 ? body.html : null;
    const source = html ? 'html' : 'fetch';
    if (!html) {
      const page = await safeFetch(url, { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', maxBytes: MAX_PAGE });
      if (page.type && !/html|xml/.test(page.type)) throw Object.assign(new Error(`Not an HTML page (${page.type})`), { status: 422 });
      html = page.buffer.toString('utf8');
      url = page.finalUrl;
    }
    const article = await extract(html, url, settings);
    html = null;   // let the page HTML be collected before images are processed
    if (!article || article.error) throw Object.assign(new Error((article && article.error) || 'Extraction failed'), { status: 422 });

    const { file, stats } = await buildEpub(article, settings, {
      processImage: processImageNode, makeCover: makeCoverNode, zipType: 'nodebuffer', concurrency: 2
    });
    const filename = filenameFor(article.title);
    const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
    res.writeHead(200, {
      'Content-Type': 'application/epub+zip',
      'Content-Length': file.length,
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'X-Article-Title': encodeURIComponent(article.title),
      'X-Images': `${stats.imagesOk}/${stats.imagesTotal}`
    });
    res.end(file);
    console.log(`ok ${source} ${Date.now() - started}ms ${file.length}B img ${stats.imagesOk}/${stats.imagesTotal} ${new URL(url).hostname}`);
  } catch (e) {
    console.warn(`fail ${Date.now() - started}ms ${url}: ${e.message}`);
    // Not 502/504: App Platform's edge replaces those with its own HTML error page, hiding the message.
    sendJson(res, e.status || (e.upstream || e.name === 'AbortError' ? 424 : 500), { error: e.message });
  }
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (req.method === 'POST' && pathname === '/epub') {
    return handleEpub(req, res).catch(e => { console.error(e); if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' }); });
  }
  sendJson(res, 404, { error: 'Not found' });
});

server.requestTimeout = 120000;
server.listen(PORT, () => console.log(`web-to-epub server listening on :${PORT}`));
