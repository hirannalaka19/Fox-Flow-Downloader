// Discrete-event harness: boots FoX's REAL background.js with a VIRTUAL clock and a fake Flow.
// Every engine sleep is a timer on one virtual timeline, so the send loop and the download
// pipeline interleave exactly as they would in real time — only instantly. (sw_harness.js, the
// unit-test harness, moves the clock inside sleep() itself; that is fine for one loop at a time
// but wrong for racing sleeps, which is what a whole run is made of.)
const clock = { now: 1800000000000 };
const store = {};                 // chrome.storage.local backing (survives "restarts")
const light = [];                 // small panel messages (pace / progress); full state broadcasts are only counted
const notes = [];                 // chrome.notifications.create calls
const counts = { stateUpdates: 0, logs: 0 };
let timers = [], seq = 0;
window.clock = clock;

function vSleep(ms) { return new Promise(res => { timers.push({ at: clock.now + Math.max(0, ms || 0), seq: seq++, run: res }); }); }
function vAfter(ms, fn) { timers.push({ at: clock.now + Math.max(0, ms || 0), seq: seq++, run: fn }); }

// Run timers in time order until until() is true, nothing is left, or the event budget is spent.
// One timer per macrotask: every promise continuation it triggers has run before the next fires.
function pump(until, maxEvents) {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    let n = 0;
    ch.port1.onmessage = () => {
      try {
        if (until()) return resolve({ why: 'done', events: n });
        if (!timers.length) return resolve({ why: 'idle', events: n });
        if (++n > (maxEvents || 3e6)) return resolve({ why: 'budget', events: n });
        let bi = 0;
        for (let i = 1; i < timers.length; i++) {
          if (timers[i].at < timers[bi].at || (timers[i].at === timers[bi].at && timers[i].seq < timers[bi].seq)) bi = i;
        }
        const t = timers.splice(bi, 1)[0];
        if (t.at > clock.now) clock.now = t.at;
        t.run();
        ch.port2.postMessage(0);
      } catch (e) { reject(e); }
    };
    ch.port2.postMessage(0);
  });
}

function deepStub() {
  const fn = function () { return Promise.resolve(undefined); };
  return new Proxy(fn, {
    get(t, k) { if (k === 'then') return undefined; if (!(k in t)) t[k] = deepStub(); return t[k]; },
    apply() { return Promise.resolve(undefined); }
  });
}
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function makeChrome() {
  const c = deepStub();
  c.storage.local.get = async keys => {
    const out = {};
    const list = keys == null ? Object.keys(store) : (Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys)));
    for (const k of list) if (k in store) out[k] = clone(store[k]);
    return out;
  };
  c.storage.local.set = async obj => { for (const k in obj) store[k] = clone(obj[k]); };
  c.storage.local.remove = async keys => { for (const k of [].concat(keys)) delete store[k]; };
  c.runtime.sendMessage = msg => {
    if (msg && msg.type === 'stateUpdate') counts.stateUpdates++;
    else if (msg && msg.type === 'log') counts.logs++;
    else light.push(clone(msg));
    return Promise.resolve(undefined);
  };
  c.runtime.getURL = p => p;
  c.runtime.getManifest = () => ({ version: 'sim' });
  c.notifications.create = (id, opts) => { notes.push({ id, at: clock.now, opts }); return Promise.resolve(id); };
  c.tabs.get = async id => ({ id, url: 'https://flow.google.com/project/sim', status: 'complete' });
  c.tabs.getZoom = async () => 1;
  return c;
}

let simBoots = 0;
function bootSim() {
  return new Promise((resolve, reject) => {
    const f = document.createElement('iframe');
    f.style.display = 'none';
    const n = ++simBoots;
    window['__simReady' + n] = win => resolve(win);
    window['__simFail' + n] = msg => reject(new Error(msg));
    f.srcdoc = '<!doctype html><meta charset="utf-8"><scr' + 'ipt>' +
      'window.chrome = parent.makeChrome();' +
      'Date.now = () => parent.clock.now;' +
      'window.addEventListener("error", e => parent.__simFail' + n + '(e.message + " @" + e.lineno));' +
      'window.addEventListener("unhandledrejection", e => parent.simErrors.push(String(e.reason && e.reason.stack || e.reason).slice(0, 300)));' +
      'window.importScripts = () => {};' +
      'console.log = () => {}; console.warn = () => {};' +     // the engine logs every step; a whole run would drown the page
      '</scr' + 'ipt><scr' + 'ipt src="../../extension/shared/pace-profiles.js"></scr' + 'ipt><scr' + 'ipt src="../../extension/background/background.js"></scr' + 'ipt><scr' + 'ipt>' +
      'sleep = ms => parent.vSleep(ms);' +                      // every engine wait is a timer on the virtual timeline
      'initReady.then(() => parent.__simReady' + n + '(window));' +
      '</scr' + 'ipt>';
    document.body.appendChild(f);
  });
}
const simErrors = [];
window.simErrors = simErrors;

const inSW = (win, body) => win.eval('(async () => {' + body + '})()');
function seed(win, s) {
  win.eval('(() => { let x = ' + s + '; Math.random = () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; }; })()');
}

// ── The fake Flow (evaluated inside the engine realm) ───────────────────────────────────────
// A gallery of tiles that are generated, upscaled and saved on the virtual clock, plus a policy
// hook that decides whether Flow refuses a protected request. It also records everything Flow
// "received", which is what the assertions are about.
const FAKE_FLOW = `
  self.flow = {
    tiles: [],            // oldest → newest: { id, sentAt, readyAt, fail, aspect }
    aspect: 'LANDSCAPE', aspectCalls: [],   // Flow's current size setting; [sends so far, size] per switch
    requests: [],         // every protected request Flow received: [time, 'gen' | 'up', refused]
    sendsAt: [],          // time of each prompt send
    openAtSend: [],       // images sent earlier that were not saved yet when each prompt was sent
    savedAt: {},          // tile id → time its file arrived
    // dlFail: 'reject' (a 1K download cannot be started) | 'never' (it starts and never finishes);
    // menuFail: Flow's download menu cannot be driven; old: content already in the project;
    // onSend(flow, refused): a hook, e.g. to press Pause at a chosen moment
    // unseen(tile): cards FoX's page reader cannot see (the 2026-10-22 bug: narrow 9:16 cards)
    opts: Object.assign({ genMs: [15000, 25000], upMs: [12000, 17000], dlMs: [800, 2000], dlFail: null, menuFail: false,
                          old: null, onSend: null, refuse: () => false, hidden: () => false, unseen: () => false }, self.__flowOpts || {}),
    rnd(a) { return a[0] + Math.floor(Math.random() * (a[1] - a[0] + 1)); },
    used(windowMs) { const now = Date.now(); return this.requests.filter(r => r[0] > now - windowMs).length; },
    send() {
      const now = Date.now();
      this.openAtSend.push(this.tiles.filter(t => !t.old && !t.fail && !(t.id in this.savedAt)).length);
      const refused = !!this.opts.refuse('gen', this);
      this.sendsAt.push(now);
      for (let i = 0; i < paceCount(); i++) {            // x2…x4: Flow makes (and checks) one image per output
        this.requests.push([now, 'gen', refused]);
        this.tiles.push({ id: 'T' + (this.tiles.length + 1), sentAt: now, aspect: this.aspect,
                          readyAt: now + (refused ? 3000 : this.rnd(this.opts.genMs)), fail: refused ? 'throttle' : null });
      }
      if (this.opts.onSend) this.opts.onSend(this, refused);
    },
    scan() {
      const now = Date.now();
      return this.tiles.map((t, i) => [t, i]).filter(([t]) => !this.opts.unseen(t)).map(([t, i]) => {
        if (now < t.readyAt) return { state: 'generating', key: '', top: 0, left: i * 10 };
        if (t.fail) return { state: 'failed', failKind: t.fail, key: 'F|' + t.id + '|0', top: 0, left: i * 10 };
        return { state: 'complete', key: 'https://x.test/img?name=' + t.id, top: 0, left: i * 10 };
      });
    },
    tileOfKey(key) { const m = /name=([^&]+)/.exec(key || ''); return m ? this.tiles.find(t => t.id === m[1]) : null; },
    // a file for the download FoX is waiting on right now arrives after ms
    deliver(tile, ms) {
      const p = pendingDownloadBase;
      parent.vAfter(ms, () => {
        if (tile) this.savedAt[tile.id] = Date.now();
        if (pendingDownloadBase === p && p && p.resolveDone) p.resolveDone('complete');
      });
    }
  };
  if (flow.opts.old) {                                   // a project that already has warning cards and images in it
    const longAgo = Date.now() - 3600000;
    for (let i = 0; i < (flow.opts.old.cards || 0); i++) flow.tiles.push({ id: 'OC' + i, old: true, sentAt: longAgo, readyAt: longAgo, fail: 'throttle' });
    for (let i = 0; i < (flow.opts.old.images || 0); i++) flow.tiles.push({ id: 'OI' + i, old: true, sentAt: longAgo, readyAt: longAgo, fail: null });
  }
  self.__realSend = sendPromptTrusted;
  // seams: everything that would touch the real page
  ensureAgentOffTrusted = async () => true;
  ensureProjectView     = async () => true;
  stagePromptTrusted    = async () => true;
  sendPromptTrusted     = async () => { flow.send(); await paceNote(paceCount(), 'send'); return true; };
  isFlowVisible         = async () => (flow.opts.hidden(flow) ? 'hidden' : 'visible');
  runAutomation         = () => { runAutomationInner(); };
  if (!self.__realRepair) verifyAndRepair = async () => { while (running() && (paceLeadNow() > 0 || pendingDownloadBase)) await sleep(2000); };
  let dlSeq = 0;
  chrome.downloads.download = async o => {
    if (flow.opts.dlFail === 'reject') throw new Error('download blocked');
    if (flow.opts.dlFail !== 'never') flow.deliver(flow.tileOfKey(o && o.url), flow.rnd(flow.opts.dlMs));
    return ++dlSeq;
  };
  chrome.scripting.executeScript = async o => {
    const f = o && o.func && o.func.name;
    if (f === 'flowCollectTiles') return [{ result: flow.scan() }];
    if (f === 'flowSetAspect') {                        // Flow's size setting: remembered until changed
      const want = o.args && o.args[0];
      flow.aspectCalls.push([flow.sendsAt.length, want]);
      if (flow.opts.aspectFail && flow.opts.aspectFail(want)) return [{ result: { ok: false, found: false } }];
      flow.aspect = want;
      return [{ result: { ok: true, selected: want } }];
    }
    if (f === 'flowDownloadNth') {                      // Flow's own menu: a 2K/4K download = an upscale request
      if (flow.opts.menuFail) return [{ result: { success: false, error: 'menu-no-indir' } }];
      const refused = !!flow.opts.refuse('up', flow);
      flow.requests.push([Date.now(), 'up', refused]);
      if (!refused) flow.deliver(flow.tileOfKey(o.args && o.args[0] && o.args[0].key), flow.rnd(flow.opts.upMs));
      return [{ result: { success: true } }];
    }
    return [{ result: undefined }];
  };
`;

// Run one whole simulated run. opts: { prompts, pace, quality, autoDownload, seed, flow (JS source of the options object), maxHours }
async function runSim(opts) {
  for (const k in store) delete store[k];
  timers = []; light.length = 0; notes.length = 0; simErrors.length = 0; counts.stateUpdates = 0; counts.logs = 0;
  const w = await bootSim();
  seed(w, opts.seed || 1);
  await inSW(w, 'await paceReady; self.__realRepair = ' + (opts.realRepair ? 'true' : 'false') + '; self.__flowOpts = ' + (opts.flow || '{}') + ';' +
                FAKE_FLOW + (opts.stubs || ''));
  const t0 = clock.now;
  const deadline = t0 + (opts.maxHours || 24) * 3600000;
  w.eval(`lastStartAt = 0; loopActive = false;
          handleStart({ prompts: Array.from({ length: ${opts.prompts} }, (_, i) => 'prompt ' + (i + 1)), interval: 5, tabId: 1,
                        pace: '${opts.pace}', autoDownload: ${opts.autoDownload !== false}, dlQualityImg: '${opts.quality || '1k'}',
                        genSettings: { count: ${opts.count || 1}, mode: 'IMAGE', aspect: '${opts.aspect || 'LANDSCAPE'}' },
                        promptAspects: ${JSON.stringify(opts.promptAspects || [])} });`);
  let started = false;
  const end = await pump(() => {
    const st = w.eval('state.status');
    if (st === 'running') started = true;
    // ridePause: a pause the USER made (no reason attached) does not end the simulation — a test may resume it
    if (opts.ridePause && st === 'paused' && !w.eval('state.pauseReason')) return clock.now > deadline;
    return (started && st !== 'running') || clock.now > deadline;
  }, opts.maxEvents);
  const r = JSON.parse(await inSW(w, `return JSON.stringify({
    status: state.status, pauseReason: state.pauseReason || '', index: state.currentIndex, pace: state.pace,
    saved: Object.keys(state.dlSavedSlots || {}).length, slow: pace.slow, flags: pace.flags, restUntil: pace.restUntil,
    requests: flow.requests, sendsAt: flow.sendsAt, openAtSend: flow.openAtSend, failedPrompts: state.failedPrompts || [],
    failedLogs: (state.logs || []).filter(l => l.kind === 'failed').map(l => l.msg),
    aspectCalls: flow.aspectCalls, tileAspects: flow.tiles.map(t => t.aspect),
    logs: (state.logs || []).filter(l => l.kind === 'pace' || l.kind === 'error' || l.kind === 'done').map(l => l.msg) });`));
  r.t0 = t0; r.hours = (clock.now - t0) / 3600000; r.end = end; r.errors = simErrors.slice(); r.notes = notes.slice(); r.light = light.slice();
  return r;
}

// helpers for assertions
function worstIn(times, windowMs) {            // most requests seen in any rolling window
  let worst = 0, a = 0;
  for (let b = 0; b < times.length; b++) {
    while (times[b] - times[a] >= windowMs) a++;
    worst = Math.max(worst, b - a + 1);
  }
  return worst;
}
function minGap(times) { let m = Infinity; for (let i = 1; i < times.length; i++) m = Math.min(m, times[i] - times[i - 1]); return m; }

const results = [];
const T = (name, ok, got) => results.push((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  got=' + JSON.stringify(got)));
function finish(extra) {
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  document.getElementById('o').textContent = 'RESULT ' + (results.length - fails) + '/' + results.length + ' ## ' + results.join(' ## ') + (extra ? ' ## ' + extra : '');
}
