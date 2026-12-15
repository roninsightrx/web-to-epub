const FIELDS = Object.keys(self.DEFAULT_SETTINGS);
const status = document.getElementById('status');
let timer;

chrome.storage.sync.get(self.DEFAULT_SETTINGS).then(settings => {
  for (const key of FIELDS) {
    const el = document.getElementById(key);
    if (el.type === 'checkbox') el.checked = !!settings[key];
    else el.value = settings[key];
    el.addEventListener('change', save);
  }
});

function save() {
  const settings = {};
  for (const key of FIELDS) {
    const el = document.getElementById(key);
    if (el.type === 'checkbox') settings[key] = el.checked;
    else if (el.type === 'number') settings[key] = Math.min(+el.max, Math.max(+el.min, parseInt(el.value, 10) || self.DEFAULT_SETTINGS[key]));
    else settings[key] = el.value.trim();
  }
  chrome.storage.sync.set(settings).then(() => {
    status.textContent = 'Saved.';
    clearTimeout(timer);
    timer = setTimeout(() => { status.textContent = ''; }, 1500);
  });
}
