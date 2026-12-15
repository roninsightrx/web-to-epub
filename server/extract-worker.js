// Runs the extension's extractArticle() inside jsdom, in a worker thread. The worker is
// terminated after each page, which hands jsdom's (large) heap back to the OS. That keeps
// the server inside the smallest 512 MB instance.
'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

const { html, url, includeImages, maxImageWidth, extDir } = workerData;

// Scripts, styles and templates are dropped by the extractor anyway; removing them up front
// roughly halves the DOM for typical pages.
const slim = html
  .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
  .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
  .replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi, '')
  .replace(/<!--[\s\S]*?-->/g, '');

const dom = new JSDOM(slim, { url, runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
try {
  dom.window.eval(fs.readFileSync(path.join(extDir, 'lib', 'Readability.js'), 'utf8'));
  dom.window.eval(fs.readFileSync(path.join(extDir, 'extract.js'), 'utf8'));
  const result = dom.window.extractArticle(includeImages, maxImageWidth);
  parentPort.postMessage(JSON.parse(JSON.stringify(result)));
} catch (e) {
  parentPort.postMessage({ error: 'Extraction failed: ' + (e && e.message ? e.message : String(e)) });
}
