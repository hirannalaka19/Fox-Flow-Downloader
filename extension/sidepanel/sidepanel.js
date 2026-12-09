// FoX Flow Downloader: side panel. Shows what the service worker reports and sends it the
// user's choices. All page work happens in the service worker.
/* global FOX_NAMING */
'use strict';

const naming = window.FOX_NAMING;
const SETTINGS_KEY = 'fx.settings';
const UPSCALE_GAP_S = 45;   // keep in step with CFG.GAP_UPSCALE_MS in background.js
const $ = id => document.getElementById(id);

// Videos default to 1080p: Flow upscales each one, then FoX downloads it.
const DEFAULT_VIDEO_QUALITY = '1080p';
let settings = { kinds: 'image', quality: '1K', videoQuality: DEFAULT_VIDEO_QUALITY, videoQualityPicked: false, naming: 'title', newest: '', skipSaved: true };
let state = null;
let flowTab = null;
let pendingCredits = false;
let have = null;   // the folder the user showed: { name, keys } (files FoX must not download again)

const send = msg => chrome.runtime.sendMessage(msg).catch(e => ({ ok: false, error: String((e && e.message) || e) }));
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const mmss = ms => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const busy = () => !!state && (state.status === 'running' || state.status === 'checking');

async function findFlowTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && naming.isProjectUrl(active.url)) return active;
  const tabs = await chrome.tabs.query({ currentWindow: true, url: ['*://flow.google.com/*', '*://labs.google/*'] });
  return tabs.find(tab => naming.isProjectUrl(tab.url)) || null;
}

async function refreshTab() {
  try { flowTab = await findFlowTab(); } catch (_) { flowTab = null; }
  const line = $('tab-line');
  line.textContent = flowTab ? 'Flow project tab found' + (state && state.project ? ': ' + state.project : '')
                             : 'Open a Flow project (the page with your pictures and videos) in this window.';
  line.className = 'sub ' + (flowTab ? 'ok' : 'bad');
  renderButtons();
}

function saveSettings() {
  chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
}

// Pictures and videos have their own sizes, settings and offers.
const SIZE_ROWS = {
  image: { row: 'image-sizes', seg: 'quality', note: 'quality-note', attr: 'quality', setting: 'quality', offered: 'offered',
           one: 'picture', many: 'pictures' },
  video: { row: 'video-sizes', seg: 'video-quality', note: 'video-quality-note', attr: 'vquality', setting: 'videoQuality', offered: 'offeredVideo',
           one: 'video', many: 'videos' }
};

const scanOf = () => (state && state.scan) || null;
// How many of a kind the last Check found (an older Check knew pictures only).
function found(kind) {
  const scan = scanOf();
  if (!scan) return null;
  if (kind === 'video') return scan.videos || 0;
  return scan.images != null ? scan.images : scan.count || 0;
}
// The kinds this download will take: what the user chose, minus a kind the project does not have.
function chosenKinds() {
  const wanted = settings.kinds === 'both' ? ['image', 'video'] : [settings.kinds === 'video' ? 'video' : 'image'];
  if (!scanOf()) return wanted;
  const present = wanted.filter(kind => found(kind) > 0);
  return present.length ? present : wanted;
}
const sizeOf = kind => settings[SIZE_ROWS[kind].setting];

function offerOf(kind, label) {
  const offered = (scanOf() && scanOf()[SIZE_ROWS[kind].offered]) || [];
  return offered.find(q => q.label === label) || null;
}

function renderKinds() {
  const scan = scanOf();
  for (const button of $('kinds').querySelectorAll('button')) {
    const kind = button.dataset.kind;
    const count = !scan ? null : kind === 'both' ? found('image') + found('video') : found(kind);
    const empty = !!scan && (kind === 'both' ? !(found('image') && found('video')) : count === 0);
    button.disabled = busy() || empty;
    button.classList.toggle('off', empty);
    button.setAttribute('aria-checked', String(settings.kinds === kind));
    $('kind-count-' + kind).textContent = count == null ? '\u00a0' : String(count);
  }
  const note = $('kind-note');
  const wanted = settings.kinds === 'both' ? ['image', 'video'] : [settings.kinds === 'video' ? 'video' : 'image'];
  const missing = scan ? wanted.filter(kind => found(kind) === 0) : [];
  note.hidden = !missing.length;
  note.className = 'note warn';
  if (missing.length) note.textContent = 'This project has no ' + missing.map(kind => SIZE_ROWS[kind].many).join(' or ') + '.';
  $('image-sizes').hidden = !chosenKinds().includes('image');
  $('video-sizes').hidden = !chosenKinds().includes('video');
}

function renderSizeRow(kind) {
  const meta = SIZE_ROWS[kind];
  const offered = (scanOf() && scanOf()[meta.offered]) || [];
  const chosen = sizeOf(kind);
  for (const button of $(meta.seg).querySelectorAll('button')) {
    const label = button.dataset[meta.attr];
    const offer = offerOf(kind, label);
    const unavailable = offered.length > 0 && !!(!offer || offer.disabled || offer.upsell);
    button.disabled = unavailable || busy();
    button.classList.toggle('off', unavailable);
    button.setAttribute('aria-checked', String(chosen === label));
    button.title = unavailable ? 'Flow does not offer ' + label + ' on your plan' : '';
    button.querySelector('span').textContent = naming.upscaleOf(label, offered) ? 'upscaled' : 'original';   // as Flow's menu says
  }
  const note = $(meta.note);
  const offer = offerOf(kind, chosen);
  const count = selectedCount(kind);
  note.className = 'note';
  if (offered.length && (!offer || offer.disabled || offer.upsell)) {
    note.textContent = chosen + ' is greyed out in Flow\'s own menu: your Flow plan does not include it. Pick another size.';
    note.className = 'note warn';
  } else if (naming.upscaleOf(chosen, offered)) {
    const minutes = count ? Math.max(1, Math.round(count * UPSCALE_GAP_S / 60)) : 0;
    note.textContent = chosen + ' is made by Flow\'s servers, so FoX asks for one ' + meta.one + ' every ' + UPSCALE_GAP_S + ' seconds' +
      (kind === 'video' ? ' at most, and Flow may take several minutes to make each one.'
                        : (minutes ? ' (' + count + ' ' + meta.many + ': about ' + minutes + ' min)' : '') + '. Faster than that, Flow stops delivering.') +
      (offer && offer.credits ? ' Flow says each one costs ' + offer.credits + ' credits.' : '');
  } else {
    note.textContent = chosen + ' is the ' + meta.one + ' as Flow made it (Flow\'s menu says "Original size"). It downloads fast and costs nothing.' +
      (naming.isUpscale(chosen) ? ' Older ' + meta.many + ' made smaller are upscaled by Flow; FoX asks for those one every ' + UPSCALE_GAP_S + ' seconds.' : '');
  }
}

function renderQuality() {
  renderKinds();
  renderSizeRow('image');
  renderSizeRow('video');
}

// How many files of one kind (or of all chosen kinds) the next download takes.
function selectedCount(kind) {
  const kinds = kind ? [kind] : chosenKinds();
  const total = kinds.reduce((sum, k) => sum + (found(k) || 0), 0);
  const newest = Math.max(0, Math.floor(Number(settings.newest) || 0));
  return newest ? Math.min(newest, total) : total;
}

function renderScan() {
  const scan = state && state.scan;
  const line = $('scan-line');
  const list = $('names');
  line.hidden = !scan;
  list.hidden = !scan || !scan.count;
  list.textContent = '';
  if (!scan) return;
  const images = found('image'), videos = found('video');
  const what = images && videos ? images + ' pictures and ' + videos + ' videos' : videos ? videos + ' videos' : images + ' pictures';
  line.textContent = what + ' found' + (scan.count ? ' · ' + scan.titled + ' have a Flow title' : '') + ' · checked ' + clock(scan.at);
  const preview = (sample, total, ext) => naming.buildNames(sample || [], settings.naming, total).forEach((item, i) => {
    if (i === 3) list.appendChild(Object.assign(document.createElement('li'), { textContent: '…' }));
    list.appendChild(Object.assign(document.createElement('li'), { textContent: item.name + ext }));
  });
  if (chosenKinds().includes('image')) preview(scan.sample, images, '.jpg');
  if (chosenKinds().includes('video')) preview(scan.sampleVideo, videos, '.mp4');
  list.hidden = !list.childElementCount;
}

// "I already have some": read the picture names of a folder the user picks. FoX only reads the
// names; it compares them with the names it would give and downloads the rest.
async function pickFolder() {
  if (!window.showDirectoryPicker) { showError('This browser cannot open a folder here. Use Chrome or Edge.'); return; }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ id: 'fox-flow-have', mode: 'read', startIn: 'downloads' });
  } catch (e) {
    if (e && e.name !== 'AbortError') showError('FoX could not open that folder: ' + String(e.message || e));
    return;
  }
  const names = [];
  try {
    for await (const [name, handle] of dir.entries()) if (handle.kind === 'file') names.push(name);
  } catch (e) { showError('FoX could not read that folder: ' + String((e && e.message) || e)); return; }
  // Can FoX also save into this folder? Only when it is inside Downloads (the service worker checks).
  const media = names.filter(name => naming.fileKey(name));
  const reply = await send({ type: 'resolveFolder', name: dir.name, files: media.slice(0, 400) });
  have = { name: dir.name, count: media.length, keys: naming.folderKeys(names), rel: (reply && reply.rel) || '' };
  render();
}

// Where the files of the next run go: the folder the user showed, or new ones FoX makes (one per size).
function targetFolders() {
  if (have && have.rel) return [have.rel];
  const project = naming.sanitizeName((state && state.project) || '', 60);
  return project ? [...new Set(chosenKinds().map(kind => 'FoX Flow/' + project + ' ' + sizeOf(kind)))] : [];
}

function renderFolder() {
  const running = !!state && state.status === 'running';
  const folders = running ? String(state.folder || '').split(' · ').filter(Boolean) : targetFolders();
  $('folder-line').textContent = folders.length
    ? 'Saves into: ' + folders.map(f => 'Downloads/' + f).join(' and ') + (have && have.rel && !running ? ' (the folder you chose)' : '')
    : 'Saves into a new folder in Downloads/FoX Flow.';
}

function renderHave() {
  const line = $('have-line');
  line.hidden = !have;
  $('have-clear').hidden = !have;
  $('have-pick').disabled = busy();
  if (!have) return;
  line.textContent = 'Folder "' + have.name + '": ' + have.count + ' files. FoX skips the files with the same name and downloads only the rest. ' +
    (have.rel ? 'The rest is saved into this same folder.'
              : 'The rest goes to a new folder in Downloads/FoX Flow: the browser lets FoX save only inside Downloads, and it does not know this folder.');
  line.className = 'note' + (have.count && have.rel ? '' : ' warn');
}

function showError(text) {
  $('message').textContent = text;
  $('message').className = 'message bad';
}

function renderButtons() {
  const running = !!state && state.status === 'running';
  $('check').disabled = busy() || !flowTab;
  $('check').textContent = state && state.status === 'checking' ? 'Checking… (FoX scrolls the page)' : 'Check this project';
  $('start').hidden = running;
  $('stop').hidden = !running;
  $('start').disabled = busy() || !flowTab || pendingCredits;
  $('start').textContent = startText();
  for (const id of ['naming', 'newest', 'skip-saved']) $(id).disabled = busy();
}

function startText() {
  const kinds = chosenKinds();
  const count = selectedCount();
  const newest = Math.max(0, Math.floor(Number(settings.newest) || 0));
  if (kinds.length === 1) {
    const meta = SIZE_ROWS[kinds[0]];
    return count ? 'Download ' + count + ' ' + (count === 1 ? meta.one : meta.many) + ' at ' + sizeOf(kinds[0]) : 'Download at ' + sizeOf(kinds[0]);
  }
  if (!scanOf()) return 'Download pictures (' + settings.quality + ') and videos (' + settings.videoQuality + ')';
  if (newest) return 'Download the ' + count + ' newest (' + settings.quality + ' / ' + settings.videoQuality + ')';
  return 'Download ' + found('image') + ' pictures (' + settings.quality + ') and ' + found('video') + ' videos (' + settings.videoQuality + ')';
}

function renderProgress() {
  const show = !!state && (state.total > 0 || state.status === 'running');
  $('progress').hidden = !show;
  if (!show) return;
  const handled = state.saved + state.skipped + state.failed;
  const pct = state.total ? Math.round(handled / state.total * 100) : 0;
  $('bar-fill').style.width = pct + '%';
  $('bar').setAttribute('aria-valuenow', String(pct));
  $('counts').textContent = state.saved + ' of ' + state.total + ' saved' +
    (state.skipped ? ' · ' + state.skipped + ' already saved' : '') + (state.failed ? ' · ' + state.failed + ' failed' : '');
  renderLive();
}

// The lines that change every second (countdowns).
function renderLive() {
  if (!state) return;
  const current = state.current, wait = state.wait;
  const phases = { asking: 'Opening Flow\'s menu for', 'asking again': 'Asking Flow once more for', waiting: 'Waiting for Flow to deliver' };
  $('now').textContent = current && state.status === 'running'
    ? (phases[current.phase] || 'Working on') + ' "' + current.name + '" · ' + mmss(Date.now() - current.since) : '';
  let text = '';
  if (state.status === 'running' && wait) {
    if (wait.why === 'hidden') text = 'Paused: the Flow tab is hidden. Keep the Flow tab in front; FoX goes on by itself.';
    else if (wait.why === 'rest') text = 'Resting until ' + clock(wait.until) + ' (' + mmss(wait.until - Date.now()) + '): Flow stopped delivering upscaled files.';
    else if (wait.why === 'gap') text = 'Next file in ' + mmss(wait.until - Date.now());
  }
  $('wait').textContent = text;
  $('skip-rest').hidden = !(state.status === 'running' && wait && wait.why === 'rest');
}

function renderMessage() {
  const el = $('message');
  el.textContent = (state && state.message) || '';
  el.className = 'message' + (state && state.status === 'error' ? ' bad' : state && state.status === 'done' ? ' ok' : '');
  const list = $('failures');
  const failures = (state && state.failures) || [];
  list.hidden = !failures.length;
  list.textContent = '';
  for (const failure of failures.slice(0, 40)) {
    list.appendChild(Object.assign(document.createElement('li'), { textContent: failure.name + ': ' + failure.why }));
  }
}

function renderLog() {
  const list = $('log');
  const entries = (state && state.log) || [];
  const last = entries[entries.length - 1];
  const stamp = entries.length + '|' + (last ? last.t + last.msg : '');
  if (list.dataset.stamp === stamp) return;
  list.dataset.stamp = stamp;
  list.textContent = '';
  for (const entry of entries) {
    const li = Object.assign(document.createElement('li'), { textContent: new Date(entry.t).toLocaleTimeString() + '  ' + entry.msg });
    li.className = entry.kind;
    list.appendChild(li);
  }
  list.scrollTop = list.scrollHeight;
}

function render() {
  renderScan();
  renderQuality();
  renderButtons();
  renderHave();
  renderFolder();
  renderProgress();
  renderMessage();
  renderLog();
}

function applyState(next) {
  state = next;
  if (state && state.project && flowTab) $('tab-line').textContent = 'Flow project tab found: ' + state.project;
  render();
}

async function start(creditsOk) {
  if (!flowTab) return;
  const reply = await send({ type: 'start', tabId: flowTab.id, kinds: settings.kinds, quality: settings.quality,
                             videoQuality: settings.videoQuality, naming: settings.naming,
                             newest: settings.newest, skipSaved: settings.skipSaved, creditsOk: !!creditsOk,
                             haveKeys: have ? have.keys : [], haveFolder: have ? have.rel : '' });
  if (reply && reply.code === 'credits') {
    pendingCredits = true;
    const lines = reply.lines || [{ kind: 'image', quality: settings.quality, credits: reply.credits, count: reply.count }];
    const total = reply.total || lines.reduce((sum, line) => sum + line.credits * line.count, 0);
    $('confirm-text').textContent = lines.map(line => 'Flow says ' + line.quality + ' costs ' + line.credits + ' credits for each ' + SIZE_ROWS[line.kind].one + ' (' +
      line.count + ' ' + (line.count === 1 ? SIZE_ROWS[line.kind].one : SIZE_ROWS[line.kind].many) + ').').join(' ') + ' Up to ' + total + ' credits. Do you want that?';
    $('confirm').hidden = false;
    renderButtons();
    return;
  }
  if (reply && !reply.ok && reply.error) showError(reply.error);
}

function closeConfirm() {
  pendingCredits = false;
  $('confirm').hidden = true;
  renderButtons();
}

function wire() {
  $('check').addEventListener('click', async () => {
    await refreshTab();
    if (flowTab) await send({ type: 'check', tabId: flowTab.id });
  });
  $('start').addEventListener('click', () => start(false));
  $('stop').addEventListener('click', () => send({ type: 'stop' }));
  $('skip-rest').addEventListener('click', () => send({ type: 'skipRest' }));
  $('confirm-yes').addEventListener('click', () => { closeConfirm(); start(true); });
  $('confirm-no').addEventListener('click', closeConfirm);
  $('have-pick').addEventListener('click', pickFolder);
  $('have-clear').addEventListener('click', () => { have = null; render(); });
  $('quality').addEventListener('click', event => {
    const button = event.target.closest('button[data-quality]');
    if (!button || button.disabled) return;
    settings = Object.assign({}, settings, { quality: button.dataset.quality });
    saveSettings(); render();
  });
  $('video-quality').addEventListener('click', event => {
    const button = event.target.closest('button[data-vquality]');
    if (!button || button.disabled) return;
    settings = Object.assign({}, settings, { videoQuality: button.dataset.vquality, videoQualityPicked: true });
    saveSettings(); render();
  });
  $('kinds').addEventListener('click', event => {
    const button = event.target.closest('button[data-kind]');
    if (!button || button.disabled) return;
    settings = Object.assign({}, settings, { kinds: button.dataset.kind });
    saveSettings(); render();
  });
  $('naming').addEventListener('change', event => { settings = Object.assign({}, settings, { naming: event.target.value }); saveSettings(); render(); });
  $('newest').addEventListener('input', event => { settings = Object.assign({}, settings, { newest: event.target.value }); saveSettings(); render(); });
  $('skip-saved').addEventListener('change', event => { settings = Object.assign({}, settings, { skipSaved: event.target.checked }); saveSettings(); });
  $('copy-log').addEventListener('click', async event => {
    event.preventDefault();
    const text = ((state && state.log) || []).map(e => new Date(e.t).toLocaleTimeString() + '  ' + e.msg).join('\n');
    try { await navigator.clipboard.writeText(text); event.target.textContent = 'Copied'; } catch (_) { event.target.textContent = 'Could not copy'; }
    setTimeout(() => { event.target.textContent = 'Copy'; }, 1500);
  });
  chrome.runtime.onMessage.addListener(msg => { if (msg && msg.type === 'state') applyState(msg.state); });
  chrome.tabs.onActivated.addListener(refreshTab);
  chrome.tabs.onUpdated.addListener((_id, change) => { if (change.url || change.status === 'complete') refreshTab(); });
  setInterval(renderLive, 1000);
}

async function boot() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    if (stored[SETTINGS_KEY]) settings = Object.assign({}, settings, stored[SETTINGS_KEY]);
    // a video size saved before the user ever picked one is the old default (720p): use 1080p
    if (!settings.videoQualityPicked) settings = Object.assign({}, settings, { videoQuality: DEFAULT_VIDEO_QUALITY });
  } catch (_) {}
  $('naming').value = settings.naming;
  $('newest').value = settings.newest;
  $('skip-saved').checked = settings.skipSaved !== false;
  wire();
  const reply = await send({ type: 'getState' });
  if (reply && reply.state) applyState(reply.state); else render();
  await refreshTab();
}

boot();
