// Engine tests, part 5: file names stay with their prompt when Flow refuses some prompts, the same
// image is recognised by its id even when Flow re-signs its address, and the finish check does not
// re-send prompts on a guess when auto-download is off.
// (Loaded by engine_test.html; uses the harness globals and section()/wipe() from part 2.)
window.numberingTests = async function () {
  const URL = (id, sig) => 'https://flow-content.google/image/' + id + '?Expires=' + sig + '&KeyName=k&Signature=s' + sig;

  // "Download later" over a fake gallery. opts: { tiles (JS source of an array, oldest first), labels, numMap, sigFlip }
  const BULK = opts => `await paceReady; await initReady;
    state.status = 'completed'; state.tabId = 1; state.genUrl = 'https://flow.google.com/project/P1';
    state.prompts = ${JSON.stringify(opts.labels)}.map(l => 'prompt ' + l); state.promptLabels = ${JSON.stringify(opts.labels)};
    state.genSettings = { count: 1, mode: 'IMAGE' }; state.dlNumMap = ${JSON.stringify(opts.numMap || {})};
    state.dlFolder = ''; delete state.dlFolderInfo; state.pace = 'steady'; state.logs = [];
    const URL = ${URL.toString()};
    let scans = 0;
    const gallery = () => (${opts.tiles})(scans);
    self.__names = [];
    chrome.downloads.download = async o => { self.__names.push(o.filename.split('/').pop().replace(/\\.jpg$/, ''));
      Promise.resolve().then(() => pendingDownloadBase && pendingDownloadBase.resolveDone && pendingDownloadBase.resolveDone('complete')); return 1; };
    chrome.scripting.executeScript = async o => {
      const f = o && o.func && o.func.name;
      if (f === 'flowCollectTiles') { if (++scans > 400) dlCancel = true; return [{ result: gallery() }]; }
      return [{ result: undefined }];
    };
    const realDP = downloadPipeline; let run = null;
    downloadPipeline = m => (run = realDP(m));
    await handleDownloadAll({ tabId: 1, flowUrl: 'https://flow.google.com/project/P1', dlQualityImg: '1k', pace: 'steady' });
    await run; downloadPipeline = realDP;
    return JSON.stringify({ names: self.__names, logs: state.logs.map(l => l.msg) });`;
  const img = (id, i) => `{ state: 'complete', key: URL('${id}', 1), top: 0, left: ${i * 200} }`;
  const bad = (anchor, i) => `{ state: 'failed', failKind: 'genuine', key: 'F|' + ${anchor} + '|0', top: 0, left: ${i * 200} }`;

  await section('45 a refused prompt keeps its file name empty in Download later', async () => {
    wipe(); let w = await bootSW();
    let r = JSON.parse(await inSW(w, BULK({ labels: ['1.1', '1.2', '1.3', '1.4', '1.5'],
      tiles: `() => [${img('A', 0)}, ${img('B', 1)}, ${bad("URL('B', 1)", 2)}, ${img('C', 3)}, ${img('D', 4)}]` })));
    T('prompt 1.3 was refused: the next images are still 1.4 and 1.5', r.names.join(',') === '1.1,1.2,1.4,1.5', r.names);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, BULK({ labels: ['1.1', '1.2', '1.3', '1.4'],
      tiles: `() => [${bad("'head'", 0)}, ${img('A', 1)}, ${img('B', 2)}, ${bad("URL('B', 1)", 3)}]` })));
    T('the first and the last prompt were refused: names 1.2 and 1.3', r.names.join(',') === '1.2,1.3', r.names);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, BULK({ labels: ['1.1', '1.2', '1.3', '1.4', '1.5', '1.6'],
      tiles: `() => [${img('A', 0)}, ${bad("URL('A', 1)", 1)}, { state: 'failed', failKind: 'genuine', key: 'F|' + URL('A', 1) + '|1', top: 0, left: 400 }, ${img('B', 3)}, ${img('C', 4)}, ${img('D', 5)}]` })));
    T('two refused in a row: both names stay empty', r.names.join(',') === '1.1,1.4,1.5,1.6', r.names);
  });

  await section('46 the same image is recognised although Flow re-signs its address', async () => {
    wipe(); const w = await bootSW();
    // after a few scans Flow hands out new signed addresses for the same images
    const r = JSON.parse(await inSW(w, BULK({ labels: ['1.1', '1.2', '1.3'],
      tiles: `s => ['A', 'B', 'C'].map((id, i) => ({ state: 'complete', key: URL(id, s > 3 ? 2 : 1), top: 0, left: i * 200 }))` })));
    T('three images, three files, none twice', r.names.join(',') === '1.1,1.2,1.3', r.names);
    T('one id for both addresses of an image', await inSW(w, `return mediaId('${URL('X1', 1)}') === mediaId('${URL('X1', 2)}') && mediaId('${URL('X1', 1)}') === 'X1';`));
    T('old-style addresses keep working', await inSW(w, `return mediaId('https://x.test/img?name=OLD&t=1') === 'OLD';`));
  });

  // The finish check with auto-download OFF. opts: { tiles (array source), prompts, regenTried }
  const REPAIR = opts => `await paceReady;
    state.status = 'running'; state.tabId = 1; state.autoDownload = false; state.pace = 'steady';
    state.prompts = ${JSON.stringify(opts.prompts)}; state.promptLabels = state.prompts.map((_, i) => '1.' + (i + 1));
    state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = []; state.promptMediaMap = {};
    state.regenTried = ${JSON.stringify(opts.regenTried || {})}; state.dlNumMap = {};
    const URL = ${URL.toString()};
    self.__tiles = ${opts.tiles};
    collectTilesNow = async () => self.__tiles.map((t, i) => Object.assign({ top: 0, left: i * 200 }, t));
    waitForQuiet = async () => true;
    self.__zoom = []; setAutoZoom = async (id, f) => { self.__zoom.push(f); };
    self.__regen = [];
    regenPrompt = async (tabId, idx) => { self.__regen.push(idx); self.__tiles.push({ state: 'complete', key: URL('R' + idx + '_' + self.__regen.length, 1) }); return true; };
    await verifyAndRepair(1, false);
    return JSON.stringify({ regen: self.__regen, zoom: self.__zoom, zoomForced: state.zoomForced, logs: state.logs.map(l => l.msg) });`;
  const C = id => `{ state: 'complete', key: URL('${id}', 1) }`;
  const F = `{ state: 'failed', failKind: 'genuine', key: 'F|x|0' }`;

  await section('47 finish check without auto-download: no re-sending on a guess', async () => {
    wipe(); let w = await bootSW();
    let r = JSON.parse(await inSW(w, REPAIR({ prompts: ['a', 'b', 'c', 'd', 'e', 'f'], tiles: `[${C('D')}, ${C('E')}, ${C('F')}]` })));
    T('only part of the gallery can be read: nothing is re-sent, and the log says why',
      r.regen.length === 0 && r.logs.some(m => m.indexOf('could only see') >= 0), [r.regen, r.logs.slice(-2)]);
    T('it zooms the page out to see more of the gallery, and puts the zoom back', r.zoom[0] === 0.33 && r.zoomForced === false, [r.zoom, r.zoomForced]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, REPAIR({ prompts: ['a', 'b', 'c', 'd'],
      tiles: `[${C('OLD1')}, ${C('OLD2')}, ${C('A')}, ${F}, ${C('C')}, ${C('D')}]` })));
    T('older images in the project are left out: exactly the refused prompt is re-sent, once', r.regen.join(',') === '1', [r.regen, r.logs.slice(-3)]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, REPAIR({ prompts: ['a', 'b', 'c', 'd'], regenTried: { 1: 1 },
      tiles: `[${C('A')}, ${F}, ${C('C')}, ${C('D')}, ${F}]` })));
    T('after one re-send FoX cannot tell new images apart: it does not re-send again, and says so',
      r.regen.length === 0 && r.logs.some(m => m.indexOf('cannot tell') >= 0) && !r.logs.some(m => m.indexOf('Verified') === 0), [r.regen, r.logs.slice(-2)]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, REPAIR({ prompts: ['a', 'b', 'c'], tiles: `[${C('A')}, ${C('B')}, ${C('C')}]` })));
    T('everything there: verified, nothing re-sent', r.regen.length === 0 && r.logs.some(m => m.indexOf('Verified') === 0), r.logs.slice(-2));
  });

  await section('48 two tries, then a list of the prompts that were not generated', async () => {
    wipe(); const w = await bootSW();
    // auto-download ON: prompts 1.2 and 1.4 are refused every time; 1.1 and 1.3 are saved
    const r = JSON.parse(await inSW(w, `await paceReady;
      state.status = 'running'; state.tabId = 1; state.autoDownload = true; state.dlQualityImg = '1k'; state.pace = 'steady';
      state.prompts = ['a', 'b', 'c', 'd']; state.promptLabels = ['1.1', '1.2', '1.3', '1.4'];
      state.genSettings = { count: 1, mode: 'IMAGE' }; state.logs = []; state.promptMediaMap = {}; state.regenTried = {};
      state.dlNumMap = { A: 0, C: 2 }; state.dlSavedSlots = { 0: '1.1', 2: '1.3' }; state.dlFolder = 'FoX-T';
      chrome.downloads.search = async () => [];
      collectTilesNow = async () => [{ state: 'complete', key: 'https://x.test/img?name=A' }, { state: 'failed', key: 'F|A|0' },
                                     { state: 'complete', key: 'https://x.test/img?name=C' }, { state: 'failed', key: 'F|C|0' }];
      waitForQuiet = async () => true; downloadPipeline = () => {};
      self.__regen = [];
      regenPrompt = async (tabId, idx) => { self.__regen.push(idx); return true; };
      await verifyAndRepair(1, false);
      return JSON.stringify({ regen: self.__regen, failed: state.failedPrompts, logs: state.logs.map(l => l.msg) });`));
    T('each refused prompt is tried again exactly 2 times', r.regen.filter(i => i === 1).length === 2 && r.regen.filter(i => i === 3).length === 2 && r.regen.length === 4, r.regen);
    T('the prompts that still failed are kept for the panel', JSON.stringify(r.failed) === '[1,3]', r.failed);
    T('the log names them and points to the panel', r.logs.some(m => m.indexOf('could not be generated') >= 0 && m.indexOf('1.2') >= 0 && m.indexOf('1.4') >= 0 && m.indexOf('copy') >= 0), r.logs.slice(-3));
    T('a new run starts with an empty list', await inSW(w, `runAutomation = () => {}; downloadPipeline = () => {}; lastStartAt = 0; loopActive = false;
        await handleStart({ prompts: ['x'], interval: 5, tabId: 1, pace: 'steady' }); return !state.failedPrompts || state.failedPrompts.length === 0;`));
  });
};
