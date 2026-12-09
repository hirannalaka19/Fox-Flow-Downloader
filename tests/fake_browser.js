// A fake browser (chrome.*) and a fake Flow tab for the engine tests. The REAL service-worker
// files are loaded on top of it. Timers are real: the test page runs with a virtual clock
// (--virtual-time-budget), so a 45 s gap or a 30 min rest passes in a moment.
const DOWNLOADS_ROOT = 'C:/Users/U/Downloads';
const store = { local: {}, session: {} };
const sent = [];
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function fakeArea(bag) {
  return {
    get: async keys => {
      const list = keys == null ? Object.keys(bag) : [].concat(typeof keys === 'object' && !Array.isArray(keys) ? Object.keys(keys) : keys);
      const out = {};
      for (const k of list) if (k in bag) out[k] = clone(bag[k]);
      return out;
    },
    set: async obj => { for (const k in obj) bag[k] = clone(obj[k]); },
    remove: async keys => { for (const k of [].concat(keys)) delete bag[k]; }
  };
}

function fakeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener: fn => { if (!listeners.includes(fn)) listeners.push(fn); },
    removeListener: fn => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    hasListener: fn => listeners.includes(fn)
  };
}

// The browser's downloads: every file that "arrives" goes through the naming listeners, like in Chrome.
const downloads = {
  seq: 0, files: [], removed: [],
  onDeterminingFilename: fakeEvent(), onChanged: fakeEvent(),
  // A page (or anything else) hands a file to the browser.
  arrive(item) {
    const d = Object.assign({ id: ++downloads.seq, state: 'in_progress', exists: true, mime: 'image/jpeg', suggested: null }, item);
    downloads.files.push(d);
    for (const fn of downloads.onDeterminingFilename.listeners.slice()) {
      fn(clone(d), suggestion => { if (suggestion && suggestion.filename && !d.suggested) d.suggested = suggestion.filename; });
    }
    // conflictAction "uniquify": a second file of the same name gets " (1)"
    let rel = d.suggested || d.filename;
    const taken = name => downloads.files.some(f => f !== d && f.rel === name && f.state !== 'cancelled');
    for (let n = 1; taken(rel); n++) rel = (d.suggested || d.filename).replace(/(\.[a-z0-9]+)$/i, ' (' + n + ')$1');
    d.rel = rel;
    setTimeout(() => {
      if (d.state !== 'in_progress') return;
      d.state = d.interrupt ? 'interrupted' : 'complete';   // interrupt: the browser could not finish saving
      if (d.interrupt) d.error = 'FILE_NO_SPACE';
      for (const fn of downloads.onChanged.listeners.slice()) fn({ id: d.id, state: { current: d.state } });
    }, 300);
    return d;
  },
  view: d => ({ id: d.id, state: d.state, exists: d.exists, filename: DOWNLOADS_ROOT + '/' + d.rel, mime: d.mime, url: d.url, error: d.error }),
  search: async q => {
    let list = downloads.files.filter(d => d.state !== 'erased');
    if (q.id != null) list = list.filter(d => d.id === q.id);
    if (q.filenameRegex) { const re = new RegExp(q.filenameRegex); list = list.filter(d => re.test((DOWNLOADS_ROOT + '/' + d.rel).replace(/\//g, '\\')) || re.test(DOWNLOADS_ROOT + '/' + d.rel)); }
    return list.map(downloads.view);
  },
  download: async opts => downloads.arrive({ url: opts.url, filename: opts.filename, mime: 'text/plain', byExtensionId: 'fox' }).id,
  cancel: async id => { const d = downloads.files.find(f => f.id === id); if (d && d.state === 'in_progress') d.state = 'cancelled'; },
  removeFile: async id => { const d = downloads.files.find(f => f.id === id); if (d) { d.exists = false; downloads.removed.push(d.rel); } },
  erase: async q => { const d = downloads.files.find(f => f.id === q.id); if (d) d.state = 'erased'; }
};

// The fake Flow tab. `behave(id, attempt)` decides what Flow does with a request:
//   { after: ms } deliver the file after ms · { never: true } · { notice: 'text' } · { dialog: 'text' } · { code: '…' }
// options.videos: how many video cards come after the pictures (ids from 101 on, titles "Clip n"),
// options.videoAt: put them between the pictures instead (an index into the newest-first list).
function makeFlow(count, options) {
  const o = Object.assign({ offered: [{ label: '1K' }, { label: '2K' }, { label: '4K' }], idsInNames: false, behave: () => ({ after: 800 }),
                            offeredVideo: [{ label: '270p', caption: 'GIF' }, { label: '720p' }, { label: '1080p' }, { label: '4K' }], videos: 0 }, options || {});
  const flow = {
    o, path: '/project/p1', visible: true, requests: [], noticeList: [], cancelled: 0, attempts: {},
    // newest first, like Flow's grid
    items: (() => {
      const pics = Array.from({ length: count }, (_, i) => ({ id: UUID(count - i), kind: 'image', title: (o.titles || {})[count - i] !== undefined ? o.titles[count - i] : 'Pic ' + (count - i) }));
      const clips = Array.from({ length: o.videos }, (_, i) => ({ id: UUID(100 + o.videos - i), kind: 'video', title: 'Clip ' + (o.videos - i) }));
      const all = o.videoAt != null ? pics.slice(0, o.videoAt).concat(clips, pics.slice(o.videoAt)) : clips.concat(pics);   // newest first
      return all.map((item, i) => Object.assign(item, { top: Math.floor(i / 3) * 200, left: (i % 3) * 300 }));
    })(),
    scan: async () => ({ ok: true, structured: true, items: clone(flow.items), name: o.name || 'My Project', path: flow.path, census: {} }),
    state: async () => ({ visible: flow.visible, path: flow.path, name: 'My Project', busy: '' }),
    notices: async () => flow.noticeList.slice(),
    cancel: async () => { flow.cancelled++; return true; },
    request: async arg => {
      const item = flow.items.find(x => x.id === arg.id) || {};
      const isVideo = item.kind === 'video';
      const offered = clone(isVideo ? o.offeredVideo : o.offered).map(q => Object.assign({ caption: '', disabled: false, upsell: false, credits: 0 }, q));
      if (arg.probe) return { ok: true, offered, direct: false };
      const attempt = flow.attempts[arg.id] = (flow.attempts[arg.id] || 0) + 1;
      flow.requests.push({ id: arg.id, quality: arg.quality, at: Date.now(), attempt, maxCredits: arg.maxCredits });
      const what = o.behave(arg.id, attempt, arg) || {};
      if (what.code) return Object.assign({ ok: false }, what);
      if (what.dialog) return { ok: false, code: 'dialog', text: what.dialog };
      if (what.notice) setTimeout(() => flow.noticeList.push(what.notice), 1500);
      const ext = isVideo ? '.mp4' : '.jpg';
      // a video may come straight from Google's file servers, without a referrer
      const hand = extra => downloads.arrive(Object.assign(isVideo
        ? { url: 'https://video-downloads.googleusercontent.com/' + arg.id, mime: 'video/mp4' }
        : { url: 'blob:https://flow.google.com/' + arg.id, referrer: 'https://flow.google.com/' }, {
        filename: o.idsInNames ? 'caption_' + arg.id.slice(0, 8) + '_' + arg.quality + ext : 'download' + ext
      }, extra));
      if (what.after != null) setTimeout(() => hand({ interrupt: !!what.interrupt }), what.after);
      if (what.twice) setTimeout(() => hand({}), what.after + 100);   // Flow answers one request with two files
      // like Flow: the caption of the size pressed ("Original size (2K)", "Upscaled"); one picture may differ (o.captionOf)
      const pressed = offered.find(q => q.label === arg.quality) || {};
      const caption = o.captionOf ? o.captionOf(arg.id, arg.quality) : pressed.caption;
      return { ok: true, label: arg.quality, caption: caption || '', offered };
    }
  };
  return flow;
}

let flow = makeFlow(0);
const runtimeMessages = fakeEvent();

window.chrome = {
  storage: { local: fakeArea(store.local), session: fakeArea(store.session) },
  runtime: { id: 'fox', sendMessage: msg => { sent.push(clone(msg)); return Promise.resolve(undefined); },
             onMessage: runtimeMessages, getPlatformInfo: async () => ({ os: 'win' }), getManifest: () => ({ version: 'test' }) },
  scripting: { executeScript: async opts => (opts.files ? [] : [{ result: await flow[opts.args[0]](opts.args[1]) }]) },
  tabs: { get: async id => ({ id, url: 'https://flow.google.com' + flow.path }) },
  downloads,
  power: { awake: 0, requestKeepAwake() { this.awake++; }, releaseKeepAwake() { this.awake--; } },
  sidePanel: { setPanelBehavior: async () => {} }
};
window.importScripts = () => {};   // the page loads the worker's files with <script> tags
