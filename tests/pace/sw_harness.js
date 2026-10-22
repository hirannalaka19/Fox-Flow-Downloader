// Test harness: boots FoX's REAL background.js inside an iframe ("a service worker life"),
// with a fake clock and a fake chrome.storage.local shared by every boot. Booting again =
// a service-worker restart: module-level variables are lost, storage survives.
const clock = { now: 1800000000000 };            // fixed epoch; tests move it forward
const store = {};                                 // backing for chrome.storage.local
const sent  = [];                                 // chrome.runtime.sendMessage payloads (panel traffic)
const notes = [];                                 // chrome.notifications.create calls
window.clock = clock;                             // top-level const is not a window property; the iframes reach it as parent.clock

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
  c.runtime.sendMessage = msg => { sent.push(clone(msg)); return Promise.resolve(undefined); };
  c.runtime.getURL = p => p;
  c.runtime.getManifest = () => ({ version: 'test' });
  c.notifications.create = (id, opts) => { notes.push({ id, opts }); return Promise.resolve(id); };
  c.tabs.get = async id => ({ id, url: 'https://flow.google.com/project/test', status: 'complete' });
  c.tabs.getZoom = async () => 1;
  return c;
}

let bootCount = 0;
// Boot one service-worker life. Resolves with the iframe window once the engine has
// restored its state from storage (initReady).
function bootSW() {
  return new Promise((resolve, reject) => {
    const f = document.createElement('iframe');
    f.style.display = 'none';
    window['__ready' + (++bootCount)] = win => resolve(win);
    window['__fail' + bootCount] = msg => reject(new Error(msg));
    f.srcdoc = '<!doctype html><meta charset="utf-8"><scr' + 'ipt>' +
      'window.chrome = parent.makeChrome();' +
      'Date.now = () => parent.clock.now;' +
      'window.addEventListener("error", e => parent.__fail' + bootCount + '(e.message + " @" + e.lineno));' +
      // a page has no importScripts(): load the shared table with a tag and make the call a no-op
      'window.importScripts = () => {};' +
      '</scr' + 'ipt><scr' + 'ipt src="../../extension/shared/pace-profiles.js"></scr' + 'ipt><scr' + 'ipt src="../../extension/background/background.js"></scr' + 'ipt><scr' + 'ipt>' +
      // time never passes by itself: every engine sleep just moves the fake clock
      'sleep = async ms => { parent.clock.now += ms; };' +
      'initReady.then(() => parent.__ready' + bootCount + '(window));' +
      '</scr' + 'ipt>';
    document.body.appendChild(f);
  });
}

// Run code inside a booted engine (so it can use `state`, module-level lets, and await).
const inSW = (win, body) => win.eval('(async () => {' + body + '})()');

const results = [];
const T = (name, ok, got) => results.push((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  got=' + JSON.stringify(got)));
function finish() {
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  document.getElementById('o').textContent = 'RESULT ' + (results.length - fails) + '/' + results.length + ' ## ' + results.join(' ## ');
}
