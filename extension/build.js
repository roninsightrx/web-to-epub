// EPUB builder. In the extension it runs in the offscreen document (fetch, createImageBitmap,
// OffscreenCanvas and the JSZip global). The server (Node) reuses it through module.exports and
// passes its own image/cover functions via the `env` argument of buildEpub().
// No chrome.* APIs here.

const XML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => XML_ESC[c]);

const IMAGE_TYPES_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp'
};

function guessType(url) {
  if (url.startsWith('data:')) return (url.slice(5).split(/[;,]/)[0] || '').toLowerCase();
  const m = url.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i);
  return (m && IMAGE_TYPES_BY_EXT[m[1].toLowerCase()]) || '';
}

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.blob();
  } finally {
    clearTimeout(timer);
  }
}

// Fetch one image and normalise it: scale to the device width, flatten transparency onto
// white, optionally grayscale. Photos become JPEG; PNG/GIF (usually diagrams) stay PNG.
async function processImage(item, index, settings) {
  const blob = await fetchWithTimeout(item.url, 20000);
  let type = (blob.type || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) type = guessType(item.url) || type;

  if (type === 'image/svg+xml') {
    if (blob.size > 3e6) throw new Error('SVG too large');
    return { token: item.token, path: `images/img-${index}.svg`, mediaType: type, data: await blob.arrayBuffer() };
  }

  const bmp = await createImageBitmap(blob);
  try {
    if (bmp.width < 8 || bmp.height < 8) throw new Error('tracking pixel');
    const scale = Math.min(1, settings.maxImageWidth / bmp.width);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    if (settings.grayscale) ctx.filter = 'grayscale(1)';
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, h);
    const lossless = type === 'image/png' || type === 'image/gif';
    const mediaType = lossless ? 'image/png' : 'image/jpeg';
    const out = await canvas.convertToBlob(lossless ? { type: mediaType } : { type: mediaType, quality: 0.85 });
    return {
      token: item.token, path: `images/img-${index}.${lossless ? 'png' : 'jpg'}`,
      mediaType, data: await out.arrayBuffer()
    };
  } finally {
    bmp.close();
  }
}

async function processImages(items, settings, processOne = processImage, concurrency = 6) {
  const results = new Array(items.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await processOne(items[i], i, settings); }
      catch (e) { console.warn('[web-to-epub] skipped image', items[i].url, e && e.message); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results.filter(Boolean);
}

// A plain typographic cover so the file is recognisable in the device's document browser.
async function makeCover(article) {
  const W = 1404, H = 1872, M = 120;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#000';
  ctx.fillRect(M, M, W - 2 * M, 8);
  ctx.fillRect(M, H - M - 8, W - 2 * M, 8);

  const wrap = (text, font, maxWidth) => {
    ctx.font = font;
    const lines = [];
    let line = '';
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const tryLine = line ? line + ' ' + word : word;
      if (ctx.measureText(tryLine).width <= maxWidth) { line = tryLine; continue; }
      if (line) lines.push(line);
      line = word;
      while (ctx.measureText(line).width > maxWidth && line.length > 1) {   // break very long words
        let cut = line.length - 1;
        while (cut > 1 && ctx.measureText(line.slice(0, cut)).width > maxWidth) cut--;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    if (line) lines.push(line);
    return lines;
  };

  ctx.textBaseline = 'top';
  ctx.font = '600 44px Helvetica, Arial, sans-serif';
  ctx.fillText((article.siteName || '').toUpperCase().slice(0, 48), M, M + 60);

  let size = 112, lines;
  do {
    lines = wrap(article.title, `700 ${size}px Georgia, "Times New Roman", serif`, W - 2 * M);
    if (lines.length * size * 1.18 <= H * 0.5) break;
    size -= 6;
  } while (size > 54);
  lines = lines.slice(0, 10);
  let y = M + 220;
  for (const l of lines) { ctx.fillText(l, M, y); y += size * 1.18; }

  ctx.font = 'italic 52px Georgia, "Times New Roman", serif';
  if (article.byline) {
    for (const l of wrap(article.byline, ctx.font, W - 2 * M).slice(0, 2)) { y += 30; ctx.fillText(l, M, y); y += 52; }
  }

  ctx.font = '36px Helvetica, Arial, sans-serif';
  ctx.textBaseline = 'bottom';
  let host = '';
  try { host = new URL(article.url).hostname; } catch (e) { /* ignore */ }
  const date = article.publishedTime ? new Date(article.publishedTime) : null;
  const dateText = date && !isNaN(date) ? date.toISOString().slice(0, 10) : '';
  ctx.fillText([host, dateText].filter(Boolean).join('  ·  '), M, H - M - 50);

  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return { path: 'images/cover.png', mediaType: 'image/png', data: await blob.arrayBuffer() };
}

function isoDate(value) {
  if (!value) return '';
  const d = new Date(value);
  return isNaN(d) ? '' : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function navList(toc) {
  // Nest h3 entries under the preceding h1/h2 entry.
  const items = [];
  for (const t of toc) {
    if (t.level === 2 && items.length) items[items.length - 1].children.push(t);
    else items.push({ ...t, children: [] });
  }
  const li = t => `<li><a href="article.xhtml#${esc(t.id)}">${esc(t.text)}</a>` +
    (t.children && t.children.length ? `<ol>${t.children.map(li).join('')}</ol>` : '') + '</li>';
  return items.map(li).join('\n      ');
}

const styleCss = textSize => `
body { font-family: Georgia, "Times New Roman", serif; font-size: ${textSize}%; line-height: 1.5; margin: 0; padding: 0; }
h1, h2, h3, h4 { line-height: 1.25; page-break-after: avoid; break-after: avoid; }
header.meta { margin-bottom: 2em; padding-bottom: 1em; border-bottom: 1px solid #000; }
header.meta h1 { font-size: 1.7em; margin: 0 0 0.4em 0; }
header.meta p { margin: 0.2em 0; font-size: 0.85em; }
header.meta .source { word-break: break-all; }
p { margin: 0 0 0.9em 0; }
a { color: #000; text-decoration: underline; }
img, svg { max-width: 100%; height: auto; }
figure { margin: 1.2em 0; text-align: center; page-break-inside: avoid; break-inside: avoid; }
figcaption { font-size: 0.85em; font-style: italic; margin-top: 0.4em; }
blockquote { margin: 1em 0; padding-left: 1em; border-left: 3px solid #000; font-style: italic; }
pre { font-family: "Courier New", monospace; font-size: 0.85em; white-space: pre-wrap; word-wrap: break-word;
      border: 1px solid #000; padding: 0.6em; }
code { font-family: "Courier New", monospace; font-size: 0.9em; }
pre code { font-size: 1em; }
table { border-collapse: collapse; margin: 1em 0; font-size: 0.85em; }
th, td { border: 1px solid #000; padding: 0.25em 0.5em; vertical-align: top; }
hr { border: 0; border-top: 1px solid #000; margin: 1.5em 0; }
`.trim() + '\n';

// Returns { file, stats }. `file` is a Blob by default (browser) or whatever JSZip produces for
// env.zipType (e.g. 'nodebuffer' on the server).
async function buildEpub(article, settings, env = {}) {
  const processOne = env.processImage || processImage;
  const coverMaker = env.makeCover || makeCover;
  const images = settings.includeImages && article.images.length ? await processImages(article.images, settings, processOne, env.concurrency) : [];
  const byToken = new Map(images.map(img => [img.token, img]));

  // Swap image tokens for local paths; drop <img> tags whose image failed.
  const content = article.xhtml.replace(/<img\b[^>]*?\/?>/g, tag => {
    const m = tag.match(/src="(__IMG_\d+__)"/);
    if (!m) return tag;
    const img = byToken.get(m[1]);
    return img ? tag.replace(m[0], `src="${img.path}"`) : '';
  });

  const cover = settings.cover ? await coverMaker(article).catch(e => { console.warn('[web-to-epub] cover failed', e && e.message); return null; }) : null;
  const uuid = (globalThis.crypto && globalThis.crypto.randomUUID) ? globalThis.crypto.randomUUID() : String(Date.now());
  const lang = article.lang || 'en';
  const title = article.title || 'Untitled';
  const creator = article.byline || article.siteName || '';
  const published = isoDate(article.publishedTime);
  const savedAt = new Date();
  const modified = savedAt.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const metaLine = [article.byline, article.siteName].filter(Boolean).map(esc).join(' · ');
  const dateLine = [
    published ? 'Published ' + published.slice(0, 10) : '',
    'Saved ' + modified.slice(0, 10)
  ].filter(Boolean).join(' · ');

  const toc = [{ id: 'epub-top', level: 1, text: title }, ...(article.toc || [])];

  const articleProps = [article.hasSvg && 'svg', article.hasMath && 'mathml'].filter(Boolean).join(' ');

  const articleXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${esc(lang)}" lang="${esc(lang)}">
<head>
  <meta charset="UTF-8"/>
  <title>${esc(title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <header class="meta" id="epub-top">
    <h1>${esc(title)}</h1>
    ${metaLine ? `<p class="byline">${metaLine}</p>` : ''}
    <p class="date">${esc(dateLine)}</p>
    <p class="source"><a href="${esc(article.url)}">${esc(article.url)}</a></p>
  </header>
  ${content}
</body>
</html>
`;

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${esc(lang)}" lang="${esc(lang)}">
<head><meta charset="UTF-8"/><title>Contents</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Contents</h1>
    <ol>
      ${navList(toc)}
    </ol>
  </nav>
</body>
</html>
`;

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:${esc(uuid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${esc(title)}</text></docTitle>
  <navMap>
${toc.map((t, i) => `    <navPoint id="np-${i + 1}" playOrder="${i + 1}"><navLabel><text>${esc(t.text)}</text></navLabel><content src="article.xhtml#${esc(t.id)}"/></navPoint>`).join('\n')}
  </navMap>
</ncx>
`;

  const manifestItems = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    `<item id="css" href="style.css" media-type="text/css"/>`,
    `<item id="article" href="article.xhtml" media-type="application/xhtml+xml"${articleProps ? ` properties="${articleProps}"` : ''}/>`,
    ...(cover ? [`<item id="cover-image" href="${cover.path}" media-type="${cover.mediaType}" properties="cover-image"/>`] : []),
    ...images.map((img, i) => `<item id="img-${i}" href="${img.path}" media-type="${img.mediaType}"/>`)
  ];

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${esc(lang)}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:${esc(uuid)}</dc:identifier>
    <dc:title>${esc(title)}</dc:title>
    <dc:language>${esc(lang)}</dc:language>
    ${creator ? `<dc:creator>${esc(creator)}</dc:creator>` : ''}
    ${article.siteName ? `<dc:publisher>${esc(article.siteName)}</dc:publisher>` : ''}
    <dc:source>${esc(article.url)}</dc:source>
    ${published ? `<dc:date>${published}</dc:date>` : ''}
    ${article.excerpt ? `<dc:description>${esc(article.excerpt)}</dc:description>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
    ${cover ? '<meta name="cover" content="cover-image"/>' : ''}
  </metadata>
  <manifest>
    ${manifestItems.join('\n    ')}
  </manifest>
  <spine toc="ncx">
    <itemref idref="article"/>
  </spine>
</package>
`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  const zip = new JSZip();
  const add = (name, data, opts = {}) => zip.file(name, data, { createFolders: false, ...opts });
  add('mimetype', 'application/epub+zip', { compression: 'STORE' });   // must be first, uncompressed
  add('META-INF/container.xml', containerXml);
  add('OEBPS/content.opf', contentOpf);
  add('OEBPS/nav.xhtml', navXhtml);
  add('OEBPS/toc.ncx', tocNcx);
  const textSize = Math.min(250, Math.max(80, parseInt(settings.textSize, 10) || 140));
  add('OEBPS/style.css', styleCss(textSize));
  add('OEBPS/article.xhtml', articleXhtml);
  if (cover) add(`OEBPS/${cover.path}`, cover.data);
  for (const img of images) add(`OEBPS/${img.path}`, img.data);

  const file = await zip.generateAsync({
    type: env.zipType || 'blob', mimeType: 'application/epub+zip',
    compression: 'DEFLATE', compressionOptions: { level: 6 }
  });
  return { file, stats: { imagesTotal: article.images.length, imagesOk: images.length } };
}

if (typeof module === 'object' && module.exports) {
  module.exports = { buildEpub, processImages, guessType, esc };
}
