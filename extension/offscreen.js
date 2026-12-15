// Builds the EPUB and returns a blob: URL the service worker can pass to chrome.downloads.
// (Service workers can't create blob URLs themselves.)
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || msg.type !== 'build') return;
  buildEpub(msg.article, msg.settings)
    .then(({ file: blob, stats }) => {
      const url = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);   // long after the download has read it
      sendResponse({ ok: true, url, size: blob.size, stats });
    })
    .catch(e => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
  return true;   // async response
});
