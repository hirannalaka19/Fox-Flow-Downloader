"""Build a test page from the (scratch or real) side panel: stub chrome.*, open the TIMING fold,
then run scripted interactions against the REAL panel code and write the results into the page."""
import io
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'extension')   # an "extension" folder
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, '.panel-test')              # throw-away output folder
# (a browser that has just closed may still hold the old folder for a moment on Windows: overwrite in place)
shutil.rmtree(OUT, ignore_errors=True)
shutil.copytree(EXT, OUT, dirs_exist_ok=True)
OUT = os.path.join(OUT, 'sidepanel')
html = io.open(os.path.join(OUT, 'sidepanel.html'), 'rb').read().decode('utf-8')

STUB = """<script>
window.__sent = [];
window.chrome = {
  runtime: { onMessage: { addListener(fn) { window.__listeners = (window.__listeners || []).concat(fn); } }, getURL: s => s, lastError: null,
    sendMessage: (m, cb) => { window.__sent.push(m); if (cb) cb({}); return Promise.resolve({}); } },
  storage: { local: {
    get: (k, cb) => { const r = { foxFoldState: { setup: false, reference: false, download: false, later: false, timing: true } };
                      if (cb) cb(r); return Promise.resolve(r); },
    set: (o, cb) => { window.__stored = Object.assign(window.__stored || {}, o); if (cb) cb(); return Promise.resolve(); },
    remove: (k, cb) => { if (cb) cb(); return Promise.resolve(); } } },
  tabs: { query: (q, cb) => { const r = []; if (cb) cb(r); return Promise.resolve(r); }, create() {} },
  windows: { getCurrent: cb => { const w = { id: 1 }; if (cb) cb(w); return Promise.resolve(w); } }
};
</script>
"""

PROBE = r"""
<script>
window.addEventListener('load', async function () {
  const R = [];
  const T = (name, ok, got) => R.push((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  got=' + JSON.stringify(got)));
  const $ = id => document.getElementById(id);
  const desc = () => $('pace-desc').textContent;
  const active = () => (document.querySelector('#pace-group .seg-btn.active') || {}).dataset.pace;
  const sum = () => { document.dispatchEvent(new Event('input', { bubbles: true })); const e = document.querySelector('[data-sum="timing"]'); return e ? e.textContent : '(none)'; };
  for (let i = 0; i < 40 && document.querySelector('#pace-group .seg-btn').textContent !== 'Steady'; i++)
    await new Promise(r => setTimeout(r, 100));        // let boot() finish and apply the language
  // boot() awaits IndexedDB, which does not advance under headless virtual time; apply the language
  // here if boot has not got that far (a real-time screenshot checks that boot does it by itself)
  if (document.querySelector('#pace-group .seg-btn').textContent !== 'Steady') applyI18n();
  try {
    T('default pace is Steady', active() === 'steady', active());
    T('painting the default does not write to storage', !(window.__stored && 'afPace' in window.__stored), window.__stored);
    const P = window.FOX_PACE.profiles;                    // the same table the engine reads
    const has = v => desc().includes(String(v));
    const iph = (p, n, hi, slow) => window.FOX_PACE.imagesPerHour(p, n, hi, slow);
    T('Steady explains itself with the numbers of the shared table', has(P.steady.rate) && has(P.steady.limits[1].max) &&
      has(P.steady.gap[0] + '–' + P.steady.gap[1]) && has(P.steady.brk[0] + '–' + P.steady.brk[1]), desc());
    T('manual wait time is hidden under a paced mode', getComputedStyle($('pace-manual')).display === 'none');
    T('fold summary names the pace', sum() === 'Steady', sum());

    const ta = $('prompt-input');
    ta.value = Array.from({ length: 200 }, (_, i) => 'prompt number ' + (i + 1)).join('\n');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    T('200 prompts at Steady 1K: the estimate is 200 / rate hours', /200/.test(desc()) && has(fmtDuration(200 / P.steady.rate)) && / h/.test(desc()), desc());

    // 2K + auto download: counts double
    const chk = $('chk-download'); chk.checked = true; chk.dispatchEvent(new Event('change', { bubbles: true }));
    const q2 = document.querySelector('#img-quality-group .qchip[data-q="2k"]'); q2.click();
    T('2K: the lower rate and the upscale note appear', has(Math.round(iph(P.steady, 1, true, 1)) + ' images') && /2K\/4K/.test(desc()), desc());
    T('2K: the estimate uses the 2K rate', has(fmtDuration(200 / iph(P.steady, 1, true, 1))) && iph(P.steady, 1, true, 1) < P.steady.rate, desc());
    document.querySelector('#img-quality-group .qchip[data-q="1k"]').click();

    document.querySelector('#pace-group .seg-btn[data-pace="careful"]').click();
    T('Careful selected: its own rate and ceiling', active() === 'careful' && has(P.careful.rate + ' images') && has(P.careful.limits[1].max), desc());
    // images per prompt: the estimate follows the choice at once
    document.querySelector('#pace-group .seg-btn[data-pace="steady"]').click();
    const before4 = desc();
    const cnt = n => [...document.querySelectorAll('#gen-count-group .seg-btn')].find(b => b.textContent.trim() === 'x' + n);
    T('the images-per-prompt control is there', !!cnt(1) && !!cnt(4), document.getElementById('gen-count-group').textContent);
    cnt(4).click();
    T('x4: the estimate follows at once (200 x 4 images at the x4 rate)', has(fmtDuration(200 * 4 / iph(P.steady, 4, false, 1))) && desc() !== before4, desc());
    cnt(1).click();
    T('back to x1: the x1 estimate again', desc() === before4, [before4, desc()]);
    // after a warning the engine works slower; the panel must say the same
    setPaceMem({ slow: 2, flagAt: Date.now() - 5 * 60000 });
    T('after a warning: the description shows the slower pace and says why',
      has(Math.round(iph(P.steady, 1, false, 2)) + ' images') && has(P.steady.gap[0] * 2 + '–' + P.steady.gap[1] * 2) &&
      has(Math.floor(P.steady.limits[1].max / 2)) && /Slower than usual/.test(desc()) && has(fmtDuration(200 / iph(P.steady, 1, false, 2))), desc());
    setPaceMem({ slow: 2, flagAt: Date.now() - window.FOX_PACE.flagMemoryMs - 60000 });
    T('…and goes back to normal when the engine does', has(P.steady.rate + ' images') && !/Slower than usual/.test(desc()), desc());
    setPaceMem({ slow: 1, flagAt: 0 });
    document.querySelector('#pace-group .seg-btn[data-pace="careful"]').click();
    T('choice is stored', window.__stored && window.__stored.afPace === 'careful', window.__stored);
    T('no message to the engine when no run is live', !window.__sent.some(m => m && m.action === 'setPace'), window.__sent);

    document.querySelector('#pace-group .seg-btn[data-pace="off"]').click();
    T('Fast: manual wait time appears', active() === 'off' && getComputedStyle($('pace-manual')).display !== 'none');
    T('Fast: warns there is no limit', /No limit/.test(desc()), desc());
    T('Fast: fold summary shows the wait range again', /5-15/.test(sum()), sum());

    // a live run: the wait line, and the engine changing the pace by itself
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: Date.now() + 95000, why: 'break' } });
    T('engine switched to Steady: the selector follows', active() === 'steady', active());
    T('…without echoing a setPace message back', !window.__sent.some(m => m && m.action === 'setPace'), window.__sent);
    T('progress card shows the break and a clock time', /Short break/.test($('prog-pace').textContent) && /\d{1,2}:\d{2}/.test($('prog-pace').textContent) && $('prog-pace').style.display !== 'none', $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: Date.now() + 42000, why: 'gap' } });
    T('gap wait shows a countdown', /Waiting 0:4\d/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: Date.now() + 600000, why: 'limit' } });
    T('limit wait is named', /Limit reached/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: 0, why: 'hidden' } });
    T('hidden Flow tab: the line says so and what to do', /Flow tab is hidden/.test($('prog-pace').textContent) && $('prog-pace').style.display !== 'none', $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: 0, why: 'lead' } });
    T('waiting for downloads is named', /downloads to catch up/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: Date.now() + 180000, why: 'cooldown' } });
    T('cooldown is named', /slow down/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: Array.from({ length: 40 }, (_, i) => 'p' + i), currentIndex: 34, startedAt: Date.now() - 3600000, pausedMs: 0,
                    dlDone: 34, dlTimes: [], pace: 'steady', autoDownload: true, dlQualityImg: '1k', paceWait: { until: Date.now() + 120 * 60000, why: 'cooldown' } });
    {
      const m = /(\d+):(\d\d):(\d\d)/.exec($('prog-remain').textContent) || [];
      T('the remaining time includes the rest FoX has announced', (parseInt(m[1], 10) || 0) >= 2, $('prog-remain').textContent);
    }
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 0, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: Date.now() + 600000, why: 'files' } });
    T('a rest because 2K/4K files do not arrive is named as such', /2K\/4K files are not arriving/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 2, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: { until: Date.now() - 5000, why: 'gap' } });
    T('a wait whose time has passed is not shown', $('prog-pace').style.display === 'none', $('prog-pace').textContent);
    document.querySelector('#pace-group .seg-btn[data-pace="careful"]').click();
    T('changing pace during a run tells the engine', window.__sent.some(m => m && m.action === 'setPace' && m.pace === 'careful'), window.__sent.slice(-3));
    renderDynamic({ status: 'running', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0,
                    dlDone: 0, dlTimes: [], pace: 'careful', paceWait: null });
    T('no wait: the line is hidden', $('prog-pace').style.display === 'none');
    // light engine messages (no full state broadcast)
    const deliver = msg => (window.__listeners || []).forEach(fn => fn(msg, {}, () => {}));
    renderDynamic({ status: 'running', prompts: Array.from({ length: 200 }, (_, i) => 'p' + i), currentIndex: 3, startedAt: Date.now() - 240000,
                    pausedMs: 0, dlDone: 2, dlTimes: [], pace: 'steady', autoDownload: true, dlQualityImg: '1k', paceWait: null });
    T('a paced run shows an estimate from the first prompt (profile rate, not "measuring")', /^~3:5\d:\d\d$|^~[34]:\d\d:\d\d$/.test($('prog-remain').textContent), $('prog-remain').textContent);
    deliver({ type: 'pace', paceWait: { until: Date.now() + 200000, why: 'break' }, pauseReason: '' });
    T('light "pace" message updates the status line', /Short break/.test($('prog-pace').textContent), $('prog-pace').textContent);
    deliver({ type: 'progress', dlDone: 7, dlTimes: [1, 2, 3] });
    T('light "progress" message moves the bar during a wait', $('prog-frac').textContent.replace(/\s/g, '') === '7/200', $('prog-frac').textContent);
    deliver({ type: 'pace', paceWait: null, pauseReason: '' });
    T('wait over: the line disappears', $('prog-pace').style.display === 'none');
    renderDynamic({ status: 'paused', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0, pausedAt: Date.now(),
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: null, pauseReason: 'throttle', paceRestUntil: Date.now() + 2 * 3600000 });
    T('paused by FoX: the card says why, and until when FoX will not send', /FoX paused this run/.test($('prog-pace').textContent) &&
      /before \d{1,2}:\d{2}/.test($('prog-pace').textContent) && /Resume/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'paused', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0, pausedAt: Date.now(),
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: null, pauseReason: 'throttle', paceRestUntil: Date.now() - 1000 });
    T('paused by FoX, rest over: the card says Resume will try again', /rest is over/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'paused', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0, pausedAt: Date.now(),
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: null, pauseReason: 'stuck' });
    T('paused because Flow takes no prompts: the card says to look at the Flow tab', /did not take the last 3 prompts/.test($('prog-pace').textContent) && /Flow tab/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'paused', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0, pausedAt: Date.now(),
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: null, pauseReason: 'downloads' });
    T('paused because images cannot be saved: the card says so', /could not be saved/.test($('prog-pace').textContent), $('prog-pace').textContent);
    renderDynamic({ status: 'paused', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0, pausedAt: Date.now(),
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: null, pauseReason: 'throttle', pauseWhy: 'files', paceRestUntil: Date.now() + 3600000 });
    T('paused because 2K/4K files stopped arriving: no "unusual activity" claim, a tip instead',
      /2K\/4K files stopped arriving/.test($('prog-pace').textContent) && !/unusual activity/.test($('prog-pace').textContent) && /1K/.test($('prog-pace').textContent), $('prog-pace').textContent);
    // a bulk download that is waiting says so under its button, and a pace change reaches the engine
    deliver({ type: 'stateUpdate', state: { status: 'completed', prompts: ['a'], currentIndex: 1, logs: [], bulkDownloading: true, dlWait: { until: Date.now() + 7 * 60000, why: 'limit' } } });
    T('Download later waiting for the limit: a line under the button', /Limit reached/.test($('dl-wait').textContent) && $('dl-wait').style.display !== 'none', $('dl-wait').textContent);
    deliver({ type: 'pace', paceWait: null, pauseReason: '', dlWait: { until: Date.now() + 30 * 60000, why: 'cooldown' } });
    T('…updated by the light message', /Resting after a warning/.test($('dl-wait').textContent), $('dl-wait').textContent);
    window.__sent.length = 0;
    document.querySelector('#pace-group .seg-btn[data-pace="careful"]').click();
    T('a pace change during a bulk download is sent to the engine', window.__sent.some(m => m && m.action === 'setPace' && m.pace === 'careful'), window.__sent);
    deliver({ type: 'pace', paceWait: null, pauseReason: '', dlWait: null });
    deliver({ type: 'stateUpdate', state: { status: 'completed', prompts: ['a'], currentIndex: 1, logs: [], bulkDownloading: false } });
    T('bulk download over: the line is gone', $('dl-wait').style.display === 'none');
    // prompts that could not be generated: a box with a Copy button after the run
    window.__copied = null;
    try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { window.__copied = t; } } }); } catch (_) {}
    deliver({ type: 'stateUpdate', state: { status: 'completed', prompts: ['a cat', 'a dog', 'a bird', 'a fish'], promptLabels: ['1.1', '1.2', '1.3', ''],
                                             currentIndex: 4, logs: [], failedPrompts: [1, 3], startedAt: Date.now() - 60000, finishedAt: Date.now(), pausedMs: 0, dlTimes: [] } });
    T('not generated: the box shows how many', $('failed-box').style.display !== 'none' && /2 prompts/.test($('failed-title').textContent), [$('failed-box').style.display, $('failed-title').textContent]);
    T('…and lists them in the prompt-list format', $('failed-text').value === '1.2 || a dog\na fish', $('failed-text').value);
    $('failed-copy').click();
    await new Promise(r => setTimeout(r, 50));
    T('Copy puts that text on the clipboard', window.__copied === '1.2 || a dog\na fish', window.__copied);
    deliver({ type: 'stateUpdate', state: { status: 'completed', prompts: ['a cat'], promptLabels: ['1.1'], currentIndex: 1, logs: [], failedPrompts: [] } });
    T('nothing failed: no box', $('failed-box').style.display === 'none');
    {
      const opts = [...document.querySelectorAll('#gen-model option')].map(o => o.value);
      T('model list matches Flow today: Nano Banana 2.1 (default), 2 Lite, Pro',
        opts.includes('Nano Banana 2.1') && opts.includes('Nano Banana 2 Lite') && opts.includes('Nano Banana Pro') && !opts.includes('Nano Banana 2') &&
        document.getElementById('gen-model').value === 'Nano Banana 2.1', [opts, document.getElementById('gen-model').value]);
    }
    // a size per prompt: "1.2 [9:16] || prompt"
    {
      const p = parsePrompts('1.1 || a\n1.2 [9:16] || b\n[1:1] || c\n[4:3] d\nhello [9:16] e\n2.1 [ 3:4 ] || f');
      T('size tags are read and removed from the text',
        JSON.stringify(p.texts) === JSON.stringify(['a', 'b', 'c', 'd', 'hello [9:16] e', 'f']) &&
        JSON.stringify(p.labels) === JSON.stringify(['1.1', '1.2', '', '', '', '2.1']) &&
        JSON.stringify(p.sizes) === JSON.stringify(['', 'PORTRAIT', 'SQUARE', 'LANDSCAPE_4_3', '', 'PORTRAIT_3_4']), p);
    }
    // fix the wording in the box and generate those prompts again
    flowTab = { id: 7, url: 'https://flow.google.com/project/P1' };
    const finished = { status: 'completed', autoDownload: true, prompts: ['a cat', 'a dog', 'a bird', 'a fish'], promptLabels: ['1.1', '1.2', '1.3', '1.4'],
                       currentIndex: 4, logs: [], failedPrompts: [1, 3], startedAt: Date.now() - 60000, finishedAt: Date.now(), pausedMs: 0, dlTimes: [] };
    deliver({ type: 'stateUpdate', state: finished });
    T('the box can be edited and has a Generate again button', !$('failed-text').readOnly && $('failed-regen').style.display !== 'none', [$('failed-text').readOnly, $('failed-regen').style.display]);
    $('failed-text').value = '1.2 || a small brown dog\n1.4 || a goldfish in a bowl';
    $('failed-text').dispatchEvent(new Event('input', { bubbles: true }));
    deliver({ type: 'stateUpdate', state: finished });
    T('an edit is not overwritten by the next update', $('failed-text').value.indexOf('goldfish') > 0, $('failed-text').value);
    window.__sent.length = 0;
    $('failed-regen').click();
    await new Promise(r => setTimeout(r, 50));
    const msg = window.__sent.find(m => m && m.action === 'retryFailed');
    T('Generate again sends the fixed lines to the engine, matched to their prompts by name',
      !!msg && msg.tabId === 7 && JSON.stringify(msg.items) === JSON.stringify([{ idx: 1, text: 'a small brown dog' }, { idx: 3, text: 'a goldfish in a bowl' }]), msg);
    window.__sent.length = 0;
    $('failed-text').value = 'a small brown dog';
    $('failed-text').dispatchEvent(new Event('input', { bubbles: true }));
    $('failed-regen').click();
    await new Promise(r => setTimeout(r, 50));
    T('a line without its name (1.2 ||) is not sent, and FoX says why', !window.__sent.some(m => m && m.action === 'retryFailed') && /Keep each line/.test($('notif-wrap').textContent), $('notif-wrap').textContent);
    deliver({ type: 'stateUpdate', state: Object.assign({}, finished, { autoDownload: false, failedPrompts: [1] }) });
    T('a run without auto-download: no Generate again button (copy only)', $('failed-regen').style.display === 'none');
    renderDynamic({ status: 'paused', prompts: ['a', 'b'], currentIndex: 1, startedAt: Date.now() - 60000, pausedMs: 0, pausedAt: Date.now(),
                    dlDone: 0, dlTimes: [], pace: 'steady', paceWait: null, pauseReason: '' });
    T('paused by the user: no extra line', $('prog-pace').style.display === 'none');
    renderDynamic({ status: 'idle', prompts: [] });

    // language switch re-renders the dynamic texts
    if (typeof setLang === 'function') {
      await setLang('tr');
      T('Turkish: button and description are translated', document.querySelector('#pace-group .seg-btn[data-pace="steady"]').textContent === 'Dengeli' && /Saatte/.test(desc()), desc());
      await setLang('de');
      T('German: description is translated', /pro Stunde/.test(desc()), desc());
      await setLang('en');
    }
    const info = document.querySelector('[data-i18n-html="info_unusual_activity"]').textContent;
    T('info card tells the truth now', /too much came from you/.test(info) && !/not caused by/.test(info), info);
    const note = document.querySelector('.pace-note');
    T('the pace card says to keep the Flow tab visible', !!note && /Keep the Flow tab visible/.test(note.textContent), note && note.textContent);
    T('Steady says it works one prompt at a time', (() => { document.querySelector('#pace-group .seg-btn[data-pace="steady"]').click(); return /one prompt at a time/.test(desc()); })(), desc());
  } catch (e) { T('probe threw', false, String(e && e.stack || e).slice(0, 300)); }
  const d = document.createElement('pre'); d.setAttribute('data-probe', '1');
  d.textContent = 'RESULT ' + R.filter(x => x.startsWith('PASS')).length + '/' + R.length + ' ## ' + R.join(' ## ');
  document.body.appendChild(d);
});
</script>
"""

assert html.count('<script src="i18n.js"></script>') == 1
html = html.replace('<script src="i18n.js"></script>', STUB + '<script src="i18n.js"></script>', 1)
assert '</body>' in html
html = html.replace('</body>', PROBE + '</body>', 1)
io.open(os.path.join(OUT, 'paneltest.html'), 'wb').write(html.encode('utf-8'))
print('panel test page built in', OUT)
