// FoX Flow Downloader: service worker. Saves the pictures and videos of the Flow project that is
// open in a tab, at the sizes the user picked, by pressing Flow's own "⋮ → Download → size" for
// one item at a time and naming the file Flow hands to the browser.
//
// FoX does not generate anything, sends no prompts, calls no Flow server and needs no debugger.
/* global FOX_NAMING, FOX_CLAIM */
'use strict';
importScripts('../shared/naming.js', 'claim.js');

const BUILD = 'downloader-v220';
const naming = self.FOX_NAMING;

const CFG = Object.freeze({
  GAP_ORIGINAL_MS: 1500,            // between two originals ("Original size" in Flow's menu: 1K or 2K picture, 720p video)
  // Between two upscaled files ("Upscaled" in Flow's menu), start to start. Every upscale
  // is a request to Flow's servers: on 2026-12-04, 14 of them in 4 minutes ended with Flow no
  // longer delivering.
  GAP_UPSCALE_MS: 45000,
  // How long a file may take to arrive. Flow makes an upscaled video before it hands it over, which
  // can take minutes.
  TIMEOUT_MS: Object.freeze({ image: Object.freeze({ '1K': 60000, '2K': 150000, '4K': 240000, '8K': 360000 }),
                              video: Object.freeze({ '270p': 240000, '720p': 180000, '1080p': 600000, '4K': 900000 }) }),
  REST_MS: 30 * 60000,              // after Flow stopped delivering upscaled files
  LATE_MS: 10 * 60000,              // a file that comes after FoX gave up waiting is still named
  QUARANTINE_MS: 60000,             // after a repeated request: time for a second copy to show up
  MAX_FAILS_IN_A_ROW: 3,
  SCAN_FRESH_MS: 3 * 60000,
  TICK_MS: 500,
  LOG_MAX: 300
});
const NOTICE_ERROR_RE = /fail|error|couldn.t|could not|unable|went wrong|not enough|insufficient|limit|unusual|try again|başarısız|hata/i;
const NOTICE_STOP_RE = /unusual activity|too many|rate limit|quota|limit reached|not enough credit|insufficient credit|out of credits/i;
const PLAN_NOTE = { 'image:4K': 'By Google\'s plans (Nov 2026) 4K pictures need the Ultra plan.', 'image:2K': 'By Google\'s plans (Nov 2026) 2K needs a paid plan.',
                    'video:4K': 'By Google\'s plans (Nov 2026) 4K videos need the Ultra plan.', 'video:1080p': 'By Google\'s plans (Nov 2026) 1080p needs a paid plan.' };
const KINDS = Object.freeze({ image: { one: 'picture', many: 'pictures' }, video: { one: 'video', many: 'videos' } });
const kindOf = item => (item && item.kind === 'video' ? 'video' : 'image');
const word = (kind, n) => (n === 1 ? KINDS[kind].one : KINDS[kind].many);
const timeoutFor = item => CFG.TIMEOUT_MS[kindOf(item)][item.quality] || 300000;
const ACTIVE = ['checking', 'running'];
const PACE_KEY = 'fx.pace';
const VIEW_KEY = 'fx.view';
const LEGACY_STATE_KEY = 'automationState';   // written by FoX 1.9, only read here
const ROOT_KEY = 'fx.downloadsRoot';
const DIAG_KEY = 'fx.diag';   // what the last Check saw of Flow's page and menu (kept on this computer)
const ROOT_CHECK_FILE = 'FoX Flow/fox-folder-check.txt';
const savedKey = projectId => 'fx.saved.' + projectId;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let run = null;        // the live run
let lastScan = null;   // what the last look at the project found
let checkingTabId = null;   // the tab a check is reading right now
let starting = false;      // a start is being prepared (it awaits storage before `run` exists)
const isBusy = () => !!run || starting || view.status === 'checking';
let pace = { lastUpscaleAt: 0, lastOriginalAt: 0, restUntil: 0 };
let view = freshView();
let lastKeptStatus = '';

function freshView() {
  return { build: BUILD, status: 'idle', message: '', project: '', scan: null, quality: '', videoQuality: '', kinds: '', folder: '',
           total: 0, saved: 0, skipped: 0, failed: 0, current: null, wait: null, failures: [], log: [],
           startedAt: 0, finishedAt: 0 };
}

// ── what the panel sees ──────────────────────────────────────────────────────────────────
function publish() {
  try { chrome.storage.session.set({ [VIEW_KEY]: view }).catch(() => {}); } catch (_) {}
  if (view.status !== lastKeptStatus) {   // on every change of state: idle → checking → running → done
    lastKeptStatus = view.status;
    try { chrome.storage.local.set({ 'fx.lastLog': { at: Date.now(), status: view.status, message: view.message, log: view.log.slice(-120) } }).catch(() => {}); } catch (_) {}
  }
  try { chrome.runtime.sendMessage({ type: 'state', state: view }).catch(() => {}); } catch (_) {}
}
function setView(patch) { view = Object.assign({}, view, patch); publish(); }
function log(kind, msg) {
  setView({ log: view.log.concat([{ t: Date.now(), kind, msg }]).slice(-CFG.LOG_MAX) });
}

// A service worker can be stopped by the browser at any time. A run does not survive that:
// say so plainly; the next run skips what is already saved.
const ready = (async () => {
  try {
    const stored = await chrome.storage.local.get(PACE_KEY);
    if (stored[PACE_KEY]) pace = Object.assign({}, pace, stored[PACE_KEY]);
    const kept = await chrome.storage.session.get(VIEW_KEY);
    const old = kept[VIEW_KEY];
    if (!old || run) return;
    view = Object.assign(freshView(), old);
    if (ACTIVE.includes(old.status)) {
      view = Object.assign({}, view, { status: 'stopped', current: null, wait: null, finishedAt: Date.now(),
        message: 'The browser restarted FoX in the middle of the run. Press Download again: saved files are skipped.' });
    }
  } catch (_) {}
})();

const savePace = () => chrome.storage.local.set({ [PACE_KEY]: pace }).catch(() => {});

// Sleeps in short pieces and touches the browser in between, so a long wait does not let the
// browser put this worker to sleep.
async function sleepAlive(ms) {
  let left = ms;
  while (left > 0) {
    const piece = Math.min(20000, left);
    await sleep(piece);
    left -= piece;
    try { await chrome.runtime.getPlatformInfo(); } catch (_) {}
  }
}

function keepAwake(on) {
  try {
    if (!chrome.power) return;
    if (on) chrome.power.requestKeepAwake('system'); else chrome.power.releaseKeepAwake();
  } catch (_) {}
}

// ── talking to the Flow tab ──────────────────────────────────────────────────────────────
function callPage(method, arg) {
  const page = window.__foxPage;
  return page && typeof page[method] === 'function' ? page[method](arg) : { ok: false, code: 'no-page' };
}

async function pageCall(tabId, method, arg) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['page/flow-page.js'] });
  const out = await chrome.scripting.executeScript({ target: { tabId }, func: callPage, args: [method, arg === undefined ? null : arg] });
  return out && out[0] ? out[0].result : null;
}

async function noticesOf(tabId) {
  try { return (await pageCall(tabId, 'notices')) || []; } catch (_) { return []; }
}

class UserError extends Error {}

async function scanProject(tabId) {
  checkingTabId = tabId;
  try { return await readProject(tabId); } finally { checkingTabId = null; }
}

async function readProject(tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch (_) { throw new UserError('The Flow tab is not open any more.'); }
  if (!naming.isProjectUrl(tab.url)) throw new UserError('Open a Flow project first (the page with your pictures), then press Check again.');
  const found = await pageCall(tabId, 'scan');
  if (found && found.code === 'cancelled') throw new UserError('The check was stopped.');
  if (!found || !found.ok) {
    throw new UserError(found && found.code === 'busy' ? 'FoX is still busy on the Flow page. Try again in a moment.'
                                                       : 'FoX could not read the Flow page. Refresh the Flow tab (F5) and try again.');
  }
  // Flow shows the newest first; numbers follow the order things were made in, counted separately
  // for pictures and videos (adding a video never renumbers the pictures).
  const counted = { image: 0, video: 0 };
  const items = found.items.slice().reverse().map(item => {
    const kind = kindOf(item);
    counted[kind]++;
    return Object.assign({}, item, { kind, number: counted[kind] });
  });
  const projectId = naming.projectIdFromUrl(tab.url);
  const scan = { tabId, projectId, path: found.path, name: found.name || 'Flow ' + projectId.slice(0, 8),
                 structured: found.structured, items, offered: [], direct: false, offeredVideo: [], directVideo: false,
                 at: Date.now(), census: found.census };
  await readSizes(scan);
  return scan;
}

// Which sizes does Flow offer here? Read from the menu of one picture and one video, without
// downloading. The newest one may have no Download (an upload, a character): up to 3 are tried.
// Pictures: scan.offered / direct / probeProblem. Videos: the same names ending in "Video".
async function readSizes(scan) {
  const tried = [];
  const keepDiag = () => chrome.storage.local.set({ [DIAG_KEY]: { at: Date.now(), build: BUILD, path: scan.path, structured: scan.structured,
                                                                  pictures: scan.items.filter(i => i.kind === 'image').length,
                                                                  videos: scan.items.filter(i => i.kind === 'video').length,
                                                                  census: scan.census, tried } }).catch(() => {});
  await keepDiag();
  for (const kind of ['image', 'video']) {
    const own = scan.items.filter(item => item.kind === kind);
    const end = kind === 'video' ? 'Video' : '';
    const picks = [own[own.length - 1], own[own.length - 2], own[0]].filter((item, i, all) => item && all.indexOf(item) === i);
    for (const pick of picks) {
      const probe = await pageCall(scan.tabId, 'request', { id: pick.id, top: pick.top, structured: scan.structured, probe: true });
      tried.push({ kind, title: pick.title, ok: !!(probe && probe.ok), code: (probe && probe.code) || '', seen: (probe && probe.seen) || '',
                   offered: (probe && probe.offered) || [], detail: (probe && probe.detail) || null });
      await keepDiag();
      if (probe && probe.ok && (probe.offered || []).length) {
        scan['offered' + end] = probe.offered; scan['direct' + end] = false; scan['probeProblem' + end] = '';
        break;
      }
      scan['direct' + end] = !!(probe && probe.ok);
      scan['probeProblem' + end] = !probe ? 'no answer from the page' : probe.ok ? 'Flow\'s Download showed no list of sizes' : probe.code + (probe.seen ? ' — ' + probe.seen : '');
    }
  }
}

function scanSummary(scan) {
  const titled = scan.items.filter(item => item.title).length;
  const pick = list => list.slice(0, 3).concat(list.length > 3 ? list.slice(-1) : [])
    .map(item => ({ number: item.number, title: item.title, kind: item.kind }));
  const images = scan.items.filter(item => item.kind === 'image');
  const videos = scan.items.filter(item => item.kind === 'video');
  return { count: scan.items.length, images: images.length, videos: videos.length, titled,
           sample: pick(images), sampleVideo: pick(videos),
           offered: scan.offered, direct: scan.direct, probeProblem: scan.probeProblem || '',
           offeredVideo: scan.offeredVideo || [], directVideo: !!scan.directVideo, probeProblemVideo: scan.probeProblemVideo || '',
           structured: scan.structured, at: scan.at };
}

const offerText = (offered, problem) => (offered || []).map(q => q.label + (q.disabled || q.upsell ? ' (greyed out)' : '') + (q.credits ? ' (' + q.credits + ' credits)' : '')).join(', ') ||
                                        'COULD NOT BE READ: ' + (problem || '?');

async function handleCheck(msg) {
  await ready;
  if (isBusy()) return { ok: false, error: 'FoX is busy.' };
  setView(Object.assign(freshView(), { status: 'checking', log: view.log }));
  try {
    lastScan = await scanProject(msg.tabId);
    const s = scanSummary(lastScan);
    log('info', 'Checked "' + lastScan.name + '": ' + s.images + ' pictures, ' + s.videos + ' videos (' + s.titled + ' with a title) | ' +
                (lastScan.structured ? 'ids from Flow' : 'ids from addresses') +
                (s.images ? ' | pictures: ' + offerText(s.offered, s.probeProblem) : '') +
                (s.videos ? ' | videos: ' + offerText(s.offeredVideo, s.probeProblemVideo) : '') +
                ' | ' + JSON.stringify(lastScan.census) + ' | ' + BUILD);
    const unread = [s.images && !s.offered.length ? 'pictures (only 1K can be tried: ' + s.probeProblem + ')' : '',
                    s.videos && !s.offeredVideo.length ? 'videos (only 720p can be tried: ' + s.probeProblemVideo + ')' : ''].filter(Boolean);
    setView({ status: 'idle', project: lastScan.name, scan: s,
              message: !s.count ? 'FoX found no pictures or videos in this project. Scroll the Flow page to them and press Check again.'
                     : unread.length ? 'FoX could not read Flow\'s Download menu for ' + unread.join(' and ') + '. Copy the Log and send it.' : '' });
    return { ok: true };
  } catch (e) {
    const text = e instanceof UserError ? e.message : 'FoX could not read the Flow page: ' + String((e && e.message) || e);
    log('error', text);
    setView({ status: 'idle', message: text, scan: null });
    return { ok: false, error: text };
  }
}

// ── what is already saved (per project and quality) ──────────────────────────────────────
// FoX 1.9 (the version that also generated) kept its own list of downloaded pictures. Taken over
// once per project, so a download that the old version left half done goes on where it stopped.
function savedByOldFox(old, projectId) {
  const info = (old && old.dlFolderInfo) || {};
  const quality = naming.qualityLabel(info.img || (old && old.dlQualityImg) || '');
  if (!quality || naming.projectIdFromUrl(info.project || '') !== projectId) return {};
  const taken = {};
  for (const key of Object.keys((old && old.dlDoneKeys) || {})) {
    const id = String(key).replace(/^k:/, '');
    if (naming.idPrefix(id)) taken[id] = { [quality]: { file: info.folder || '', downloadId: null, at: 0, from: 'FoX 1.9' } };
  }
  return taken;
}

async function loadSaved(projectId) {
  try {
    const stored = await chrome.storage.local.get([savedKey(projectId), LEGACY_STATE_KEY]);
    if (stored[savedKey(projectId)]) return stored[savedKey(projectId)];
    const taken = savedByOldFox(stored[LEGACY_STATE_KEY], projectId);
    const count = Object.keys(taken).length;
    if (count) {
      await chrome.storage.local.set({ [savedKey(projectId)]: taken });
      log('info', 'The old FoX already saved ' + count + ' of these pictures (' + Object.keys(Object.values(taken)[0])[0] +
                  ', folder ' + (stored[LEGACY_STATE_KEY].dlFolderInfo.folder || '?') + '). They count as saved.');
    }
    return taken;
  } catch (_) { return {}; }
}

// 'folder' = the file is in the folder the user showed; 'memory' = FoX saved it before; '' = not saved.
async function savedHow(r, item) {
  if (naming.inFolder(r.haveKeys, [item.name, r.otherNames[item.id]], item.kind)) return 'folder';
  return r.skipSaved && await isSaved(r, item) ? 'memory' : '';
}

async function isSaved(r, item) {
  const record = (r.savedMap[item.id] || {})[item.quality];
  if (!record) return false;
  if (record.downloadId == null) return true;
  try {
    const found = await chrome.downloads.search({ id: record.downloadId });
    if (found && found[0] && found[0].exists === false) return false;   // the user deleted the file
  } catch (_) {}
  return true;
}

async function rememberSaved(r, item, file) {
  const forItem = Object.assign({}, r.savedMap[item.id], { [item.quality]: { file: file.path, downloadId: file.downloadId, at: Date.now() } });
  r.savedMap = Object.assign({}, r.savedMap, { [item.id]: forItem });
  const landed = slashed(file.path), want = slashed(file.want);
  const root = want && landed.toLowerCase().endsWith('/' + want.toLowerCase()) ? landed.slice(0, landed.length - want.length - 1) : '';
  try { await chrome.storage.local.set(Object.assign({ [savedKey(r.projectId)]: r.savedMap }, root ? { [ROOT_KEY]: root } : {})); } catch (_) {}
}

// ── the folder the user showed ("I already have some") ───────────────────────────────────
// The browser lets an extension save only inside its Downloads folder, under a path relative to
// it. A folder picked in the panel has a name and files but no path, so FoX looks the files up in
// the browser's own download history to learn where the folder is.
const slashed = path => String(path || '').replace(/\\/g, '/');
const dirOf = path => slashed(path).replace(/\/[^/]*$/, '');
const baseOf = path => slashed(path).split('/').pop();

// Where the Downloads folder is. The browser has no way to ask, so FoX saves one tiny file,
// reads where it landed and deletes it. Done once; corrected by every picture saved later.
async function downloadsRoot() {
  const kept = (await chrome.storage.local.get(ROOT_KEY))[ROOT_KEY];
  if (kept) return kept;
  const id = await chrome.downloads.download({ url: 'data:text/plain,FoX', filename: ROOT_CHECK_FILE, conflictAction: 'overwrite', saveAs: false });
  let landed = '';
  for (let i = 0; i < 25 && !landed; i++) {
    const found = await chrome.downloads.search({ id });
    if (found && found[0] && found[0].state === 'complete') landed = slashed(found[0].filename);
    else await sleep(200);
  }
  try { await chrome.downloads.removeFile(id); } catch (_) {}
  try { await chrome.downloads.erase({ id }); } catch (_) {}
  if (!landed.toLowerCase().endsWith('/' + ROOT_CHECK_FILE.toLowerCase())) return '';
  const root = landed.slice(0, landed.length - ROOT_CHECK_FILE.length - 1);
  await chrome.storage.local.set({ [ROOT_KEY]: root });
  return root;
}

// The folder's path below Downloads ('' = FoX cannot save into it).
async function handleResolveFolder(msg) {
  const name = String(msg.name || '');
  const files = new Set((Array.isArray(msg.files) ? msg.files : []).map(f => String(f).toLowerCase()));
  if (!name || !files.size) return { ok: true, rel: '' };
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const history = await chrome.downloads.search({ filenameRegex: '[\\\\/]' + escaped + '[\\\\/][^\\\\/]+$', limit: 0 });
  const votes = new Map();
  for (const d of history || []) {
    if (d.state !== 'complete' || !files.has(baseOf(d.filename).toLowerCase())) continue;
    votes.set(dirOf(d.filename), (votes.get(dirOf(d.filename)) || 0) + 1);
  }
  const dir = [...votes.entries()].sort((a, b) => b[1] - a[1]).map(v => v[0])[0];
  if (!dir) return { ok: true, rel: '', why: 'unknown' };
  const root = await downloadsRoot();
  if (!root || !dir.toLowerCase().startsWith(root.toLowerCase() + '/')) return { ok: true, rel: '', why: 'outside' };
  return { ok: true, rel: dir.slice(root.length + 1) };
}

// ── one picture or video ─────────────────────────────────────────────────────────────────
function menuVerdict(res, item) {
  const code = res ? res.code : 'no-answer';
  const quality = item.quality, it = KINDS[kindOf(item)].one, key = kindOf(item) + ':' + quality;
  if (code === 'gone') return { failed: 'this ' + it + ' is not in the project any more' };
  if (code === 'not-offered') return { failed: 'Flow does not offer ' + quality + ' for this ' + it };
  if (code === 'not-available') return { fatal: quality + ' is greyed out in Flow\'s menu for ' + KINDS[kindOf(item)].many + ': your Flow plan does not include it. ' + (PLAN_NOTE[key] || '') };
  if (code === 'dialog') return { fatal: 'Flow asked a question instead of downloading: "' + (res.text || '') + '". FoX never answers such a question. Close it in Flow.' };
  if (code === 'credits') return { fatal: 'Flow says ' + quality + ' costs ' + res.credits + ' credits for this ' + it + ', more than you agreed to. FoX pressed nothing. Press Download again to be asked.' };
  if (code === 'download-disabled') return { failed: 'Flow does not allow downloading this ' + it };
  if (code === 'no-download-item') return { failed: 'Flow\'s menu has no Download for this ' + it + (res.seen ? ' (' + res.seen + ')' : '') };
  return { failed: 'Flow\'s menu did not open (' + code + (res && res.seen ? ' — ' + res.seen : '') + ')', retry: true };
}

async function waitForFile(r, item, timeoutMs, noticesBefore) {
  const end = Date.now() + timeoutMs;
  for (let tick = 1; Date.now() < end; tick++) {
    if (r.stop) return { ok: false, code: 'stopped' };
    const got = FOX_CLAIM.result(item.id);
    if (got) return got;
    await sleepAlive(CFG.TICK_MS);
    if (tick % 4) continue;
    await FOX_CLAIM.poll();
    if (FOX_CLAIM.result(item.id)) continue;
    const bad = (await noticesOf(r.tabId)).find(text => !noticesBefore.includes(text) && NOTICE_ERROR_RE.test(text));
    if (bad) return { ok: false, code: 'flow-error', text: bad };
  }
  return FOX_CLAIM.result(item.id) || { ok: false, code: 'timeout' };
}

async function stampRequest(upscale, at, before) {
  pace = Object.assign({}, pace, before || {}, upscale ? { lastUpscaleAt: at } : { lastOriginalAt: at });
  await savePace();
}

// Was the size FoX just pressed an upscale? Flow's caption on the entry says ("Original size" /
// "Upscaled"); a picture made by an older model may need an upscale where a newer one does not.
const pressedUpscale = (res, item) => (res && res.caption ? naming.upscaleOf(item.quality, [{ label: item.quality, caption: res.caption }]) : expectUpscale(item));
// What FoX expects before it opens the menu: what Check read from Flow's menu.
const expectUpscale = item => (typeof item.upscale === 'boolean' ? item.upscale : naming.isUpscale(item.quality));

// Returns { saved, path, downloadId } | { failed } | { fatal } | { stopped }.
async function downloadItem(r, item) {
  let upscale = expectUpscale(item);
  const timeoutMs = timeoutFor(item);
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (r.stop) { FOX_CLAIM.disarm(); return { stopped: true }; }   // also after the pause before a second try
    const noticesBefore = await noticesOf(r.tabId);
    FOX_CLAIM.arm(item);
    const askedAt = Date.now(), paceBefore = { lastUpscaleAt: pace.lastUpscaleAt, lastOriginalAt: pace.lastOriginalAt };
    await stampRequest(upscale, askedAt);
    setView({ current: { name: item.name, phase: attempt === 1 ? 'asking' : 'asking again', since: Date.now() } });
    const res = await pageCall(r.tabId, 'request', { id: item.id, top: item.top, quality: item.quality, structured: r.structured,
                                                      maxCredits: r.maxCredits[kindOf(item)] || 0 });
    if (res && res.ok && pressedUpscale(res, item) !== upscale) {   // Flow's menu said otherwise for this one
      upscale = !upscale;
      await stampRequest(upscale, askedAt, paceBefore);
    }
    if (!res || !res.ok) {
      FOX_CLAIM.disarm();
      const verdict = menuVerdict(res, item);
      if (verdict.retry && attempt === 1) { await sleepAlive(1500); continue; }
      return verdict;
    }
    setView({ current: { name: item.name, phase: 'waiting', since: Date.now() } });
    const got = await waitForFile(r, item, timeoutMs, noticesBefore);
    if (got.ok) {
      // After a repeated request Flow may still send the first file too: FoX keeps watching for it
      // and, when file names carry no id, holds the next picture back until it would have come.
      FOX_CLAIM.disarm(item, attempt > 1 ? CFG.QUARANTINE_MS : 0);
      if (attempt > 1 && !FOX_CLAIM.sawIds()) r.holdUntil = Date.now() + CFG.QUARANTINE_MS;
      return { saved: true, path: got.path, downloadId: got.downloadId, want: got.want };
    }
    if (got.code === 'stopped') { FOX_CLAIM.disarm(); return { stopped: true }; }
    if (got.code === 'interrupted') {   // Flow delivered; the browser could not finish saving (disk full, cancelled by hand)
      FOX_CLAIM.disarm();
      return { failed: 'the browser could not save the file (' + (got.text || 'interrupted') + ')' };
    }
    if (got.code === 'flow-error') {
      FOX_CLAIM.disarm();
      if (NOTICE_STOP_RE.test(got.text)) return { fatal: 'Flow said: "' + got.text + '"', rest: upscale };
      if (attempt === 2) return { failed: 'Flow said: "' + got.text + '"' };
      log('warn', item.name + ': Flow said "' + got.text + '". Asking once more.');
      await sleepAlive(4000);
      continue;
    }
    if (attempt === 1) log('warn', item.name + ': the ' + item.quality + ' ' + KINDS[kindOf(item)].one + ' did not arrive in ' + Math.round(timeoutMs / 1000) + ' s. Asking once more.');
  }
  FOX_CLAIM.disarm(item, CFG.LATE_MS);
  if (!FOX_CLAIM.sawIds()) r.holdUntil = Date.now() + CFG.QUARANTINE_MS;
  return { failed: 'Flow did not deliver the ' + item.quality + ' ' + KINDS[kindOf(item)].one, rest: upscale };
}

// ── the run ──────────────────────────────────────────────────────────────────────────────
function setWait(why, until) {
  const same = view.wait && view.wait.why === why && view.wait.until === until;
  if (!same && (why || view.wait)) setView({ wait: why ? { why, until } : null });
}

// Waits for everything that must pass before the next request: a rest after a warning, the gap
// between requests, and the Flow tab being visible. false = the run must end.
async function waitUntilAllowed(r, item) {
  for (;;) {
    if (r.stop) return false;
    const now = Date.now();
    if (pace.restUntil > now) { setWait('rest', pace.restUntil); await sleepAlive(1000); continue; }
    const upscale = expectUpscale(item);
    // A size Flow called "Original size" at Check may still be an upscale for an older picture of
    // the project (made at 1K): such a size also keeps its distance from the last real upscale.
    const mayUpscale = upscale || naming.isUpscale(item.quality);
    const gap = Math.max(upscale ? 0 : naming.gapWaitMs(pace.lastOriginalAt, now, CFG.GAP_ORIGINAL_MS),
                         mayUpscale ? naming.gapWaitMs(pace.lastUpscaleAt, now, CFG.GAP_UPSCALE_MS) : 0);
    const hold = Math.max(gap, (r.holdUntil || 0) - now);
    if (hold > 0) { setWait('gap', now + hold); await sleepAlive(Math.min(hold, 1000)); continue; }
    const page = await pageCall(r.tabId, 'state');
    if (!page || page.path !== r.path) { r.fatal = 'The Flow tab now shows another page. Open the project again and press Download: saved files are skipped.'; return false; }
    if (!page.visible) { setWait('hidden', 0); await sleepAlive(1500); continue; }
    setWait('', 0);
    return true;
  }
}

// A file that came after FoX gave up on it was still named and saved: count it as saved.
async function adoptLateFiles(r) {
  for (const failure of r.failures.slice()) {
    const got = FOX_CLAIM.result(failure.id);
    if (!got || !got.ok) continue;
    r.failures = r.failures.filter(f => f !== failure);
    r.saved++;
    await rememberSaved(r, r.items.find(item => item.id === failure.id) || failure, got);   // the item knows its size
    log(got.guessed ? 'warn' : 'ok', failure.name + ' arrived late and was saved.' +
        (got.guessed ? ' Flow gave the file no id, so FoX had to guess: open it and the files around it to check the names.' : ''));
  }
  setView({ saved: r.saved, failed: r.failures.length, failures: r.failures.map(f => ({ name: f.name, why: f.why })) });
}

async function applyOutcome(r, item, outcome) {
  if (outcome.saved) {
    r.saved++; r.failsInARow = 0;
    await rememberSaved(r, item, outcome);
    log('ok', item.name + ' saved (' + item.quality + ')');
  } else if (outcome.failed) {
    r.failsInARow++;
    r.failures = r.failures.concat([{ id: item.id, name: item.name, why: outcome.failed }]);
    log('error', item.name + ': ' + outcome.failed);
  }
  if (outcome.rest) {
    pace = Object.assign({}, pace, { restUntil: Date.now() + CFG.REST_MS });
    await savePace();
    log('warn', 'Flow stopped delivering upscaled files. FoX asks for nothing for ' + Math.round(CFG.REST_MS / 60000) + ' minutes, then goes on by itself.');
  }
  if (outcome.fatal) r.fatal = outcome.fatal;
  else if (r.failsInARow >= CFG.MAX_FAILS_IN_A_ROW) r.fatal = CFG.MAX_FAILS_IN_A_ROW + ' files in a row could not be downloaded. FoX stopped; nothing more was asked from Flow.';
  setView({ saved: r.saved, skipped: r.skipped, failed: r.failures.length,
            failures: r.failures.map(f => ({ name: f.name, why: f.why })) });
}

async function runLoop(r) {
  try {
    FOX_CLAIM.begin(r.items, r.folder);
    keepAwake(true);
    for (const item of r.items) {
      if (r.stop || r.fatal) break;
      if (await savedHow(r, item)) { r.skipped++; setView({ skipped: r.skipped }); continue; }
      if (!(await waitUntilAllowed(r, item))) break;
      const outcome = await downloadItem(r, item);
      if (outcome.stopped) break;
      await applyOutcome(r, item, outcome);
      await adoptLateFiles(r);
    }
  } catch (e) {
    r.fatal = r.fatal || 'FoX lost the Flow tab (' + String((e && e.message) || e).slice(0, 120) + '). Open the project and press Download again: saved files are skipped.';
  } finally {
    await adoptLateFiles(r).catch(() => {});
    FOX_CLAIM.end();
    keepAwake(false);
    finishRun(r);
  }
}

function finishRun(r) {
  const left = r.items.length - r.saved - r.skipped - r.failures.length;
  const counts = r.saved + ' saved' + (r.skipped ? ', ' + r.skipped + ' already saved before' : '') +
                 (r.failures.length ? ', ' + r.failures.length + ' failed' : '') + (left > 0 ? ', ' + left + ' not tried' : '');
  const status = r.fatal ? 'error' : r.stop ? 'stopped' : 'done';
  const folders = [...new Set(r.items.map(item => item.folder))];
  const where = folders.length > 1 ? 'Folders: ' + folders.map(f => 'Downloads/' + f).join(' and ') : 'Folder: Downloads/' + (folders[0] || r.folder);
  const message = (r.fatal ? r.fatal + ' ' : r.stop ? 'Stopped. ' : 'Finished. ') + counts + '. ' + where;
  run = null;
  log(r.fatal ? 'error' : 'info', message);
  setView({ status, message, current: null, wait: null, finishedAt: Date.now() });
}

const defaultFolder = (projectName, quality) => 'FoX Flow/' + (naming.sanitizeName(projectName, 60) || 'Flow project') + ' ' + quality;

// A folder path below Downloads, as the panel got it from handleResolveFolder. Never leaves Downloads.
function safeFolder(rel) {
  const parts = slashed(rel).split('/').map(part => naming.sanitizeName(part, 120)).filter(Boolean);
  return parts.length && !parts.includes('..') ? parts.join('/') : '';
}

const offeredFor = (scan, kind) => (kind === 'video' ? scan.offeredVideo || [] : scan.offered || []);

function qualityProblem(scan, quality, kind) {
  const offered = offeredFor(scan, kind);
  const direct = kind === 'video' ? scan.directVideo : scan.direct;
  const many = KINDS[kind].many, original = kind === 'video' ? '720p' : '1K';
  if (!offered.length || direct) {
    // Flow's list of sizes could not be read. The original (1K picture, 720p video) is the file
    // itself, so it is safe to try one by one. An upscale may cost credits or may not exist: FoX
    // does not ask for one blindly.
    return naming.isUpscale(quality) ? 'FoX could not read which sizes Flow offers for ' + many + ' in this project, so it will not ask for ' + quality +
                                       ' blindly. Press "Check this project" again, or pick ' + original + '. (What FoX saw: ' +
                                       ((kind === 'video' ? scan.probeProblemVideo : scan.probeProblem) || 'nothing') + ')' : '';
  }
  const offer = offered.find(q => q.label === quality);
  if (!offer) return 'Flow does not offer ' + quality + ' for ' + many + ' here. It offers: ' + offered.map(q => q.label).join(', ') + '.';
  if (offer.disabled || offer.upsell) return quality + ' is greyed out in Flow\'s menu for ' + many + ': your Flow plan does not include it. ' + (PLAN_NOTE[kind + ':' + quality] || '');
  return '';
}

// "image" | "video" | "both" → the kinds to download.
const kindsOf = value => (value === 'video' ? ['video'] : value === 'both' ? ['image', 'video'] : ['image']);

async function handleStart(msg) {
  await ready;
  if (isBusy()) return { ok: false, error: 'FoX is already busy.' };
  starting = true;
  try { return await prepareAndStart(msg); } finally { starting = false; }
}

async function prepareAndStart(msg) {
  const wanted = kindsOf(msg.kinds);
  const qualityOf = { image: naming.qualityLabel(msg.quality), video: naming.qualityLabel(msg.videoQuality) };
  if (wanted.includes('image') && !/K$/.test(qualityOf.image)) return { ok: false, error: 'Pick a size for the pictures first.' };
  if (wanted.includes('video') && !qualityOf.video) return { ok: false, error: 'Pick a size for the videos first.' };
  try {
    const fresh = lastScan && lastScan.tabId === msg.tabId && Date.now() - lastScan.at < CFG.SCAN_FRESH_MS;
    if (!fresh) {
      setView(Object.assign(freshView(), { status: 'checking', log: view.log }));
      lastScan = await scanProject(msg.tabId);
      setView({ status: 'idle', project: lastScan.name, scan: scanSummary(lastScan) });
    }
  } catch (e) {
    const text = e instanceof UserError ? e.message : 'FoX could not read the Flow page: ' + String((e && e.message) || e);
    setView({ status: 'idle', message: text });
    return { ok: false, error: text };
  }
  const scan = lastScan;
  const kinds = wanted.filter(kind => scan.items.some(item => item.kind === kind));
  if (!kinds.length) {
    const none = wanted.length > 1 ? 'no pictures or videos' : 'no ' + KINDS[wanted[0]].many;
    return { ok: false, error: 'FoX found ' + none + ' in this project.' };
  }
  for (const kind of kinds) {
    const problem = qualityProblem(scan, qualityOf[kind], kind);
    if (problem) { setView({ message: problem }); return { ok: false, error: problem }; }
  }
  const newest = Math.max(0, Math.floor(Number(msg.newest) || 0));
  const ofKinds = scan.items.filter(item => kinds.includes(item.kind));
  const chosen = newest ? ofKinds.slice(-newest) : ofKinds;
  // a size with a price written on it needs the user's yes first, with the total
  const priced = kinds.map(kind => {
    const offer = offeredFor(scan, kind).find(q => q.label === qualityOf[kind]);
    return { kind, quality: qualityOf[kind], credits: offer ? offer.credits : 0, count: chosen.filter(item => item.kind === kind).length };
  }).filter(line => line.credits > 0 && line.count > 0);
  if (priced.length && !msg.creditsOk) {
    return { ok: false, code: 'credits', lines: priced, total: priced.reduce((sum, line) => sum + line.credits * line.count, 0),
             credits: priced[0].credits, count: priced[0].count };
  }

  const mode = msg.naming === 'number' ? 'number' : 'title';
  const haveFolder = safeFolder(msg.haveFolder);
  const named = new Map(), otherNames = {};
  for (const kind of kinds) {
    const own = chosen.filter(item => item.kind === kind);
    const total = scan.items.filter(item => item.kind === kind).length;
    const folder = haveFolder || defaultFolder(scan.name, qualityOf[kind]);
    const upscale = naming.upscaleOf(qualityOf[kind], offeredFor(scan, kind));   // by Flow's menu at Check
    for (const item of naming.buildNames(own, mode, total)) named.set(item.id, Object.assign({}, item, { quality: qualityOf[kind], folder, upscale }));
    // the same files under the other naming style (to recognise them in the user's folder)
    for (const item of naming.buildNames(own, mode === 'number' ? 'title' : 'number', total)) otherNames[item.id] = item.name;
  }
  const items = chosen.map(item => named.get(item.id));   // in the order Flow made them
  const haveKeys = new Set(Array.isArray(msg.haveKeys) ? msg.haveKeys.map(k => String(k).toLowerCase()) : []);
  const folders = [...new Set(items.map(item => item.folder))];
  const savedMap = await loadSaved(scan.projectId);
  const maxCredits = {};   // what the user agreed to pay for one file of each kind
  for (const line of priced) maxCredits[line.kind] = msg.creditsOk ? line.credits : 0;
  run = { tabId: msg.tabId, projectId: scan.projectId, path: scan.path, structured: scan.structured, folder: folders[0], items, maxCredits,
          skipSaved: msg.skipSaved !== false, savedMap, haveKeys, otherNames,
          saved: 0, skipped: 0, failures: [], failsInARow: 0, stop: false, fatal: '', holdUntil: 0 };
  const parts = kinds.map(kind => items.filter(item => item.kind === kind).length + ' ' + word(kind, items.filter(item => item.kind === kind).length) + ' at ' + qualityOf[kind]);
  setView({ status: 'running', message: '', kinds: kinds.length > 1 ? 'both' : kinds[0], quality: kinds.includes('image') ? qualityOf.image : '',
            videoQuality: kinds.includes('video') ? qualityOf.video : '', folder: folders.join(' · '), total: items.length, saved: 0, skipped: 0, failed: 0,
            failures: [], current: null, wait: null, startedAt: Date.now(), finishedAt: 0 });
  log('info', 'Download started: ' + parts.join(' and ') + ' → ' + folders.map(f => 'Downloads/' + f).join(' and ') +
              (haveKeys.size ? ' | your folder has ' + haveKeys.size + ' files: the ones with the same name are skipped' : '') + ' | ' + BUILD);
  runLoop(run);
  return { ok: true };
}

async function handleStop() {
  if (run) run.stop = true;
  const tabId = run ? run.tabId : checkingTabId;
  if (tabId != null) { try { await pageCall(tabId, 'cancel'); } catch (_) {} }
  return { ok: true };
}

async function handleSkipRest() {
  pace = Object.assign({}, pace, { restUntil: 0 });
  await savePace();
  log('info', 'The wait was skipped by you.');
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handlers = { check: handleCheck, start: handleStart, stop: handleStop, skipRest: handleSkipRest, resolveFolder: handleResolveFolder,
                     getState: async () => { await ready; return { ok: true, state: view }; },
                     clearLog: async () => { setView({ log: [] }); return { ok: true }; } };
  const handler = msg && handlers[msg.type];
  if (!handler) return false;
  handler(msg).then(sendResponse, e => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

try { chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}); } catch (_) {}
