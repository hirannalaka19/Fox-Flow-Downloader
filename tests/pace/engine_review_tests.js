// Engine tests, part 3: rules added after the independent review (card identity, one ladder for
// both kinds of warning, account-level rests, only this run's outputs in the backlog, unsaved
// images, ceilings that shrink after a warning, unconfirmed sends, keep-awake derived from state).
// (Loaded by the engine test page; uses the harness globals and section()/wipe() from part 2.)
window.v6Tests = async function () {
  const M = 60000;
  let w = await bootSW();
  const ladder = JSON.parse(await inSW(w, `return JSON.stringify(COOLDOWN_STEPS_MIN);`));
  // helpers defined inside an engine realm
  const HELP = `self.card = k => ({ state: 'failed', failKind: 'throttle', key: 'F|' + k + '|0' });
                self.img  = k => ({ state: 'complete', key: 'https://x.test/i?name=' + k });`;
  const SENDSTUB = `cdpAttach = async () => true; cdpEnter = async () => true; cdpPress = async () => { self.__pressed = (self.__pressed || 0) + 1; return true; };
                    logComposerDiag = async () => {}; runFuncResult = async () => false;
                    probeComposer = async () => ({ editor: { text: 'a prompt that never clears', focused: true },
                      button: { enabled: true, label: 'create', hittable: true }, stop: false, busy: 0, focusedTarget: true });`;

  await section('31 warning cards are told apart by identity', async () => {
    wipe(); w = await bootSW();
    await inSW(w, HELP + `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
       self.__tiles = [card('a'), img(1), img(2), img(3), img(4), img(5)];
       collectTilesNow = async () => self.__tiles;
       await throttleBaseline(1);`);
    let t0 = clock.now;
    await inSW(w, `const all = self.__tiles; self.__tiles = all.slice(1); await throttleGate(1); self.__tiles = all; await throttleGate(1);`);
    T('an old card that leaves the page and comes back is not a new warning', clock.now === t0 && (await inSW(w, `return pace.flags.length === 0;`)), clock.now - t0);
    await inSW(w, `self.__tiles = [card('old2')].concat(self.__tiles); await throttleGate(1);`);
    T('an unknown card far from the newest results is noted, not treated as a warning', clock.now === t0 && (await inSW(w, `return throttleKnown.has('F|old2|0');`)), clock.now - t0);
    await inSW(w, `self.__tiles = self.__tiles.concat([card('new')]); self.__r = await throttleGate(1);`);
    T('a new card at the newest end IS a warning: rest and a record', clock.now - t0 >= ladder[0] * M && (await inSW(w, `return self.__r === true && pace.flags.length === 1 && pace.flags[0][3] === 'c';`)), (clock.now - t0) / M);
    t0 = clock.now;
    await inSW(w, `await throttleGate(1);`);
    T('the same card is not counted twice', clock.now === t0, clock.now - t0);
    await inSW(w, `throttleBaselined = false; self.__tiles = self.__tiles.concat([card('seen-at-start')]); await throttleGate(1);`);
    T('cards present at the first look of a run are history, not a warning', clock.now === t0 && (await inSW(w, `return throttleBaselined === true;`)), clock.now - t0);
  });

  await section('32 Stop then Start does not swallow a warning', async () => {
    wipe(); w = await bootSW();
    await inSW(w, HELP + `await paceReady; runAutomation = () => {}; downloadPipeline = () => {};
       const start = async url => { lastStartAt = 0; loopActive = false;
         await handleStart({ prompts: ['a', 'b', 'c'], interval: 5, tabId: 1, pace: 'steady', flowUrl: url }); };
       self.start = start;
       await start('https://flow.google.com/project/P1');
       self.__tiles = [img(1)]; collectTilesNow = async () => self.__tiles;
       await throttleBaseline(1);
       await paceNote(1, 'send');                 // a prompt goes out…
       self.__tiles = [img(1), card('x')];        // …and is refused a few seconds later; FoX has not looked yet
       state.paceSends = 7; state.paceBreakAfter = 19;
       await handleStop(); await sleep(8000);
       await start('https://flow.google.com/project/P1');`);
    T('same project, seconds later: the earlier look is kept, and so is the break counter',
      await inSW(w, `return throttleBaselined === true && !throttleKnown.has('F|x|0') && state.paceSends === 7 && state.paceBreakAfter === 19;`),
      await inSW(w, `return JSON.stringify([throttleBaselined, [...throttleKnown], state.paceSends, state.paceBreakAfter]);`));
    const t0 = clock.now;
    const ok = await inSW(w, `return await sendGate(1);`);
    T('…so the card that appeared before Stop still starts a rest', ok === true && clock.now - t0 >= ladder[0] * M && (await inSW(w, `return pace.flags.length === 1;`)), (clock.now - t0) / M);
    await inSW(w, `await handleStop(); await sleep(5000); await self.start('https://flow.google.com/project/P2');`);
    T('another project: a fresh baseline', await inSW(w, `return throttleBaselined === false && throttleKnown.size === 0;`));
    await inSW(w, `throttleBaselined = true; throttleStreak = 2; await handleStop(); await sleep(11 * 60000); await self.start('https://flow.google.com/project/P2');`);
    T('same project but long after the last send: a fresh baseline and ladder', await inSW(w, `return throttleBaselined === false && throttleStreak === 0 && state.paceSends === 0;`),
      await inSW(w, `return JSON.stringify([throttleBaselined, throttleStreak, state.paceSends]);`));
  });

  await section('33 one ladder, ending in a pause or (bulk download) a plain rest', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k';
       throttleStreak = COOLDOWN_STEPS_MIN.length; state.logs = [];
       await paceUpscaleResult(false); await paceUpscaleResult(false);`);
    const rest = (await inSW(w, `return pace.restUntil;`)) - clock.now;
    T('ladder used up + files missing again: the run is paused, and the pause says it was about files',
      (await inSW(w, `return state.status === 'paused' && state.pauseReason === 'throttle' && state.pauseWhy === 'files' && state.paceRestUntil === pace.restUntil;`)) && rest >= 115 * M,
      await inSW(w, `return JSON.stringify([state.status, state.pauseReason, state.pauseWhy, state.logs.slice(-1)]);`));
    T('the log does not claim Flow showed "unusual activity"', await inSW(w, `return !state.logs.some(l => l.kind === 'error' && l.msg.indexOf('unusual activity') >= 0);`),
      await inSW(w, `return JSON.stringify(state.logs.map(l => l.msg));`));
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'idle'; state.bulkDownloading = true; state.pace = 'steady';
       throttleStreak = COOLDOWN_STEPS_MIN.length; await paceUpscaleResult(false); await paceUpscaleResult(false);`);
    T('no run is live (bulk download): a long rest, nothing to pause',
      await inSW(w, `return state.status === 'idle' && pace.restUntil - Date.now() >= 115 * 60000 && !state.pauseReason;`),
      await inSW(w, `return JSON.stringify([state.status, state.pauseReason, pace.restUntil - Date.now()]);`));
  });

  await section('34 the send gate and a rest that starts while it waits', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k';
       collectTilesNow = async () => []; throttleBaselined = true; dlLoopActive = true;
       dlBacklog = { open: 1, sent: sentOutputs, at: Date.now() };
       pace.restUntil = Date.now() + 30 * 60000;
       self.__g = await paceDlGate(() => true, false);
       self.__fresh = Date.now() - dlBacklog.at; self.__behind = paceBehind();`);
    T("while the download line rests, its last look stays fresh: the send gate cannot open by itself",
      await inSW(w, `return self.__g === 'waited' && self.__fresh < 5000 && self.__behind === true;`), await inSW(w, `return JSON.stringify([self.__g, self.__fresh, self.__behind]);`));
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k';
       collectTilesNow = async () => []; throttleBaselined = true; dlLoopActive = true;
       dlBacklog = { open: 1, sent: sentOutputs, at: Date.now() };
       const real = sleep; let n = 0;
       sleep = async ms => { await real(ms); n++;
         if (n === 3) { pace.restUntil = Date.now() + 30 * 60000; pace.restWhy = 'files'; }       // the download line raised the warning…
         if (n >= 3 && dlBacklog.open) dlBacklog.at = Date.now();                                  // …and is parked in its own gate
         if (pace.restUntil && Date.now() >= pace.restUntil + 20000) dlBacklog = { open: 0, sent: sentOutputs, at: Date.now() }; };   // its retry lands 20 s after the rest
       const t = Date.now(); self.__ok = await sendGate(1); sleep = real; self.__took = Date.now() - t;`);
    T('a rest that starts while FoX waits for downloads is waited out, and the unsaved image still holds the next prompt',
      await inSW(w, `return self.__ok === true && self.__took >= 30 * 60000 + 15000;`), await inSW(w, `return self.__took / 60000;`));
    T('the panel shows that rest by its own name', sent.some(m => m && m.type === 'pace' && m.paceWait && m.paceWait.why === 'files'), sent.filter(m => m && m.paceWait).map(m => m.paceWait.why));
  });

  await section('35 after a warning the CEILINGS shrink too', async () => {
    wipe(); w = await bootSW(); seed(w, 31);
    const P = JSON.parse(await inSW(w, `return JSON.stringify(PACE_PROFILES.steady);`));
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k'; pace.slow = 2;`);
    T('half speed = half the ceilings', await inSW(w, `return JSON.stringify(paceLimits(PACE_PROFILES.steady).map(l => l.max));`) === JSON.stringify(P.limits.map(l => Math.floor(l.max / 2))),
      await inSW(w, `return JSON.stringify(paceLimits(PACE_PROFILES.steady));`));
    const r = JSON.parse(await inSW(w, 'const N = 40;' + DRIVE));
    T('2K after a warning: requests an hour really drop to half', worstIn(r.all, 60 * M) <= Math.floor(P.limits[1].max / 2) && worstIn(r.all, 10 * M) <= Math.floor(P.limits[0].max / 2),
      [worstIn(r.all, 10 * M), worstIn(r.all, 60 * M)]);
    T('the run state carries the factor for the panel', await inSW(w, `pace.slow = 1; await paceFlag('card'); return state.paceSlow === pace.slow && pace.slow === 2;`));
  });

  await section('36 ten clean SENDS reset the ladder', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '1k';
       collectTilesNow = async () => []; throttleBaselined = true; throttleStreak = 2; dlLoopActive = true;
       const real = sleep;
       const oneSend = async () => {              // every send first waits for a download → two gate rounds
         dlBacklog = { open: 1, sent: sentOutputs, at: Date.now() };
         let n = 0; sleep = async ms => { await real(ms); if (++n === 2) dlBacklog = { open: 0, sent: sentOutputs, at: Date.now() }; };
         const ok = await sendGate(1); sleep = real; return ok; };
       for (let i = 0; i < 9; i++) await oneSend();
       self.__after9 = throttleStreak; await oneSend(); self.__after10 = throttleStreak;`);
    T('gate rounds that had to wait are not counted twice', await inSW(w, `return self.__after9 === 2 && self.__after10 === 0;`), await inSW(w, `return JSON.stringify([self.__after9, self.__after10]);`));
  });

  await section('37 sends that Flow may have received', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
       cdpAttach = async () => false; runFuncResult = async () => false; self.__r = await sendPromptTrusted(1);`);
    T('old click path: an unconfirmed click is counted too', await inSW(w, `return self.__r === false && pace.log.length === 1 && state.paceNextAt > Date.now();`), await inSW(w, `return pace.log.length;`));
    wipe(); w = await bootSW();
    await inSW(w, SENDSTUB + `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false;
       const max = PACE_PROFILES.steady.limits[0].max;
       for (let i = 0; i < max - 1; i++) pace.log.push([Date.now() - 1000 * (i + 30), 1]);   // room for exactly ONE more request
       self.__r = await sendPromptTrusted(1); self.__n = pace.log.length - (max - 1);`);
    T('no room under the ceiling for a second real input: the button is not pressed',
      await inSW(w, `return self.__r === false && self.__n === 1 && !self.__pressed;`), await inSW(w, `return JSON.stringify([self.__r, self.__n, self.__pressed]);`));
  });

  await section('38 images that could not be saved', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.logs = [];
       await dlSaveResult(false, false); await dlSaveResult(false, false); self.__a = state.status;
       await dlSaveResult(true, false); await dlSaveResult(false, false); await dlSaveResult(false, false); self.__b = state.status;
       await dlSaveResult(false, false); self.__c = state.status + '/' + state.pauseReason;`);
    T('two unsaved images in a row: go on; a saved one resets the count', await inSW(w, `return self.__a === 'running' && self.__b === 'running';`));
    T('three in a row: the run pauses and says why', (await inSW(w, `return self.__c;`)) === 'paused/downloads' && notes.some(n => n.id === 'af-downloads'), await inSW(w, `return self.__c;`));
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; for (let i = 0; i < 5; i++) await dlSaveResult(false, true);`);
    T('a bulk download never pauses a run for this', await inSW(w, `return state.status === 'running';`));
  });

  await section('39 keep-awake follows the state', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; self.__pw = [];
       chrome.power = { requestKeepAwake: l => self.__pw.push(l), releaseKeepAwake: () => self.__pw.push('release') };
       state.status = 'running'; dlLoopActive = true; state.bulkDownloading = true;
       await handleStop(); self.__afterStop = self.__pw[self.__pw.length - 1];
       dlLoopActive = false; state.bulkDownloading = false; syncKeepAwake(); self.__afterBulk = self.__pw[self.__pw.length - 1];
       state.status = 'idle'; syncKeepAwake(); self.__idle = self.__pw[self.__pw.length - 1];`);
    T('a run stops while a bulk download is still working: the screen stays on', (await inSW(w, `return self.__afterStop;`)) === 'display', await inSW(w, `return self.__pw.join(',');`));
    T('…and is released when the bulk download ends', (await inSW(w, `return self.__afterBulk + '/' + self.__idle;`)) === 'release/release');
  });

  await section('40 a waiting bulk download says so', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'idle'; state.bulkDownloading = true; state.pace = 'steady'; state.logs = [];
       pace.restUntil = Date.now() + 120 * 60000; pace.restWhy = 'card';
       self.__g = await paceDlGate(() => true, true);`);
    T('Download later during a rest: the panel is told until when', sent.some(m => m && m.type === 'pace' && m.dlWait && m.dlWait.why === 'cooldown' && m.dlWait.until > 0), sent.filter(m => m && m.type === 'pace'));
    T('…the log says it once, and the line is cleared afterwards',
      await inSW(w, `return self.__g === 'waited' && state.dlWait === null && state.logs.filter(l => l.msg.indexOf('Downloads are waiting') === 0).length === 1;`),
      await inSW(w, `return JSON.stringify([self.__g, state.dlWait, state.logs.map(l => l.msg)]);`));
    await inSW(w, `pace.restUntil = 0; state.status = 'paused'; state.pauseReason = 'throttle'; pace.log = [];`);
    T('a bulk download the user starts is not held by a paused run', (await inSW(w, `return await paceDlGate(() => true, true);`)) === 'go');
    T('the automatic download line is', (await inSW(w, `let n = 0; return await paceDlGate(() => ++n < 20, false);`)) === 'stop');
  });

  await section('41 old content in the project does not hold the first prompt', async () => {
    wipe(); w = await bootSW();
    const r = JSON.parse(await inSW(w, HELP + `await paceReady;
      state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '1k'; state.tabId = 1;
      state.prompts = ['a']; state.currentIndex = 0; state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = [];
      state.dlDoneKeys = {}; state.dlFailedKeys = {}; state.dlRefKeys = {}; state.dlSurplusKeys = {}; state.dlNumMap = {}; state.dlSavedSlots = {};
      dlBaseKeys = null; runSentBase = sentOutputs;
      const tiles = [Object.assign(card('old'), { top: 0, left: 0 }), Object.assign(img('OLD1'), { top: 0, left: 200 })];
      let scans = 0; self.__open = [];
      chrome.downloads.download = async () => { Promise.resolve().then(() => { if (pendingDownloadBase && pendingDownloadBase.resolveDone) pendingDownloadBase.resolveDone('complete'); }); return 7; };
      chrome.scripting.executeScript = async (o) => {
        const f = o && o.func && o.func.name;
        if (f === 'flowCollectTiles') { self.__open.push(dlBacklog.open); if (++scans > 30) state.status = 'idle'; return [{ result: tiles }]; }
        return [{ result: undefined }];
      };
      await downloadPipeline();
      return JSON.stringify({ open: self.__open, failed: Object.keys(state.dlFailedKeys), saved: Object.keys(state.dlSavedSlots || {}).length });`));
    T('tiles that were there before the run are not counted as "not saved yet"', Math.max(...r.open) === 0, r.open);
    T('an old warning card is passed over at once (it used to hold the download line for 20 minutes)', r.failed.length === 1 && r.saved === 1, r);
  });

  await section('42 repair re-sends obey the same gates', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.autoDownload = false; state.prompts = ['a'];
       collectTilesNow = async () => []; throttleBaselined = true;
       stagePromptTrusted = async () => true;
       sendPromptTrusted = async () => { self.__at = Date.now(); await paceNote(1, 'send'); return true; };
       pace.restUntil = Date.now() + 10 * 60000;
       const t = Date.now(); self.__r = await regenPrompt(1, 0, false); self.__waited = self.__at - t;`);
    T('a repair re-send waits out a rest like any other send', await inSW(w, `return self.__r === true && self.__waited >= 10 * 60000;`), await inSW(w, `return self.__waited / 60000;`));
    await inSW(w, `state.paceNextAt = 0; pace.lastSendAt = 0; pace.log = []; await paceNote(1, 'upscale');
       const t = Date.now(); await regenPrompt(1, 0, false); self.__gap = self.__at - t;`);
    T('…and keeps its distance from the last 2K/4K request', (await inSW(w, `return self.__gap;`)) >= (await inSW(w, `return PACE_PROFILES.steady.space;`)) * 1000, await inSW(w, `return self.__gap / 1000;`));
  });

  await section('43 the account gap, the pipeline gate and the bulk pace', async () => {
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; Math.random = () => 0; await paceNote(1, 'send');`);
    w = await bootSW();                                    // restart → a brand-new run
    await inSW(w, `await paceReady; state.status = 'running'; state.pace = 'steady'; state.paceNextAt = 0; Math.random = () => 0;`);
    let t0 = clock.now;
    await inSW(w, `await paceGate(1);`);
    T("the first prompt of a new run keeps the gap from the account's last send", clock.now - t0 >= (await inSW(w, `return PACE_PROFILES.steady.gap[0];`)) * 1000 - 500, (clock.now - t0) / 1000);
    // the REAL pipeline asks its gate before a 2K request
    wipe(); w = await bootSW();
    const r = JSON.parse(await inSW(w, `await paceReady;
      state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k'; state.tabId = 1;
      state.prompts = ['a']; state.currentIndex = 1; state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = [];
      state.dlDoneKeys = {}; state.dlFailedKeys = {}; state.dlRefKeys = {}; state.dlSurplusKeys = {}; state.dlNumMap = {}; state.dlSavedSlots = {};
      dlBaseKeys = new Set();
      const restEnd = Date.now() + 30 * 60000; pace.restUntil = restEnd;
      const tiles = [{ state: 'complete', key: 'https://x.test/img?name=AAA', top: 0, left: 0 }];
      let scans = 0;
      chrome.scripting.executeScript = async (o) => {
        const f = o && o.func && o.func.name;
        if (f === 'flowCollectTiles') { if (++scans > 40) state.status = 'idle'; return [{ result: tiles }]; }
        if (f === 'flowDownloadNth') { Promise.resolve().then(() => { if (pendingDownloadBase && pendingDownloadBase.resolveDone) pendingDownloadBase.resolveDone('complete'); }); return [{ result: { success: true } }]; }
        return [{ result: undefined }];
      };
      await downloadPipeline();
      return JSON.stringify({ first: pace.log.length ? pace.log[0][0] - restEnd : null });`));
    T('pipeline: no 2K request goes out during a rest', r.first !== null && r.first >= 0, r.first);
    // in-lock re-check: a send slips in while the pipeline waits for the UI lock
    wipe(); w = await bootSW();
    const r2 = JSON.parse(await inSW(w, `await paceReady;
      state.status = 'running'; state.pace = 'steady'; state.autoDownload = true; state.dlQualityImg = '2k'; state.tabId = 1;
      state.prompts = ['a']; state.currentIndex = 1; state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = [];
      state.dlDoneKeys = {}; state.dlFailedKeys = {}; state.dlRefKeys = {}; state.dlSurplusKeys = {}; state.dlNumMap = {}; state.dlSavedSlots = {};
      dlBaseKeys = new Set();
      const tiles = [{ state: 'complete', key: 'https://x.test/img?name=AAA', top: 0, left: 0 }];
      let scans = 0, slipped = false;
      const realAcquire = acquireUi;
      acquireUi = async (ms, pr) => { const got = await realAcquire(ms, pr); if (!slipped) { slipped = true; await paceNote(1, 'send'); self.__sendAt = Date.now(); } return got; };
      chrome.scripting.executeScript = async (o) => {
        const f = o && o.func && o.func.name;
        if (f === 'flowCollectTiles') { if (++scans > 40) state.status = 'idle'; return [{ result: tiles }]; }
        if (f === 'flowDownloadNth') { self.__upAt = Date.now(); Promise.resolve().then(() => { if (pendingDownloadBase && pendingDownloadBase.resolveDone) pendingDownloadBase.resolveDone('complete'); }); return [{ result: { success: true } }]; }
        return [{ result: undefined }];
      };
      await downloadPipeline();
      return JSON.stringify({ gap: self.__upAt - self.__sendAt });`));
    T('pipeline: a send that slips in while it waits for the lock still gets its distance', r2.gap >= (await inSW(w, `return PACE_PROFILES.steady.space;`)) * 1000, r2.gap / 1000);
    // "Download later" takes the pace chosen in the panel
    wipe(); w = await bootSW();
    await inSW(w, `await paceReady; await initReady; downloadPipeline = () => {}; state.pace = 'off';
       await handleDownloadAll({ tabId: 1, pace: 'careful', dlQualityImg: '2k' });`);
    T('a bulk download uses the pace sent by the panel', (await inSW(w, `return state.pace;`)) === 'careful', await inSW(w, `return state.pace;`));
  });
};
