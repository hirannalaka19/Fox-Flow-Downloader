// Engine tests, part 4: "Download later" continues in the folder of the last download and only
// fetches the files that are not there yet.
// (Loaded by engine_test.html; uses the harness globals and section()/wipe() from part 2.)
window.resumeTests = async function () {
  const M = 60000;
  // A finished run in project P1: four images, numbers already bound (dlNumMap), last folder FoX-OLD at 2K.
  // opts: { files: names already in FoX-OLD, quality, flowUrl, numMap, info, rest }
  const RUN = opts => `await paceReady; await initReady;
    state.status = 'completed'; state.tabId = 1; state.genUrl = 'https://flow.google.com/project/P1';
    state.prompts = ['a', 'b', 'c', 'd']; state.promptLabels = []; state.genSettings = { count: 1, mode: 'IMAGE' };
    state.dlNumMap = ${JSON.stringify(opts.numMap || { AAA: 0, BBB: 1, CCC: 2, DDD: 3 })};
    state.dlFolder = 'FoX-OLD'; state.dlQualityImg = '2k'; state.dlQualityVid = '720p'; state.pace = 'steady'; state.logs = [];
    ${opts.info ? 'state.dlFolderInfo = ' + JSON.stringify(opts.info) + ';' : 'delete state.dlFolderInfo;'}
    ${opts.rest ? 'pace.restUntil = Date.now() + ' + opts.rest + ';' : ''}
    const tiles = ['AAA', 'BBB', 'CCC', 'DDD'].map((k, i) => ({ state: 'complete', key: 'https://x.test/img?name=' + k, top: 0, left: i * 200 }));
    const files = ${JSON.stringify(opts.files || [])};
    chrome.downloads.search = async () => files.map((f, i) => ({ id: 900 + i, filename: 'C:\\\\Users\\\\u\\\\Downloads\\\\FoX-OLD\\\\' + f,
                                                                    state: 'complete', exists: true }));
    self.__asked = [];
    let dlSeq = 0;
    chrome.downloads.download = async o => { self.__asked.push(pendingDownloadBase.num);
      Promise.resolve().then(() => pendingDownloadBase && pendingDownloadBase.resolveDone && pendingDownloadBase.resolveDone('complete')); return ++dlSeq; };
    let scans = 0;
    chrome.scripting.executeScript = async o => {
      const f = o && o.func && o.func.name;
      if (f === 'flowCollectTiles') { if (++scans > 80) dlCancel = true; return [{ result: tiles }]; }
      if (f === 'flowDownloadNth') {
        self.__asked.push(pendingDownloadBase.num);
        Promise.resolve().then(() => pendingDownloadBase && pendingDownloadBase.resolveDone && pendingDownloadBase.resolveDone('complete'));
        return [{ result: { success: true } }];
      }
      return [{ result: undefined }];
    };
    const realDP = downloadPipeline; let run = null;
    downloadPipeline = m => (run = realDP(m));
    self.__t0 = Date.now();
    self.__r = await handleDownloadAll({ tabId: 1, flowUrl: '${opts.flowUrl || 'https://flow.google.com/project/P1'}',
                                         dlQualityImg: '${opts.quality || '2k'}', dlQualityVid: '720p', pace: 'steady' });
    await run; downloadPipeline = realDP;
    return JSON.stringify({ asked: self.__asked, folder: state.dlFolder, took: Date.now() - self.__t0,
                            saved: Object.keys(state.dlSavedSlots || {}).length, info: state.dlFolderInfo,
                            logs: state.logs.map(l => l.msg) });`;

  await section('44 Download later continues where it stopped', async () => {
    wipe(); let w = await bootSW();
    let r = JSON.parse(await inSW(w, RUN({ files: ['1.1.jpg', '2.1.jpg'] })));
    T('same project and quality: the old folder is used again', r.folder === 'FoX-OLD', r.folder);
    T('only the files that are not in the folder are asked for', r.asked.join(',') === '3.1,4.1', r.asked);
    T('the log says how many were already there', r.logs.some(m => m.indexOf('2 files already') >= 0 && m.indexOf('FoX-OLD') >= 0), r.logs);
    T('all four count as saved at the end', r.saved === 4, r.saved);
    T('the folder is remembered with its project and quality', r.info && r.info.folder === 'FoX-OLD' && r.info.img === '2k' && !!r.info.project, r.info);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RUN({ files: ['1.1.jpg', '2.1.jpg'], numMap: {} })));
    T('numbers not known yet (no number map): still only the missing ones', r.asked.join(',') === '3.1,4.1', r.asked);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RUN({ files: ['1.1.jpg', '2.1.jpg', '3.1.jpg', '4.1.jpg'], rest: 60 * M })));
    T('nothing missing: no request at all, and it does not wait out a rest just to skip files',
      r.asked.length === 0 && r.took < 10 * M && r.saved === 4, [r.asked, r.took / M, r.saved]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RUN({ files: ['1.1.jpg', '2.1.jpg'], quality: '4k' })));
    T('another quality: a new folder, every file is fetched', r.folder !== 'FoX-OLD' && r.asked.length === 4, [r.folder, r.asked]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RUN({ files: ['1.1.jpg', '2.1.jpg'], flowUrl: 'https://flow.google.com/project/P2' })));
    T('another project: a new folder, every file is fetched', r.folder !== 'FoX-OLD' && r.asked.length === 4, [r.folder, r.asked]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RUN({ files: ['1.1.jpg'], info: { folder: 'FoX-OLD', project: 'flow.google.com/project/p1-other', img: '2k', vid: '720p' } })));
    T('the remembered folder belongs to another project: a new folder', r.folder !== 'FoX-OLD' && r.asked.length === 4, [r.folder, r.asked]);

    wipe(); w = await bootSW();
    r = JSON.parse(await inSW(w, RUN({ files: [] })));
    T('folder known but empty (files deleted): same folder, everything fetched', r.folder === 'FoX-OLD' && r.asked.length === 4, [r.folder, r.asked]);
  });
};
