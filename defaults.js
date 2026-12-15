// Shared by the service worker (importScripts) and the options page (<script>).
self.DEFAULT_SETTINGS = {
  textSize: 140,            // body text size in %, relative to the reader's default
  includeImages: true,
  grayscale: false,         // convert images to grayscale (smaller files on e-ink)
  maxImageWidth: 1404,      // A5 X screen width in px; images wider than this are scaled down
  cover: true,              // generate a simple title cover
  saveAs: false             // show the "Save as" dialog for every download
};
