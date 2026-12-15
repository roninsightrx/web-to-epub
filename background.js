importScripts('defaults.js', 'extract.js');

const OFFSCREEN_PATH = 'offscreen.html';
const busyTabs = new Set();
let creatingOffscreen = null;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'save-epub', title: 'Save page as EPUB', contexts: ['page'] });
});

chrome.action.onClicked.addListener(tab => saveTab(tab));
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'save-epub') saveTab(tab);
});

async function ensureOffscreen() {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (existing.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['BLOBS'],
      justification: 'Build EPUB files from the extracted article and hand them to the downloads API.'
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

function setBadge(tabId, text, color, title) {
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (color) chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  chrome.action.setTitle({ tabId, title: title || 'Save page as EPUB' }).catch(() => {});
}

function buildFilename(title) {
  let name = (title || 'article')
    .replace(/[\\/:*?"<>|~\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
    .trim() || 'article';
  return `${name}.epub`;   // saved directly in Chrome's download folder
}

async function saveTab(tab) {
  if (!tab || tab.id == null || busyTabs.has(tab.id)) return;
  busyTabs.add(tab.id);
  setBadge(tab.id, '…', '#555555', 'Building EPUB…');
  try {
    const settings = await chrome.storage.sync.get(self.DEFAULT_SETTINGS);

    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['lib/Readability.js'] });
    } catch (e) {
      throw new Error("Chrome doesn't let extensions read this page (e.g. chrome:// pages, the Web Store or the PDF viewer).");
    }
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractArticle,
      args: [!!settings.includeImages, Number(settings.maxImageWidth) || 1404]
    });
    const article = injection && injection.result;
    if (!article) throw new Error('Could not read the page.');
    if (article.error) throw new Error(article.error);

    await ensureOffscreen();
    const built = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'build', article, settings });
    if (!built || !built.ok) throw new Error((built && built.error) || 'Building the EPUB failed.');

    const filename = buildFilename(article.title);
    await chrome.downloads.download({
      url: built.url,
      filename,
      saveAs: !!settings.saveAs,
      conflictAction: 'uniquify'
    });

    const kb = Math.round(built.size / 1024);
    const imgs = built.stats.imagesTotal ? `, ${built.stats.imagesOk}/${built.stats.imagesTotal} images` : '';
    setBadge(tab.id, '✓', '#1e7a3c', `Saved ${filename} (${kb} KB${imgs})`);
  } catch (e) {
    console.error('[web-to-epub]', e);
    setBadge(tab.id, '!', '#b3261e', `EPUB failed: ${e.message || e}`);
  } finally {
    busyTabs.delete(tab.id);
    setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(() => {}), 6000);
  }
}
