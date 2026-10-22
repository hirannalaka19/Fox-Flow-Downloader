// Engine tests, part 6: after a run, the prompts that could not be generated can be fixed in the panel
// and generated again in the same project; the new pictures are saved under their own names.
// (Loaded by engine_test.html; uses the harness globals and section()/wipe() from part 2.)
window.retryTests = async function () {
  // A finished run in project P1 with auto-download: 1.2 and 1.4 could not be generated.
  const FINISHED = `await paceReady; await initReady;
    state.status = 'completed'; state.tabId = 1; state.genUrl = 'https://flow.google.com/project/P1';
    state.autoDownload = true; state.dlQualityImg = '1k'; state.pace = 'steady'; state.frameMode = 'ingredients';
    state.prompts = ['a', 'b', 'c', 'd']; state.promptLabels = ['1.1', '1.2', '1.3', '1.4']; state.currentIndex = 4;
    state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = []; state.promptMediaMap = {};
    state.regenTried = { 1: 2, 3: 2 }; state.failedPrompts = [1, 3];
    state.dlNumMap = { A: 0, C: 2 }; state.dlSavedSlots = { 0: '1.1', 2: '1.3' }; state.dlFolder = 'FoX-T';
    state.dlDoneKeys = { 'k:A': true, 'k:C': true }; state.dlFailedKeys = { 'k:F|A|0': true, 'k:F|C|0': true };
    chrome.downloads.search = async () => [];
    chrome.tabs.get = async id => ({ id, url: self.__tabUrl || 'https://flow.google.com/project/P1?x=1', status: 'complete' });
    collectTilesNow = async () => self.__tiles;
    self.__tiles = [{ state: 'complete', key: 'https://x.test/img?name=A' }, { state: 'failed', key: 'F|A|0' },
                    { state: 'complete', key: 'https://x.test/img?name=C' }, { state: 'failed', key: 'F|C|0' }];
    waitForQuiet = async () => true; downloadPipeline = () => {};
    self.__regen = [];
    // the fixed prompt works this time: its picture appears and is saved under its reserved number
    regenPrompt = async (tabId, idx) => {
      self.__regen.push([idx, state.prompts[idx]]);
      if (self.__works) { const slot = state.regenQueueSlots.shift(); state.dlSavedSlots[slot] = state.promptLabels[idx]; }
      return true;
    };`;
  const RETRY = (items, extra) => FINISHED + (extra || '') + `
    self.__res = await handleRetryFailed({ tabId: 1, items: ${JSON.stringify(items)} });
    // the run starts behind a Web Lock (a real browser task): give the page real turns, not fake sleeps
    for (let i = 0; i < 2000 && (state.status === 'running' || loopActive); i++) await new Promise(r => setTimeout(r, 0));
    return JSON.stringify({ res: self.__res, regen: self.__regen, status: state.status, prompts: state.prompts,
                            failed: state.failedPrompts, saved: state.dlSavedSlots, logs: state.logs.map(l => l.msg) });`;

  await section('49 fix the prompts that failed and generate them again', async () => {
    wipe(); let w = await bootSW();
    let r = JSON.parse(await inSW(w, RETRY([{ idx: 1, text: 'b, reworded' }, { idx: 3, text: 'd, reworded' }], 'self.__works = true;')));
    T('accepted', r.res && r.res.success === true, r.res);
    T('only the two fixed prompts are sent again, with the new wording', JSON.stringify(r.regen) === '[[1,"b, reworded"],[3,"d, reworded"]]', r.regen);
    T('the new wording is kept for the run', r.prompts[1] === 'b, reworded' && r.prompts[3] === 'd, reworded' && r.prompts[0] === 'a', r.prompts);
    T('the pictures are saved under their own names and the run finishes clean',
      r.saved[1] === '1.2' && r.saved[3] === '1.4' && r.status === 'completed' && r.failed.length === 0, [r.saved, r.status, r.failed]);
    T('the log says what is being generated again', r.logs.some(m => m.indexOf('Generating 2 fixed prompt') >= 0 && m.indexOf('1.2') >= 0), r.logs.slice(0, 3));

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RETRY([{ idx: 1, text: 'b again' }, { idx: 3, text: 'd again' }], 'self.__works = false;')));
    T('refused again: tried 2 more times each, then listed again', r.regen.filter(x => x[0] === 1).length === 2 && r.regen.filter(x => x[0] === 3).length === 2 &&
      JSON.stringify(r.failed) === '[1,3]' && r.status === 'completed', [r.regen, r.failed, r.status]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RETRY([{ idx: 1, text: 'b' }], "self.__tabUrl = 'https://flow.google.com/project/P2';")));
    T('another project open: refused, nothing sent', r.res.success === false && r.res.error === 'other_project' && r.regen.length === 0, r.res);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RETRY([{ idx: 0, text: 'a again' }])));
    T('a prompt that did not fail cannot be sent this way', r.res.success === false && r.regen.length === 0, r.res);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RETRY([{ idx: 1, text: '   ' }])));
    T('an empty line is refused', r.res.success === false && r.regen.length === 0, r.res);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RETRY([{ idx: 1, text: 'b' }], "state.status = 'running';")));
    T('while a run is going: refused', r.res.success === false && r.res.error === 'busy' && r.regen.length === 0, r.res);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RETRY([{ idx: 1, text: 'b' }], 'state.autoDownload = false;')));
    T('runs without auto-download: refused (FoX could not tell the new pictures apart)', r.res.success === false && r.res.error === 'no_autodownload', r.res);
  });
};
