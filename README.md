# web-to-epub

Save web articles as clean EPUBs for an e-ink reader (Supernote A5 X), from Chrome on the
desktop or from the share sheet on an iPhone.

```
extension/   Chrome extension (MV3). Click the icon → EPUB in ~/Downloads. See extension/README.md.
server/      Small Node service that runs the *same* extraction + EPUB code for the iPhone Shortcut.
do-app.yaml  DigitalOcean App Platform spec (smallest container, $5/month).
deploy-do.sh Creates/redeploys the app with doctl.
```

The extension and the server share `extension/extract.js` (Readability → sanitised XHTML),
`extension/build.js` (EPUB assembly) and `extension/lib/Readability.js`, so both produce the same
EPUBs. The server swaps the browser's canvas code for `sharp` (image resizing and the cover) and runs
the extractor inside `jsdom`.

---

## 1. Put it in git and deploy (once)

If `~/git/web-to-epub` already holds the earlier extension-only version, move it aside first
(`mv ~/git/web-to-epub ~/git/web-to-epub-old`). Then:

```bash
cd ~/git && unzip ~/Downloads/web-to-epub.zip && cd web-to-epub
git init -b main && git add -A && git commit -m "web-to-epub: Chrome extension + server"
gh repo create web-to-epub --private --source . --push
./deploy-do.sh create
```

`deploy-do.sh create`:
- generates a random API token and saves it to `.env` (git-ignored; you need it for the Shortcut),
- creates the App Platform app from your GitHub repo (`apps-s-1vcpu-0.5gb`, region `sfo`),
- waits for the first build (a few minutes) and prints the endpoint, e.g.
  `https://web-to-epub-xxxxx.ondigitalocean.app/epub`.

If doctl reports that DigitalOcean can't access the repo, give DigitalOcean's GitHub app access to
it (control panel → Apps → Create App → GitHub → *Edit your GitHub permissions*), then rerun.

After that, every push to `main` redeploys automatically. Other commands:
`./deploy-do.sh url`, `./deploy-do.sh redeploy`.

Check it from your Mac:

```bash
source .env
curl -fsS -o test.epub -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://en.wikipedia.org/wiki/Pharmacokinetics"}' "$(./deploy-do.sh url)" && open test.epub
```

**Chrome:** the extension now lives in the `extension/` subfolder. In `chrome://extensions`, remove
the old one and use **Load unpacked** on `~/git/web-to-epub/extension`. Because the path changed,
Chrome treats it as a new extension, so its options start from the defaults again (text 140%).

---

## 2. The iPhone Shortcut

One-time iPhone setting: **Settings → Apps → Shortcuts → Advanced → Allow Running Scripts** (on).
If Shortcuts later says the input is too large, also turn on **Allow Sharing Large Amounts of Data**
on the same screen.

The Supernote's Dropbox folder must be reachable in the Files app (install the Dropbox app and
enable it under Files → Browse → ⋯ → Edit).

### "Send to Supernote" (from Safari: sends the page as you see it)

Create a new shortcut and add these actions:

1. **Run JavaScript on Web Page**, input *Shortcut Input*, script:
   ```js
   completion(document.documentElement.outerHTML);
   ```
2. **Get Contents of URL**
   - URL: your endpoint, `https://…ondigitalocean.app/epub`
   - Method: **POST**
   - Headers: `Authorization` = `Bearer <API_TOKEN from .env>`
   - Request Body: **JSON**, with two Text fields:
     - `url` → *Shortcut Input* (tap it and choose **URL**)
     - `html` → *JavaScript Result*
3. **Save File**, input *Contents of URL*
   - turn **Ask Where to Save** off and pick the Supernote's `Document` folder in Dropbox
   - leave **Overwrite If File Exists** off
4. Optional: **Show Notification** "Sent to Supernote".

In the shortcut's details (ⓘ): turn on **Show in Share Sheet** and set the accepted input to
**Safari web pages** only.

Use: in Safari, tap Share → **Send to Supernote**. The EPUB lands in Dropbox and shows up on the
Supernote at its next sync.

### "Send link to Supernote" (from Chrome or any other app)

Other apps share only a link, so the server downloads the page itself. That works for most blogs,
but not for pages behind a login or paywall.

Duplicate the shortcut above, delete step 1, keep only the `url` field (→ *Shortcut Input*) in the
JSON body, and set the accepted input to **URLs**.

### Alternatives for the last step

- Skip Dropbox: replace **Save File** with **Share** → *Supernote Partner*, which transfers the file to
  the device's INBOX over Wi-Fi (both on the same network, Supernote Linking enabled).
- If the saved file is named something generic instead of the article title, add **Set Name**
  before **Save File** (or tell me, and I'll have the server return the name another way).

---

## Server API

`POST /epub` with `Authorization: Bearer <API_TOKEN>` and either JSON or form-encoded fields:

| field | |
|---|---|
| `url` | required, the page URL (used for resolving links/images and in the metadata) |
| `html` | optional, the page's HTML as the browser rendered it; if absent the server fetches `url` |
| `settings` | optional (JSON only): `textSize`, `includeImages`, `grayscale`, `maxImageWidth`, `cover` |

Returns `application/epub+zip` with the title in `Content-Disposition`; errors are JSON
`{"error": "..."}` (401 bad token, 400 bad request, 422 no article found, 502 fetch failed).
`GET /health` returns `ok`.

Run locally: `cd server && npm ci && API_TOKEN=$(openssl rand -hex 24) node server.js` (port 8080).

### Notes

- **Cost:** one `apps-s-1vcpu-0.5gb` container, $5/month. Memory: ~60 MB idle; a heavy test page
  (2 MB of HTML, 20 large photos) peaked around 300 MB. Extraction runs in a worker thread that is
  torn down after each page so jsdom's memory is returned, scripts/styles are stripped before
  parsing, and sharp's cache is off. If a very large page ever makes the app restart, switch the
  slug to `apps-s-1vcpu-1gb-fixed` ($10/month).
- **Security:** requests need the bearer token. The server refuses to fetch private, loopback
  and link-local addresses (including on redirects), and caps the page, image and request sizes.
- **Not stored:** nothing is written to disk or kept between requests.
