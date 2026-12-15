# Web to EPUB

A small Chrome extension (Manifest V3) that turns the article on the current page into a clean
EPUB and downloads it, for reading on an e-ink device such as a Supernote.

- Pulls out the article with Mozilla's Readability (the engine behind Firefox's Reader View),
  dropping navigation, ads, sidebars, comment forms and embeds.
- Packs the article into a valid EPUB 3 file (with an EPUB 2 `toc.ncx` fallback), including a
  table of contents built from the headings, plus metadata: title, author, site, source URL and
  publication date.
- Downloads the images, including lazy-loaded, `srcset` and cross-origin ones. It scales them to
  the device width, flattens transparency onto white and can convert them to grayscale.
  Tracking pixels and broken images are left out.
- Can generate a simple typographic cover, so files are easy to tell apart in the
  Supernote's document browser.
- Everything runs locally in the browser. No page content is sent to any server.

## Install

1. Unzip the folder somewhere permanent (Chrome loads it from that location).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension` folder.
4. Optional: pin the extension to the toolbar.

## Use

Click the toolbar icon, press **Alt+Shift+E**, or right-click the page and choose
**Save page as EPUB**. The icon badge shows `…` while it works, then `✓` or `!`. Hover over the
icon to see the result or the error message.

Files go straight into Chrome's download folder (normally `~/Downloads`) as `<Article title>.epub`.

Settings (right-click the icon → *Options*): text size (default 140%), images on/off, grayscale, maximum image
width (1404 px matches the A5 X; use 1920 for the A5 X2 Manta), cover on/off, and whether to ask
where to save each file.

## Getting the files onto the Supernote

Files land in Chrome's download folder. Copy them into the folder your Supernote syncs (Dropbox,
Google Drive, OneDrive or Supernote Cloud), or send them with the Supernote Partner app. To make
this automatic, you can change Chrome's download location to the synced folder
(`chrome://settings/downloads`). Your other Chrome downloads will then go there too.

## Permissions, and why

| Permission | Why |
|---|---|
| `scripting`, `activeTab` | Run Readability on the page you clicked. |
| host access to all sites | Fetch images from CDNs on other domains (the page itself can't, because of CORS). |
| `downloads` | Save the `.epub`. |
| `offscreen` | Build the file in a hidden extension page; service workers can't create the blob URL a download needs. |
| `storage`, `contextMenus` | Settings; the right-click menu item. |

## Limitations

- It saves what's loaded in the tab. Articles split across several pages save only the current
  page, and on paywalled sites you get whatever you can see.
- Pages where Readability can't find a main article (home pages, web apps) show `!` with
  "No readable article found".
- Chrome blocks extensions on `chrome://` pages, the Chrome Web Store and its built-in PDF viewer.
- Videos, iframes (embedded tweets, YouTube, CodePen) and forms are removed.
- MathML is kept, but equations rendered as JavaScript or HTML spans (MathJax/KaTeX) only come
  through as well as the reader displays the resulting markup.

## Files

```
(extract.js, build.js and lib/Readability.js are also used by ../server)
manifest.json      extension manifest (MV3)
background.js      service worker: injects the extractor, coordinates build + download
extract.js         runs in the page: Readability → sanitised XHTML + image list + TOC
offscreen.html/js  hidden page that builds the EPUB and hands back a blob URL
build.js           EPUB assembly, image processing, cover generation
defaults.js        default settings
options.html/js    settings page
lib/               Readability.js 0.6.0 (Apache-2.0), JSZip 3.10.2 (MIT), with licenses
```
