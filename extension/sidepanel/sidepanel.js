// FoX Flow Downloader: side panel. Shows what the service worker reports and sends it the
// user's choices. All page work happens in the service worker.
/* global FOX_NAMING */
'use strict';

const naming = window.FOX_NAMING;
const SETTINGS_KEY = 'fx.settings';
const UPSCALE_GAP_S = 45;   // keep in step with CFG.GAP_UPSCALE_MS in background.js
const $ = id => document.getElementById(id);

let settings = { quality: '1K', naming: 'title', newest: '', skipSaved: true };
let state = null;
let flowTab = null;
let pendingCredits = false;
let have = null;   // the folder the user showed: { name, keys } (pictures FoX must not download again)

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
                             : 'Open a Flow project (the page with your pictures) in this window.';
  line.className = 'sub ' + (flowTab ? 'ok' : 'bad');
  renderButtons();
}

function saveSettings() {
  chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
}

function offerOf(label) {
  const offered = (state && state.scan && state.scan.offered) || [];
  return offered.find(q => q.label === label) || null;
}

function renderQuality() {
  const offered = (state && state.scan && state.scan.offered) || [];
  for (const button of $('quality').querySelectorAll('button')) {
    const label = button.dataset.quality;
    const offer = offerOf(label);
    const unavailable = offered.length > 0 && !!(!offer || offer.disabled || offer.upsell);
    button.disabled = unavailable || busy();
    button.classList.toggle('off', unavailable);
    button.setAttribute('aria-checked', String(settings.quality === label));
    button.title = unavailable ? 'Flow does not offer ' + label + ' on your plan' : '';
  }
  const note = $('quality-note');
  const chosen = offerOf(settings.quality);
  const count = selectedCount();
  note.className = 'note';
  if (offered.length && (!chosen || chosen.disabled || chosen.upsell)) {
    note.textContent = settings.quality + ' is greyed out in Flow\'s own menu: your Flow plan does not include it. Pick another size.';
    note.className = 'note warn';
  } else if (naming.isUpscale(settings.quality)) {
    const minutes = count ? Math.max(1, Math.round(count * UPSCALE_GAP_S / 60)) : 0;
    note.textContent = settings.quality + ' is made by Flow\'s servers, so FoX asks for one picture every ' + UPSCALE_GAP_S +
      ' seconds' + (minutes ? ' (' + count + ' pictures: about ' + minutes + ' min)' : '') + '. Faster than that, Flow stops delivering.' +
      (chosen && chosen.credits ? ' Flow says each one costs ' + chosen.credits + ' credits.' : '');
  } else {
    note.textContent = '1K is the picture as Flow made it. It downloads fast and costs nothing.';
  }
}

function selectedCount() {
  const total = (state && state.scan && state.scan.count) || 0;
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
  line.textContent = scan.count + ' pictures found' + (scan.count ? ' · ' + scan.titled + ' have a Flow title' : '') + ' · checked ' + clock(scan.at);
  const named = naming.buildNames(scan.sample, settings.naming, scan.count);
  named.forEach((item, i) => {
    if (i === 3) list.appendChild(Object.assign(document.createElement('li'), { textContent: '…' }));
    list.appendChild(Object.assign(document.createElement('li'), { textContent: item.name + '.jpg' }));
  });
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
  const pictures = names.filter(name => naming.fileKey(name));
  const reply = await send({ type: 'resolveFolder', name: dir.name, files: pictures.slice(0, 400) });
  have = { name: dir.name, count: pictures.length, keys: naming.folderKeys(names), rel: (reply && reply.rel) || '' };
  render();
}

// Where the files of the next run go: the folder the user showed, or a new one FoX makes.
function targetFolder() {
  if (have && have.rel) return have.rel;
  const project = naming.sanitizeName((state && state.project) || '', 60);
  return project ? 'FoX Flow/' + project + ' ' + settings.quality : '';
}

function renderFolder() {
  const running = !!state && state.status === 'running';
  const folder = running ? state.folder : targetFolder();
  $('folder-line').textContent = folder ? 'Saves into: Downloads/' + folder + (have && have.rel && !running ? ' (the folder you chose)' : '')
                                        : 'Saves into a new folder in Downloads/FoX Flow.';
}

function renderHave() {
  const line = $('have-line');
  line.hidden = !have;
  $('have-clear').hidden = !have;
  $('have-pick').disabled = busy();
  if (!have) return;
  line.textContent = 'Folder "' + have.name + '": ' + have.count + ' pictures. FoX skips the pictures with the same name and downloads only the rest. ' +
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
  const count = selectedCount();
  $('start').textContent = count ? 'Download ' + count + ' pictures at ' + settings.quality : 'Download at ' + settings.quality;
  for (const id of ['naming', 'newest', 'skip-saved']) $(id).disabled = busy();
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
    else if (wait.why === 'gap') text = 'Next picture in ' + mmss(wait.until - Date.now());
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
  const reply = await send({ type: 'start', tabId: flowTab.id, quality: settings.quality, naming: settings.naming,
                             newest: settings.newest, skipSaved: settings.skipSaved, creditsOk: !!creditsOk,
                             haveKeys: have ? have.keys : [], haveFolder: have ? have.rel : '' });
  if (reply && reply.code === 'credits') {
    pendingCredits = true;
    $('confirm-text').textContent = 'Flow says ' + settings.quality + ' costs ' + reply.credits + ' credits for each picture. ' +
      reply.count + ' pictures: up to ' + reply.credits * reply.count + ' credits. Do you want that?';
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
