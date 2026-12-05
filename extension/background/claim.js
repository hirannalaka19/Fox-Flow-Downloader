// FoX Flow Downloader: which browser download is the file FoX just asked Flow for, and what it
// is called. Flow saves a picture (or video) by handing it to the browser, so the only way to choose
// its folder and name is chrome.downloads.onDeterminingFilename.
//
// FoX listens ONLY while a run is going. An extension that keeps this listener all the time
// gets a say in every download of the browser and breaks the names other extensions give.
// Every download that is not a picture or video coming from Flow is left exactly as it was.
/* global FOX_NAMING */
'use strict';

const FOX_CLAIM = (() => {
  const naming = self.FOX_NAMING;
  let active = false;
  let items = [];
  let folder = '';
  let armed = null;            // { item }: the picture FoX is waiting for right now
  let late = null;             // { item, until }: a picture whose file may still arrive late
  let sawIds = false;          // Flow writes media ids into its file names (then matching is exact)
  const results = new Map();   // item id -> { ok, path, downloadId } | { ok: false, code, text }
  const byDownload = new Map(); // download id -> { item, want }
  let pageHostRe = null;       // tests may set another page host

  // A second copy of a picture that is already saved (Flow answered a repeated request twice).
  async function dropDownload(id) {
    try { await chrome.downloads.cancel(id); } catch (_) {}
    try {
      const [d] = await chrome.downloads.search({ id });
      if (d && d.state === 'complete') await chrome.downloads.removeFile(id);
    } catch (_) {}
    try { await chrome.downloads.erase({ id }); } catch (_) {}
  }

  // A video file never becomes a picture's file, nor the other way round. kind is 'image', 'video'
  // or 'blank' (a file with neither type nor extension: only a video FoX waits for may explain it).
  const fits = (item, kind) => (kind === 'blank' ? item.kind === 'video' : (item.kind || 'image') === kind);

  // Who owns this download? `strict`: the file came only from Google's file servers or carries no
  // type, so it may be the user's own (a Photos picture, a Drive file). Then only the id in its name,
  // or a VIDEO FoX is waiting for, may claim it; a picture never comes that way from Flow.
  function ownerOf(download, kind, strict) {
    const base = String(download.filename || '').split(/[\\/]/).pop();
    const named = naming.itemNamedIn(base, items);
    if (named && fits(named, kind)) { sawIds = true; return named; }
    const allowed = item => fits(item, kind) && (!strict || item.kind === 'video');
    if (armed && allowed(armed.item)) return armed.item;
    if (late && Date.now() < late.until && allowed(late.item)) return late.item;
    return null;
  }

  function onDeterminingFilename(download, suggest) {
    const source = active ? naming.mediaSource(download, chrome.runtime.id, pageHostRe) : '';
    const kind = source ? naming.mediaKindOf(download) : '';
    if (!source || !kind) { suggest(); return; }
    const item = ownerOf(download, kind, source === 'google' || kind === 'blank');
    if (!item) { suggest(); return; }
    const owner = spareOwner(item, kind);
    if (!owner) {                // already saved (or being saved): this is a duplicate
      suggest();
      dropDownload(download.id);
      return;
    }
    nameFor(owner, download, suggest, owner !== item);
  }

  const isTaken = item => (results.get(item.id) || {}).ok || [...byDownload.values()].some(entry => entry.item.id === item.id);

  // A picture gets one file. When its file is there (or on its way) and Flow's names carry no id,
  // a further file may belong to the picture that was given up on shortly before: that one gets it.
  function spareOwner(item, kind) {
    if (!isTaken(item)) return item;
    const waiting = late && Date.now() < late.until && late.item.id !== item.id && !isTaken(late.item) && fits(late.item, kind);
    return waiting && !sawIds ? late.item : null;
  }

  // guessed: the file carried no id and was given to the picture FoX had given up on
  function nameFor(item, download, suggest, guessed) {
    const base = String(download.filename || '').split(/[\\/]/).pop();
    const want = (item.folder || folder) + '/' + item.name + '.' + naming.extensionOf(base, download.mime, item.kind);
    byDownload.set(download.id, { item, want, guessed: !!guessed });
    suggest({ filename: want, conflictAction: 'uniquify' });
  }

  function settle(id, download) {
    const entry = byDownload.get(id);
    if (!entry || !download) return;
    if (download.state === 'complete') {
      byDownload.delete(id);
      results.set(entry.item.id, { ok: true, path: download.filename || entry.want, downloadId: id, want: entry.want, guessed: entry.guessed });
    } else if (download.state === 'interrupted') {
      byDownload.delete(id);
      results.set(entry.item.id, { ok: false, code: 'interrupted', text: String(download.error || 'interrupted') });
    }
  }

  function onChanged(delta) {
    if (!delta || !delta.state || !byDownload.has(delta.id)) return;
    chrome.downloads.search({ id: delta.id }).then(found => settle(delta.id, found && found[0])).catch(() => {});
  }

  // A finished download whose "changed" event was missed is still found here.
  async function poll() {
    for (const id of [...byDownload.keys()]) {
      try {
        const found = await chrome.downloads.search({ id });
        settle(id, found && found[0]);
      } catch (_) {}
    }
  }

  function begin(runItems, runFolder) {
    items = runItems.slice();
    folder = runFolder;
    armed = null; late = null; sawIds = false;
    results.clear(); byDownload.clear();
    active = true;
    if (!chrome.downloads.onDeterminingFilename.hasListener(onDeterminingFilename)) {
      chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename);
    }
    if (!chrome.downloads.onChanged.hasListener(onChanged)) chrome.downloads.onChanged.addListener(onChanged);
  }

  function end() {
    active = false;
    armed = null; late = null;
    if (chrome.downloads.onDeterminingFilename.hasListener(onDeterminingFilename)) {
      chrome.downloads.onDeterminingFilename.removeListener(onDeterminingFilename);
    }
    if (chrome.downloads.onChanged.hasListener(onChanged)) chrome.downloads.onChanged.removeListener(onChanged);
  }

  return {
    begin, end, poll,
    arm(item) { results.delete(item.id); armed = { item }; },
    // keepLateMs: keep catching this picture's file for a while after FoX stopped waiting for it
    disarm(item, keepLateMs) {
      armed = null;
      late = item && keepLateMs ? { item, until: Date.now() + keepLateMs } : late;
    },
    result: id => results.get(id) || null,
    sawIds: () => sawIds,
    isActive: () => active,
    setPageHostForTests(re) { pageHostRe = re; }
  };
})();
