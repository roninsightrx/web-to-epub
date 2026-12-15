// extractArticle() is injected into the page (via chrome.scripting.executeScript({func}))
// after lib/Readability.js. The server evaluates this same file inside a jsdom window. It must be fully self-contained: no references to outer scope.
// It returns a JSON-serialisable object with the article as an XHTML fragment, plus the
// list of images to fetch. Image src attributes are replaced by tokens (__IMG_n__) that
// the builder swaps for local paths.

function extractArticle(includeImages, targetWidth) {
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';

  try {
    if (typeof Readability !== 'function') {
      return { error: 'Readability did not load on this page.' };
    }
    const article = new Readability(document.cloneNode(true), { keepClasses: false }).parse();
    if (!article || !article.content) {
      return { error: 'No readable article found on this page.' };
    }

    const work = document.implementation.createHTMLDocument('');
    const base = work.createElement('base');
    base.href = document.baseURI;
    work.head.appendChild(base);
    work.body.innerHTML = article.content;
    const body = work.body;

    // 1. Remove elements that make no sense (or are unsafe) in an e-book.
    body.querySelectorAll(
      'script, style, link, meta, noscript, iframe, frame, object, embed, form, input, button, ' +
      'select, textarea, video, audio, canvas, source, track, template, dialog'
    ).forEach(el => el.remove());

    // 2. Strip comments and characters that are illegal in XML.
    const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
    const walker = work.createTreeWalker(body, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_TEXT);
    const comments = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === Node.COMMENT_NODE) comments.push(n);
      else if (BAD_CHARS.test(n.data)) n.data = n.data.replace(BAD_CHARS, '');
      BAD_CHARS.lastIndex = 0;
    }
    comments.forEach(c => c.remove());

    // 3. Collapse <details>/<summary> (readers may hide collapsed content) and unwrap
    //    anything that isn't plain XHTML (custom elements, <font>, <center>, ...).
    const KNOWN = new Set(('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup ' +
      'data dd del dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main ' +
      'mark nav ol p picture pre q rp rt ruby s samp section small span strong sub sup table tbody td tfoot th ' +
      'thead time tr u ul var wbr').split(' '));
    const unwrap = el => { while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el); el.remove(); };
    for (const s of [...body.querySelectorAll('summary')]) {
      const p = work.createElement('p');
      const strong = work.createElement('strong');
      while (s.firstChild) strong.appendChild(s.firstChild);
      p.appendChild(strong);
      s.replaceWith(p);
    }
    for (const el of [...body.querySelectorAll('*')]) {
      if (el.namespaceURI !== XHTML_NS) continue;           // leave SVG / MathML alone
      if (el.closest('svg, math') && el !== el.closest('svg, math')) continue;
      if (!KNOWN.has(el.localName)) unwrap(el);
    }

    // 4. Images: pick the best URL, resolve it, and swap in a token.
    const images = [];
    // Smallest candidate that is at least as wide as the device; otherwise the largest one.
    const target = targetWidth || 1404;
    const pickFromSrcset = srcset => {
      const cands = [];
      for (const part of srcset.split(/,\s+(?=\S)/)) {
        const [url, desc = '1x'] = part.trim().split(/\s+/);
        if (!url) continue;
        const m = desc.match(/^([\d.]+)([wx])$/);
        const width = m ? (m[2] === 'w' ? parseFloat(m[1]) : parseFloat(m[1]) * 800) : 800;
        cands.push({ url, width });
      }
      if (!cands.length) return null;
      cands.sort((a, b) => a.width - b.width);
      return (cands.find(c => c.width >= target) || cands[cands.length - 1]).url;
    };
    const isPlaceholder = src => !src || (src.startsWith('data:') && src.length < 400);
    for (const img of [...body.querySelectorAll('img')]) {
      let src = img.getAttribute('src') || '';
      for (const attr of ['data-src', 'data-original', 'data-lazy-src', 'data-url']) {
        if (isPlaceholder(src) && img.getAttribute(attr)) src = img.getAttribute(attr);
      }
      const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset');
      if (srcset && (isPlaceholder(src) || /\s\d+w/.test(srcset))) {
        const fromSet = pickFromSrcset(srcset);
        if (fromSet) src = fromSet;
      }
      let url = null;
      try { url = new URL(src, document.baseURI).href; } catch (e) { /* ignore */ }
      if (!includeImages || !url || isPlaceholder(src) || !/^(https?|data):/.test(url)) {
        img.remove();
        continue;
      }
      const token = `__IMG_${images.length}__`;
      img.setAttribute('src', token);
      if (!img.hasAttribute('alt')) img.setAttribute('alt', '');
      images.push({ token, url });
    }
    body.querySelectorAll('picture').forEach(unwrap);

    // 5. Attribute whitelist + valid, unique ids.
    const ALLOW = {
      a: ['href'], img: ['src', 'alt'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'],
      ol: ['start', 'reversed'], li: ['value'], col: ['span'], colgroup: ['span'], time: ['datetime'],
      q: ['cite'], blockquote: ['cite']
    };
    const GLOBAL = ['id', 'lang', 'dir', 'title'];
    const ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
    const ids = new Set();
    for (const el of body.querySelectorAll('*')) {
      const foreign = el.namespaceURI === SVG_NS || el.namespaceURI === MATH_NS;
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || /^\s*javascript:/i.test(attr.value)) { el.removeAttribute(attr.name); continue; }
        if (foreign) continue;
        if (!GLOBAL.includes(name) && !(ALLOW[el.localName] || []).includes(name)) { el.removeAttribute(attr.name); continue; }
        if (name === 'id') {
          if (!ID_RE.test(attr.value) || ids.has(attr.value)) el.removeAttribute(attr.name);
          else ids.add(attr.value);
        }
      }
    }

    // 6. Links: keep http(s)/mailto, turn same-page links into local fragments.
    const pageUrl = location.href.split('#')[0];
    for (const a of body.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (href.startsWith('#')) { if (!ids.has(href.slice(1))) a.removeAttribute('href'); continue; }
      let u;
      try { u = new URL(href, document.baseURI); } catch (e) { a.removeAttribute('href'); continue; }
      if (!/^(https?|mailto):$/.test(u.protocol)) { a.removeAttribute('href'); continue; }
      const frag = decodeURIComponent(u.hash.slice(1));
      if (frag && u.href.split('#')[0] === pageUrl && ids.has(frag)) a.setAttribute('href', '#' + frag);
      else a.setAttribute('href', u.href);
    }

    // 7. Headings → table of contents.
    const toc = [];
    let k = 0;
    for (const h of body.querySelectorAll('h1, h2, h3')) {
      const text = h.textContent.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (!h.id) { let id; do { id = `sec-${++k}`; } while (ids.has(id)); h.id = id; ids.add(id); }
      toc.push({ id: h.id, level: h.localName === 'h3' ? 2 : 1, text });
    }

    // 8. Serialise as well-formed XHTML.
    const xdoc = document.implementation.createDocument(XHTML_NS, 'html', null);
    const container = xdoc.createElementNS(XHTML_NS, 'div');
    container.setAttribute('class', 'article-body');
    for (const child of [...body.childNodes]) container.appendChild(xdoc.importNode(child, true));
    const xhtml = new XMLSerializer().serializeToString(container);

    let lang = (article.lang || document.documentElement.lang || 'en').trim();
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(lang)) lang = 'en';

    return {
      title: (article.title || document.title || 'Untitled').trim(),
      byline: (article.byline || '').trim(),
      siteName: (article.siteName || location.hostname).trim(),
      excerpt: (article.excerpt || '').trim(),
      publishedTime: article.publishedTime || '',
      lang,
      url: location.href,
      xhtml,
      images,
      toc,
      hasSvg: !!body.querySelector('svg'),
      hasMath: !!body.querySelector('math')
    };
  } catch (e) {
    return { error: 'Extraction failed: ' + (e && e.message ? e.message : String(e)) };
  }
}
