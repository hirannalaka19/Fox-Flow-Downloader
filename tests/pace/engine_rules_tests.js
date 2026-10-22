// Engine tests, part 2: the rules that came out of the user's own failed run and public reports.
// (Loaded by engine_test.html; uses the harness globals T, bootSW, inSW, store, sent, notes, clock.)
async function section(name, fn) {
  try { await fn(); }
  catch (e) { T(name + ' (section threw)', false, String(e && e.stack || e).slice(0, 260)); }
}
const wipe = () => { for (const k in store) delete store[k]; sent.length = 0; notes.length = 0; };

window.v3Tests = async function () {
  const M = 60000;
  let w = await bootSW();
  const ladder = JSON.parse(await inSW(w, `return JSON.stringify(COOLDOWN_STEPS_MIN);`));

  await section('19 account-level rest', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
                   collectTilesNow = async () => [{ state: 'failed', failKind: 'throttle' }];
                   throttleSeen = 0; throttleStreak = 0; throttleBaselined = true;
                   const real = sleep; let n = 0; sleep = async ms => { await real(ms); if (++n === 3) state.status = 'paused'; };
                   self.__r = await throttleGate(1); sleep = real;`);
    const restUntil = (store.foxPace && store.foxPace.restUntil) || 0;
    T('cooldown interrupted by Pause: the end of the rest is saved for the account', restUntil > clock.now + 5 * M, (restUntil - clock.now) / M);
    w = await bootSW();                                   // restart, brand-new run, Fast mode
    sent.length = 0;
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'off';`);
    const ok = await inSW(w, `return await paceGate(1);`);
    T("a new run (even in Fast mode) waits until Flow's rest is over", ok === true && restUntil > 0 && clock.now >= restUntil, (clock.now - restUntil) / 1000);
    T('the panel is told that this wait is a cooldown', sent.some(m => m && m.type === 'pace' && m.paceWait && m.paceWait.why === 'cooldown'));
  });

  await section('20 ladder', async () => {
    wipe(); w = await bootSW();
    T('the cooldown ladder rests at least 10 minutes first, and grows', ladder[0] >= 10 && ladder.every((v, i) => i === 0 || v > ladder[i - 1]), ladder);
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; let n = 0;
                   collectTilesNow = async () => Array.from({ length: n }, () => ({ state: 'failed', failKind: 'throttle' }));
                   throttleSeen = 0; throttleStreak = 0; throttleBaselined = true;
                   for (n = 1; n <= COOLDOWN_STEPS_MIN.length; n++) await throttleGate(1);
                   n = COOLDOWN_STEPS_MIN.length + 1; self.__r = await throttleGate(1);`);
    const rest = (await inSW(w, `return pace.restUntil || 0;`)) - clock.now;
    T('after the last step FoX pauses, and will not send again for hours',
      (await inSW(w, `return self.__r === false && state.status === 'paused' && state.pauseReason === 'throttle';`)) && rest >= 115 * M, rest / M);
    await inSW(w, `runAutomation = () => {}; downloadPipeline = () => {}; await handleResume();`);
    const t0 = clock.now;
    const ok = await inSW(w, `return await paceGate(1);`);
    T('Resume pressed at once: the run waits out the rest by itself', ok === true && clock.now - t0 >= 115 * M, (clock.now - t0) / M);
  });

  await section('21 look after the gap', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
                   throttleSeen = 0; throttleStreak = 0; throttleBaselined = true; Math.random = () => 0.5;
                   await paceNote(1, 'send');
                   const failAt = Date.now() + 20000;      // the previous prompt fails 20 s after it was sent
                   collectTilesNow = async () => Date.now() >= failAt ? [{ state: 'failed', failKind: 'throttle' }] : [];`);
    const t0 = clock.now;
    const ok = await inSW(w, `return await sendGate(1);`);
    T('the failure of the previous prompt is seen BEFORE the next one is sent',
      ok === true && clock.now - t0 >= ladder[0] * M && (await inSW(w, `return pace.slow > 1;`)), (clock.now - t0) / M);
  });

  await section('21b look again after a cooldown', async () => {
    wipe(); w = await bootSW();
    // a warning card appears; while FoX rests, the user covers the Flow window for 20 more minutes
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
                   throttleSeen = 0; throttleStreak = 0; throttleBaselined = true;
                   collectTilesNow = async () => [{ state: 'failed', failKind: 'throttle' }];
                   const t0 = Date.now();
                   isFlowVisible = async () => (Date.now() - t0 > 60000 && Date.now() - t0 < (COOLDOWN_STEPS_MIN[0] + 20) * 60000) ? 'hidden' : 'visible';`);
    const t0 = clock.now;
    const ok = await inSW(w, `return await sendGate(1);`);
    T('after a cooldown FoX checks again that it can see Flow before sending', ok === true && clock.now - t0 >= (ladder[0] + 20) * M, (clock.now - t0) / M);
  });

  await section('22 visible tab', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
                   collectTilesNow = async () => [];
                   const showAt = Date.now() + 5 * 60000;
                   isFlowVisible = async () => Date.now() >= showAt ? 'visible' : 'hidden';`);
    let t0 = clock.now;
    let ok = await inSW(w, `return await sendGate(1);`);
    T('hidden Flow tab: nothing is sent until it is on screen again', ok === true && clock.now - t0 >= 5 * M && clock.now - t0 < 6 * M, (clock.now - t0) / M);
    T('hidden Flow tab: the panel is told why', sent.some(m => m && m.type === 'pace' && m.paceWait && m.paceWait.why === 'hidden'));
    T('hidden Flow tab: one notification, not a stream', notes.filter(n => n.id === 'af-hidden').length === 1, notes.map(n => n.id));
    t0 = clock.now;
    ok = await inSW(w, `return await sendGate(1);`);
    T('visible Flow tab: no waiting at all', ok === true && clock.now === t0, clock.now - t0);
    ok = await inSW(w, `isFlowVisible = async () => 'hidden';
                        const real = sleep; let n = 0; sleep = async ms => { await real(ms); if (++n === 4) state.status = 'paused'; };
                        const out = await sendGate(1); sleep = real; return out;`);
    T('hidden + Pause: the gate gives up and clears its status', ok === false && (await inSW(w, `return !state.paceWait;`)));
  });

  await section('23 lead', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '1k';
                   collectTilesNow = async () => []; dlLoopActive = true;
                   dlBacklog = { open: 1, sent: sentOutputs, at: Date.now() };
                   const real = sleep; let n = 0;
                   sleep = async ms => { await real(ms); if (++n === 10) dlBacklog = { open: 0, sent: sentOutputs, at: Date.now() }; };
                   self.__lead = await leadGate(1); sleep = real;`);
    T('one image is not saved yet: the next prompt waits for it', (await inSW(w, `return self.__lead;`)) === 'waited');
    T('the panel says it is waiting for downloads', sent.some(m => m && m.type === 'pace' && m.paceWait && m.paceWait.why === 'lead'));
    T('nothing open: no waiting', (await inSW(w, `return await leadGate(1);`)) === 'go');
    await inSW(w, `await paceNote(1, 'send');`);            // a prompt went out after the pipeline last looked
    T('a prompt sent since the last look counts as not saved yet', (await inSW(w, `
        const real = sleep; let n = 0;
        sleep = async ms => { await real(ms); if (++n === 5) dlBacklog = { open: 0, sent: sentOutputs, at: Date.now() }; };
        const out = await leadGate(1); sleep = real; return out;`)) === 'waited');
    T('auto-download off: the guard is off', (await inSW(w, `state.autoDownload = false; dlBacklog = { open: 9, sent: sentOutputs, at: Date.now() }; return await leadGate(1);`)) === 'go');
    T('download line not running: the guard does not block', (await inSW(w, `state.autoDownload = true; dlLoopActive = false; return await leadGate(1);`)) === 'go');
    T('a stale look is not trusted (no blocking on old news)', (await inSW(w, `dlLoopActive = true; dlBacklog = { open: 9, sent: sentOutputs, at: Date.now() - 13 * 60000 }; return await leadGate(1);`)) === 'go');
    T('Fast mode allows a small lead, not an unlimited one', (await inSW(w, `
        state.pace = 'off'; dlBacklog = { open: 3, sent: sentOutputs, at: Date.now() }; const a = await leadGate(1);
        dlBacklog = { open: 4, sent: sentOutputs, at: Date.now() };
        const real = sleep; let n = 0; sleep = async ms => { await real(ms); if (++n === 3) dlBacklog = { open: 0, sent: sentOutputs, at: Date.now() }; };
        const b = await leadGate(1); sleep = real; return a + '/' + b;`)) === 'go/waited');
    T('pause while waiting for downloads: the gate stops', (await inSW(w, `
        state.pace = 'steady'; dlBacklog = { open: 2, sent: sentOutputs, at: Date.now() };
        const real = sleep; let n = 0; sleep = async ms => { await real(ms); if (++n === 3) state.status = 'paused'; };
        const out = await leadGate(1); sleep = real; return out + '/' + (state.paceWait ? 'set' : 'clear');`)) === 'stop/clear');
  });

  await section('24 missing 2K/4K files', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k';
                   collectTilesNow = async () => []; throttleStreak = 0; throttleBaselined = true;
                   await paceUpscaleResult(false);`);
    T('one missing 2K file is not a warning yet', await inSW(w, `return pace.restUntil === 0 && pace.slow === 1 && pace.flags.length === 0;`));
    await inSW(w, `for (let i = 0; i < 6; i++) await paceUpscaleResult(true); await paceUpscaleResult(false);`);
    const rest = (await inSW(w, `return pace.restUntil;`)) - clock.now;
    T('two missing among the last eight: one step of the warning ladder, written to the ACCOUNT',
      rest >= (ladder[0] - 1) * M && store.foxPace && store.foxPace.restUntil > clock.now && store.foxPace.restWhy === 'files' &&
      (await inSW(w, `return pace.slow > 1 && throttleStreak === 1 && pace.flags.length === 1 && pace.flags[0][3] === 'u' && state.status === 'running';`)),
      [rest / M, store.foxPace && store.foxPace.restWhy, await inSW(w, `return JSON.stringify([pace.slow, throttleStreak, pace.flags]);`)]);
    let t0 = clock.now;
    T('the download line rests (a bulk download too)', (await inSW(w, `return await paceDlGate(() => true, true);`)) === 'waited' && clock.now - t0 >= (ladder[0] - 1) * M, (clock.now - t0) / M);
    await inSW(w, `pace.restUntil = Date.now() + 20 * 60000; pace.restWhy = 'files'; await paceSave();`);
    w = await bootSW(); sent.length = 0;                   // the worker restarts and a new run begins
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady';`);
    t0 = clock.now;
    const ok = await inSW(w, `return await paceGate(1);`);
    T('the send loop rests as well, even after a restart, and names the reason',
      ok === true && clock.now - t0 >= 19 * M && sent.some(m => m && m.type === 'pace' && m.paceWait && m.paceWait.why === 'files'), (clock.now - t0) / M);
    await inSW(w, `const before = pace.flags.length; await paceUpscaleResult(false); for (let i = 0; i < 7; i++) await paceUpscaleResult(true); await paceUpscaleResult(false);
                   self.__same = pace.flags.length === before;`);
    T('misses far apart are not a streak', await inSW(w, `return self.__same;`));
  });

  await section('25 spacing', async () => {
    wipe(); w = await bootSW();
    const space = await inSW(w, `return PACE_PROFILES.steady.space;`);
    T('profiles carry a minimum spacing between protected requests', space >= 5, space);
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k';
                   await paceNote(1, 'send');`);
    let t0 = clock.now;
    T('an upscale is not requested right after a send', (await inSW(w, `return await paceDlGate(() => true);`)) === 'waited' && clock.now - t0 >= space * 1000, (clock.now - t0) / 1000);
    await inSW(w, `await paceNote(1, 'upscale'); sendPromptTrusted = async () => { self.__at = Date.now(); return true; };`);
    t0 = clock.now;
    const ok = await inSW(w, `return await sendSpaced(1);`);
    const at = await inSW(w, `return self.__at;`);
    T('a send is not dispatched right after an upscale request', ok === true && at - t0 >= space * 1000, (at - t0) / 1000);
    T('Fast mode keeps its old timing (no spacing)', (await inSW(w, `state.pace = 'off'; await paceNote(1, 'upscale'); const t = Date.now(); await sendSpaced(1); return self.__at - t;`)) === 0);
  });

  await section('26 warning record', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.logs = [];
                   for (let i = 0; i < 12; i++) { await paceNote(1, 'send'); await sleep(60000); }
                   await paceFlag('card');`);
    const fl = (store.foxPace && store.foxPace.flags) || [];
    T('a warning is recorded with the load before it (last hour, last 10 minutes)', fl.length === 1 && fl[0][1] === 12 && fl[0][2] === 9, fl);
    T('the log says how much was sent before the warning', await inSW(w, `return state.logs.some(l => l.kind === 'pace' && l.msg.indexOf('12 requests in the last hour') >= 0);`),
      await inSW(w, `return JSON.stringify(state.logs.map(l => l.msg));`));
  });

  await section('27 keep awake', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; self.__pw = [];
                   chrome.power = { requestKeepAwake: l => self.__pw.push(l), releaseKeepAwake: () => self.__pw.push('release') };
                   runAutomation = () => {}; downloadPipeline = () => {};
                   lastStartAt = 0; loopActive = false;
                   await handleStart({ prompts: ['a', 'b'], interval: 5, tabId: 1, pace: 'steady' });
                   await handlePause(); await handleResume(); await handleStop();`);
    T('the screen is kept on only while a run is active (Start, Pause, Resume, Stop)',
      (await inSW(w, `return self.__pw.join(',');`)) === 'display,release,display,release', await inSW(w, `return self.__pw.join(',');`));
  });

  await section('28 table', async () => {
    T('every profile: 10-minute cap is at most a quarter of the hourly cap, with spacing, a lead and a real gap', await inSW(w, `
        return Object.values(PACE_PROFILES).every(p => p.limits[0].windowMs === 600000 && p.limits[1].windowMs === 3600000 &&
          p.limits[0].max <= p.limits[1].max / 4 && p.space >= 5 && p.lead >= 1 && p.gap[0] >= 30);`),
      await inSW(w, `return JSON.stringify(PACE_PROFILES);`));
  });

  // The REAL download pipeline, driven with a fake gallery of two finished images at 2K.
  const PIPE = `await paceReady;
      state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k'; state.tabId = 1;
      state.prompts = ['a', 'b']; state.currentIndex = 2; state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = [];
      state.dlDoneKeys = {}; state.dlFailedKeys = {}; state.dlRefKeys = {}; state.dlSurplusKeys = {}; state.dlNumMap = {}; state.dlSavedSlots = {};
      dlBaseKeys = new Set();          // these two images belong to THIS run (the project was empty at its start)
      const tiles = [
        { state: 'complete', key: 'https://x.test/img?name=AAA', top: 0, left: 0 },
        { state: 'complete', key: 'https://x.test/img?name=BBB', top: 0, left: 200 }
      ];
      let scans = 0; self.__open = [];
      chrome.scripting.executeScript = async (o) => {
        const f = o && o.func && o.func.name;
        if (f === 'flowCollectTiles') { if (++scans > 60) state.status = 'idle'; return [{ result: tiles }]; }
        if (f === 'flowDownloadNth') {
          self.__open.push(typeof dlBacklog === 'undefined' ? -1 : dlBacklog.open);
          if (ARRIVES) Promise.resolve().then(() => { if (pendingDownloadBase && pendingDownloadBase.resolveDone) pendingDownloadBase.resolveDone('complete'); });
          return [{ result: { success: true } }];
        }
        return [{ result: undefined }];
      };
      await downloadPipeline();
      return JSON.stringify({ log: pace.log, open: self.__open, flags: pace.flags, rest: pace.restUntil - Date.now(),
                              last: typeof dlBacklog === 'undefined' ? -1 : dlBacklog.open,
                              saved: Object.keys(state.dlSavedSlots || {}).length, msgs: state.logs.map(l => l.msg) });`;

  await section('29 pipeline: files never arrive', async () => {
    wipe(); w = await bootSW();
    const r = JSON.parse(await inSW(w, 'const ARRIVES = false;' + PIPE));
    T('pipeline: a file that does not arrive is asked for once more, and every request is recorded', r.log.length === 4, r.log);
    T('pipeline: it publishes how many images are not saved yet', r.open.join(',') === '2,2,1,1' && r.last === 0, [r.open, r.last]);
    T('pipeline: files that never arrive raise the warning and start a rest', r.flags.length >= 1 && r.flags.every(f => f[3] === 'u') && r.rest > 0, [r.flags, r.rest, r.msgs.slice(-4)]);
    T('pipeline: the retry keeps the file number', r.msgs.filter(m => m.indexOf('#1.1 downloading') === 0).length === 2 &&
      r.msgs.filter(m => m.indexOf('#2.1 downloading') === 0).length === 2, r.msgs);
  });

  await section('29b bulk download, another project (plain 1, 2, 3 numbering)', async () => {
    wipe(); w = await bootSW();
    const r = JSON.parse(await inSW(w, `await paceReady;
      state.status = 'idle'; state.pace = 'steady'; state.dlQualityImg = '2k'; state.tabId = 1; state.dlSequential = true;
      state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = [];
      const tiles = [
        { state: 'complete', key: 'https://x.test/img?name=AAA', top: 0, left: 0 },
        { state: 'complete', key: 'https://x.test/img?name=BBB', top: 0, left: 200 }
      ];
      chrome.scripting.executeScript = async (o) => {
        const f = o && o.func && o.func.name;
        if (f === 'flowCollectTiles') return [{ result: tiles }];
        if (f === 'flowDownloadNth') return [{ result: { success: true } }];
        return [{ result: undefined }];
      };
      await downloadPipeline(true);
      return JSON.stringify({ msgs: state.logs.map(l => l.msg).filter(m => m.indexOf(' downloading ') > 0) });`));
    T('bulk download: asking again for a missing file does not shift the file numbers',
      r.msgs.join(' | ') === '#1.1 downloading 2k | #1.1 downloading 2k | #2.1 downloading 2k | #2.1 downloading 2k', r.msgs);
  });

  await section('30 pipeline: files arrive', async () => {
    wipe(); w = await bootSW();
    const space = await inSW(w, `return PACE_PROFILES.steady.space;`);
    const r = JSON.parse(await inSW(w, 'const ARRIVES = true;' + PIPE));
    T('pipeline: both files saved, no warning', r.saved === 2 && r.flags.length === 0, [r.saved, r.flags, r.msgs.slice(-4)]);
    T('pipeline: the second upscale request keeps its distance from the first', r.log.length === 2 && r.log[1][0] - r.log[0][0] >= space * 1000,
      r.log.length === 2 ? (r.log[1][0] - r.log[0][0]) / 1000 : r.log);
  });
};
