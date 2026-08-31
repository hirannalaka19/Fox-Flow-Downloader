// FoX Google Flow Easy — Background Service Worker

// SW yüklenme damgası — her SW örneği benzersiz bir id ile bir kez loglar.
// Konsolda iki FARKLI id görürsen iki SW örneği var demektir (reload sırasında
// eski+yeni birlikte yaşamış). Yeni kodun aktif olduğunu da bu satır doğrular.
const SW_ID = Math.random().toString(36).slice(2, 7);
const AF_BUILD = 'finish-verify-v124'; // start/bulk loglarına yazılır → LevelDB'den aktif sürüm doğrulanabilir
console.log('[FoX] SW yüklendi — build:' + AF_BUILD + ' | SW_ID=' + SW_ID);

// Side panel SEKMEYE ÖZEL: ikona hangi sekmede tıklandıysa panel YALNIZ o sekmede açılır;
// başka sekmeye geçince Chrome paneli otomatik gizler, o sekmeye dönünce geri getirir.
// Mekanizma: global (tabId'siz) panel DEVRE DIŞI bırakılır; ikon tıklanınca panel yalnız
// o sekme için etkinleştirilip açılır. openPanelOnActionClick KAPALI olmalı ki tıklama
// action.onClicked'e düşsün (açıkken onClicked hiç tetiklenmez). Otomasyona etkisi YOK:
// üretim/indirme background SW'de sabit state.tabId ile yürür, panelin görünürlüğünden bağımsız.
// EDGE İSTİSNASI: Edge, chrome.sidePanel API'sini destekler AMA sekmeye-özel paneli
// Chrome gibi yönetmez — panelin açıldığı sekmeye GERİ DÖNÜLDÜĞÜNDE panel GERİ GELMİYOR
// (kullanıcı bildirdi, bilinen davranış farkı). Edge'de eski GLOBAL davranışa dönülür:
// ikona tıklayınca panel açılır ve tüm sekmelerde görünür kalır (v92 ve öncesi davranış).
const IS_EDGE = typeof navigator !== 'undefined' && /Edg\//.test(navigator.userAgent || '');
if (IS_EDGE) {
  try { chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); } catch (_) {}
} else {
try { chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }); } catch (_) {}
try { chrome.sidePanel.setOptions({ enabled: false }); } catch (_) {} // global panel kapalı (yalnız varsayılanı değiştirir, sekmeye-özel ayarları EZMEZ)
chrome.action.onClicked.addListener((tab) => {
  // KRİTİK: open() KULLANICI JESTİ gerektirir ve jest `await` SONRASINDA KAYBOLUR
  // (v93'te await'li hali yüzünden panel HİÇ açılmıyordu). Bu yüzden iki çağrı da
  // AYNI SENKRON task içinde yapılır; Chrome API çağrılarını gönderim sırasıyla işler
  // (önce setOptions uygulanır, sonra open çalışır) → yarış yok, jest korunur.
  try {
    chrome.sidePanel.setOptions({ tabId: tab.id, path: 'sidepanel/sidepanel.html', enabled: true })
      .catch(e => console.warn('[FoX] side panel setOptions:', e && e.message));
    chrome.sidePanel.open({ tabId: tab.id })
      .catch(e => console.warn('[FoX] side panel açılamadı:', e && e.message));
  } catch (e) { console.warn('[FoX] side panel açılamadı:', e && e.message); }
});
} // IS_EDGE else sonu — Chrome'a özel sekme-bazlı panel bloğu

// FLOW YÜKLEME LİMİTİ: Flow tek seçimde en çok ~20 görsel kabul ediyor (fazlası
// "N görsel yüklenemedi" uyarısı verir). Bu yüzden referanslar 20'ŞERLİ PARTİLER
// halinde yüklenir: bir prompt'a gelindiğinde ait olduğu 20'lik parti henüz
// yüklenmediyse yalnız o parti yüklenir (sonraki parti, akış oraya gelince).
const REF_BATCH = 20;
// v121: Kareler yolunda kart henüz hazır değilse (Flow dosyayı hâlâ işliyorsa) promptu
// karesiz göndermeden önce kaç kez ve ne kadar aralıkla yeniden denenir (en fazla ~36 sn).
const FRAME_RETRY = 3;
const FRAME_WAIT  = 12000;

// BEKLEME YAYILMASI: promptlar arası bekleme SABİT olursa gönderimler makinemsi bir
// ritim üretir (her seferinde tam n sn) — otomasyon için en kolay okunan imza budur.
// Her prompt için aralıktan yeni bir saniye seçilir: [n, n+INTERVAL_SPREAD].
// Varsayılan n=5 → 5-15 sn. Panel de bu aralığı gösterir (folds.js sumTiming).
const INTERVAL_SPREAD = 10;

let state = {
  status: 'idle', prompts: [], currentIndex: 0,
  interval: 90, tabId: null, currentUsage: 0, currentPrompt: '',
  refImages: [], autoDownload: false, dlQualityImg: '1k', dlQualityVid: '720p',
  staged: false,   // true = refs+prompt hazır, sadece gönderi bekleniyor
  dlIndex: 0,      // sıralı indirme: indirilecek bir sonraki tile (en eski = 0)
  autoDlActive: false, // oto indirme pipeline'ı aktif mi → sidepanel "Oto indirmeyi durdur" butonu
  prevZoom: 1,         // oto indirme açıkken zoom %33'e çekilir; bitince bu değere döner
  zoomForced: false    // zoom %33'e zorlandı mı (çıkışta geri almak için bayrak)
};

// ── UI kilidi ──────────────────────────────────────────
// Üretim (picker/prompt/gönder) ve indirme (sağ tık menüsü) aynı sekmede
// çalıştığından çakışmasınlar. Üretim her zaman öncelikli: kilidi uzun süre
// bekler. İndirme kilidi yalnızca kısa DOM etkileşimi (sağ tık → menü) için
// tutar, upscale/indirme beklemesi sırasında BIRAKIR → üretim hiç durmaz.
let uiLock = false;
let uiPriorityPending = 0; // >0: ÜRETİM (otomasyon) kilidi bekliyor/tutuyor → indirme yol verir
// priority=true (üretim): hemen sıraya girer, indirmenin önüne geçer.
// priority=false (indirme): üretim beklerken/ tutarken kilidi ALMAZ → yalnızca promptlar
//   arası boşlukta çalışır. Böylece indirme, prompt göndermeyi ASLA bekletmez (bağımsız his).
async function acquireUi(maxWaitMs, priority) {
  if (priority) uiPriorityPending++;
  const start = Date.now();
  while (uiLock || (!priority && uiPriorityPending > 0)) {
    if (Date.now() - start > maxWaitMs) { if (priority) uiPriorityPending--; return false; }
    await sleep(120);
  }
  uiLock = true;
  return true;
}
function releaseUi(priority) { uiLock = false; if (priority) uiPriorityPending--; }
async function withUi(fn) {
  const ok = await acquireUi(600000, true); // ÜRETİM = öncelikli; indirme buna yol verir
  // ok=false (zaman aşımı): acquireUi sayacı ZATEN azalttı ve kilit BİZDE DEĞİL →
  // releaseUi çağırmak sayacı ikinci kez azaltıp (negatif) başkasının kilidini de
  // yanlışlıkla açardı. fn yine çalışır (eski davranış) ama muhasebe bozulmaz.
  try { return await fn(); } finally { if (ok) releaseUi(true); }
}

// ── Sıralı indirme durumu ──────────────────────────────
let dlLoopActive = false;
let dlCancel = false; // "Sonradan indir" (manuel) iptal bayrağı → pipeline döngüsü kontrol eder
let dlRunToken = 0;   // her pipeline başlangıcında artar; eski (takılı) döngü token uyuşmazsa çıkar
                      // → Durdur sonrası zorla sıfırlama + yeniden başlatmada ÇİFT DÖNGÜ olmaz

// SW başlangıç init'i (state'i depodan yükler) bir promise olarak açılır. Manuel indirme
// başlamadan ÖNCE bunu bekleriz → soğuk başlangıçta state (refImages/ayarlar) yüklenmeden
// pipeline başlamaz ve init ile pipeline ARASINDA state-ezme yarışı olmaz ("Durdur" çıkmama).
let resolveInit;
const initReady = new Promise(r => { resolveInit = r; });

// Flow sekmesi şu an kullanıcıya görünür (render ediliyor) mu?
// Chrome arka plandaki/üstü kapalı/küçültülmüş sekmeleri render etmeyi durdurur;
// o sırada getBoundingClientRect/elementFromPoint bozulur → indirme imleci yanlış
// tile'a kayıp AYNI görseli tekrar indirebilir. 'hidden' ise indirmeyi duraklatırız.
async function isFlowVisible() {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: state.tabId }, world: 'MAIN',
      func: () => document.visibilityState
    });
    return res?.[0]?.result || 'visible';
  } catch (_) {
    return 'visible'; // okunamadıysa eski davranışı koru (engelleme)
  }
}
// onDeterminingFilename sırasında dosyayı yeniden adlandırmak için.
// Yalnızca biz indirme tetiklerken set edilir (Flow indirmeleri tek tek bizden).
let pendingDownloadBase = null; // { folder, num, isVideo, id, resolveDone }

// Her YENİ akış için benzersiz klasör adı (tarih + saat). Duraklat/devam
// aynı state.dlFolder'ı korur; durdurup yeni akış başlatınca yenisi üretilir.
function makeDownloadFolder() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `FoX-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
         `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

// Flow proje URL'ini normalize et (query/hash/sondaki slash at) → aynı proje mi karşılaştırması.
function projectKey(url) {
  if (!url) return '';
  return String(url).split('?')[0].split('#')[0].replace(/\/+$/, '').toLowerCase();
}

function imgToken(q) { return q === '2k' ? '2k' : q === '4k' ? '4k' : '1k'; }
function vidToken(q) {
  return q === '270p' ? '270' : q === '1080p' ? '1080' : q === '4k-v' ? '4k' : '720';
}

function guessExt(item, isVideo) {
  const fn = (item.filename || '').toLowerCase();
  const m = fn.match(/\.([a-z0-9]{2,4})$/);
  if (m) return m[1];
  const mime = (item.mime || '').toLowerCase();
  if (mime.includes('mp4'))  return 'mp4';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('quicktime') || mime.includes('mov')) return 'mov';
  if (mime.includes('png'))  return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  return isVideo ? 'mp4' : 'jpg';
}

// Flow indirmeyi başlattığında dosya adını FoX-YYYYMMDD-HHMMSS/1.1.ext yap.
// KRİTİK: ADLANDIRILMIŞ fonksiyon + TEK SEFER kayıt. onDeterminingFilename eklenti başına
// SADECE BİR dinleyiciye izin verir; service worker uyanınca üst-seviye kod yeniden çalışıp
// addListener'ı TEKRAR çağırınca "at most one listener" hatası çıkıyor ve dinleyici BOZUK
// duruma düşüyordu → dosyalar UUID adıyla klasör DIŞINA iniyordu (download({filename}) bile
// ezilir). globalThis bayrağı + try/catch ile yalnız bir kez, güvenle kaydediyoruz.
// Hangi indirme BİZE ait? Flow SAYFASI labs.google'da; ama medya DOSYASI bir Google
// CDN'inden (googleusercontent / googleapis / gstatic ...) servis edilir ve Chrome,
// sayfanın başlattığı indirmede referrer'ı çoğu zaman kırpar. Yalnızca "labs.google"
// aramak bu yüzden Flow'un ⋮ menüsünden inen HER dosyayı kaçırıyordu (2K/4K görseller
// ve videolar) → o dosyalar ORİJİNAL adıyla ve klasör DIŞINA iniyordu. Host'u düzgün
// (blob: URL'in içindeki origin dahil) karşılaştırmak bunu çözer; alakasız indirmelere
// yine dokunulmaz.
const FLOW_HOST_RE =
  /(^|\.)(google|google\.com|googleusercontent\.com|googleapis\.com|ggpht\.com|gstatic\.com|googlevideo\.com)$/;

function dlHost(u) {
  try {
    let x = String(u || '');
    if (!x) return '';
    if (/^blob:/i.test(x)) x = x.slice(5);   // blob:https://labs.google/<uuid>
    return new URL(x).hostname.toLowerCase();
  } catch (_) { return ''; }
}

// Path/URL basename without needing a backslash literal in a regex.
function baseName(p) {
  const x = String(p || '');
  const i = Math.max(x.lastIndexOf('/'), x.lastIndexOf(String.fromCharCode(92)));
  return i >= 0 ? x.slice(i + 1) : x;
}

// TYPE GATE. Another extension on this machine (a batch narrator) downloads
// .wav files numbered 1.1, 1.2 — exactly like ours. Host checks alone cannot
// tell those apart from a Flow image, so anything that is clearly not picture
// or video is refused outright and left to whoever it belongs to.
const AUDIO_RE = /[.](wav|mp3|m4a|aac|ogg|oga|opus|flac|aiff?|wma)([?#]|$)/i;
const DOC_RE   = /[.](pdf|zip|rar|7z|gz|tar|exe|msi|dmg|txt|csv|json|xml|srt|vtt|docx?|xlsx?|pptx?)([?#]|$)/i;
const IMG_RE   = /[.](jpe?g|png|webp|gif|avif|bmp|tiff?)([?#]|$)/i;
const VID_RE   = /[.](mp4|webm|mov|m4v|mkv)([?#]|$)/i;

function isClaimableMedia(item) {
  const mime = (item.mime || '').toLowerCase();
  if (mime.startsWith('audio/') || mime.startsWith('text/')) return false;
  // Each field is tested on its own: joining them into one string would put a
  // space after the extension and defeat the end-of-string anchor, letting a
  // plain "a.zip" through.
  const parts = [baseName(item.filename), item.url || '', item.finalUrl || ''];
  for (let i = 0; i < parts.length; i++) {
    const v = parts[i];
    if (v && (AUDIO_RE.test(v) || DOC_RE.test(v))) return false;
  }
  return true;
}

// Recognisably a picture (or video) by type or extension.
function looksLikeImage(item) {
  const mime = (item.mime || '').toLowerCase();
  if (mime.startsWith('image/') || mime.startsWith('video/')) return true;
  const nm = baseName(item.filename);
  return IMG_RE.test(nm) || VID_RE.test(nm);
}

function isFlowDownload(item) {
  const hosts = [item.url, item.finalUrl, item.referrer].map(dlHost).filter(Boolean);
  if (hosts.some(h => FLOW_HOST_RE.test(h))) return true;
  if (hosts.length) return false;          // a host we do not recognise → not ours
  // No host at all (a data: URL). Claim it only when it is recognisably a
  // picture; a typeless mystery file belongs to whoever made it.
  return looksLikeImage(item);
}

function afDetermineFilename(item, suggest) {
  if (pendingDownloadBase) {
    // GÜVENLİK: pendingDownloadBase set iken (biz bir Flow dosyası bekliyoruz) kullanıcı Flow
    // DIŞI bir şey indirirse onu KAÇIRMA/numaralama. Karar isFlowDownload() ile host bazında
    // verilir (yukarı bak). Aksi halde DOKUNMA (suggest()) → kullanıcının alakasız indirmesi
    // normal Downloads'a iner, pendingDownloadBase TÜKENMEZ → bizim Flow dosyamız sonra
    // geldiğinde doğru numarayı alır.
    if (isClaimableMedia(item) && isFlowDownload(item)) {
      pendingDownloadBase.id   = item.id;
      const ext  = guessExt(item, pendingDownloadBase.isVideo);
      const name = `${pendingDownloadBase.folder}/${pendingDownloadBase.num}.${ext}`;
      pendingDownloadBase.want = name;   // checked in onChanged to catch an override
      console.log('[FoX][DL] adlandırıldı →', name, '| host:', dlHost(item.url) || '(yok)');
      suggest({ filename: name, conflictAction: 'uniquify' });
      return;
    }
    console.log('[FoX][DL] bize ait değil, dokunulmadı | host:', dlHost(item.url) || '(yok)',
                '| tür:', (item.mime || '?'), '| ad:', baseName(item.filename));
    suggest();
    return;
  }
  // GÜVENLİK AĞI — SADECE: (a) AKTİF bir indirme pipeline'ı çalışıyorken VE (b) indirme
  // gerçekten FLOW SAYFASINDAN geliyorsa (referrer labs.google/flow.google). Bu, menü
  // yolundan geç inen 2K/4K upscale dosyasını klasöre alır. KULLANICININ BAŞKA İNDİRMELERİNE
  // ASLA DOKUNMAZ. (ESKİ HATA: `state.autoDownload` kalıcı true olduğundan, oto indirme bir
  // kez açıldıysa FoX çalışmasa bile kullanıcının TÜM indirmeleri FoX klasörüne
  // kaçırılıyordu. `state.autoDownload` koşuldan çıkarıldı + Flow-referrer kontrolü eklendi.)
  if (dlLoopActive && state.dlFolder) {
    if (isClaimableMedia(item) && isFlowDownload(item)) {
      const ext  = guessExt(item, false);
      const base = (item.filename || 'extra').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') || 'extra';
      suggest({ filename: `${state.dlFolder}/extra_${base}.${ext}`, conflictAction: 'uniquify' });
      return;
    }
  }
  suggest();
}
// TEK SEFER kayıt: SW uyanışında üst-seviye kod yeniden çalışsa bile dinleyici BİR KEZ eklenir
// (çift kayıt = "at most one listener" hatası = bozuk isimlendirme). globalThis SW örneği
// boyunca yaşar; hasListener ek güvence.
// ARM ONLY WHILE DOWNLOADING. Measured in Chromium: an extension that merely
// HAS an onDeterminingFilename listener destroys other extensions' filenames,
// even when it answers with a bare suggest() meaning "no opinion" — the file
// falls back to the browser default name. Two extensions listening permanently
// therefore break each other's naming both ways. The cure is not a politer
// answer; it is to not be a determiner at all unless we are downloading right
// now. Outside our own download window Chrome does not consult us, so whoever
// owns that file names it unopposed.
function armFilenameListener() {
  try {
    if (!chrome.downloads.onDeterminingFilename.hasListener(afDetermineFilename)) {
      chrome.downloads.onDeterminingFilename.addListener(afDetermineFilename);
    }
    globalThis.__afDlListenerAdded = true;
  } catch (e) { console.warn('[FoX] onDeterminingFilename arm hatası:', e && e.message); }
}

function disarmFilenameListener() {
  try {
    if (chrome.downloads.onDeterminingFilename.hasListener(afDetermineFilename)) {
      chrome.downloads.onDeterminingFilename.removeListener(afDetermineFilename);
    }
  } catch (e) { console.warn('[FoX] onDeterminingFilename disarm hatası:', e && e.message); }
  globalThis.__afDlListenerAdded = false;
}

// Terminal states seen BEFORE we learned our download id. chrome.downloads
// .download() resolves asynchronously and a cached/small image can finish
// before that promise settles; the id-less window used to be covered by the
// always-on filename listener (which set the id early). Now that the listener
// is only armed for menu downloads, the completion is remembered here instead —
// otherwise the pipeline waits out its whole timeout for a file that already
// landed, which looks exactly like "downloads stopped working".
const earlyDownloadStates = new Map();   // downloadId -> 'complete' | 'interrupted'

function noteDownloadId(id) {
  if (typeof id !== 'number' || !pendingDownloadBase) return;
  if (pendingDownloadBase.id == null) pendingDownloadBase.id = id;
  if (pendingDownloadBase.id !== id) return;
  const early = earlyDownloadStates.get(id);
  if (early) {
    earlyDownloadStates.delete(id);
    console.log('[FoX][DL] erken biten indirme yakalandı:', id, early);
    if (pendingDownloadBase.resolveDone) pendingDownloadBase.resolveDone(early);
  }
}

// Learn our download id as soon as the download exists — before any state
// change can arrive. Passive: onCreated has no say in filenames, so this cannot
// clash with another extension.
chrome.downloads.onCreated.addListener((item) => {
  if (!pendingDownloadBase || pendingDownloadBase.id != null || !item) return;
  const want = pendingDownloadBase.directUrl;
  if (want) {                                   // direct path: exact URL match
    if (item.url === want) noteDownloadId(item.id);
    return;
  }
  // Menu path: Flow starts the download, so match on origin and type. This is a
  // backstop — the filename listener normally sets the id first.
  if (isClaimableMedia(item) && isFlowDownload(item)) noteDownloadId(item.id);
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!pendingDownloadBase) return;
  // Chrome allows only ONE winner for a filename: when two extensions both
  // suggest one, the most recently installed extension wins and the other is
  // silently ignored. Detect that and put it in the log, so a run that quietly
  // produces wrongly-named files explains itself.
  if (delta.filename && delta.filename.current && pendingDownloadBase.want) {
    const got  = baseName(delta.filename.current);
    const want = baseName(pendingDownloadBase.want);
    if (got && want && got !== want) {
      console.warn('[FoX][DL] adlandırma EZİLDİ | istenen:', want, '| inen:', got);
      try {
        logEvent('download', 'Naming overridden by another extension: wanted "' +
                 want + '", file saved as "' + got + '". Only one extension can name ' +
                 'a download; Chrome gives it to the most recently installed one.');
      } catch (_) {}
    }
  }
  if (pendingDownloadBase.id == null) {
    // Our id is not known yet: bank any terminal state so it is not lost.
    if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
      earlyDownloadStates.set(delta.id, delta.state.current);
      if (earlyDownloadStates.size > 20) {
        earlyDownloadStates.delete(earlyDownloadStates.keys().next().value);
      }
    }
    return;
  }
  if (delta.id !== pendingDownloadBase.id) return;
  if (delta.state && delta.state.current === 'complete' && pendingDownloadBase.resolveDone) {
    pendingDownloadBase.resolveDone('complete');
  } else if (delta.state && delta.state.current === 'interrupted' && pendingDownloadBase.resolveDone) {
    pendingDownloadBase.resolveDone('interrupted');
  }
});

// ── Messages ───────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.action) {
    case 'start':
      handleStart(msg);
      sendResponse({ success: true });
      return false;
    case 'pause':    handlePause().then(sendResponse);  return true;
    case 'resume':   handleResume().then(sendResponse); return true;
    case 'stop':     handleStop().then(sendResponse);   return true;
    case 'getState': sendResponse({ ...state });        return false;
    case 'readGenOptions':
      handleReadGenOptions(msg).then(sendResponse).catch(e => sendResponse({ success: false, error: e.message }));
      return true;
    case 'downloadAll':
      handleDownloadAll(msg).then(sendResponse).catch(e => sendResponse({ success: false, error: e.message }));
      return true;
    case 'cancelDownloadAll':
      dlCancel = true; // pipeline döngüsü bir sonraki kontrolde durur
      // GÜVENCE: pipeline uzun bir await'te (örn. video dosya beklemesi) takılıysa
      // dlCancel'i hemen görmeyebilir → kullanıcı ne durdurabilir ne yeniden başlatabilir
      // (buton "Durdur"da kalır, yeni indirme 'busy' döner). Kısa süre sonra durumu ZORLA
      // sıfırla: buton "Sonradan indir"e döner, yeniden başlatma serbest kalır. Takılı eski
      // döngü await'ten dönünce dlCancel ile zaten çıkar.
      setTimeout(() => {
        if (dlCancel) {
          dlRunToken++;            // takılı döngü (auto/manuel) token uyuşmazlığından çıksın
          dlLoopActive = false;
          disarmFilenameListener();  // stop naming other extensions' downloads
          state.bulkDownloading = false;
          restoreZoomIfForced();  // takılı pipeline finally'ye ulaşamasa da zoom'u geri al
          try { persist(); broadcast(); } catch (_) {}
          console.log('[FoX][DL] cancelDownloadAll → durum zorla sıfırlandı');
        }
      }, 1500);
      sendResponse({ success: true });
      return false;
    case 'stopAutoDownload':
      // OTO indirmeyi manuel durdur. Üretim bitince Durdur/Duraklat butonu "Başlat"a döner
      // ve oto indirme pipeline'ı (grace/lingering) durdurulamaz hale geliyordu. Bu mesaj:
      // autoDownload=false → "güvence: durmuşsa yeniden başlat" tetiklenmez; dlCancel=true →
      // pipeline bir sonraki kontrolde / uzun await dönüşünde HEMEN çıkar.
      state.autoDownload = false;
      dlCancel = true;
      setTimeout(() => { // uzun await'te (video/upscale dosya beklemesi ~dk) takılıysa zorla sıfırla
        if (dlCancel) {
          dlRunToken++;
          dlLoopActive = false;
          disarmFilenameListener();  // stop naming other extensions' downloads
          state.autoDlActive = false;
          state.bulkDownloading = false;
          restoreZoomIfForced();
          try { persist(); broadcast(); } catch (_) {}
          console.log('[FoX][DL] stopAutoDownload → durum zorla sıfırlandı');
        }
      }, 1500);
      persist(); broadcast();
      sendResponse({ success: true });
      return false;
    case 'galleryExclude':
      if (!state.galleryExcluded) state.galleryExcluded = {};
      if (msg.exclude) state.galleryExcluded[msg.idx] = true; else delete state.galleryExcluded[msg.idx];
      (state.gallery || []).forEach(g => g && (g.outputs || []).forEach(o => {
        if (o && o.idx === msg.idx) o.excluded = !!msg.exclude;
      }));
      persist(); broadcast();
      sendResponse({ success: true });
      return false;
    case 'clearLogs':
      state.logs = []; broadcast();
      sendResponse({ success: true });
      return false;
    case 'clearQueue':
      // Kuyruk sekmesindeki "Temizle" butonu: prompt kuyruğunu sıfırlar. Akış ÇALIŞIRKEN
      // izin verilmez (üretim state.prompts üzerinden yürür — silinirse akış bozulur).
      if (state.status === 'running' || state.status === 'paused') {
        sendResponse({ success: false, error: 'running' });
        return false;
      }
      state.prompts = [];
      state.currentIndex = 0;
      state.currentPrompt = '';
      state.skippedPrompts = {};
      state.status = 'idle';
      persist(); broadcast();
      sendResponse({ success: true });
      return false;
  }
});

// Sidepanel'in çağırdığı: Flow sekmesinden üretim seçeneklerini (mode/model/oran/adet) oku
async function handleReadGenOptions(msg) {
  const tabId = msg.tabId;
  if (!tabId) return { success: false, error: 'no_tab' };
  try {
    // Önce ajan modunu kapat (panel/komposizör normal moda gelsin), sonra oku
    await withUi(() => runFunc(tabId, ensureNormalModeOnFlow));
    const r = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: readFlowGenOptionsAll
    });
    return r?.[0]?.result || { success: false, error: 'no_result' };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  // af-resume: hata/SW ölümü sonrası kurtarma. af-next: eski sürümden kalan alarm.
  if (alarm.name === 'af-resume' || alarm.name === 'af-next') {
    if (state.status === 'running') runAutomation();
  }
});

// ── Start referansları IDB'den okuma ───────────────────
// Panel, BÜYÜK referans yüklerini (chrome.runtime mesaj sınırını aşanlar) 'afStartRefs'
// anahtarıyla IDB'ye yazar ve payload'da refsFromIdb bayrağını gönderir. SW aynı origin
// olduğundan panelin IDB'sini (autoflow-refs/kv) doğrudan okur. Adlar panelinkiyle
// çakışmasın diye af öneki kullanıldı (SW'de başka IDB kodu yok).
function afIdbOpen() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('autoflow-refs', 1);
    r.onupgradeneeded = () => { const db = r.result; if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv'); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function afIdbGet(key) {
  return afIdbOpen().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const rq = tx.objectStore('kv').get(key);
    rq.onsuccess = () => { db.close(); resolve(rq.result); };
    rq.onerror = () => { db.close(); reject(rq.error); };
  }));
}

// ── Start ──────────────────────────────────────────────
// Yinelenen 'start' koruması. MV3 cold-start yüzünden sidepanel 'start' mesajını
// + retry'ı işlerken handleStart ÇOK KISA aralıkla iki kez tetiklenebiliyor. İki
// çağrı arasında await (persist + sleep 500) boşluğu olduğu için loopActive guard'ı
// bunu kaçırıyor → İKİ runAutomation döngüsü paralel koşuyor (çift upload + bozuk
// seçim). Burada hem zaten çalışan döngüyü hem de sub-saniye retry burst'ünü eleriz.
let lastStartAt = 0;
async function handleStart(msg) {
  // SOĞUK BAŞLANGIÇ YARIŞI (Chrome'da "ilk Başlat çalışmıyor, ikinci tıklama gerekiyor"):
  // SW uykudan 'start' mesajıyla uyanınca alttaki init IIFE'si storage'dan ESKİ state'i
  // async okur; beklenmezse handleStart'ın kurduğu 'running' state, okuma bitince eski
  // 'idle' state ile EZİLİR (veya running→idle zorlaması yer) ve akış sessizce ölür.
  // handleDownloadAll gibi burada da init'in bitmesini bekle → yarış tamamen kapanır.
  await initReady;
  const now = Date.now();
  console.log('[FoX] handleStart çağrıldı | SW_ID=' + SW_ID +
    ' | loopActive=' + loopActive + ' | Δ=' + (now - lastStartAt) + 'ms');
  if (loopActive || (now - lastStartAt) < 1500) {
    logEvent('start', 'Duplicate start ignored (SW_ID=' + SW_ID +
      ', loopActive=' + loopActive + ', Δ=' + (now - lastStartAt) + 'ms)');
    return;
  }
  lastStartAt = now;
  chrome.alarms.clear('af-next');
  chrome.alarms.clear('af-resume');
  // Büyük referans yükü IDB üzerinden geldiyse mesajdaki boş listeleri IDB'dekiyle doldur
  if (msg.refsFromIdb) {
    try {
      const refs = await afIdbGet('afStartRefs');
      if (Array.isArray(refs) && refs.length) { msg.refImagesAll = refs; msg.refImages = refs; }
      console.log('[FoX] start referansları IDB\'den yüklendi:', Array.isArray(refs) ? refs.length : 0);
    } catch (e) {
      console.warn('[FoX] afStartRefs IDB okunamadı:', e && e.message);
    }
  }
  state = {
    status: 'running', prompts: msg.prompts, currentIndex: 0,
    // Per-prompt file names taken from "1.1 || ..." lines in the prompt box.
    // Empty string at an index = number that prompt by its position instead.
    promptLabels: Array.isArray(msg.promptLabels) ? msg.promptLabels : [],
    // ── Run clock (drives the elapsed/remaining readout in the panel) ──
    startedAt:  Date.now(),
    finishedAt: null,
    pausedMs:   0,     // total time spent paused, excluded from elapsed
    pausedAt:   null,  // set while paused
    dlTimes:    [],    // completion time of each downloaded file (rolling window).
                       // Measuring finished FILES means the estimate covers
                       // generation and download together, which is what the
                       // user actually waits for.
    interval: msg.interval, tabId: msg.tabId,
    genUrl: msg.flowUrl || '', // üretim hangi projede yapıldı → "Sonradan indir" numarası için
    currentUsage: msg.currentUsage || 0, currentPrompt: msg.prompts[0] || '',
    refImages:    msg.refImagesAll || msg.refImages || [],
    refMode:      msg.refMode      || 'shared',
    promptRefNames: msg.promptRefNames || [], // prompt başına eklenecek dosya adları
    // v119: görselin Flow'da NASIL kullanılacağı.
    //   'ingredients' → Malzemeler sekmesi, kompozisyondaki "+" ile prompt'a referans
    //                   olarak eklenir (v115'ten beri çalışan, kanıtlı yol).
    //   'start'|'chain'|'pairs' → Kareler sekmesi; promptRefNames[i][0] BAŞLANGIÇ,
    //                   [1] (varsa) BİTİŞ karesi olarak yuvalara yerleştirilir.
    // Alan yoksa (Control akışı, eski panel) 'ingredients' → davranış birebir eskisi.
    frameMode:    msg.frameMode    || 'ingredients',
    autoDownload: msg.autoDownload || false,
    dlQualityImg: msg.dlQualityImg || '1k',
    dlQualityVid: msg.dlQualityVid || '720p',
    videoOnly:    !!msg.videoOnly, // VİDEO üretimi → indirmede YALNIZ videolar iner (referans görseller değil)
    staged: false,
    refsUploaded: false,
    uploadedRefNames: {}, // 20'şerli parti yükleme: Flow'a yüklenmiş referans dosya adları (parti tekrar yüklenmesin)
    agentHandled: false, // ajan modu akış başında bir kez kapatılır
    genSettings: msg.genSettings || null, // mode/model/oran/adet — akış başında Flow'a uygulanır
    genApplied: false,
    dlDoneKeys: {},   // indirilen tile kimlikleri (görsel URL'i) — KİMLİK-BAZLI dedup:
                      // aynı görsel iki kez inmez, atlanan tekrar denenebilir.
    dlFailedKeys: {}, // kalıcı atlanan tile kimlikleri (failed/indirilemeyen) — numara slotu TÜKETİR
    dlRefKeys: {},    // REFERANS tile kimlikleri → indirilmez + ASLA tekrar denenmez + numara slotu TÜKETMEZ
    dlNumMap: {},     // v108: medya kimliği (?name=) → verilen numara slotu (useIdx). Her indirme
                      // buraya yazar; "Sonradan indir" AYNI projede aynı medyayı AYNI numarayla indirir
                      // (oto 1,2,3,5 verdiyse manuel de 1,2,3,5 verir — canlı konum sayımına düşmez)
    promptMediaMap: {}, // v114 KESİN NUMARA: üretim API yanıtından (video:batchAsyncGenerate*)
                      // yakalanan uuid → prompt indeksi. Tile'ın ?name= kimliği burada varsa numara
                      // DOĞRUDAN prompt indeksinden gelir (DOM sayımı/hata kartı tespiti gereksiz;
                      // üretilemeyen prompt hiç medya üretmediğinden boşluğu YAPISAL olarak korunur)
    promptSentAt: {}, // v114: promptIdx → gönderim zamanı (Date.now) — API yanıtı zamanla eşlenir
    refIdMap: (state && state.refIdMap) || {}, // v107: KALICI referans medya kimlikleri (?name=) —
                      // akışlar arası taşınır; aynı projedeki eski referanslar da tanınır
    dlBaseline: null, // ilk inen görselden önceki failed sayısı (leading-baseline → ilk inen 0001)
    dlDone: 0,   // gerçekten inen dosya sayısı (yalnızca bilgi/log)
    // ── v124 BİTİRME DOĞRULAMASI (onarım fazı) ──
    dlSavedSlots: {},   // slot → dosya adı: GERÇEKTEN diske inen çıktılar (indirme 'complete')
    dlSurplusKeys: {},  // yeniden üretimden gelen FAZLA çıktı → indirilmez, slot tüketmez
    regenTried: {},     // promptIdx → kaç kez yeniden üretildi (REGEN_MAX ile sınırlı)
    redlTried: {},      // slot → kaç kez yeniden indirildi (REDL_MAX ile sınırlı)
    regenQueueSlots: [],// yeniden üretim için REZERVE numara slotları (FIFO, sıralı)
    regenSeenIds: {},   // yeniden üretimden ÖNCE bilinen medya kimlikleri (rezerve slot yalnız yeni medyaya)
    repairWaitKeys: [], // onarım için serbest bırakılan tile anahtarları (işlenmesi beklenir)
    sweepTried: 0,      // "üretildi ama inmedi" süpürmesi kaç kez yapıldı (en fazla 2)
    repairMissing: 0,   // panelde gösterilen eksik dosya sayısı (onarım fazında)
    phase: 'generating',// 'generating' | 'repair' | '' — panel durum metni bundan türetilir
    dlFolder: makeDownloadFolder(), // her YENİ akışta benzersiz klasör (saat dahil)
    logs: [],            // {t, kind, msg} olay akışı (Logs sekmesi)
    gallery: [],         // prompt başına çıktı durumları (Gallery sekmesi)
    galleryExcluded: {}, // { tileIdx: true } — kullanıcı sildi → toplu indirmede atla
    skippedPrompts: {},  // { promptIdx: true } — gönderilemeyip atlanan promptlar (Queue sekmesi)
    autoDlActive: false, // oto indirme pipeline'ı aktif mi (sidepanel durdur butonu)
    prevZoom: 1,         // oto indirme açıkken zoom %33'e çekilir; bitince bu değere döner
    zoomForced: false    // zoom %33'e zorlandı mı (çıkışta geri almak için)
  };
  // v119: VİDEO alt sekmesini (Kareler/Malzemeler) üretim ayarlarıyla BİRLİKTE uygula.
  // Flow bu seçimi proje içinde hatırlıyor → kullanıcı Flow'da Kareler'de bırakmışsa
  // Malzemeler akışı "+" bulamıyordu (destek maillerinin kök nedeni). Artık akış başında
  // hangi yol isteniyorsa o sekme AÇIKÇA seçilir. Yalnız VİDEO modunda ve gerçekten
  // görsel iliştirilecekse dokunulur → referanssız Text→Video akışı eskisi gibi kalır.
  {
    const wantFrames = state.frameMode !== 'ingredients';
    if (state.genSettings && state.genSettings.mode === 'VIDEO' &&
        (wantFrames || (state.refImages && state.refImages.length))) {
      state.genSettings.frameTab = wantFrames ? 'VIDEO_FRAMES' : 'VIDEO_REFERENCES';
    }
  }
  await persist();
  broadcast();
  netTeleCnt = 0; netTeleSeen = new Set(); // v114: NET telemetri tavanı her koşuda tazelenir
  logEvent('start', `Flow started — ${state.prompts.length} prompts | mod:` +
    state.frameMode + ' | ' + AF_BUILD);
  await setTabAutoDiscard(state.tabId, false); // arka plandayken Bellek Tasarrufu sekmeyi atmasın
  // OTO İNDİRME AÇIK → sayfa zoom'unu %33'e çek. Flow galeriyi SANALLAŞTIRIYOR (ekran-dışı
  // tile'ları DOM'dan atar) → pipeline tile'ları göremeyip indirme sırası/numarası şaşırır.
  // %33'te ~9x daha fazla tile ekrana sığar → sanallaştırma devreye girmez → sıra KESİN korunur.
  // getBoundingClientRect ölçüleri zoom'dan ETKİLENMEZ → tile tespiti/boyut filtresi bozulmaz.
  // Oto indirme KAPALIYSA zoom'a DOKUNULMAZ; bitince/durunca prevZoom'a (genelde %100) döner.
  if (state.autoDownload && state.tabId) {
    let pz = 1;
    try { pz = await chrome.tabs.getZoom(state.tabId); } catch (_) {}
    state.prevZoom = (pz && pz > 0.5) ? pz : 1; // zaten %33'e yakınsa %100'e düş (kademeli tuzağı önle)
    state.zoomForced = true;
    await setAutoZoom(state.tabId, 0.33);
    await persist();
  }
  await sleep(500);
  runAutomation();
  if (state.autoDownload) downloadPipeline();    // üretimle EŞ ZAMANLI, sıralı indirme
}

// Sekmenin OTOMATİK ATILMASINI (discard) engelle/serbest bırak: Chrome Bellek Tasarrufu,
// arka planda kalan sekmeyi atabilir → sayfa tamamen ölür, otomasyon biter. Akış başında
// kapatılır (allow=false), akış/indirme bitince geri açılır. Hata sessizce yutulur.
async function setTabAutoDiscard(tabId, allow) {
  try { if (tabId) await chrome.tabs.update(tabId, { autoDiscardable: allow }); } catch (_) {}
}

// VİDEO-ONLY indirme bayrağını sayfaya aktar (v105 davranışı): açıkken flowCollectTiles,
// referans SİNYALİ (nearRefLabel / __afRefIds / alt-title stem) taşıyan tile'ları 'reference'
// sayar (indirilmez + numara slotu tüketmez); sinyalsiz <img>/bg tile'ları ise üretilen VİDEO
// POSTERİ kabul edip complete+isVideo=true işaretler. (Eski v104 kuralı "her img = referans"
// idi; Flow videoları çoğu kez <img> poster gösterdiğinden HİÇBİR video inmiyordu.)
async function setPageVideoOnly(tabId, on) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: (v) => { window.__afVideoOnly = !!v; },
      args: [!!on]
    });
  } catch (_) {}
}

// Sayfa zoom'unu ayarla (oto indirme sıra güvencesi). Hata olursa üretim normal devam eder.
async function setAutoZoom(tabId, factor) {
  try { await chrome.tabs.setZoom(tabId, factor); console.log('[FoX][ZOOM] zoom →', factor); }
  catch (e) { console.warn('[FoX][ZOOM] setZoom hatası:', e && e.message); }
}

// Zoom %33'e ZORLANDIYSA (state.zoomForced) kullanıcının önceki zoom'una (genelde %100) geri al
// ve bayrağı temizle. HER çıkış yolunda güvenle çağrılır (pipeline finally, Durdur, stopAutoDownload,
// cancelDownloadAll, handleStop) → indirme bitince/durunca zoom takılı kalmaz. Bayrak guard'lı:
// zoom zorlanmadıysa hiçbir şey yapmaz.
async function restoreZoomIfForced() {
  if (!state || !state.zoomForced || !state.tabId) return;
  state.zoomForced = false;
  await setAutoZoom(state.tabId, state.prevZoom || 1);
  try { await persist(); } catch (_) {}
}

// ÖNCE YAYIN, SONRA DEPOYA YAZMA: persist() koşu sırasında (state büyük + sıraya girmiş
// yazmalar) saniyeler sürebiliyor; beklenirse panel doğru durumu o kadar geç öğreniyordu.
// Depoya yazma arkada sürer — SW ölse bile başlangıç kodu running/paused durumunu zaten
// idle'a çektiği için yarım kalan yazmanın hiçbir riski yok.
async function handlePause() {
  if (state.status !== 'running') return { success: false };
  chrome.alarms.clear('af-resume');
  state.status = 'paused'; // çalışan döngü bir sonraki kontrol noktasında durur
  if (!state.pausedAt) state.pausedAt = Date.now();  // paused time is not elapsed time
  broadcast();
  persist().catch(() => {});
  return { success: true };
}

async function handleResume() {
  if (state.status !== 'paused') return { success: false };
  if (state.pausedAt) { state.pausedMs = (state.pausedMs || 0) + (Date.now() - state.pausedAt); state.pausedAt = null; }
  state.status = 'running';
  broadcast();
  persist().catch(() => {});
  runAutomation(); // döngüyü mevcut indeksten yeniden başlat
  if (state.autoDownload) downloadPipeline();
  return { success: true };
}

async function handleStop() {
  chrome.alarms.clear('af-next');
  chrome.alarms.clear('af-resume');
  state.status = 'idle'; // çalışan döngü duracak
  await restoreZoomIfForced(); // %33'e zorlanan zoom'u geri al (bayrak guard'lı)
  await setTabAutoDiscard(state.tabId, true); // akış durdu → sekme yeniden atılabilir
  await persist(); broadcast();
  return { success: true };
}

// ── Otomasyon döngüsü — deterministik, sayfa-içi hassas bekleme ──────────
//
// Kullanıcının istediği akış (KONUM BAZLI referans seçimi):
//   İlk prompt (idx 0):
//     • 1 referansı Flow'a yükle → 20 sn bekle (yükleme tamamlansın)
//     • picker'ı aç, 1. SIRADAKİ (en üstteki, pos 0) kartı seç — yüklediğimiz referans
//     • 1 sn sonra promptu yapıştır
//     • 1 sn sonra gönder
//   Sonraki promptlar (idx ≥ 1):
//     • picker'ı aç, 2. SIRADAKİ (pos 1) kartı seç — referans hep 2. sırada kalır
//       (en üste az önce üretilen görsel gelir, referans 1 alt sıraya kayar)
//     • 1 sn sonra promptu yapıştır
//     • kullanıcı aralığı kadar bekle (yapıştırmadan SONRA sayılır) → gönder
//
// NOT: chrome.alarms dakika altı süreleri yuvarladığı için kullanılmıyor.
// Beklemeler SW-içi setTimeout (pageSleep) + periyodik API-keepalive ile yapılır;
// sayfa-içi beklemeler ise __afWait (worker timer) ile → sekme arka plandayken de
// Chrome timer kısması (5 dk sonra dakikada 1 uyanma) otomasyonu DONDURAMAZ.
let loopActive = false;
// Bir-kez adımları için senkron in-flight guard'ları. İki döngü (örn. af-resume
// alarmı) yine de oluşursa, kontrol+set arasında await olmadığı için bunlar her
// adımın yalnızca BİR kez çalışmasını sağlar (çift upload/gen-ayar engellenir).
let agentInFlight = false, genInFlight = false, uploadInFlight = false;

// KÖK ÇÖZÜM (çift döngü): Web Locks API, aynı origin'deki TÜM eklenti bağlamlarında
// (birden fazla service worker örneği dâhil — reload sırasında eski+yeni SW birlikte
// yaşayabiliyor) paylaşılan bir kilit verir. Modül-içi `loopActive` yalnızca tek SW'de
// çalıştığı için çift döngüyü kaçırıyordu; bu kilit ÇİFT SW durumunu da keser.
// ifAvailable:true → kilit meşgulse anında null döner, ikinci döngü kuyruğa girmeden atlanır.
async function runAutomation() {
  if (!(navigator.locks && navigator.locks.request)) return runAutomationInner(); // çok eski ortam
  await navigator.locks.request('autoflow-automation', { ifAvailable: true }, async lock => {
    if (!lock) {
      console.log('[FoX] runAutomation: kilit meşgul → ikinci döngü ATLANDI (çift döngü engellendi)');
      logEvent('start', 'Duplicate runAutomation blocked by Web Lock');
      return;
    }
    await runAutomationInner();
  });
}

async function runAutomationInner() {
  if (loopActive) { console.log('[FoX] runAutomation zaten çalışıyor'); return; }
  loopActive = true;
  console.log('[FoX] runAutomationInner BAŞLADI | SW_ID=' + SW_ID);
  try {
    const tabId = state.tabId;
    await installPageWaitHelper(tabId); // sekme arka plana düşse de sayfa-içi beklemeler kısılmasın
    await setPageVideoOnly(tabId, state.videoOnly); // VİDEO üretimi → indirmede referans görselleri atla
    // v113: ağ telemetri sarmalayıcısını üretim başında da kur (generate çağrılarının
    // yanıtları da yakalansın; idempotent, salt teşhis)
    try { await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: flowNetTap }); } catch (_) {}
    const hasRefs = () => state.refImages && state.refImages.length > 0;
    // v119: Kareler yolu mu? (başlangıç/bitiş karesi) — değilse eski Malzemeler yolu.
    const framesMode = !!state.frameMode && state.frameMode !== 'ingredients';
    // Prompt-başına gönderim deneme sayacı: bir prompt SEND_MAX kez gönderilemezse ATLA
    // (içerik reddi / kalıcı uyarı). Böylece tek kötü prompt tüm partiyi sonsuza kilitlemez
    // ("sınırsız prompt" için şart). Sahte-başarı DEĞİL — açıkça ATLANDI loglanır.
    let sendFailIdx = -1, sendFailCount = 0;
    const SEND_MAX = 8;
    // Yapıştırma için de AYNI koruma: editör hiç bulunamazsa (Flow DOM değişikliği vb.)
    // eski kod AYNI promptu sonsuza dek yeniden deniyordu → tüm parti kilitleniyordu.
    let pasteFailIdx = -1, pasteFailCount = 0;
    const PASTE_MAX = 8;

    while (state.status === 'running' && state.currentIndex < state.prompts.length) {
      const idx    = state.currentIndex;
      const prompt = state.prompts[idx];
      state.currentPrompt = prompt;
      broadcast();

      // 0) Ajan modunu kapat (akış başında, yalnızca bir kez).
      //    Yeni Flow projesi ajan modunda açılır: sağda sohbet paneli + alt barda
      //    "Ajan" pili seçili gelir. Normal üretim kutusuna geçmek için önce paneli,
      //    sonra "Ajan" pilini kapatırız. Zaten normal moddaysak hiçbir şey yapmaz.
      if (!state.agentHandled && !agentInFlight) {
        agentInFlight = true;
        try {
          console.log('[FoX] Ajan modu kontrol ediliyor (gerekiyorsa kapatılıyor)...');
          await withUi(() => runFunc(tabId, ensureNormalModeOnFlow));
          state.agentHandled = true;
          await persist();
        } finally { agentInFlight = false; }
        if (!running()) break;
      }

      // 0.5) Üretim ayarlarını uygula (mode/model/oran/adet) — yalnızca bir kez,
      //      ajan kapatıldıktan sonra, ilk prompttan önce.
      if (!state.genApplied && state.genSettings && !genInFlight) {
        genInFlight = true;
        try {
          console.log('[FoX] Üretim ayarları uygulanıyor:', JSON.stringify(state.genSettings));
          await withUi(() => runFuncResult(tabId, applyGenerationSettings, [state.genSettings]));
          state.genApplied = true;
          await persist();
        } finally { genInFlight = false; }
        if (!running()) break;
      }

      // 1) Referans hazırlığı — 20'ŞERLİ PARTİ HALİNDE (Flow tek seçimde ~20 kabul ediyor).
      //    Bu prompt'un ait olduğu 20'lik partinin görselleri henüz yüklenmediyse YALNIZ o
      //    partiyi yükle. Böylece 100+ görselde "N görsel yüklenemedi" hatası olmaz; sıradaki
      //    parti akış oraya (prompt 20, 40, …) gelince — yani önceki parti üretime gönderildikten
      //    sonra — yüklenir. Seçim ada göre yapıldığından (selectRefsForPrompt), her prompt kendi
      //    referansını yalnız o parti picker'da varken bulur. state.uploadedRefNames persist edilir
      //    → resume/SW restart sonrası aynı parti tekrar yüklenmez.
      if (hasRefs() && !uploadInFlight) {
        if (!state.uploadedRefNames) state.uploadedRefNames = {};
        const batchStart = Math.floor(idx / REF_BATCH) * REF_BATCH;
        const batchEnd   = Math.min(batchStart + REF_BATCH, state.prompts.length);
        // Bu partideki prompt'ların ihtiyaç duyduğu (henüz yüklenmemiş) referans adları.
        const batchNames = [];
        for (let p = batchStart; p < batchEnd; p++)
          ((state.promptRefNames && state.promptRefNames[p]) || []).forEach(n => { if (n) batchNames.push(n); });
        const uploadNames = [...new Set(batchNames)].filter(n => !state.uploadedRefNames[n]);
        if (uploadNames.length) {
          uploadInFlight = true;
          try {
            await transferRefs(tabId);
            const partNo = Math.floor(batchStart / REF_BATCH) + 1;
            console.log('[FoX] Referans partisi yükleniyor #' + partNo +
              ' (' + uploadNames.length + ' görsel, prompt ' + (batchStart + 1) + '-' + batchEnd + ')...');
            // v119: Flow tek yüklemede ~20 dosya kabul ediyor. Kareler/çiftler modunda bir
            // partide 20'den ÇOK görsel gerekebilir (20 prompt × 2 kare) → 20'şer parçala.
            // Tek parçalı (≤20) durumda döngü bir kez döner → eski davranış birebir aynı.
            const chunks = [];
            for (let c = 0; c < uploadNames.length; c += REF_BATCH) chunks.push(uploadNames.slice(c, c + REF_BATCH));
            // Kareler modunda kompozisyonda "+" YOKTUR; yükleme picker'ı yalnız Malzemeler
            // sekmesinde açılır → yükleme boyunca oraya geç, bitince Kareler'e geri dön.
            if (framesMode) await withUi(() => runFuncResult(tabId, switchVideoSubTab, ['VIDEO_REFERENCES']));
            let up = null;
            for (let ci = 0; ci < chunks.length; ci++) {
              up = await withUi(() => runFuncRaw(tabId, uploadRefImagesToFlow, [chunks[ci]]));
              // TEŞHİS: kaç dosya enjekte edildi / Flow kaç tane gösterdi
              if (up) logEvent('ref', 'UPLOAD diag (parti #' + partNo +
                (chunks.length > 1 ? ' · ' + (ci + 1) + '/' + chunks.length : '') + ') — requested:' + (up.requested ?? '?') +
                ' injected:' + (up.injected ?? '?') + ' pickerImgs:' + (up.pickerImgs ?? '?') +
                ' hazır:' + (up.ready ?? '?') + ' bekleme:' + (up.waited ?? '?') + 'sn' +
                (up.detected ? ' (detected' + (up.why ? ':' + up.why : '') + ')'
                             : (up.stalled ? ' (stalled)' : ' (timeout)')));
              if (ci + 1 < chunks.length) await pageSleep(tabId, 1600); // parçalar arası nefes
            }
            if (framesMode) await withUi(() => runFuncResult(tabId, switchVideoSubTab, ['VIDEO_FRAMES']));
            uploadNames.forEach(n => { state.uploadedRefNames[n] = true; });
            state.refsUploaded = true;
            await persist();
            // Upload sonrası picker/sayfa + KÜTÜPHANE otursun → bu partinin ilk seçimi güvenli olsun.
            await pageSleep(tabId, 2600);
          } finally { uploadInFlight = false; }
        }
      }
      if (!running()) break;

      // 2) Referansı dosya ADIYLA seç (HER üretimde, idx 0 dahil).
      //    Yükleme adımı artık referansı otomatik EKLEMİYOR; bu yüzden ilk
      //    üretimde de seçim şart. Tek seçim = tek işaret (çift olmaz).
      if (hasRefs()) {
        await transferRefs(tabId); // __afRefImages resume/SW restart sonrası kaybolmasın
        console.log('[FoX] Referans seçiliyor #', idx, framesMode ? '(kare yolu)' : '(malzeme yolu)');
        // v119: Kareler modunda yuvalara yerleştirme, aksi halde ESKİ malzeme seçimi (aynen).
        let sel = framesMode
          ? await withUi(() => runFuncRaw(tabId, selectFramesForPrompt, [idx]))
          : await withUi(() => runFuncRaw(tabId, selectRefsForPrompt, [idx]));
        // v121 EMNİYET (yalnız Kareler yolu): Flow yüklenen dosyaları sırayla işliyor ve son
        // dosya (genelde 0001) picker'da bir süre "%99" kalabiliyor. O anda kart bulunamayınca
        // eski davranış promptu KARESİZ gönderiyordu — kullanıcı bunu ancak elle duraklatarak
        // fark ediyordu. Artık kısa aralıklarla birkaç kez daha denenir; olmazsa akış eskisi
        // gibi devam eder (parti ASLA kilitlenmez) ama Logs'a açık uyarı düşer.
        if (framesMode && sel && sel.wanted && (sel.placed || 0) < sel.wanted) {
          for (let rt = 1; rt <= FRAME_RETRY && running(); rt++) {
            logEvent('ref', 'Kareler henüz hazır değil (' + (sel.placed || 0) + '/' + sel.wanted +
              ') — Flow yüklemeyi bitirsin diye ' + Math.round(FRAME_WAIT / 1000) +
              ' sn bekleniyor (deneme ' + rt + '/' + FRAME_RETRY + ')');
            await pageSleep(tabId, FRAME_WAIT);
            if (!running()) break;
            sel = await withUi(() => runFuncRaw(tabId, selectFramesForPrompt, [idx]));
            if (sel && (sel.placed || 0) >= sel.wanted) break;
          }
          if (sel && (sel.placed || 0) < sel.wanted)
            logEvent('error', 'Prompt #' + (idx + 1) + ': kareler yerleştirilemedi (' +
              (sel.placed || 0) + '/' + sel.wanted + ') — prompt karesiz gönderiliyor');
        }
        // TEŞHİS: bu prompt için ne istendi, kaç kart bulundu, kaçı eşleşti/seçildi
        if (sel && framesMode) logEvent('ref', 'FRAME diag #' + (idx + 1) +
          ' — wanted:' + (sel.wanted ?? '?') + ' placed:' + (sel.placed ?? '?') +
          ' start:' + (sel.startOk ?? '?') + ' end:' + (sel.endOk ?? '-') +
          ' slots:' + (sel.slots ?? '?') + ' cleared:' + (sel.cleared ?? '?') +
          (sel.names ? ' | ' + sel.names.join(' → ') : ''));
        else if (sel) logEvent('ref', 'SELECT diag #' + (idx + 1) +
          ' — wanted:' + (sel.wanted ?? '?') + ' cards:' + (sel.cardsFound ?? '?') +
          ' matched:' + (sel.matched ?? '?') + ' selected:' + (sel.selected ?? '?') +
          (sel.cardDump ? ' | cards=[' + sel.cardDump + ']' : ''));
        // Sayfada yakalanan referans kimliklerini KALICILAŞTIR (v107): __afRefIds yalnız
        // sayfa belleğinde yaşar (yenilenince kaybolur). state.refIdMap'e kopyala + persist →
        // transferRefs her aktarımda geri verir; 'sonradan indir' de referansları kimlikle tanır.
        try {
          const ids = await runFuncRaw(tabId, () => window.__afRefIds || {});
          if (ids && typeof ids === 'object') {
            const m = state.refIdMap || (state.refIdMap = {});
            let added = 0;
            for (const id in ids) if (!m[id]) { m[id] = 1; added++; }
            if (added) { console.log('[FoX] refIdMap +' + added, '(toplam', Object.keys(m).length + ')'); await persist(); }
          }
        } catch (_) {}
      }
      if (!running()) break;

      // 3) 1 sn sonra promptu yapıştır (GÖNDERMEDEN)
      await pageSleep(tabId, 1000);
      console.log('[FoX] Prompt yapıştırılıyor #', idx, ':', prompt.slice(0, 40));
      const pasted = await withUi(() => runFuncResult(tabId, stagePromptToFlow, [prompt]));
      if (!pasted) {
        pasteFailCount = (pasteFailIdx === idx) ? pasteFailCount + 1 : 1;
        pasteFailIdx = idx;
        if (pasteFailCount >= PASTE_MAX) {
          console.warn('[FoX] Prompt #' + (idx + 1) + ' ' + PASTE_MAX + ' denemede yapıştırılamadı → ATLANIYOR (batch kilitlenmesin)');
          logEvent('error', 'Prompt #' + (idx + 1) + ' yapıştırılamadı → atlandı (' + PASTE_MAX + ' deneme)');
          if (!state.skippedPrompts) state.skippedPrompts = {};
          state.skippedPrompts[idx] = true; // Queue sekmesi kırmızı gösterir
          state.currentIndex++; pasteFailCount = 0; pasteFailIdx = -1;
          await persist(); broadcast();
          continue;
        }
        console.warn('[FoX] Prompt yapıştırılamadı (deneme ' + pasteFailCount + '/' + PASTE_MAX + '), 3 sn sonra tekrar');
        await pageSleep(tabId, 3000);
        continue; // aynı prompt yeniden denenir
      }
      pasteFailCount = 0; pasteFailIdx = -1; // başarılı → sayaç sıfırla
      if (!running()) break;

      // 4) Bekleme — yapıştırmadan SONRA sayılır.
      //    İlk prompt: 1 sn. Sonrakiler: kullanıcı aralığından RASTGELE bir değer
      //    ([n, n+INTERVAL_SPREAD]) — sabit ritim yerine değişken tempo.
      const waitBase = Math.max(1, state.interval || 1);
      const waitSec  = (idx === 0) ? 1
        : waitBase + Math.floor(Math.random() * (INTERVAL_SPREAD + 1));
      console.log('[FoX] Gönderim için bekleniyor:', waitSec, 'sn' +
        (idx === 0 ? '' : ' (' + waitBase + '-' + (waitBase + INTERVAL_SPREAD) + ' rastgele)'));
      await waitInterruptible(tabId, waitSec * 1000);
      if (!running()) break;

      // 5) Oto indirme artık AYRI, eş zamanlı downloadPipeline() içinde yapılır.
      //    Üretim döngüsü indirme yüzünden ASLA beklemez.

      // 6) Gönder
      console.log('[FoX] Gönderiliyor #', idx);
      const sent = await withUi(() => runFuncResult(tabId, clickSendOnFlow));
      if (!sent) {
        sendFailCount = (sendFailIdx === idx) ? sendFailCount + 1 : 1;
        sendFailIdx = idx;
        if (sendFailCount >= SEND_MAX) {
          console.warn('[FoX] Prompt #' + (idx + 1) + ' ' + SEND_MAX + ' denemede gönderilemedi → ATLANIYOR (batch kilitlenmesin)');
          logEvent('error', 'Prompt #' + (idx + 1) + ' gönderilemedi → atlandı (' + SEND_MAX + ' deneme)');
          if (!state.skippedPrompts) state.skippedPrompts = {};
          state.skippedPrompts[idx] = true; // Queue sekmesi kırmızı gösterir
          state.currentIndex++; sendFailCount = 0; sendFailIdx = -1;
          await persist(); broadcast();
          continue;
        }
        console.warn('[FoX] Gönderilemedi (#' + (idx + 1) + ', deneme ' + sendFailCount + '/' + SEND_MAX + '), 3 sn sonra tekrar');
        await pageSleep(tabId, 3000);
        continue; // aynı prompt yeniden denenir (referanslar zaten ekli)
      }
      sendFailCount = 0; sendFailIdx = -1; // başarılı → sayaç sıfırla

      // 7) İlerle
      if (!state.promptSentAt) state.promptSentAt = {};
      state.promptSentAt[idx] = Date.now(); // v114: üretim yanıtı bu zamana göre bu prompt'a eşlenir
      logEvent('prompt', 'Prompt #' + (idx + 1) + ' sent');
      state.currentIndex++;
      state.currentUsage++;
      await persist();
      broadcast(state.currentUsage);
      // v114: bir önceki prompt'un üretim yanıtı (~6 sn'de gelir) sayfa tamponunda birikti →
      // kalıcı eşlemeye taşı (oto indirme kapalıyken de eşleme dolu kalsın; tampon taşmasın)
      try { await harvestNetToState(tabId); } catch (_) {}

      // sonraki döngü öncesi kısa nefes
      await pageSleep(tabId, 800);
    }

    if (state.status === 'running' && state.currentIndex >= state.prompts.length) {
      // TÜM PROMPTLAR GÖNDERİLDİ — ama koşu HENÜZ BİTMEDİ. Önce her çıktının gerçekten
      // üretildiğini ve (oto indirme açıksa) diskte olduğunu doğrula; eksik varsa
      // yeniden üret / yeniden indir. complete() ancak ondan sonra çağrılır → panel
      // "Tamamlandı" demeden ve saat durmadan önce iş GERÇEKTEN biter.
      await verifyAndRepair(tabId, framesMode);
      if (state.status === 'running') await complete();
    }
  } catch (e) {
    console.error('[FoX] runAutomation error:', e);
    // SW ölmüş/sekme kapanmış olabilir — çalışıyorsa kısa süre sonra kurtar
    if (state.status === 'running') chrome.alarms.create('af-resume', { delayInMinutes: 0.1 });
  } finally {
    loopActive = false;
  }
}

function running() { return state.status === 'running'; }

// Referans görsel verisini (dataUrl) sayfaya aktar
async function transferRefs(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: (imgs, promptRefs, refMode, refIds) => {
        window.__afRefImages = imgs;
        window.__afPromptRefs = promptRefs || [];
        // refMode da aktarılır: 'zaten ekli' kısayolu gerçek moda göre karar versin.
        // (Eskiden __afPromptRefs.length>0 map modu sanılıyordu; ama sidepanel SHARED
        // modda da promptRefNames'i dolduruyor → kısayol her iki modda da ölü kalıyordu.)
        window.__afRefMode = refMode || '';
        // KALICI referans kimlikleri (v107): __afRefIds sayfa yenilenince/SW ölünce
        // kaybolur; state.refIdMap'te saklanan kopya her aktarımda geri verilir →
        // feed'deki referanslar 'sonradan indir'de de TANINIR (indirilmez, numara almaz).
        window.__afRefIds = Object.assign({}, refIds || {}, window.__afRefIds || {});
      },
      args: [state.refImages, state.promptRefNames || [], state.refMode || '', state.refIdMap || {}]
    });
  } catch (e) { console.warn('[FoX] ref transfer err:', e.message); }
}

async function runFunc(tabId, fn) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: fn });
  } catch (e) { console.warn('[FoX] exec err', fn.name, e.message); }
}

async function runFuncResult(tabId, fn, args) {
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: fn, args: args || []
    });
    return r?.[0]?.result?.success === true;
  } catch (e) { console.warn('[FoX] exec err', fn.name, e.message); return false; }
}

// runFuncResult gibi ama TAM sonuç nesnesini döndürür (teşhis logu için).
async function runFuncRaw(tabId, fn, args) {
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: fn, args: args || []
    });
    return r?.[0]?.result ?? null;
  } catch (e) { console.warn('[FoX] exec err', fn.name, e.message); return null; }
}

// Bekleme SW'DE yapılır — SAYFA setTimeout'u kullanılMAZ: Chrome gizli (arka plandaki)
// sekmede sayfa timer'larını KISAR (önce ~1 sn'e, 5 dk sonra DAKİKADA 1 uyanmaya) →
// kullanıcı başka sekmeye geçince otomasyon fiilen donuyordu. SW timer'ı sekme
// görünürlüğünden ETKİLENMEZ. SW'nin 30 sn idle ölümüne karşı her parça sonrası ucuz bir
// extension API çağrısı idle sayacını sıfırlar (eski "pending executeScript" keepalive'inin
// görevini devralır). tabId parametresi imza uyumu için duruyor (artık kullanılmıyor).
async function pageSleep(tabId, ms) {
  let left = ms;
  while (left > 0) {
    const t = Math.min(20000, left);
    await sleep(t);
    left -= t;
    try { await chrome.runtime.getPlatformInfo(); } catch (_) {} // SW keepalive
  }
}

// Parça parça bekler; arada durum 'running' değilse erken çıkar (durdur/duraklat tepkisi)
async function waitInterruptible(tabId, ms) {
  const chunk = 2000;
  let left = ms;
  while (left > 0 && state.status === 'running') {
    const t = Math.min(chunk, left);
    await pageSleep(tabId, t);
    left -= t;
  }
}

// ── Sayfa-içi THROTTLE-BAĞIŞIK bekleme yardımcısı (bir kez kurulur) ──────
// Enjekte edilen uzun döngülü fonksiyonlar (kaydırma, menü/upload bekleme) kendi içinde
// sayfa setTimeout'u kullanıyor; Chrome gizli sekmede bunları kısıyor (5 dk sonra dakikada 1).
// - __afWait: dedicated WORKER timer'ı — worker timer'ları görünürlükten KISILMAZ →
//   sekme arka plandayken de beklemeler tam hızda işler. Worker kurulamazsa (CSP vb.)
//   __afWait yine tanımlanır ama setTimeout'a düşer → davranış en kötü ihtimalle ESKİSİ gibi.
// - Web Lock: kilit tutan sayfa Chrome'un arka-plan sekme DONDURMASINDAN muaf tutulur
//   (kilit sayfa kapanana/yenilenene dek tutulur; başka hiçbir etkisi yok).
// İdempotent: ikinci çağrı hiçbir şey değiştirmez. MAIN world — self-contained.
async function installPageWaitHelper(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => {
        if (!window.__afWait) {
          try {
            const src = 'onmessage=e=>{setTimeout(()=>postMessage(e.data.id),e.data.ms)}';
            const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })));
            const pend = new Map(); let seq = 0;
            worker.onmessage = ev => { const r = pend.get(ev.data); if (r) { pend.delete(ev.data); r(); } };
            window.__afWait = ms => new Promise(res => {
              const id = ++seq; pend.set(id, res);
              try { worker.postMessage({ id, ms }); }
              catch (_) { pend.delete(id); setTimeout(res, ms); }
            });
            console.log('[FoX] __afWait kuruldu (worker timer — arka plan sekmede kısılmaz)');
          } catch (e) {
            window.__afWait = ms => new Promise(res => setTimeout(res, ms));
            console.warn('[FoX] __afWait worker kurulamadı, setTimeout yedeği:', e && e.message);
          }
        }
        if (!window.__afFreezeLock && navigator.locks && navigator.locks.request) {
          window.__afFreezeLock = true; // kilit tutan sayfa tab-freeze'den muaf
          try { navigator.locks.request('autoflow-page-active', () => new Promise(() => {})); } catch (_) {}
        }
        // GÖRÜNÜRLÜK MASKESİ: Flow (birçok web uygulaması gibi) sekme gizlenince
        // (document.hidden) galeri/durum güncellemesini DURDURUYOR → üretim sunucuda sürse de
        // 'complete' tile DOM'a düşmüyor, indirme ancak sekmeye DÖNÜNCE akıyordu (kullanıcı
        // bildirdi). Sayfa kendini hep GÖRÜNÜR sanır: hidden=false, visibilityState='visible',
        // hasFocus=true; visibilitychange olayının uygulamaya ulaşması capture'da kesilir.
        // blur/focus olaylarına DOKUNULMAZ (Slate editör blur'u bozulmasın). Sayfa yenilenince
        // maske kendiliğinden kalkar. Otomasyon kullanılmadan ASLA kurulmaz.
        if (!window.__afVisSpoof) {
          window.__afVisSpoof = true;
          try { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); } catch (_) {}
          try { Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); } catch (_) {}
          try { Object.defineProperty(document, 'webkitHidden', { get: () => false, configurable: true }); } catch (_) {}
          try { document.hasFocus = () => true; } catch (_) {}
          const swallowVis = e => { try { e.stopImmediatePropagation(); } catch (_) {} };
          try { document.addEventListener('visibilitychange', swallowVis, true); } catch (_) {}
          try { window.addEventListener('visibilitychange', swallowVis, true); } catch (_) {}
          console.log('[FoX] görünürlük maskesi kuruldu (arka planda galeri güncellensin)');
        }
        return true;
      }
    });
  } catch (e) { console.warn('[FoX] wait-helper kurulamadı (throttle korumasız devam):', e.message); }
}

// ── Referans görseli bir kez Flow'a yükle ─────────────────────────────
// currentIndex === 0 olduğunda çağrılır. Tek görseli yükler ve yüklemenin
// tamamlanmasını OTOMATİK tespit eder (sabit süre yok; min 3 / maks 40 sn).
// Yükleme referansı OTOMATİK EKLEMEZ; seçim her üretimde selectRefsForPrompt ile yapılır.
// MAIN world — self-contained
async function uploadRefImagesToFlow(uploadNames) {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme
  const all = window.__afRefImages || [];
  // uploadNames verildiyse (20'şerli parti) YALNIZ o adları yükle; verilmediyse tümü (eski yol).
  const imgs = (Array.isArray(uploadNames) && uploadNames.length)
    ? all.filter(im => uploadNames.includes(im.name))
    : all;
  if (!imgs.length) return { success: true, skipped: true };

  function findPlusBtn() {
    // Picker'ı (medya kütüphanesi dialog'u) AÇAN buton, kompozisyon kutusundaki
    // yuvarlak "+" butonudur ve aria-haspopup="dialog" taşır. Gönder/Oluştur
    // butonu (arrow_forward, en sağda) bunu taşımaz — ikisinin de metninde
    // "Oluştur" geçtiği için ayırt etmek şart.
    const isGen = s => /oluştur|olustur|generat|gönder|gonder|send|creat/i.test(s || '');
    const vis = b => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(b).display !== 'none';
    };
    const all = [...document.querySelectorAll('button, [role="button"]')].filter(vis);

    // 1) BİRİNCİL: alt bölgedeki (kompozisyon) aria-haspopup="dialog" butonu.
    //    Birden çoksa en SOLDAKİ = medya "+" (gönder en sağdadır).
    const H = window.innerHeight;
    const popup = all
      .filter(b => b.getAttribute('aria-haspopup') === 'dialog')
      .filter(b => b.getBoundingClientRect().top > H * 0.5)
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    if (popup.length) return popup[0];

    // 2) YEDEK: metin/etiketle medya-ekle butonu (Oluştur/Gönder hariç).
    return all.find(b => {
      const t   = b.textContent.trim().toLowerCase();
      const lbl = (b.getAttribute('aria-label') || b.title || '').toLowerCase();
      if (isGen(t) || isGen(lbl)) return false; // Oluştur/Gönder butonunu ele
      return t === 'add_2' || t === '+' || t === 'add' ||
             t === 'add_photo_alternate' || t === 'add_circle' ||
             t.includes('medya ekle') || t.includes('add media') ||
             t.includes('görsel ekle') || t.includes('add image') ||
             lbl.includes('add media') || lbl.includes('medya ekle') ||
             lbl.includes('görsel ekle') || lbl.includes('add image') ||
             lbl === '+' || lbl === 'add';
    }) || null;
  }

  // ── Dosyaları file input'a enjekte et ──────────────────────────────────
  async function injectFiles(fileImgs) {
    const pb = findPlusBtn();
    if (!pb) { console.log('[FoX] Upload: + btn yok'); return false; }
    pb.click(); await wait(1200);

    // Yeni Flow arayüzünde "+" doğrudan picker'ı açıyor ve file input zaten orada.
    // Eski arayüzde önce "Medya yükle" tıklanması gerekiyordu — varsa tıkla, yoksa
    // doğrudan file input'a enjekte et.
    const uploadLink = [...document.querySelectorAll('button, a, [role="button"]')]
      .find(b => { const t = b.textContent.toLowerCase();
        return t.includes('medya yükle') || t.includes('upload media'); });
    if (uploadLink) { uploadLink.click(); await wait(800); }

    const fi = document.querySelector('input[type="file"]');
    if (!fi) {
      console.log('[FoX] Upload: file input yok');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(500);
      return false;
    }

    const dt = new DataTransfer();
    for (const img of fileImgs) {
      const arr  = img.dataUrl.split(',');
      const bstr = atob(arr[1]);
      const u8   = new Uint8Array(bstr.length);
      for (let k = 0; k < bstr.length; k++) u8[k] = bstr.charCodeAt(k);
      dt.items.add(new File([u8], img.name, { type: img.type }));
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(fi, dt.files);
    else fi.files = dt.files;

    // Yükleme tespiti için temel: enjeksiyondan ÖNCE yüklü görsel sayısı
    window.__afBaseImgs = [...document.querySelectorAll('img')]
      .filter(im => /^https?:/.test(im.src || '') && im.complete && im.naturalWidth > 0).length;

    fi.dispatchEvent(new Event('change', { bubbles: true }));
    console.log('[FoX] Upload: enjekte', fileImgs.length, 'dosya | base img:', window.__afBaseImgs);
    await wait(1200); // picker yerleşsin (Escape YOK — tamamlanma tespiti dışarıda yapılır)
    return true;
  }

  // 1) TÜM referansları tek seferde yükle (picker açık kalır).
  //    injectFiles dizi alır → hepsini tek DataTransfer ile enjekte eder.
  const ok = await injectFiles(imgs);
  if (!ok) return { success: false, requested: imgs.length, injected: 0 };

  // 2) Yüklemenin tamamlanmasını OTOMATİK tespit et — HAZIR OLUNCA HEMEN, boşuna beklemeden.
  //    v121 KÖK NEDEN: Flow dosyaları sırayla işliyor ve genelde SON dosya (listede ilk
  //    sırada duran 0001) picker'da bir süre "%99" kalıyor. Eski kod "yüklü görsel SAYISI
  //    base+N'e ulaştı" sinyaliyle erken çıkabiliyordu → hemen ardından gelen seçim o kartı
  //    bulamıyor, prompt KARESİZ gidiyordu. v121 çözümü: TÜM adlar picker'da görünene kadar bekle.
  //    v123 KÖK NEDEN (kullanıcı: "referanslar yüklendikten sonra dakikalarca bekliyor"):
  //    v121'in "TÜM adlar" şartı gerçek Flow'da ÇOĞU ZAMAN hiç sağlanmıyor — picker listeyi
  //    sanallaştırıyor (20/40 dosyanın yalnız görünen kartları DOM'da) ve picker DOM'unda
  //    kalıcı/gizli bir role="progressbar" bulunabiliyor (eski kod görünürlüğe bakmadan bunu
  //    "yükleme sürüyor" sayıyordu). İkisi de çıkışı engellediği için yükleme çoktan bitmişken
  //    STALL (45 sn) ya da MAX (2+ dk) dolana kadar bekleniyordu; parça başına, parti başına.
  //    v123 çözümü — ESKİ ÇIKIŞLAR AYNEN DURUYOR, üzerine üç şey eklendi:
  //      (a) OTURDU sinyali: picker'a yeni kart/ad gelmiyor + gösterge yok + dosyaların
  //          düştüğü kanıtlı → hemen devam (adların TAMAMINI görmek şart değil).
  //      (b) Gösterge artık İMZA: değişmiyorsa ilerlemiyordur; görünmeyen ve %100 çubuklar
  //          hiç sayılmaz. Gerçek "%99 platosu" (v121'in koruduğu durum) hâlâ bekletir.
  //      (c) "Oturdu" ölçümü picker KAPSAMLI: arkadaki üretim akışının sürekli yüklenen
  //          tile'ları sinyali bozmaz.
  const stems = imgs.map(im => (im.name || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase())
                    .filter(s => s.length >= 4);
  const base = window.__afBaseImgs || 0;
  const need = imgs.length;
  // ── Picker (yükleme diyaloğu) kökü — "oturdu mu" ölçümü YALNIZ burada yapılır ─────
  // v123: arkadaki üretim akışı sürekli yeni tile yüklüyor; belge geneli görsel sayısı
  // hiç durmuyor. Kapsamı picker'la sınırlamazsak "yeni kart gelmiyor" sinyali ASLA oluşmaz.
  function pickerDlg() {
    return [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
      .filter(d => { const r = d.getBoundingClientRect(); return r.width > 340 && r.height > 220; }).pop() || null;
  }
  // Picker'ın İÇİNDE yüzde/ilerleme göstergesi varsa yükleme SÜRÜYOR demektir. Kapsam şart:
  // arkadaki üretim akışında da yüzdeler var, onlar bu kararı etkilememeli.
  // "%99" hem "99%" hem TR'deki "%99" biçiminde yazılabilir; %100 BİTTİ demektir, engellemez.
  // v123: artık boolean değil İMZA döner ('' = gösterge yok). İmza DEĞİŞMİYORSA gösterge
  // ilerlemiyor demektir (dekoratif/donmuş çubuk) → aşağıda belirli bir süre sonra yok sayılır.
  // Görünmeyen ya da %100'e ulaşmış çubuklar hiç sayılmaz.
  function uploadBusySig() {
    const dlg = pickerDlg();
    if (!dlg) return '';
    let sig = '';
    for (const pb of dlg.querySelectorAll('[role="progressbar"], progress')) {
      const r = pb.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;                 // görünmeyen gösterge sayılmaz
      const v = pb.getAttribute('aria-valuenow') ?? pb.getAttribute('value') ?? '';
      if (v !== '' && Number(v) >= 100) continue;                  // %100 = bitti
      sig += 'p' + v + ';';
    }
    const tx = dlg.textContent || '';
    const m = tx.match(/(?:^|[^\d])(\d{1,2})\s*%/) || tx.match(/%\s*(\d{1,2})(?:\D|$)/);
    if (m) sig += 'n' + m[1];
    return sig;
  }
  // Picker içinde GERÇEKTEN yüklenmiş (çizilmiş) kart görselleri
  function pickerImgCount(dlg) {
    if (!dlg) return -1;
    return [...dlg.querySelectorAll('img')]
      .filter(im => /^https?:/.test(im.src || '') && im.complete && im.naturalWidth > 0).length;
  }
  const MIN = 3000;
  const MAX = Math.min(240000, 60000 + need * 4000); // güvenlik tavanı (artık normalde görülmez)
  const STALL = 45000;       // ne yeni ad belirdi ne de yükleme göstergesi → boşuna bekleme
  const BUSY_GRACE = 90000;  // adlar göründü ama yüzde hâlâ dönüyorsa en fazla bu kadar beklenir
  // v123: picker'a yeni kart gelmiyor + gösterge yok → yükleme OTURDU. 4 sn bilerek seçildi:
  // Flow kartları peş peşe basarken aralarında kısa boşluklar olabiliyor; eşik çok kısa olursa
  // yüklemenin ORTASINDA "oturdu" sanılır (v121'in düzelttiği karesiz-prompt hatası geri gelir).
  const QUIET = 4000;
  const POLL  = 500;
  // v123: gösterge DEĞİŞMEDEN bu kadar durursa "ilerlemiyor" sayılır ve yok sayılır.
  // Sayı içeren imzada (ör. "%99") uzun tutulur — v121'in koruduğu gerçek 99% platosu budur.
  // Sayısız imzada (değer bildirmeyen sonsuz spinner) hiçbir bilgi taşımaz, kısa tutulur.
  const STUCK_NUM = 45000, STUCK_FLAT = 9000;
  const t0 = Date.now();
  await wait(MIN);
  let detected = false, namesUsable = false, hits = 0, lastHits = -1,
      lastChange = Date.now(), stalled = false, allReadyAt = 0,
      lastSig = null, sigAt = Date.now(), everBusy = false,
      pFirst = -1, lastP = -2, why = '';
  while (Date.now() - t0 < MAX) {
    const loaded = [...document.querySelectorAll('img')]
      .filter(im => /^https?:/.test(im.src || '') && im.complete && im.naturalWidth > 0);
    const ctxAll = loaded.map(im =>
      ((im.alt || '') + ' ' + (im.title || '') + ' ' +
       (im.closest('[role="button"],li,a,div')?.textContent || '')).toLowerCase());
    hits = stems.filter(st => ctxAll.some(c => c.includes(st))).length;
    if (hits > 0) namesUsable = true;                       // bu arayüzde adlar GÖRÜNÜYOR
    const sig = uploadBusySig();
    if (sig !== lastSig) { lastSig = sig; sigAt = Date.now(); }
    if (sig) everBusy = true;
    const stuckMs = /\d/.test(sig) ? STUCK_NUM : STUCK_FLAT;
    const busy     = !!sig && (Date.now() - sigAt < stuckMs);   // ilerlemeyen gösterge = meşgul DEĞİL
    const dlg      = pickerDlg();
    const pImgs    = pickerImgCount(dlg);
    if (pFirst < 0 && pImgs >= 0) pFirst = pImgs;
    const namesAll = !!(stems.length && hits === stems.length);
    const countAll = !namesUsable && loaded.length >= base + need;   // adlar görünmeyen varyant
    // Picker'da kart/ad sayısı arttı mı? (yükleme hâlâ sürüyor demektir)
    const moving   = (hits !== lastHits) || (pImgs !== lastP);
    if (moving || busy) { lastHits = hits; lastP = pImgs; lastChange = Date.now(); }
    // Yeni dosyaların picker'a DÜŞTÜĞÜNE dair kanıt — bu olmadan "sessizlik" hazır sayılmaz
    // (enjeksiyondan hemen sonraki ölü an, dolu bir picker'da erken çıkışa yol açmasın).
    const landed = hits > 0 || (pFirst >= 0 && pImgs > pFirst) || everBusy;
    if (namesAll || countAll) {
      // Kartlar göründü. Ama Flow hâlâ bir dosyayı işliyorsa (%99) o kart SEÇİLEMİYOR →
      // eski kod tam burada çıkıyor ve prompt karesiz gidiyordu. Yüzde kaybolana kadar bekle.
      if (!allReadyAt) allReadyAt = Date.now();
      if (!busy || Date.now() - allReadyAt > BUSY_GRACE) { detected = true; why = namesAll ? 'names' : 'count'; break; }
    } else {
      allReadyAt = 0;
      // v123 ASIL DÜZELTME: picker listeyi SANALLAŞTIRIYOR — 20 dosya yüklense de aynı anda
      // yalnız görünen kartlar DOM'da olur, dolayısıyla "TÜM adlar göründü" koşulu ÇOĞU ZAMAN
      // hiç sağlanmaz. Eski kod bu yüzden yükleme çoktan bitmişken STALL (45 sn) ya da MAX
      // (2+ dk) dolana kadar boşuna bekliyordu. Artık kartlar oturduğu ANDA devam edilir:
      // yeni kart/ad gelmiyor + ilerleme göstergesi yok + dosyaların düştüğü kanıtlı.
      if (landed && !busy && Date.now() - lastChange > QUIET) { detected = true; why = 'quiet'; break; }
    }
    if (!(moving || busy) && Date.now() - lastChange > STALL) { stalled = true; why = 'stall'; break; }
    await wait(POLL);
  }
  if (!detected && !stalled) why = 'timeout';
  const secs = Math.round((Date.now() - t0) / 1000);
  console.log('[FoX] Upload:', detected ? 'yükleme tespit edildi (' + why + ')' : (stalled ? 'ilerleme durdu, devam' : 'zaman aşımı, devam'),
              '(' + secs + ' sn, ' + need + ' görsel, hazır ad: ' + hits + '/' + stems.length + ')');

  // TEŞHİS: kapatmadan ÖNCE picker'da görünen toplam https görsel sayısı
  const pickerImgs = [...document.querySelectorAll('img')]
    .filter(im => /^https?:/.test(im.src || '') && im.complete && im.naturalWidth > 0).length;

  // REFERANS KİMLİKLERİNİ YAKALA (picker'da, kapatmadan ÖNCE). Picker'da dosya ADI GÖRÜNÜR
  // (alt/title/yakın metin); ada eşleşen img'in Flow medya kimliğini (?name=) al → indirme
  // pipeline'ı bu görseli feed'de ASLA indirmesin. Feed thumbnail'ında ad YAZMADIĞINDAN ad-bazlı
  // hariç tutma feed'de tutmuyor (özellikle %33 zoom reflow'unda); kimlik (?name=) her yerde SABİT.
  try {
    window.__afRefIds = window.__afRefIds || {};
    let cap = 0;
    for (const im of document.querySelectorAll('img')) {
      const src = im.src || '';
      if (!/^https?:/.test(src)) continue;
      const id = (src.match(/[?&]name=([^&]+)/) || [])[1];
      if (!id || window.__afRefIds[id]) continue;
      // dosya adı bu img'in YAKININDA mı? (picker'da ad GÖRÜNÜR; 4 ataya kadar metni topla)
      let ctx = (im.getAttribute('alt') || '') + ' ' + (im.getAttribute('title') || '');
      let p = im;
      for (let i = 0; i < 4 && p; i++) { ctx += ' ' + (p.textContent || ''); p = p.parentElement; }
      ctx = ctx.toLowerCase();
      if (stems.some(s => ctx.includes(s))) { window.__afRefIds[id] = 1; cap++; }
    }
    console.log('[FoX] Upload: referans kimlikleri yakalandı →', cap, '| toplam:', Object.keys(window.__afRefIds).length);
  } catch (_) {}

  // 3) Küçük tampon + picker'ı kapat
  await wait(1200);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(700);
  console.log('[FoX] Upload done:', imgs.map(i => i.name).join(', '));
  return { success: true, requested: imgs.length, injected: imgs.length,
           pickerImgs, base, detected, stalled, waited: secs, why,
           ready: hits + '/' + stems.length };
}

// ── Her prompttan önce referansı seç ──────────────────────────────────
// BİRİNCİL: yüklediğimiz referansın DOSYA ADINI picker'da ara → nerede
//   olursa olsun bul. Konum güvenilir değil çünkü üretimler listeye
//   düştükçe referans alt sıralara kayıyor (zamanlamaya bağlı).
// YEDEK: ad bulunamazsa konum (idx 0 → pos 0, idx ≥ 1 → pos 1).
// MAIN world — self-contained
async function selectRefsForPrompt(idx) {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme
  const refImgs = window.__afRefImages || [];
  if (!refImgs.length) return { success: true, skipped: true };

  // ── + butonunu bul (sayfa genelinde) ───────────────────────────────────
  function findPlusBtn() {
    // Picker'ı (medya kütüphanesi dialog'u) AÇAN buton, kompozisyon kutusundaki
    // yuvarlak "+" butonudur ve aria-haspopup="dialog" taşır. Gönder/Oluştur
    // butonu (arrow_forward, en sağda) bunu taşımaz — ikisinin de metninde
    // "Oluştur" geçtiği için ayırt etmek şart.
    const isGen = s => /oluştur|olustur|generat|gönder|gonder|send|creat/i.test(s || '');
    const vis = b => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(b).display !== 'none';
    };
    const all = [...document.querySelectorAll('button, [role="button"]')].filter(vis);

    // 1) BİRİNCİL: alt bölgedeki (kompozisyon) aria-haspopup="dialog" butonu.
    //    Birden çoksa en SOLDAKİ = medya "+" (gönder en sağdadır).
    const H = window.innerHeight;
    const popup = all
      .filter(b => b.getAttribute('aria-haspopup') === 'dialog')
      .filter(b => b.getBoundingClientRect().top > H * 0.5)
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    if (popup.length) return popup[0];

    // 2) YEDEK: metin/etiketle medya-ekle butonu (Oluştur/Gönder hariç).
    return all.find(b => {
      const t   = b.textContent.trim().toLowerCase();
      const lbl = (b.getAttribute('aria-label') || b.title || '').toLowerCase();
      if (isGen(t) || isGen(lbl)) return false; // Oluştur/Gönder butonunu ele
      return t === 'add_2' || t === '+' || t === 'add' ||
             t === 'add_photo_alternate' || t === 'add_circle' ||
             t.includes('medya ekle') || t.includes('add media') ||
             t.includes('görsel ekle') || t.includes('add image') ||
             lbl.includes('add media') || lbl.includes('medya ekle') ||
             lbl.includes('görsel ekle') || lbl.includes('add image') ||
             lbl === '+' || lbl === 'add';
    }) || null;
  }

  // ── "İsteme ekle" butonu (sayfa genelinde — picker kökünü bulmaya yarar) ─
  function findAddBtn() {
    // Onay butonu ("İsteme ekle" / "Add to prompt" / "Добавить в запрос") bir AKSİYONDUR:
    // aria-haspopup'ı YOKTUR. "Добавить медиаконтент" (haspopup=menu, yükleme menüsünü açar) ve
    // "+" (haspopup=dialog) gibi MENÜ/DIALOG AÇAN butonlar ELENİR → RU'da yanlışlıkla yükleme
    // menüsü açılıp takılma hatası önlenir. Bu ayrım DİLDEN BAĞIMSIZDIR (her dilde "medya ekle"
    // bir menü açıcı, onay ise düz aksiyondur). TR/EN onay butonunda da haspopup yoktur → korunur.
    const adds = [...document.querySelectorAll('button, [role="button"]')].filter(b => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (b.getAttribute('aria-haspopup')) return false;                  // menü/dialog açıcıları ele
      const s = (b.textContent + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
      return /steme ekle|add to prompt|в запрос|добавить|añadir|agregar|adicionar|ajouter|hinzufügen|aggiungi|toevoegen|追加|추가|添加|新增|thêm|إضافة|जोड़/.test(s);
    });
    if (!adds.length) return null;                                        // yoksa çağıran çift-tık'a düşer
    // Birden çoksa: picker dialog'u İÇİNDEKİNİ ve en ALTTAKİNİ (footer onayı) tercih et.
    const inDlg = adds.filter(b => b.closest('[role="dialog"], [aria-modal="true"]'));
    const pick = inDlg.length ? inDlg : adds;
    pick.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return pick[0];
  }

  // ── Picker arama kutusunu bul ("Öğeleri arayın") ───────────────────────
  // v120: KAPSAM parametresi eklendi. Flow'un sayfa ÜSTÜNDEKİ genel arama kutusu da bu
  // desene uyuyor ve DOM'da daha ÖNCE geldiğinden, kapsamsız arama onu bulup dosya adını
  // ORAYA yazıyordu → picker filtrelenmiyor, kart bulunamıyordu. Kapsam verildiğinde
  // (picker kökü) yalnız picker'ın kendi kutusu kabul edilir. Kapsam verilmezse davranış
  // ESKİSİYLE BİREBİR aynı (findPickerRoot'un yedek yolu bunu kullanır).
  function findPickerSearch(scope) {
    const match = inp => {
      const r = inp.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = ((inp.getAttribute('placeholder') || '') + ' ' +
                 (inp.getAttribute('aria-label') || '')).toLowerCase();
      // TR/EN AYNEN + yaygın diller (arama opsiyoneldir; bulunamazsa çağıran zaten devam eder).
      return /ara|search|öğe|поиск|buscar|pesquisar|rechercher|suchen|cerca|zoek|検索|검색|搜索|搜尋|tìm|بحث|खोज/.test(s);
    };
    const SEL = 'input[type="text"], input[type="search"], input:not([type])';
    if (!scope) return [...document.querySelectorAll(SEL)].find(match) || null;
    const inner = [...scope.querySelectorAll(SEL)].find(match);
    if (inner) return inner;
    // Portal: DOM'da picker'ın dışında ama EKRANDA picker'ın içinde duran input de kabul
    const pr = scope.getBoundingClientRect ? scope.getBoundingClientRect() : null;
    if (!pr || pr.width <= 0) return null;
    return [...document.querySelectorAll(SEL)].find(inp => {
      if (!match(inp)) return false;
      const r = inp.getBoundingClientRect();
      return r.left >= pr.left - 8 && r.right <= pr.right + 8 &&
             r.top  >= pr.top  - 8 && r.bottom <= pr.bottom + 8;
    }) || null;
  }

  // ── Arama input'unu HAZIRLA (RU/katlanmış arama için) ──────────────────
  // TR/EN'de arama kutusu görünür bir INPUT → findPickerSearch onu bulur, bu helper
  // hiç tıklamaz (davranış AYNEN). RU'da ise arama bir İKON BUTON (metni "search"
  // Material ligature'ı — DİLDEN BAĞIMSIZ, her dilde aynı); onu tıklayıp açar ve
  // beliren input'u döndürür. Böylece kart fold altında/sanallaştırılmış olsa bile
  // ada göre filtrelenip bulunabilir.
  async function ensureSearchInput() {
    const pickerRoot = findPickerRoot();               // v120: arama YALNIZ picker içinde aranır
    let s = findPickerSearch(pickerRoot);
    if (s) return s;                                   // TR/EN: input zaten görünür → tıklama YOK
    const root = pickerRoot || document;
    const btn = [...root.querySelectorAll('button, [role="button"]')].find(b => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (b.getAttribute('aria-haspopup')) return false;   // sıralama/filtre menüsü değil
      const t   = (b.textContent || '').toLowerCase();
      const lbl = (b.getAttribute('aria-label') || '').toLowerCase();
      return t.includes('search') ||                  // Material ikon ligature'ı (dilden bağımsız)
             /search|ara|поиск|buscar|rechercher|suchen|検索|검색|搜索|搜尋|tìm|بحث|खोज/.test(lbl);
    });
    if (!btn) return null;
    robustClick(btn);
    for (let i = 0; i < 8; i++) { await wait(200); s = findPickerSearch(pickerRoot); if (s) return s; }
    return null;
  }

  // ── Picker (modal) kökünü bul ──────────────────────────────────────────
  // KRİTİK: kart toplama YALNIZCA bu kök içinde yapılır. Aksi halde sayfanın
  // tepesindeki profil avatarı gibi picker DIŞI görseller cards[0] olup
  // yanlışlıkla tıklanıyordu (hesap paneli açılıyordu).
  function isBig(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 340 && r.height > 220 && window.getComputedStyle(el).display !== 'none';
  }
  function findPickerRoot() {
    // 1) role=dialog / aria-modal (yeni arayüzde de picker bir dialog olabilir)
    const dlgs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
      .filter(isBig);
    for (const d of dlgs) {
      if (/steme ekle|add to prompt|medya yükle|upload media|yüklemeler|tüm medya|all media|öğeleri ara|search items|добавить|загрузить|поиск|añadir|subir|buscar|adicionar|ajouter|importer|hinzufügen|追加|アップロード|추가|업로드|添加|上传|上傳/i.test(d.textContent || ''))
        return d;
    }
    if (dlgs.length) return dlgs[dlgs.length - 1];
    // 2) Arama kutusundan yukarı yürü → görsel kartı içeren İLK büyük kap.
    //    (Eski "Medya yükle" metni yeni arayüzde yok; metin şartı kaldırıldı.)
    const s = findPickerSearch();
    if (s) {
      let el = s.parentElement;
      for (let i = 0; i < 14 && el && el !== document.body; i++) {
        if (isBig(el)) {
          const imgs = [...el.querySelectorAll('img')].filter(im => /^https?:/.test(im.src || ''));
          if (imgs.length >= 1) return el;
        }
        el = el.parentElement;
      }
    }
    // 3) "İsteme ekle" butonundan yukarı yürü (kart seçildikten sonra görünür)
    const addB = findAddBtn();
    if (addB) {
      let el = addB.parentElement;
      for (let i = 0; i < 12 && el && el !== document.body; i++) {
        if (isBig(el)) return el;
        el = el.parentElement;
      }
    }
    return null;
  }

  // ── Picker KÖKÜ içindeki görsel kartlarını topla (en yeni en üstte) ────
  // Her https <img> için en yakın tıklanabilir atayı kart kabul eder.
  // Sol sekme ikonları SVG (https img değil) → elenir.
  // Sıralama: top→bottom, left→right. cards[0] = en üstteki liste öğesi.
  function collectUploadCards(root) {
    const scope = root || document;
    const seen = new Set();
    const out  = [];
    for (const im of [...scope.querySelectorAll('img')]) {
      if (!/^https?:/.test(im.src || '')) continue;
      let el = im, card = null;
      for (let i = 0; i < 6 && el && el !== scope; i++) {
        if (el.matches && el.matches('button, [role="button"], li, a, [tabindex]')) { card = el; break; }
        el = el.parentElement;
      }
      if (!card) card = im.closest('div') || im;
      if (seen.has(card)) continue;
      const r = card.getBoundingClientRect();
      if (r.width < 28 || r.height < 24 || r.width > 700 || r.height > 520) continue;
      if (window.getComputedStyle(card).display === 'none') continue;
      seen.add(card);
      out.push(card);
    }
    out.sort((a, b) => a.getBoundingClientRect().top  - b.getBoundingClientRect().top ||
                       a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    return out;
  }

  // ── Gerçek bir kullanıcı tıklamasını taklit et (React seçim state'ini tetikler) ──
  // KOORDİNATLI: clientX/clientY + elementFromPoint ile o noktadaki GERÇEK (taze, üstteki)
  // elemana gönderir. Koordinatsız sentetik tık, Flow picker'ının post-upload seçim
  // bileşeninde tutmuyordu (log: kart bulunuyor ama seçilmiyor). İndirme menüsü zaten
  // bu koordinatlı yöntemle çalışıyor.
  function robustClick(el) {
    try { el.scrollIntoView({ block: 'center' }); } catch (_) {}
    let r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) { try { el.click(); } catch (_) {} return; }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0 };
    // O noktadaki ÜSTTEKİ eleman (taze; overlay/stale guard). Hem onu hem el'i hedefle.
    const hit = document.elementFromPoint(cx, cy) || el;
    for (const target of (hit === el ? [el] : [hit, el])) {
      try {
        target.dispatchEvent(new PointerEvent('pointerover',  o));
        target.dispatchEvent(new PointerEvent('pointerenter', o));
        target.dispatchEvent(new MouseEvent('mouseover',      o));
        target.dispatchEvent(new PointerEvent('pointerdown',  o));
        target.dispatchEvent(new MouseEvent('mousedown',      o));
        target.dispatchEvent(new PointerEvent('pointerup',    o));
        target.dispatchEvent(new MouseEvent('mouseup',        o));
        target.dispatchEvent(new MouseEvent('click',          o));
      } catch (_) {}
    }
    try { (hit || el).click(); } catch (_) {}
  }

  // ── Kartın metni referansın dosya adıyla eşleşiyor mu? ─────────────────
  // TAM ad/stem — KESİNLİKLE kısaltma yok (kısaltma üretilen görsellerle
  // çakışır). Örn. "referans (1).jpg" → stem "referans (1)".
  function rowMatchesName(card, name) {
    if (!name) return false;
    const n   = name.toLowerCase();
    const im  = card.querySelector('img');
    const txt = [
      card.textContent || '',
      card.getAttribute('aria-label') || '',
      card.getAttribute('title') || '',
      im?.getAttribute('alt') || '',
      im?.getAttribute('title') || ''
    ].join(' ').toLowerCase();
    if (txt.includes(n)) return true;                 // tam ad + uzantı
    const stem = n.replace(/\.[a-z0-9]+$/, '');
    if (stem.length >= 4 && txt.includes(stem)) return true; // tam stem, kısaltmasız
    return false;
  }

  // ── Prompt'a ZATEN ekli referans chip'lerini say ──────────────────────
  // Flow, referansı promptlar arası ekli TUTABİLİR (özellikle RU'da gözlendi). O zaman
  // referans picker'ın "ekle" listesinde GÖRÜNMEZ → kod onu sonsuza dek arar, takılır.
  // Ekli referans = prompt kutusunun HEMEN ÜSTÜNDE, KÜÇÜK, içinde <img> olan ve kaldır
  // ikonu (cancel/close/remove — Material ligature, DİLDEN BAĞIMSIZ) taşıyan buton/chip.
  // Galeri kartları (büyük) ve "istemi temizle" butonu (img'siz) elenir.
  function attachedRefChips() {
    const boxes = [...document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]')]
      .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    boxes.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    if (!boxes[0]) return [];
    const boxTop = boxes[0].getBoundingClientRect().top;
    return [...document.querySelectorAll('button, [role="button"]')].filter(b => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (r.width > 140 || r.height > 140) return false;            // galeri kartı DEĞİL (küçük chip)
      if (r.top < boxTop - 220 || r.bottom > boxTop + 30) return false; // kutunun hemen ÜSTÜ
      if (!b.querySelector('img')) return false;                    // referans küçük resmi taşır
      const t = (b.textContent || '').toLowerCase();
      return t.includes('cancel') || t.includes('close') || t.includes('remove') || t.includes('delete');
    });
  }
  function attachedRefCount() { return attachedRefChips().length; }

  // ── MAP modu: ÖNCEKİ prompttan kalan ekli chip'leri KALDIR ────────────
  // Flow, referansı promptlar arası ekli TUTABİLİR. Map modunda her prompt'un
  // FARKLI görseli var → eski chip kalırsa referanslar birikir (2. video 1.'nin
  // görselini de alır) ve birkaç prompt sonra Flow'un limitine çarpar. Bu yüzden
  // seçimden ÖNCE tüm ekli chip'ler kaldırılır. Chip'in KENDİSİNE tıklamak
  // önizleme açabilir → yalnızca içindeki kaldır İKONUNA (cancel/close ligature,
  // dilden bağımsız) tıklanır; ikon bulunamazsa DOKUNULMAZ (güvenli taraf,
  // davranış eskisi gibi kalır). Shared modda ÇAĞRILMAZ (orada ekli chip istenir).
  async function removeAttachedChips() {
    let removed = 0;
    for (let round = 0; round < 14; round++) {
      const chips = attachedRefChips();
      if (!chips.length) break;
      const chip = chips[0];
      const icon = [...chip.querySelectorAll('*')].find(el => {
        if (el.querySelector('*')) return false;                    // yaprak eleman (ligature metni)
        const tx = (el.textContent || '').trim().toLowerCase();
        return tx === 'cancel' || tx === 'close' || tx === 'remove' || tx === 'delete';
      });
      if (!icon) { console.warn('[FoX] Select: chip kaldır ikonu bulunamadı → temizlik atlandı'); break; }
      robustClick(icon);
      removed++;
      await wait(450);
      if (attachedRefChips().length >= chips.length) {              // tık tutmadı → tekrar zorlamayı bırak
        console.warn('[FoX] Select: chip kaldırma tutmadı → temizlik durduruldu');
        break;
      }
    }
    if (removed) console.log('[FoX] Select: eski referans chip temizliği →', removed, 'kaldırıldı');
    return removed;
  }

  // ── Bu prompt için seçilecek dosya adları ──────────────────────────────
  //    'map' modunda prompt başına eşlenen adlar; aksi halde (shared/eski yol)
  //    tüm referanslar. __afPromptRefs sidepanel'den gelir.
  const pr = window.__afPromptRefs;
  // GERÇEK mod: transferRefs ile aktarılan refMode. Eski yol (pr.length>0) YANLIŞTI:
  // sidepanel shared modda da promptRefNames'i doldurduğundan her koşu 'map' sanılıyor,
  // 'zaten ekli' kısayolu hiç çalışmıyordu (ekli referans picker'da görünmez → her
  // prompt'ta 2 geçiş × 3 deneme boşa arıyordu). __afRefMode yoksa eski sezgiye düşer.
  const isMapMode = window.__afRefMode
    ? (window.__afRefMode === 'map')
    : (Array.isArray(pr) && pr.length > 0);
  let names = (Array.isArray(pr) && pr.length) ? (pr[idx] || []) : refImgs.map(r => r.name);
  names = [...new Set(names.filter(Boolean))]; // tekilleştir (aynı referansı 2 kez ekleme)
  // MAP modu: önceki promptun ekli chip'lerini KALDIR (birikme + limit + yanlış görsel
  // önlenir). Bu prompt'un referansı OLMASA BİLE temizlik yapılır (yoksa eski görsel
  // bu prompt'a da uygulanır). Shared modda chip'ler bilerek korunur.
  if (isMapMode) await removeAttachedChips();
  if (!names.length) {
    console.log('[FoX] Select: bu prompt için referans yok (idx', idx, ')');
    return { success: true, selected: 0 };
  }
  console.log('[FoX] Select: idx', idx, '→ adlar:', names.join(', '));

  // Picker'ı bir kez aç (gerekirse birkaç deneme)
  async function openPicker() {
    let root = null;
    for (let attempt = 0; attempt < 3 && !root; attempt++) {
      // GÜVENLİK: önceki indirme etkileşiminden kalmış açık bir ⋮ bağlam menüsü varsa
      // (ör. SW yeniden başladıysa) ÖNCE kapat — picker onun üstüne açılıp çakışmasın.
      const ctxMenuOpen = [...document.querySelectorAll('[role="menu"]')].some(m => {
        const r = m.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /indir|download/i.test(m.textContent || '');
      });
      if (ctxMenuOpen) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(250); }
      const pbOpen = findPlusBtn();
      if (!pbOpen) { console.log('[FoX] Select: + btn yok'); return null; }
      pbOpen.click();
      for (let i = 0; i < 14; i++) { await wait(400); root = findPickerRoot(); if (root) break; }
      if (!root) await wait(400);
    }
    return root;
  }

  // GERÇEK FLOW DAVRANIŞI: picker'da bir kart TEK tıklamada SEÇİLMİYOR; İKİ tıklama
  // gerekiyor (ikinci tıkta seçilir VE picker kendiliğinden KAPANIR). Yani çoklu
  // seçim YOK → her referans AYRI oturum: aç → çift tıkla → kapanır → tekrar aç.
  // "İsteme ekle" butonu kullanılmıyor (çift tık zaten ekleyip kapatıyor).
  function robustDoubleClick(el) {
    robustClick(el);
    return wait(200).then(() => { // wait = __afWait → arka plan sekmede kısılmaz
      robustClick(el); // ikinci tık → asıl seçim
      try { el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); } catch (_) {}
    });
  }

  // React-kontrollü input'a değer yaz (native setter + input/change event)
  function setNativeValue(input, value) {
    try {
      const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
      if (d && d.set) d.set.call(input, value); else input.value = value;
      input.dispatchEvent(new Event('input',  { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) {}
  }

  // İlk açış (teşhis dökümü için). BAŞARISIZ OLSA BİLE ÇIKMA — özellikle ilk promptta
  // upload'tan hemen sonra picker geç oturabiliyor; aşağıdaki per-name döngüsü zaten
  // kendi içinde tekrar tekrar açmayı deniyor. Eskiden burada return ediliyordu →
  // ilk prompt hiç referans seçemeden çıkıyordu (regresyon). Artık sadece uyarı.
  let root = await openPicker();
  if (!root) {
    console.warn('[FoX] Select: ilk açış başarısız → per-name döngüsünde tekrar denenecek');
  }

  // TEŞHİS: picker açılır açılmaz görünen kartların KISA etiketini topla.
  //   Bu, "isimler neden eşleşmiyor / kaç kart var" sorusunu net cevaplar.
  //   Kartın metni + img alt/title'dan ilk 30 karakter; en fazla 12 kart.
  const cardLabel = c => {
    const im = c.querySelector('img');
    return (((c.getAttribute('aria-label') || c.getAttribute('title') ||
      im?.getAttribute('alt') || im?.getAttribute('title') ||
      (c.textContent || '').trim()) || '(boş)').replace(/\s+/g, ' ').slice(0, 30));
  };
  let cardDump = '';
  let cardsFoundFirst = 0;
  try {
    const firstCards = collectUploadCards(findPickerRoot() || root);
    cardsFoundFirst = firstCards.length;
    cardDump = firstCards.slice(0, 12).map(cardLabel).join(' ¦ ');
    // TÜM REFERANS KİMLİKLERİNİ YAKALA (yalnız bu promptunkini DEĞİL). Picker'da TÜM yüklenen
    // referans kartları görünür; her birinin Flow medya kimliğini (?name=) al → indirme feed'de
    // KİMLİKLE hariç tutar. KRİTİK (log kanıtı): map modda prompt 0 yalnız 1 referansa eşli →
    // eski seçim-yakalama 1/4 yakalıyordu, kalan 3 referans seçilmeden feed'de görünüp
    // İNDİRİLMEYE çalışılıyordu. Tümünü baştan yakalayınca hiçbiri denenmez. Kimlik picker↔feed
    // AYNI (log: yakalanan 3d931df0 feed'de 'r' işaretlendi) → kesin çalışır.
    if (root && refImgs.length) {
      window.__afRefIds = window.__afRefIds || {};
      let cap = 0;
      for (const card of firstCards) {
        if (!refImgs.some(r => rowMatchesName(card, r.name))) continue;
        const im = card.querySelector('img');
        const src = im ? (im.src || im.currentSrc || '') : '';
        const id = (src.match(/[?&]name=([^&]+)/) || [])[1];
        if (id && !window.__afRefIds[id]) { window.__afRefIds[id] = 1; cap++; }
      }
      if (cap) console.log('[FoX] Select: TÜM referans kimlikleri yakalandı +' + cap,
                           '→ toplam', Object.keys(window.__afRefIds).length);
    }
  } catch (_) {}

  let selectedTotal = 0;
  let matchedTotal  = 0;
  const usedNames = new Set(); // adla tekilleştir (picker her seferinde yeniden açılıyor)
  // Uzun ad ÖNCE: "image (1).png" gibi adlar "image.png" kartına yanlış eşleşmesin
  // diye en uzun (en spesifik) adı önce eşleştirir.
  const ordered = [...names].sort((a, b) => b.length - a.length);

  // FLOW REFERANS LİMİTİ: Flow prompt başına en fazla N referans görsele izin veriyor
  // (video üretiminde 3). Limit dolunca "Maksimum ... ulaşıldı / Maximum ... reached"
  // uyarısı çıkıyor ve fazladan eklenen referans SİLİK kalıyor. Bunu görünce kalan
  // referansları eklemeyi BIRAKIRIZ → boşuna 6 deneme + silik chip oluşmaz. Sayıyı
  // sabit yazmayız; uyarıyı okuyarak çalışır (Flow limiti değişse de uyum sağlar).
  let limitHit = false;
  function maxRefsReached() {
    return [...document.querySelectorAll('div, span, p, li')].some(el => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const t = (el.textContent || '').toLowerCase();
      if (t.length > 200) return false; // kısa uyarı kutusu; uzun sayfa metnini ele
      // ÇOK DİLLİ: "maksimum ... ulaşıldı" uyarısı her dilde farklı; eski liste TR/EN'di →
      // diğer dillerde limit algılanmayıp kalan referanslar için boşa 6'şar deneme yapılıyordu.
      const hasMax  = t.includes('maksimum') || t.includes('maximum') || t.includes('maximal') ||
                      t.includes('máximo') || t.includes('massimo') || t.includes('максим') ||
                      t.includes('最大') || t.includes('최대') || t.includes('अधिकतम');
      const hasFull = t.includes('ulaşıl') || t.includes('ulasil') || t.includes('reached') ||
                      t.includes('izin veril') || t.includes('allowed') || t.includes('atteint') ||
                      t.includes('erreicht') || t.includes('alcanzado') || t.includes('atingido') ||
                      t.includes('raggiunto') || t.includes('достигнут') || t.includes('達し') ||
                      t.includes('도달');
      return hasMax && hasFull;
    });
  }

  // TEK referansı seç: aç → ÇİFT tık → picker kapanırsa BAŞARILI. maxAttempts kez dener.
  // BAŞARI SİNYALİ: çift tık seçince picker KENDİLİĞİNDEN kapanır; açık kalırsa tutmamıştır.
  async function trySelectOne(wantName, maxAttempts) {
    let done = false, everMatched = false;
    // ZATEN EKLİ KONTROLÜ: Flow referansı önceki prompttan tutmuş olabilir → beklenen kadar
    // (names.length) referans chip'i prompt'a ekliyse, bu referans da ekli demektir; picker'da
    // arama yapma (orada görünmez, takılır), başarı dön. Picker'ı boşuna açma → temiz kal.
    // GÜVENLİK: yalnızca PAYLAŞILAN referans modunda (her prompt aynı ref). MAP modunda (prompt
    // başına FARKLI ref) önceki promptun chip'leri seçim başında zaten KALDIRILIYOR; kalan
    // chip'ler bu promptun kendi seçimleridir ama ad bazında ayırt edilemediği için kısayol
    // map modunda yine de uygulanmaz. isMapMode dış kapsamda __afRefMode'dan belirlenir.
    if (!isMapMode && attachedRefCount() >= names.length) {
      console.log('[FoX] Select: referans zaten ekli (chip mevcut) → atla, başarı:', wantName);
      if (findPickerRoot()) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(300); }
      return { done: true, everMatched: true };
    }
    for (let attempt = 0; attempt < maxAttempts && !done; attempt++) {
      let r = findPickerRoot();
      if (!r) r = await openPicker();
      if (!r) { console.warn('[FoX] Select: picker açılamadı:', wantName); break; }
      await wait(attempt === 0 ? 450 : 300);

      // 1) ÖNCE doğrudan bul (HIZLI — arama yok). Referanslar çoğunlukla görünür,
      //    bu yüzden burada hemen bulunur ve aramaya hiç gerek kalmaz.
      let all  = collectUploadCards(findPickerRoot() || r);
      let card = all.find(c => rowMatchesName(c, wantName)) || null;

      // 2) YALNIZCA bulunamadıysa (çok referansta fold ALTINDA kalmış olabilir) →
      //    picker arama kutusuna adını yazıp filtrele. Arama artık SADECE GEREKİRSE
      //    çalışır → her referansta yavaşlatmaz.
      if (!card) {
        // RU/katlanmış arama: görünür input yoksa "search" ikonunu açıp input'u getir (dilden bağımsız).
        const search = await ensureSearchInput();
        if (search) {
          console.log('[FoX] Select: doğrudan bulunamadı → arama ile filtrele:', wantName);
          setNativeValue(search, wantName.toLowerCase().replace(/\.[a-z0-9]+$/i, ''));
          await wait(650);
          all  = collectUploadCards(findPickerRoot() || r);
          card = all.find(c => rowMatchesName(c, wantName)) || null;
        }
      }

      if (!card) {
        console.warn('[FoX] Select: kart bulunamadı:', wantName, '(deneme', attempt + 1, ')');
        // Picker'ı KAPAT → sonraki deneme TAZE açsın. Özellikle ilk promptta upload'tan
        // hemen sonra kütüphane henüz yüklenmemiş olabilir; taze açış + bekleme yardımcı olur.
        if (findPickerRoot()) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }
        await wait(800);
        continue;
      }
      everMatched = true;
      // KÖK NEDEN (log ile doğrulandı: kart bulunuyor ama seçilmiyor): upload'tan
      // hemen sonra picker RE-RENDER olup bulduğumuz kart elemanını STALE yapıyor →
      // tıklama boşa gidiyor. Çözüm: HER tıktan ÖNCE kartı TAZE bul.
      const reFind = () => (collectUploadCards(findPickerRoot() || r)
                              .find(c => rowMatchesName(c, wantName)) || null);
      let c1 = reFind() || card;
      // HAZIRLIK BEKLEMESİ (silik referans düzeltmesi): kartın görseli TAM YÜKLENMEDEN
      // seçilirse Flow referansı SİLİK/eksik ekliyor ("eklenince silik görünüyor, eklenmiyor"
      // raporu). Görsel zaten yüklüyse anında geçer (ek gecikme yok); değilse en çok ~2.5 sn
      // tam yüklenmesini bekler → seçim temiz olur.
      for (let w = 0; w < 10; w++) {
        const im = c1.querySelector('img');
        if (im && im.complete && im.naturalWidth > 0) break;
        await wait(250);
        c1 = reFind() || c1;
      }
      // REFERANS KİMLİĞİNİ YAKALA: seçilen kartın Flow medya URL'inden kararlı kimliği (?name=)
      // al → indirme pipeline'ı (flowCollectTiles) bu görseli ASLA 'complete' sayıp indirmesin.
      // KRİTİK: %33 zoom Flow virtualization'ını kapattığından feed'deki referans tile'ları artık
      // DOM'da KALIYOR; feed thumbnail'ında dosya adı YAZMADIĞINDAN ad-bazlı hariç tutma yetmiyor.
      // Kimlik (?name=) görsel re-render'larında bile SABİT → kesin hariç tutma. img/bg/alt-img tara.
      try {
        const urls = [];
        const im0 = c1.querySelector && c1.querySelector('img');
        if (im0) { urls.push(im0.src || '', im0.currentSrc || ''); }
        if (c1.querySelectorAll) c1.querySelectorAll('img').forEach(x => urls.push(x.src || '', x.currentSrc || ''));
        try { const bg = getComputedStyle(c1).backgroundImage || ''; const u = (bg.match(/url\(["']?([^"')]+)["']?\)/) || [])[1]; if (u) urls.push(u); } catch (_) {}
        window.__afRefIds = window.__afRefIds || {};
        for (const u of urls) {
          const id = (String(u).match(/[?&]name=([^&]+)/) || [])[1];
          if (id && !window.__afRefIds[id]) { window.__afRefIds[id] = 1; console.log('[FoX] Select: referans kimliği yakalandı', String(id).slice(0, 24)); }
        }
      } catch (_) {}
      console.log('[FoX] Select: kart tıkla →', wantName, '(deneme', attempt + 1, ')');
      robustClick(c1.querySelector('img') || c1);    // kartı SEÇ (tek tık)
      await wait(900);

      // SEÇİMİ ONAYLA: "İsteme ekle" / "Add to prompt" butonu. Flow artık çift tıkta
      // picker'ı KENDİLİĞİNDEN KAPATMIYOR (regresyon: eşleşen var, seçilen 0); kart
      // seçildikten sonra bu butona basılınca isteme eklenip picker kapanır — bu eski,
      // kanıtlı davranıştır. Buton yoksa eski çift-tık yöntemine düşeriz.
      const addBtn = findAddBtn();
      if (addBtn) {
        console.log('[FoX] Select: İsteme ekle →', wantName);
        robustClick(addBtn);
        await wait(1800);
      } else {
        const c2 = reFind() || c1;                    // çift-tık yedeği (tazele)
        const t2 = c2.querySelector('img') || c2;
        robustClick(t2);
        try {
          const rr = t2.getBoundingClientRect();
          t2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, composed: true,
            view: window, clientX: rr.left + rr.width / 2, clientY: rr.top + rr.height / 2, detail: 2 }));
        } catch (_) {}
        await wait(1100);
      }

      // LİMİT: Flow "Maksimum ... ulaşıldı" uyarısını gösterdiyse bu referans (ve kalanlar)
      // eklenemez → boşuna tekrar deneme; bayrağı kaldır, picker'ı kapat, dene'den çık.
      if (maxRefsReached()) {
        console.log('[FoX] Select: Flow referans limiti doldu → kalan referanslar atlanıyor');
        limitHit = true;
        if (findPickerRoot()) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(400); }
        break;
      }

      if (!findPickerRoot()) done = true;            // picker kapandı = seçildi
      else {
        // Tutmadı → picker'ı KAPAT ki sonraki deneme TAZE açsın (stale kart sıfırlanır,
        // ayrıca seçili-ama-kapanmamış durumda tekrar tıklayıp toggle ile bozmayız).
        console.log('[FoX] Select: picker kapanmadı → kapat, taze aç, tekrar:', wantName);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(700);
      }
    }
    // picker açık kaldıysa kapat → sonraki ad temiz başlasın
    if (findPickerRoot()) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(500); }
    return { done, everMatched };
  }

  // 1. GEÇİŞ — tüm referanslar
  for (const wantName of ordered) {
    if (limitHit) break;                           // Flow limiti doldu → kalanları atla
    if (usedNames.has(wantName)) continue;
    const res = await trySelectOne(wantName, 3);
    if (res.everMatched) matchedTotal++;
    if (res.done) { usedNames.add(wantName); selectedTotal++; }
    else if (!limitHit) console.warn('[FoX] Select: referans seçilemedi (1. geçiş):', wantName);
  }

  // 2. GEÇİŞ — DOĞRULAMA: eksik kalan referansları tekrar dene. Tüm seçim tek bir
  // öncelikli withUi içinde olduğundan indirme araya GİREMEZ; eksik kalması ancak
  // o anki tıkın tutmamasından olur → bu ek tur "9. promptta 3/4" gibi eksikleri kapatır.
  const missing = ordered.filter(n => !usedNames.has(n));
  if (missing.length && !limitHit) {               // limit dolduysa 2. geçişi hiç başlatma
    console.log('[FoX] Select: eksik', missing.length, '→ 2. geçiş:', missing.join(', '));
    await wait(600);
    for (const wantName of missing) {
      if (limitHit) break;                         // Flow limiti doldu → kalanları atla
      const res = await trySelectOne(wantName, 3);
      if (res.done) { usedNames.add(wantName); selectedTotal++; }
      else if (!limitHit) console.warn('[FoX] Select: referans seçilemedi (2. geçiş):', wantName);
    }
  }

  console.log('[FoX] Ref selection done — idx', idx, '| seçilen:', selectedTotal, '/', names.length);
  return { success: true, selected: selectedTotal, wanted: names.length,
           cardsFound: cardsFoundFirst, matched: matchedTotal, cardDump };
}

// ══════════════════════════════════════════════════════════════════════
// v119 — KARELER (VIDEO_FRAMES) YOLU
// ══════════════════════════════════════════════════════════════════════
// Flow'un video kompozisyonunda İKİ ayrı yol var (canlı DOM dökümüyle doğrulandı):
//   Malzemeler (VIDEO_REFERENCES) → kompozisyonda yuvarlak "+" vardır; görsel prompt'a
//     REFERANS olarak eklenir. Eklentinin v115'ten beri kullandığı yol.
//   Kareler (VIDEO_FRAMES) → "+" YOKTUR. Prompt kutusunun hemen üstünde iki 50x50 yuva
//     vardır: solda başlangıç, sağda bitiş karesi. Picker'ı bu yuvalar açar.
// İki sekme ancak ÜRETİM AYARLARI PANELİ AÇIKKEN DOM'da bulunur (kapalıyken sayfada
// [role="tab"] hiç yoktur) → aşağıdaki fonksiyon paneli açar, sekmeye basar, kapatır.

// ── Video alt sekmesini seç — MAIN world, self-contained ─────────────────────
// suffix: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES'
async function switchVideoSubTab(suffix) {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms)));
  const isVis = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0;
  };
  // applyGenerationSettings ile AYNI tıklama yöntemi (Radix gerçek olay dizisi bekler)
  function realClick(el) {
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const type of ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try { const Ev = type.startsWith('pointer') ? PointerEvent : MouseEvent; el.dispatchEvent(new Ev(type, { ...base, buttons: (type.includes('up') || type === 'click') ? 0 : 1 })); } catch (_) {}
    }
  }
  function fiberClick(el) {
    try {
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      let f = el[fk];
      while (f) { const p = f.pendingProps || f.memoizedProps || {}; if (typeof p.onClick === 'function') { p.onClick({ type: 'click', isTrusted: true, target: el, currentTarget: el, bubbles: true, preventDefault() {}, stopPropagation() {}, nativeEvent: {} }); return; } f = f.return; }
    } catch (_) {}
  }
  const clickEl = el => { realClick(el); try { el.click(); } catch (_) {} fiberClick(el); };
  const findOpener = () =>
    [...document.querySelectorAll('button[aria-haspopup="menu"]')].filter(isVis)
      .find(b => { const r = b.getBoundingClientRect(); return r.top > innerHeight * 0.55 && r.left > innerWidth * 0.3; }) || null;

  const findTab = () => [...document.querySelectorAll(`[role="tab"][id$="-trigger-${suffix}"]`)].filter(isVis)[0] || null;

  // Panel zaten açıksa (ör. applyGenerationSettings'ten hemen sonra) sekme DOM'da olur.
  let tab = findTab(), opened = false;
  if (!tab) {
    const opener = findOpener();
    if (!opener) { console.log('[FoX][kare] ayar paneli açan buton yok'); return { success: false, error: 'opener_not_found' }; }
    if (opener.getAttribute('aria-expanded') !== 'true') { clickEl(opener); opened = true; }
    for (let i = 0; i < 10 && !tab; i++) { await wait(250); tab = findTab(); }
    // clickEl bilerek ÜÇ yoldan tıklar (sentetik olay dizisi + native click + React onClick).
    // Tetikleyici her tıkta AÇ/KAPA yapan bir bileşense bu, paneli açıp hemen kapatabilir.
    // Sekme gelmediyse ve panel kapalıysa TEK sade tıkla kendini düzelt (panel zaten
    // açıldıysa bu blok HİÇ çalışmaz → applyGenerationSettings'teki kanıtlı davranış aynen).
    if (!tab && opener.getAttribute('aria-expanded') !== 'true') {
      try { opener.click(); } catch (_) {}
      opened = true;
      for (let i = 0; i < 8 && !tab; i++) { await wait(250); tab = findTab(); }
    }
  }
  let already = false;
  if (tab) {
    already = tab.getAttribute('aria-selected') === 'true';
    if (!already) { clickEl(tab); await wait(650); }
  }
  if (opened) { // paneli biz açtıysak biz kapatalım (kompozisyonun üstünü kapatmasın)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    await wait(300);
  }
  console.log('[FoX][kare] alt sekme:', suffix, tab ? (already ? '(zaten seçili)' : 'seçildi') : 'BULUNAMADI');
  return { success: !!tab, suffix, already };
}

// ── Bu prompt'un başlangıç/bitiş karelerini yuvalara yerleştir ───────────────
// MAIN world — self-contained. names = __afPromptRefs[idx] → [başlangıç] | [başlangıç, bitiş]
// BAŞARI SİNYALİ picker'ın kapanması DEĞİL, YUVANIN DOLMASIDIR. Flow'un picker davranışı
// (tek tık / çift tık / "İsteme ekle" / açık kalma) sürümden sürüme değişse bile sonuç
// doğru ölçülür; selectRefsForPrompt'ta yaşanan "seçildi ama kapanmadı → başarısız sayıldı"
// tuzağına düşülmez.
async function selectFramesForPrompt(idx) {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms)));
  const pr    = window.__afPromptRefs || [];
  const names = (pr[idx] || []).filter(Boolean);
  if (!names.length) {
    console.log('[FoX][kare] bu prompt için kare yok (idx', idx, ')');
    return { success: true, wanted: 0, placed: 0, skipped: true };
  }

  const isVis = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  };

  // Koordinatlı gerçek tıklama (selectRefsForPrompt'taki kanıtlı yöntemin aynısı)
  function robustClick(el) {
    try { el.scrollIntoView({ block: 'center' }); } catch (_) {}
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) { try { el.click(); } catch (_) {} return; }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0 };
    const hit = document.elementFromPoint(cx, cy) || el;
    for (const target of (hit === el ? [el] : [hit, el])) {
      try {
        target.dispatchEvent(new PointerEvent('pointerover',  o));
        target.dispatchEvent(new PointerEvent('pointerenter', o));
        target.dispatchEvent(new MouseEvent('mouseover',      o));
        target.dispatchEvent(new PointerEvent('pointerdown',  o));
        target.dispatchEvent(new MouseEvent('mousedown',      o));
        target.dispatchEvent(new PointerEvent('pointerup',    o));
        target.dispatchEvent(new MouseEvent('mouseup',        o));
        target.dispatchEvent(new MouseEvent('click',          o));
      } catch (_) {}
    }
    try { (hit || el).click(); } catch (_) {}
  }
  const esc = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  // ── İKİ KARE YUVASI (soldan sağa: 0 = başlangıç, 1 = bitiş) ────────────────
  // BOŞ yuva  = <div aria-haspopup="dialog"> (BUTTON DEĞİL → buton seçicileri görmez)
  // DOLU yuva = içinde <img> + 'cancel' kaldır ikonu olan ~50x50 öğe
  // İkisinin ARASINDA 32x32 'swap_horiz' butonu durur (canlı DOM dökümüyle doğrulandı).
  //
  // BİRİNCİL YÖNTEM — 'swap_horiz' satırı: yuvaları ETİKETTEN BAĞIMSIZ bulur. Flow dolu
  // yuvayı button yerine div olarak render etse bile (ya da tersi) çalışır; ligature
  // 'swap_horiz' Flow'un TÜM dillerinde aynıdır.
  // YEDEK — geometri: satır bulunamazsa prompt kutusunun hemen üstündeki 50x50 kutular.
  function slotBoxOf(el) {
    const r = el.getBoundingClientRect();
    return (r.width >= 38 && r.width <= 78 && r.height >= 38 && r.height <= 78) ? r : null;
  }
  function frameSlots() {
    const out = [];
    // 1) swap_horiz butonunun bulunduğu satırın 50x50 çocukları
    const swapLeaf = [...document.querySelectorAll('i, span, button, [role="button"]')].find(el => {
      if (el.querySelector('*')) return false;
      return (el.textContent || '').trim().toLowerCase() === 'swap_horiz';
    });
    if (swapLeaf) {
      const swapBtn = swapLeaf.closest('button, [role="button"]') || swapLeaf;
      const row = swapBtn.parentElement;
      if (row) {
        for (const ch of row.children) {
          if (ch === swapBtn || !isVis(ch)) continue;
          const r = slotBoxOf(ch);
          if (r) out.push({ el: ch, filled: !!ch.querySelector('img'), left: r.left });
        }
      }
    }
    // 2) Yedek: prompt kutusunun HEMEN üstündeki 50x50 kutular (dolu ya da dialog açan)
    if (out.length < 2) {
      const boxes = [...document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]')].filter(isVis);
      boxes.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      if (boxes[0]) {
        const boxTop = boxes[0].getBoundingClientRect().top;
        const seen = new Set(out.map(o => o.el));
        for (const el of document.querySelectorAll('[aria-haspopup="dialog"], button, [role="button"]')) {
          if (seen.has(el) || !isVis(el)) continue;
          const r = slotBoxOf(el);
          if (!r) continue;
          if (r.bottom > boxTop + 12 || r.top < boxTop - 220) continue;   // kutunun HEMEN üstü
          const filled = !!el.querySelector('img');
          if (!filled && el.getAttribute('aria-haspopup') !== 'dialog') continue;
          seen.add(el);
          out.push({ el, filled, left: r.left });
        }
      }
    }
    out.sort((a, b) => a.left - b.left);
    return out;
  }
  const slotFilled = i => { const s = frameSlots()[i]; return !!(s && s.filled); };

  // ── Dolu yuvayı boşalt: içindeki 'cancel/close' ikon yaprağına bas ─────────
  async function clearSlots() {
    for (let round = 0; round < 8; round++) {
      const filled = frameSlots().filter(s => s.filled);
      if (!filled.length) return true;
      const el = filled[0].el;
      const r = el.getBoundingClientRect();
      // kaldır ikonu yalnız üzerine gelinince görünebiliyor → önce hover
      try {
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      } catch (_) {}
      await wait(220);
      const icon = [...el.querySelectorAll('*')].find(x => {
        if (x.querySelector('*')) return false;                     // yaprak (ligature metni)
        const tx = (x.textContent || '').trim().toLowerCase();
        return tx === 'cancel' || tx === 'close' || tx === 'remove' || tx === 'delete';
      });
      if (!icon) { console.warn('[FoX][kare] kaldır ikonu bulunamadı → temizlik durduruldu'); return false; }
      robustClick(icon);
      await wait(450);
    }
    return !frameSlots().some(s => s.filled);
  }

  // ── Picker yardımcıları (selectRefsForPrompt ile AYNI mantık) ──────────────
  const isBig = el => { if (!el) return false; const r = el.getBoundingClientRect();
    return r.width > 340 && r.height > 220 && window.getComputedStyle(el).display !== 'none'; };
  const SEARCH_RE = /ara|search|öğe|поиск|buscar|pesquisar|rechercher|suchen|cerca|zoek|検索|검색|搜索|搜尋|tìm|بحث|खोज/;
  function searchInputsIn(scope) {
    return [...(scope || document).querySelectorAll('input[type="text"], input[type="search"], input:not([type])')].filter(inp => {
      const r = inp.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = ((inp.getAttribute('placeholder') || '') + ' ' + (inp.getAttribute('aria-label') || '') + ' ' + (inp.getAttribute('data-testid') || '')).toLowerCase();
      return SEARCH_RE.test(s);
    });
  }
  // KRİTİK (v120): KAPSAM verilirse arama kutusu YALNIZ picker'ın içinde aranır.
  // Flow'un sayfa ÜSTÜNDEKİ genel arama kutusu da bu desene uyuyor ve DOM'da daha ÖNCE
  // geldiğinden eski sürüm dosya adını ORAYA yazıyordu → picker hiç filtrelenmiyor, kart
  // bulunamıyordu. Çiftler modunda tek partide 40 görsel yüklendiği için ilk kareler
  // listede görünmüyor ve HER seçimde aramaya düşülüyor → mod tamamen çalışmıyordu
  // (Başlangıç 20, Zincir 21 görselde kartlar görünür kaldığından sorun çıkmıyordu).
  // Kapsam verilmezse (findPickerRoot'un yedek yolu) eski davranış birebir korunur.
  function findPickerSearch(scope) {
    if (!scope) return searchInputsIn(document)[0] || null;
    const inner = searchInputsIn(scope)[0];
    if (inner) return inner;
    // Portal: DOM'da picker'ın dışında ama EKRANDA picker'ın içinde duran input de kabul
    const pr = scope.getBoundingClientRect ? scope.getBoundingClientRect() : null;
    if (!pr || pr.width <= 0) return null;
    return searchInputsIn(document).find(inp => {
      const r = inp.getBoundingClientRect();
      return r.left >= pr.left - 8 && r.right <= pr.right + 8 &&
             r.top  >= pr.top  - 8 && r.bottom <= pr.bottom + 8;
    }) || null;
  }
  // Arama kutusu katlanmış olabilir (RU'da görünür input yok, 'search' ligature'lı İKON
  // BUTON var) → picker İÇİNDEKİ o butona basıp input'u açar. Görünür input varsa hiç
  // tıklamaz (TR/EN davranışı aynen). selectRefsForPrompt'taki kanıtlı yöntemin eşi.
  async function ensureSearchInput(scope) {
    let s = findPickerSearch(scope);
    if (s) return s;
    const btn = [...(scope || document).querySelectorAll('button, [role="button"]')].find(b => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (b.getAttribute('aria-haspopup')) return false;      // sıralama/filtre menüsü değil
      const tx  = (b.textContent || '').toLowerCase();
      const lbl = (b.getAttribute('aria-label') || '').toLowerCase();
      return tx.includes('search') || SEARCH_RE.test(lbl);
    });
    if (!btn) return null;
    robustClick(btn);
    for (let i = 0; i < 8; i++) { await wait(200); s = findPickerSearch(scope); if (s) return s; }
    return null;
  }
  function findPickerRoot() {
    const dlgs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(isBig);
    if (dlgs.length) return dlgs[dlgs.length - 1];
    const s = findPickerSearch();
    if (s) {
      let el = s.parentElement;
      for (let i = 0; i < 14 && el && el !== document.body; i++) {
        if (isBig(el) && [...el.querySelectorAll('img')].some(im => /^https?:/.test(im.src || ''))) return el;
        el = el.parentElement;
      }
    }
    return null;
  }
  function collectUploadCards(root) {
    const scope = root || document;
    const seen = new Set(), out = [];
    for (const im of [...scope.querySelectorAll('img')]) {
      if (!/^https?:/.test(im.src || '')) continue;
      let el = im, card = null;
      for (let i = 0; i < 6 && el && el !== scope; i++) {
        if (el.matches && el.matches('button, [role="button"], li, a, [tabindex]')) { card = el; break; }
        el = el.parentElement;
      }
      if (!card) card = im.closest('div') || im;
      if (seen.has(card)) continue;
      const r = card.getBoundingClientRect();
      if (r.width < 28 || r.height < 24 || r.width > 700 || r.height > 520) continue;
      if (window.getComputedStyle(card).display === 'none') continue;
      seen.add(card); out.push(card);
    }
    out.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top ||
                       a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    return out;
  }
  function rowMatchesName(card, name) {
    if (!name) return false;
    const n = name.toLowerCase();
    const im = card.querySelector('img');
    const txt = [card.textContent || '', card.getAttribute('aria-label') || '', card.getAttribute('title') || '',
                 im ? (im.getAttribute('alt') || '') : '', im ? (im.getAttribute('title') || '') : ''].join(' ').toLowerCase();
    if (txt.includes(n)) return true;
    const stem = n.replace(/\.[a-z0-9]+$/, '');
    return stem.length >= 4 && txt.includes(stem);
  }
  function findAddBtn() {
    const adds = [...document.querySelectorAll('button, [role="button"]')].filter(b => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (b.getAttribute('aria-haspopup')) return false;   // menü/dialog açıcıları ele
      const s = (b.textContent + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
      return /steme ekle|add to prompt|в запрос|добавить|añadir|agregar|adicionar|ajouter|hinzufügen|aggiungi|toevoegen|追加|추가|添加|新增|thêm|إضافة|जोड़/.test(s);
    });
    if (!adds.length) return null;
    const inDlg = adds.filter(b => b.closest('[role="dialog"], [aria-modal="true"]'));
    const pick = inDlg.length ? inDlg : adds;
    pick.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return pick[0];
  }
  function setNativeValue(input, value) {
    try {
      const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
      if (d && d.set) d.set.call(input, value); else input.value = value;
      input.dispatchEvent(new Event('input',  { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) {}
  }
  // Referans kimliğini yakala → indirme pipeline'ı bu görseli ASLA video sanıp indirmesin
  function captureRefId(card) {
    try {
      window.__afRefIds = window.__afRefIds || {};
      const urls = [];
      if (card.querySelectorAll) card.querySelectorAll('img').forEach(x => urls.push(x.src || '', x.currentSrc || ''));
      for (const u of urls) {
        const id = (String(u).match(/[?&]name=([^&]+)/) || [])[1];
        if (id && !window.__afRefIds[id]) window.__afRefIds[id] = 1;
      }
    } catch (_) {}
  }

  // ── Tek yuvayı doldur ─────────────────────────────────────────────────────
  async function fillSlot(slotIdx, wantName, maxAttempts) {
    const label = slotIdx === 0 ? 'başlangıç' : 'bitiş';
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (slotFilled(slotIdx)) return true;                       // önceki deneme tutmuş
      const slots = frameSlots();
      const slot = slots[slotIdx];
      if (!slot) { console.warn('[FoX][kare]', label, 'yuvası bulunamadı (deneme', attempt + 1, ')'); await wait(700); continue; }

      robustClick(slot.el);                                        // yuva → picker açılır
      let root = null;
      for (let i = 0; i < 14 && !root; i++) { await wait(400); root = findPickerRoot(); }
      if (!root) { console.warn('[FoX][kare] picker açılmadı:', label); await wait(600); continue; }

      // Kartı ADIYLA bul; görünmüyorsa PICKER'IN KENDİ arama kutusuyla filtrele
      // (kapsam şart: sayfanın üstündeki genel arama kutusuna yazmak hiçbir şey filtrelemez).
      let card = collectUploadCards(root).find(c => rowMatchesName(c, wantName)) || null;
      if (!card) {
        const scope = findPickerRoot() || root;
        const s = await ensureSearchInput(scope);
        if (s) {
          console.log('[FoX][kare] doğrudan bulunamadı → picker aramasıyla filtrele:', wantName);
          setNativeValue(s, wantName.toLowerCase().replace(/\.[a-z0-9]+$/i, ''));
          await wait(900);
          card = collectUploadCards(findPickerRoot() || root).find(c => rowMatchesName(c, wantName)) || null;
        } else {
          console.warn('[FoX][kare] picker arama kutusu bulunamadı:', wantName);
        }
      }
      if (!card) { console.warn('[FoX][kare] kart bulunamadı:', wantName, '(' + label + ', deneme', attempt + 1, ')'); esc(); await wait(800); continue; }

      // Görsel tam yüklenmeden seçilirse Flow kareyi SİLİK/eksik alıyor → tam yüklenmeyi bekle
      for (let w = 0; w < 10; w++) {
        const im = card.querySelector('img');
        if (im && im.complete && im.naturalWidth > 0) break;
        await wait(250);
        card = collectUploadCards(findPickerRoot() || root).find(c => rowMatchesName(c, wantName)) || card;
      }
      captureRefId(card);
      robustClick(card.querySelector('img') || card);
      await wait(900);

      // Onay butonu varsa bas; yoksa çift tık yedeği (picker sürümüne göre ikisinden biri)
      const addBtn = findAddBtn();
      if (addBtn) { robustClick(addBtn); await wait(1400); }
      else {
        const c2 = collectUploadCards(findPickerRoot() || root).find(c => rowMatchesName(c, wantName)) || card;
        const t2 = c2.querySelector('img') || c2;
        robustClick(t2);
        try {
          const rr = t2.getBoundingClientRect();
          t2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, composed: true, view: window,
            clientX: rr.left + rr.width / 2, clientY: rr.top + rr.height / 2, detail: 2 }));
        } catch (_) {}
        await wait(1200);
      }

      // BAŞARI = yuva doldu (picker açık kalsa bile)
      for (let i = 0; i < 12; i++) {
        if (slotFilled(slotIdx)) {
          if (findPickerRoot()) { esc(); await wait(400); }
          console.log('[FoX][kare]', label, 'karesi yerleşti →', wantName);
          return true;
        }
        await wait(300);
      }
      console.warn('[FoX][kare]', label, 'yuvası dolmadı, tekrar denenecek:', wantName);
      if (findPickerRoot()) { esc(); await wait(700); }
    }
    return false;
  }

  // ── Akış: önce ESKİ kareleri temizle, sonra sırayla yerleştir ──────────────
  // Temizlik şart: Flow kareleri promptlar arası TUTUYOR → temizlenmezse 2. video
  // 1.'nin karesiyle üretilir (zincir/çiftler modunda sonuç tamamen kayar).
  const cleared = await clearSlots();
  const slots0  = frameSlots().length;
  let placed = 0;
  const okStart = await fillSlot(0, names[0], 3);
  if (okStart) placed++;
  let okEnd = null;
  if (names[1]) {
    okEnd = await fillSlot(1, names[1], 3);
    if (okEnd) placed++;
  }
  console.log('[FoX][kare] idx', idx, '| istenen:', names.join(' → '), '| yerleşen:', placed, '/', names.length);
  return { success: placed === names.length, wanted: names.length, placed,
           startOk: okStart, endOk: okEnd, cleared, slots: slots0, names };
}

// ══════════════════════════════════════════════════════════════════════
// SIRALI OTO İNDİRME — üretimle EŞ ZAMANLI, sıra ASLA bozulmaz
// ══════════════════════════════════════════════════════════════════════
//
// Sorun: bazı görsellerin üretimi daha uzun sürer. Sıradaki görseli daha
// önce indirip numaralandıran eklentilerde sıra karışır.
//
// Çözüm: Flow akışında en yeni SOL ÜSTtedir; en eski (ilk prompt) SAĞ ALTtadır
// ve yeni tile'lar hep üste eklendiği için en eskinin sırası DEĞİŞMEZ.
// Pipeline her zaman "en eski → en yeni" sırada ilerler. Bir sonraki tile
// HENÜZ üretiliyorsa (% görünüyorsa) BEKLER, ASLA atlamaz. Numaralandırma
// global ve sıralıdır: 0001, 0002, 0003...
//
// Üretim hiç durmaz: pipeline ayrı çalışır ve UI kilidini yalnızca sağ tık →
// menü → kalite seçimi gibi kısa DOM etkileşimi boyunca tutar; upscale ve
// indirme beklemesi sırasında kilidi bırakır.

// Galeriyi EN ALTA (EN ESKİYE) kaydır → pipeline gerçek EN ESKİ tile'dan başlasın.
// Flow galeriyi SANALLAŞTIRDIĞINDAN en alta inmezse yalnız görünen (en YENİ) tile'ları
// görüp karışık sırayla işliyor. SAĞLAM versiyon: TÜM kaydırma kapsayıcılarını (görsel
// atalarından overflow'lu olanlar) + window'u en alta kaydırır; LAZY-LOAD için tile SAYISI
// (yeni tile geliyor mu) stabil olana dek tekrarlar → 100-200 görselde de gerçekten en alta iner.
// (Manuel "Sonradan indir" kullanır; en eski tile'dan sıralı indirme için ŞART.)
async function scrollGalleryToOldest(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: async () => {
        const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme
        const tileCount = () => [...document.querySelectorAll('img,video')]
          .filter(m => { const r = m.getBoundingClientRect(); return r.width > 120 && r.height > 80; }).length;
        // YAPI-BAĞIMSIZ KAYDIR: window + sayfa kökü + TÜM kaydırılabilir div'leri en alta it,
        // her birine 'scroll' olayı gönder (lazy-load IntersectionObserver/scroll dinleyicisi
        // tetiklensin). Flow galeri kapsayıcısı ne olursa olsun yakalanır.
        function scrollDownAll() {
          try { window.scrollTo(0, document.documentElement.scrollHeight || 1e9); window.dispatchEvent(new Event('scroll')); } catch (_) {}
          try { const r = document.scrollingElement || document.documentElement; r.scrollTop = r.scrollHeight; } catch (_) {}
          for (const el of document.querySelectorAll('div')) {
            if (el.scrollHeight > el.clientHeight + 150) {
              const cs = getComputedStyle(el);
              if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') {
                try { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (_) {}
              }
            }
          }
        }
        // EN AZ ~5 sn aktif kaydır (i>=9 → 10 tur × 500ms); sonra tile sayısı 6 tur (≈3 sn)
        // üst üste artmazsa (gerçekten en altta) dur. Maks ~70 sn üst sınır (çok büyük galeri).
        let stable = 0, last = -1;
        for (let i = 0; i < 140; i++) {
          scrollDownAll();
          await wait(500);
          const c = tileCount();
          if (c === last) stable++; else { stable = 0; last = c; }
          if (i >= 9 && stable >= 6) break;
        }
      }
    });
    await pageSleep(tabId, 600);
  } catch (e) { console.warn('[FoX][DL] galeri en-eskiye kaydırma hatası:', e.message); }
}

async function downloadPipeline(manual = false) {
  if (dlLoopActive) { console.log('[FoX][DL] pipeline zaten çalışıyor'); return; }
  // Armed for the whole run, exactly as the original build behaved while
  // downloading. Per-file arming was tried and is better for coexisting with
  // other download extensions, but it leaves gaps where our own naming depends
  // on nobody else listening — not worth the risk to the core feature. We still
  // disarm the moment the pipeline ends, so an IDLE FoX never touches anyone
  // else's downloads.
  armFilenameListener();
  if (!manual && !state.autoDownload) return;
  dlLoopActive = true;
  const myToken = ++dlRunToken; // bu döngünün kimliği; daha yeni bir döngü başlarsa bu çıkar
  dlCancel = false; // yeni pipeline taze başlar (önceki stopAutoDownload/cancel bayrağı temizlenir)
  if (!manual) { state.autoDlActive = true; try { persist(); broadcast(); } catch (_) {} } // "Oto indirmeyi durdur" butonu görünsün
  if (manual) {
    // KRİTİK: manuel başlatma (persist/broadcast) HATA atsa bile dlLoopActive takılı
    // kalmamalı — yoksa sonraki "Sonradan indir" hep 'busy' döner (buton kırmızıya
    // dönmez + indirme başlamaz). Bu yüzden kendi try/catch'i ile koruyoruz.
    try {
      // Toplu indirme: baştan, taze klasör; status'tan bağımsız çalışır.
      // Üretim bittiği için takılı kalmış UI kilidini temizle (manuel indirme bloke olmasın).
      if (!loopActive) { uiLock = false; uiPriorityPending = 0; }
      dlCancel = false;
      state.bulkDownloading = true; // sidepanel butonu "Durdur"a döner
      state.dlDoneKeys = {}; state.dlFailedKeys = {}; state.dlRefKeys = {}; state.dlBaseline = null; state.dlDone = 0; state.dlFolder = makeDownloadFolder();
      state.dlSavedSlots = {}; state.dlSurplusKeys = {}; // v124: taze klasör → indirilen-dosya kaydı da sıfırlanır
      await persist(); broadcast();
      logEvent('start', 'Bulk download started — ' + state.dlFolder + ' | ' + AF_BUILD);
    } catch (e) {
      console.error('[FoX][DL] manuel başlatma hatası → dlLoopActive sıfırlanıyor:', e);
      dlLoopActive = false; state.bulkDownloading = false; disarmFilenameListener();
      try { broadcast(); } catch (_) {}
      return;
    }
  }
  // Sekme arka plandayken de çalışabilsin: bekleme yardımcısı + atılma koruması
  // (auto modda handleStart zaten yapıyor; idempotent — manuel "Sonradan indir" için şart).
  await installPageWaitHelper(state.tabId);
  await setTabAutoDiscard(state.tabId, false);
  await setPageVideoOnly(state.tabId, state.videoOnly); // VİDEO üretimi → yalnız videolar insin, referans görseller değil
  // Referans adlarını sayfaya AKTAR → flowCollectTiles referansları TANISIN ve İNDİRMESİN.
  // Yoksa referans görselleri normal görsel sanılıp 0001,0002… diye iniyor ve numarayı kaydırıyor.
  // HEM AUTO HEM MANUEL: auto modda downloadPipeline, runAutomation ile EŞ ZAMANLI başlıyor;
  // runAutomation içindeki transferRefs'e ulaşılmadan pipeline ilk taramayı yaparsa
  // __afRefImages BOŞ olur → feed'deki referans 'complete' sanılıp İNDİRİLİR. state.refImages
  // handleStart'ta hemen hazır olduğundan burada baştan aktararak bu yarışı kapatıyoruz.
  if ((state.refImages && state.refImages.length) ||
      (state.refIdMap && Object.keys(state.refIdMap).length)) { // v107: kalıcı kimlikler de aktarılır
    try { await transferRefs(state.tabId); }
    catch (e) { console.warn('[FoX][DL] ref transfer err:', e.message); }
  }
  if (manual) {
    // VİDEO-ONLY manuel indirmede %33 ZOOM (v107): konum-bazlı video numarası TÜM tile'ların
    // DOM'da olmasına dayanır; %33'te Flow sanallaştırması devreye girmez (oto indirmedeki
    // güvencenin aynısı). restoreZoomIfForced her çıkış yolunda geri alır (bayrak guard'lı).
    if (state.videoOnly && state.tabId && !state.zoomForced) {
      let pz = 1;
      try { pz = await chrome.tabs.getZoom(state.tabId); } catch (_) {}
      state.prevZoom = (pz && pz > 0.5) ? pz : 1;
      state.zoomForced = true;
      await setAutoZoom(state.tabId, 0.33);
      await persist();
    }
    // GALERİYİ EN ALTA (EN ESKİYE) KAYDIR — "Sonradan indir"de ŞART: 100-200 görsel/video varsa
    // pipeline gerçek EN ESKİ tile'dan başlasın (Flow sanallaştırmasında yalnız en-yeniyi görüp
    // sırayı karıştırmasın). Sağlam fonksiyon (tile-sayısı stabil olana dek tüm kapsayıcıları
    // kaydırır) → büyük galeride de gerçekten en alta iner; sonra scrollIntoView ile yukarı ilerler.
    console.log('[FoX][DL] manuel: galeri en eskiye kaydırılıyor (büyük galeri için sabırlı)…');
    await scrollGalleryToOldest(state.tabId);
  }
  console.log('[FoX][DL] pipeline başladı. manual:', manual, '| klasör:', state.dlFolder);
  // Teşhis: üretilen görseller sayfada nasıl render ediliyor? (bir kez)
  try {
    const dbg = await chrome.scripting.executeScript({
      target: { tabId: state.tabId }, world: 'MAIN', func: flowDebugDump
    });
    console.log('[FoX][DL] TEŞHİS:', JSON.stringify(dbg?.[0]?.result || {}));
  } catch (e) { console.warn('[FoX][DL] debug err:', e.message); }
  // v113: ağ telemetri sarmalayıcısı (idempotent; salt teşhis, sayfa davranışını değiştirmez)
  try {
    await chrome.scripting.executeScript({ target: { tabId: state.tabId }, world: 'MAIN', func: flowNetTap });
  } catch (_) {}
  try {
    let genWait = 0;   // aynı 'üretiliyor' tile'da kaç tur beklendi (takılma guard)
    let trigFail = 0;  // aynı complete tile'da kaç tetik denemesi başarısız
    let skipSeen = 0;  // aynı tile'da art arda kaç kez 'atla' durumu görüldü
    let holdSeen = 0;  // başarısız tile, görünmeyen-kuyruk guard'ında kaç tur bekletildi
    let goneSeen = 0;  // aynı tile için art arda kaç kez 'target-gone' (DOM'dan kaymış) görüldü
    let lastKey  = '';  // hedef tile (key) değişince sayaçları sıfırla
    let lastSnapshot = '';
    let hiddenWarned = false; // sekme gizliyken tek sefer logla
    let refDiagLogged = false; // referans teşhisi tek sefer (SW konsolu)
    let failDiagSig = '';  // v113: başarısız-kart teşhis imzası — imza DEĞİŞTİKÇE loglanır.
    let failDiagCnt = 0;   // (v112'nin tek-seferliği sayfanın <script> veri bloğuna takılıp koşunun
                           //  6. saniyesinde boşa yanmıştı → gerçek hata anından hiç veri alınamadı.
                           //  Artık script metni taranmıyor + koşu başına en çok 3 farklı kayıt.)
    // (v114: NET telemetri sayaçları artık modül kapsamında — harvestNetToState kullanır)
    let endGrace = 0;  // üretim bitti (status!=running) ama tile bekliyoruz: tampon sayaç
    let endCount = -1; // son görülen tile sayısı (yeni tile geldi mi anlamak için)
    let endSig = '';   // ilerleme imzası (complete:done:tile) — değişiyorsa bekle, sabitse bitir
    let lastNumIdx = -1; // bu koşuda verilen SON numara slotu — dlNumMap'te kaydı olmayan tile
                         // (oto pipeline'ın kaçırdığı) son kayıtlı numaradan +1 devam etsin diye
    let holdSig = '';     // v111 görünmez-kuyruk guard'ı: beklenen:görünen imzası — değiştikçe sabır tazelenir
    let ghostSig = '';    // v109 slot-zinciri: çapa-hedef arası bölgenin imzası (kararlılık takibi)
    let ghostStable = 0;  // aynı imza kaç ardışık taramada görüldü (hayalet mi, gerçek boşluk mu)
    let ghostHold = 0;    // hayalet yüzünden kaç tur bekletildi (cap ~3 dk → sonra mevcut sayımla devam)

    while (manual || state.status !== 'idle') {
      // TOKEN: daha yeni bir pipeline başladıysa (Durdur sonrası zorla sıfırlama + yeniden
      // başlatma) bu ESKİ döngü hemen çıkar → çift döngü/çift indirme olmaz.
      if (dlRunToken !== myToken) { console.log('[FoX][DL] eski döngü (token uyuşmadı) → çıkılıyor'); break; }
      // İPTAL: kullanıcı "Durdur"a bastıysa manuel indirmeyi hemen sonlandır.
      if (dlCancel) { console.log('[FoX][DL] manuel indirme iptal edildi'); logEvent('done', 'Bulk download stopped'); break; }

      // 0) Sekme GÖRÜNÜR mü? Flow sekmesi arka plana alınırsa (başka pencere öne
      // gelir / başka sekmeye geçilir / pencere küçültülür) Chrome sayfayı render
      // etmeyi durdurur; tile pozisyonları bozulur ve AYNI görsel tekrar inebilir.
      // Bu yüzden sekme gizliyken hiçbir tile toplamayız/indirmeyiz ve imleci
      // İLERLETMEYİZ — sekme öne gelince kaldığı yerden güvenle devam eder.
      // NOT: görünürlük maskesi (installPageWaitHelper) kuruluysa burası 'visible' okur →
      // indirme arka planda da sürer. 'hidden' okunması, maskenin KAYBOLDUĞU anlamına gelir
      // (tek nedeni: Flow sayfası yenilendi). İdempotent kurulumu tazele; maske gelince bir
      // sonraki tur 'visible' okur → indirme kaldığı yerden devam eder. Kurulamazsa (sekme
      // kapalı vb.) eski güvenli davranış korunur: gizliyken duraklat.
      if (await isFlowVisible() === 'hidden') {
        if (!hiddenWarned) {
          hiddenWarned = true;
          console.log('[FoX][DL] Flow sekmesi gizli okundu (maske yok — sayfa yenilenmiş olabilir) → maske yeniden kuruluyor');
          await installPageWaitHelper(state.tabId);
        }
        await sleep(1500);
        continue;
      }
      if (hiddenWarned) {
        hiddenWarned = false;
        console.log('[FoX][DL] Flow sekmesi yeniden görünür → indirme devam ediyor');
      }

      // 1) Tüm tile'ları al (en eski → en yeni), her birinin durumu ile
      let tiles = [];
      try {
        const res = await chrome.scripting.executeScript({
          target: { tabId: state.tabId }, world: 'MAIN', func: flowCollectTiles
        });
        tiles = res?.[0]?.result || [];
      } catch (e) { console.warn('[FoX][DL] collect err:', e.message); }

      // TEŞHİS: tile durumları değiştiğinde tek satır logla (sıra: en eski→yeni)
      const snap = tiles.map((t, i) => i + ':' + t.state[0]).join(' ');
      if (snap !== lastSnapshot) {
        lastSnapshot = snap;
        console.log('[FoX][DL] tile durumları (idx:durum) →', snap || '(boş)');
      }

      // TEŞHİS (tek sefer): referans kimlikleri vs feed tile kimlikleri. "Referans yine iniyor"
      // sorununda eşleşmenin neden tutmadığını KESİNLEŞTİRİR (kimlik yakalandı mı / feed farklı mı).
      if (!refDiagLogged && tiles.some(t => t.state === 'complete' || t.state === 'reference')) {
        refDiagLogged = true;
        try {
          const d = await chrome.scripting.executeScript({ target: { tabId: state.tabId }, world: 'MAIN', func: flowRefDiag });
          console.log('[FoX][DL] REF DIAG →', JSON.stringify(d?.[0]?.result || {}));
        } catch (e) { console.warn('[FoX][DL] ref diag err:', e.message); }
      }

      // TEŞHİS (v113, imza değiştikçe + KALICI log): DOM'da başarısız-kart metni belirince
      // dedektörün onu NASIL gördüğünü kaydet (kaç metin düğümü ışık/shadow DOM'da, kutu
      // boyutları, kapıdan geçti mi, collector kaç 'failed' üretti). logEvent ile persist
      // edilir → sonradan LevelDB'den okunup "kart neden sayılmadı" kesin cevaplanır.
      // v112'de tek-sefer kilidi sayfanın <script> veri bloğundaki eşleşmeyle (FAILDIAG
      // probes tag:SCRIPT, box 3952x2873) 6. saniyede boşa yanmıştı; script artık taranmıyor
      // (flowFailDiag2 + iki collector) ve kayıt imza başına bir kez, koşuda en çok 3 kez.
      if (failDiagCnt < 3) {
        try {
          const d = await chrome.scripting.executeScript({ target: { tabId: state.tabId }, world: 'MAIN', func: flowFailDiag2 });
          const fr = d?.[0]?.result;
          if (fr && (fr.light || fr.shadow)) {
            const sigNow = fr.light + '/' + fr.shadow + '/' + (fr.probes || []).map(p => p.tag + ':' + p.box + ':' + p.pass).join(',');
            if (sigNow !== failDiagSig) {
              failDiagSig = sigNow; failDiagCnt++;
              const fs = JSON.stringify(fr);
              const failCnt = tiles.filter(t => t.state === 'failed').length;
              console.log('[FoX][DL] FAIL DIAG →', fs, '| collector failed:', failCnt);
              logEvent('diag', 'FAILDIAG ' + fs.slice(0, 380) + ' | colFailed:' + failCnt);
            }
          }
        } catch (_) {}
      }

      // AĞ HASADI (v113 telemetri + v114 KESİN EŞLEME): sayfa tamponundaki API yanıt özetlerini
      // al → üretim yanıtlarının uuid'lerini promptMediaMap'e bağla + kalıcı NET telemetrisi yaz.
      await harvestNetToState(state.tabId);

      // KİMLİK-BAZLI SEÇİM (indeks imleci YOK): her tur en eski→yeni TARA, işlenecek
      // İLK tile'ı bul = referans olmayan + henüz indirilmemiş (dlDoneKeys) + kalıcı
      // başarısız olmayan (dlFailedKeys). Kimlik = görsel URL'i (key). Böylece liste
      // bir tur içinde küçülse/kaysa bile (Flow ekran-dışını DOM'dan atınca) hiçbir
      // tile ATLANMAZ — eski indeks imlecinin SESSİZ ATLAMA kusuru ortadan kalkar.
      if (!state.dlDoneKeys)   state.dlDoneKeys = {};
      if (!state.dlFailedKeys) state.dlFailedKeys = {};
      if (!state.dlRefKeys)    state.dlRefKeys = {};
      if (!state.dlSurplusKeys) state.dlSurplusKeys = {}; // v124: onarımdan gelen fazla çıktılar
      // KARARLI KİMLİK: Flow medya URL'i `?name=XXX` taşır; XXX KALICI ve BENZERSİZ medya
      // kimliğidir. URL'in gerisi (redirect token / yüklenme durumu) tarama arasında
      // DEĞİŞEBİLİR → tam URL'i anahtar yaparsak aynı tile "yeni" sanılıp İKİ KEZ sayılır,
      // küme boyutu +2 olur ve bir slot ATLANIR (10→10c, 7d→8b). Sadece name=XXX'i kullan →
      // her tile TEK kararlı kimlik → sayım asla şişmez. (name= yoksa tam URL — yine benzersiz.)
      const stableId = (u) => { const m = (u || '').match(/[?&]name=([^&]+)/); return m ? m[1] : (u || ''); };
      const tileKey = (t) => t.key ? ('k:' + stableId(t.key)) : ('p:' + t.top + ',' + t.left);
      // genIdx (numara slotu) = ŞİMDİYE KADAR SONUÇLANMIŞ tile sayısı (inen + kalıcı
      // başarısız). KRİTİK: bunu CANLI TARAMADAN saymıyoruz! Galeride çok tile olunca Flow
      // ekran-dışı (inmiş) tile'ları DOM'dan ATIYOR (virtualization) → canlı sayım EKSİK
      // kalıp AYNI numarayı tekrar veriyordu (0003 ×3, 0006c ×5...). KALICI küme boyutu
      // virtualization'dan ETKİLENMEZ → MONOTON artar, numara ASLA tekrarlamaz.
      // NUMARA: inen + GERÇEK başarısız (done+failed). Başarısız tile KENDİ slotunu TÜKETİR →
      // boşluk bırakır ama KAYDIRMAZ: 0001 sonrası 0001b hatalıysa o slot boş kalır, sonraki inen
      // 0002 olur (v37/v1.1.1 davranışı — kullanıcı isteği). GEÇİCİ uyarılar (throttle: olağan
      // dışı/yoğun) v77'de 'failed' SAYILMAZ (beklenir, complete olur) → yalnız GERÇEK hatalar
      // (genuine) slot tüketir → phantom kaynaklı sahte boşluk olmaz.
      const genIdx = Object.keys(state.dlDoneKeys).length + Object.keys(state.dlFailedKeys).length;
      // YENİDEN-ANAHTARLANAN BAŞARISIZ TILE GÖÇÜ (v106): başarısız tile'ın kimliği "önceki
      // complete tile'ın kimliği + ofset"e çapalıdır (F|anchor|off). Videolar SIRASIZ
      // tamamlandığından, işaretleme anında henüz görünmeyen/tamamlanmamış daha ESKİ bir tile
      // SONRADAN complete olursa çapa değişir → aynı fiziksel tile YENİ anahtarla "yeni
      // başarısız" sanılıp İKİNCİ kez sayılır ve sonraki tüm numaralar +1 kayardı. Tespit:
      // kayıtlı F| anahtarının çapası şu an GÖRÜNÜR complete'ler arasında ama anahtarın
      // kendisi taramadaki hiçbir başarısız tile'da yok → ÖKSÜZ kayıt. Taramada bilinmeyen
      // ve finalize bölgesinde kalan (ordinal < genIdx) başarısız tile varsa öksüz anahtar
      // ona TAŞINIR: sayı değişmez, yeniden doğrulama/çift sayım olmaz. Gerçekten YENİ bir
      // başarısız tile sınırda (ordinal ≥ genIdx) olduğundan taşınmaz → eski davranış aynen.
      {
        const curFailedKeys = [];
        const curCompleteIds = new Set();
        let ord = 0;
        for (const t of tiles) {
          if (t.state === 'reference') continue;
          if (t.state === 'complete' && t.key) curCompleteIds.add(stableId(t.key));
          if (t.state === 'failed' && t.failKind !== 'throttle') curFailedKeys.push({ key: tileKey(t), ord });
          ord++;
        }
        const curSet = new Set(curFailedKeys.map(f => f.key));
        const orphans = Object.keys(state.dlFailedKeys).filter(k => {
          if (k.indexOf('k:F|') !== 0 || curSet.has(k)) return false;
          const a = k.split('|')[1]; // 'k:F' | çapa | ofset
          return a === 'head' || curCompleteIds.has(a);
        });
        if (orphans.length) {
          const unknowns = curFailedKeys.filter(f =>
            !state.dlFailedKeys[f.key] && !state.dlDoneKeys[f.key] &&
            !(state.dlRefKeys && state.dlRefKeys[f.key]) && f.ord < genIdx);
          let moved = false;
          for (let m = 0; m < unknowns.length && m < orphans.length; m++) {
            console.log('[FoX][DL] başarısız tile anahtarı taşındı (çapa değişimi — çift sayım önlendi):',
                        orphans[m], '→', unknowns[m].key);
            delete state.dlFailedKeys[orphans[m]];
            state.dlFailedKeys[unknowns[m].key] = true;
            moved = true;
          }
          if (moved) await persist();
        }
      }
      // REFERANS-BİLİNEN tile (v107): collector 'reference' demese bile SW tarafında
      // dlRefKeys (menüde 'orijinal boyut' tespiti) veya kalıcı refIdMap kimliği eşleşiyorsa
      // REFERANSTIR → seçilmez, konum-bazlı numarada ve görünür-tile sayımında da sayılmaz.
      const refLike = (t) => {
        if (t.state === 'reference') return true;
        if (state.dlRefKeys && state.dlRefKeys[tileKey(t)]) return true;
        const rid = ((t.key || '').match(/[?&]name=([^&]+)/) || [])[1];
        return !!(rid && state.refIdMap && state.refIdMap[rid]);
      };
      // VİDEO MODU (v107): numara KONUMDAN gelir (aşağıda) → sırasız indirme numarayı bozmaz.
      const modeVideoNum = (state.genSettings && state.genSettings.mode === 'VIDEO') || !!state.videoOnly;
      let idx = -1;
      for (let j = 0; j < tiles.length; j++) {
        const t = tiles[j];
        if (refLike(t)) continue;                     // referans → indirilmez
        const k = tileKey(t);
        // Sonuçlanmış (inen VEYA kalıcı başarısız) → atla. Kimlik = görsel URL'i (key);
        // görsellerde kararlıdır. (Konum-bazlı atlama YOK: manuel indirme galeriyi
        // kaydırdığından viewport konumları değişir ve yanlış tile atlanırdı.)
        if (state.dlDoneKeys[k] || state.dlFailedKeys[k] || (state.dlRefKeys && state.dlRefKeys[k]) ||
            (state.dlSurplusKeys && state.dlSurplusKeys[k])) continue;
        // VİDEO MODU — OLUŞTUKÇA İNDİR (v107): en eski TAMAMLANMIŞ tile seçilir; üretiliyor/
        // başarısız tile BEKLENMEZ (eskiden en eski işlenmemişte sıra bekleniyordu → kuyruktaki
        // tek yavaş video tüm indirmeyi durduruyordu: "15-20 üretildi, 5. anca indi").
        // Numara konumdan geldiği için atlanan tile sonradan tamamlanınca KENDİ numarasıyla iner.
        if (modeVideoNum && t.state !== 'complete') continue;
        idx = j; break;                               // işlenecek EN ESKİ (video modunda: en eski TAMAM) tile
      }

      // KONUM-BAZLI numara (1K görsel direct + VİDEO modu — aşağıda seçilir): idx'ten ÖNCEKİ
      // referans-olmayan tile sayısı = bu tile'ın ÜRETİM SIRASINDAKİ KONUMU. %33 zoom tüm
      // tile'ları DOM'da tuttuğundan canlı sayım TAM. Her gerçek tile = 1 KONUM → phantom bir
      // tile'ın geçici 'başarısız' fazının dlFailedKeys'teki kalıntısı numarayı ŞİŞİREMEZ
      // (çift sayma imkânsız: aynı tile hem 'failed' hem 'done' anahtarıyla sayılmaz). Sayaç
      // (done+failed) bu çift-saymaya açıktı → 100 promptta 106 numara, 11→13 atlama; v107'de
      // referans tile'larının sayaca karışması "5. video 0008" kaymasını da yaratıyordu →
      // video yolu da konuma geçirildi (refLike dışlanır; başarısız tile konum tüketir = boşluk).
      let genIdxPos = 0;
      if (idx >= 0) {
        // KİMLİK-TEKİLLEŞTİRME (v109): aynı medya feed'de birden çok yerde render edilebiliyor
        // (indirme etkileşimi sonrası önizleme/panel kopyası vb.) → aynı kimlik iki konum sayılıp
        // numarayı +1 kaydırabiliyordu. Bir kimlik yalnız İLK görüldüğü konumda sayılır; hedefin
        // kendi kopyası da sayılmaz. Kimliksiz tile'lar (üretiliyor/başarısız) konumla sayılmaya
        // devam eder (onların güvencesi aşağıdaki slot-zinciri/bekletme).
        const seenPosIds = new Set();
        const sidTarget = stableId(tiles[idx].key || '');
        if (sidTarget) seenPosIds.add(sidTarget);
        for (let j = 0; j < idx; j++) {
          const tj = tiles[j];
          if (refLike(tj)) continue;
          const sj = tj.key ? stableId(tj.key) : '';
          if (sj) { if (seenPosIds.has(sj)) continue; seenPosIds.add(sj); }
          genIdxPos++;
        }
      }

      // İşlenecek tile YOK (hepsi indirildi/başarısız/referans) → bitir / grace bekle.
      // MANUEL indirmede üretim devam ediyor (status='running') olsa BİLE grace'e gir
      // (yoksa sonsuz döner, dlLoopActive takılır). Oto modda ise üretim sürerken bekler.
      if (idx === -1) {
        if (manual || state.status !== 'running') {
          // ÜRETİM GÖNDERİMİ bitti AMA son promptların görselleri hâlâ render/kuyrukta olabilir.
          // İLERLEME-BAZLI bekleme: complete sayısı / inen sayısı / tile sayısı DEĞİŞİYORSA
          // (rate-limit'li yavaş render dahil) sabırla bekle; SABİTLENİNCE moderate süre sonra BİTİR.
          // (Eski mantık: 'anyGen' STUCK placeholder'da SONSUZ bekliyordu; 'totalGen<expected' ~10 dk
          //  lingering yapıyordu → üretim+indirme bitse bile "Oto indirmeyi durdur" butonu kırmızı +
          //  zoom %33 takılı kalıyordu. Artık ilerleme durunca pipeline kapanır → buton/zoom serbest.)
          // v107: video modunda throttle'daki tile da "hâlâ gelecek" sayılır (sonra tamamlanır).
          const anyGen = tiles.some(t => t.state === 'generating' ||
            (modeVideoNum && t.state === 'failed' && t.failKind === 'throttle'));
          const completeNow = tiles.filter(t => t.state === 'complete').length;
          const doneNow     = Object.keys(state.dlDoneKeys).length;
          const sig = completeNow + ':' + doneNow + ':' + tiles.length;
          if (sig !== endSig) { endSig = sig; endGrace = 0; await sleep(manual ? 1500 : 3000); continue; } // ilerleme var → bekle
          if (manual) {
            // v107: video modunda üretiliyor tile varsa SABIRLA bekle (video dakikalar sürer;
            // eskiden buraya hiç düşülmezdi çünkü seçim generating'de takılırdı) — ~5 dk.
            if (++endGrace < ((modeVideoNum && anyGen) ? 200 : 4)) { await sleep(1500); continue; }
            console.log('[FoX][DL] bulk indirme tamamlandı (galeri sabit) → kapanıyor');
            break;
          }
          // OTO: galeri sabit (ilerleme yok). generating varsa biraz daha sabırlı (queued render
          // başlayabilir), yoksa daha kısa → buton/zoom uzun takılı kalmaz.
          // v107 video modu: seçim generating'de artık BEKLEMEDİĞİ için son videoların
          // render'ı bu dala düşer → eski genWait guard'ına denk sabır (~20 dk).
          const stableMax = anyGen ? (modeVideoNum ? 400 : 24) : 12; // video: ~20 dk / ~72 sn / ~36 sn
          if (++endGrace < stableMax) {
            if (endGrace % 8 === 0)
              console.log('[FoX][DL] galeri sabit, bitiş bekleniyor (grace', endGrace + '/' + stableMax, '| gen:', anyGen + ')');
            await sleep(3000); continue;
          }
          console.log('[FoX][DL] galeri sabitlendi → pipeline kapanıyor (buton/zoom serbest)');
          break;
        }
        await sleep(3000); // üretim sürüyor, yeni tile bekle
        continue;
      }
      endGrace = 0; endCount = tiles.length;

      const tile = tiles[idx];
      const key  = tileKey(tile);
      if (key !== lastKey) { lastKey = key; genWait = 0; trigFail = 0; skipSeen = 0; goneSeen = 0; holdSeen = 0; holdSig = ''; ghostSig = ''; ghostStable = 0; ghostHold = 0; } // hedef değişti

      // v114 KESİN EŞLEME: hedefin medya kimliği üretim yanıtından bir prompt'a bağlı mı?
      // Bağlıysa numara oradan gelecek → konum/sayım guard'larına ve slot-zincirine gerek yok.
      const sidMap = stableId(tile.key || '');
      const mappedPi = (!state.dlSequential && sidMap && state.promptMediaMap &&
                        Object.prototype.hasOwnProperty.call(state.promptMediaMap, sidMap))
        ? state.promptMediaMap[sidMap] : -1;

      // Kullanıcı bu çıktıyı Gallery'de sildi → indirme, kalıcı atla
      if (state.galleryExcluded && state.galleryExcluded[idx]) {
        console.log('[FoX][DL] tile', idx, 'kullanıcı tarafından hariç tutuldu → atlanıyor');
        state.dlFailedKeys[key] = true; await persist();
        continue;
      }

      // v124 ONARIM — FAZLA ÇIKTI: eksik bir dosya için prompt yeniden gönderildiğinde Flow
      // o promptun ADEDİ kadar çıktı üretir (adet 2 iken 1 dosya eksikse 2 yeni görsel gelir).
      // Rezerve slot(lar) dolduktan sonra gelen fazlalık İNDİRİLMEZ: numarası olmadığı için
      // ya var olan bir dosyanın adını çakıştırır ya da sıranın sonuna sahte bir numara
      // eklerdi. Yalnız ONARIM fazında ve yalnız yeniden üretimden SONRA doğan medya için
      // (regenSeenIds) çalışır → normal akış birebir eskisi gibi.
      if (!manual && state.phase === 'repair' && tile.state === 'complete' && sidMap &&
          Object.keys(state.regenTried || {}).length > 0 &&   // fazlalık ancak yeniden ÜRETİMDEN doğar
          !Object.prototype.hasOwnProperty.call(state.dlNumMap || {}, sidMap) &&
          !(state.regenSeenIds && state.regenSeenIds[sidMap])) {
        const cntR = state.dlSequential ? 1 : Math.max(1, (state.genSettings && state.genSettings.count) || 1);
        let want = -1;
        if (mappedPi >= 0) {
          const slot = mappedSlotFor(sidMap, mappedPi, cntR, state.dlNumMap);
          const taken = Object.keys(state.dlNumMap || {}).some(kk => kk !== sidMap && state.dlNumMap[kk] === slot);
          if (!taken) want = slot;
        } else if ((state.regenQueueSlots || []).length) {
          want = state.regenQueueSlots[0];
        }
        if (want < 0) {
          state.dlSurplusKeys[key] = true; await persist();
          console.log('[FoX][DL] tile', idx, 'onarımdan gelen FAZLA çıktı → indirilmiyor (numarası yok)');
          logEvent('download', 'Extra output from a retry — skipped (its file is already complete)');
          continue;
        }
      }

      // 3) Hâlâ üretiliyor (%) VEYA GEÇİCİ uyarı (throttle: "olağan dışı/yoğun" — tile SONRA
      //    tamamlanır) → BEKLE, asla atlama (sıra korunur; takılma guard'lı). v1.1.1 davranışı:
      //    yüklenen/işlenen tile beklenir, yalnız GERÇEK hatalı (genuine) hızlı geçilir.
      if (tile.state === 'generating' || (tile.state === 'failed' && tile.failKind === 'throttle')) {
        skipSeen = 0;
        const waitLbl = tile.state === 'generating' ? 'üretiliyor' : 'geçici uyarı (throttle)';
        if (++genWait % 10 === 0) console.log('[FoX][DL] tile', idx, waitLbl, 'bekleniyor (' + genWait + ')');
        if (genWait > 400) { // ~20 dk hiç çözülmediyse atla (olmaması gereken durum)
          console.warn('[FoX][DL] tile', idx, 'çok uzun süredir üretiliyor → atlanıyor');
          state.dlFailedKeys[key] = true; genWait = 0; await persist();
          continue;
        }
        await sleep(3000);
        continue;
      }
      genWait = 0;

      // 4) ATLA durumları (failed / bilinmeyen) — SABIRLI DOĞRULAMA (phantom ayrımı).
      //    PHANTOM (video/görsel kısa süre 'başarısız' gösterip SONRA complete olur) ile GERÇEK
      //    hatayı ayırmanın tek güvenilir yolu BEKLEME: ~16sn boyunca yeniden tara → complete/
      //    generating'e dönerse phantom (failed SAYILMAZ → numara şişmez, tek video 0001 kalır);
      //    16sn boyunca 'başarısız' kalırsa GERÇEK hata → slot tüketir (ilk 2 gerçek hatalı → 3.=0003).
      //    (Eski maxVerify=1 ~1-2sn idi → video'nun geçici fazını gerçek hata sanıp sayıyordu.)
      if (tile.state !== 'complete') {
        // GÖRÜNMEZ-KUYRUK GUARD'ı (v106; kullanıcı raporu: video 3 "0004" numarasıyla indi):
        // Flow, KUYRUKTAKİ videoyu % göstergesi çıkana dek tile olarak GÖSTERMEYEBİLİYOR →
        // canlı tarama o tile'ı hiç görmez. O sırada daha YENİ bir prompt anında hata verirse
        // (politika reddi) pipeline başarısız tile'ı sıradan önce işleyip görünmeyen eski
        // videonun NUMARA SLOTUNU tüketir (2'den sonra 4'e atlama). Otomatik akışta beklenen
        // çıktı sayısını biliyoruz (başarıyla gönderilen prompt × adet); görünür referans-dışı
        // tile sayısı bundan AZKEN başarısız tile'ı KALICI SAYMA — görünmeyen tile ortaya
        // çıkıp kendi sırasını/numarasını alana kadar bekle. Sayı bilinmiyorsa (manuel /
        // eski proje galerisi kalabalıksa görünür ≥ beklenen olur) veya ~5 dk dolarsa eski
        // davranışa düşülür → hiçbir akış sonsuz beklemez.
        if (!manual && Array.isArray(state.prompts) && state.prompts.length) {
          const cnt = Math.max(1, (state.genSettings && state.genSettings.count) || 1);
          let skippedN = 0; const sp = state.skippedPrompts || {};
          for (const kk in sp) if (sp[kk] && Number(kk) < state.currentIndex) skippedN++;
          const expOut = Math.max(0, Math.min(state.currentIndex, state.prompts.length) - skippedN) * cnt;
          const visNonRef = tiles.filter(t => t.state !== 'reference').length;
          if (expOut > 0 && visNonRef < expOut && ++holdSeen <= 100) {
            if (holdSeen % 10 === 1)
              console.log('[FoX][DL] tile', idx, tile.state, '— görünür tile', visNonRef, '<', 'beklenen', expOut,
                          '→ başarısız sayımı bekletiliyor (görünmeyen kuyruk tile\'ı numara sırasını almalı,', holdSeen + '/100)');
            await sleep(3000);
            continue;
          }
        }
        const maxVerify = (tile.state === 'failed') ? 8 : 2; // failed: 8×2000=~16sn phantom doğrulama
        const verifyMs  = (tile.state === 'failed') ? 2000 : 1000;
        if (++skipSeen <= maxVerify) {
          if (skipSeen === 1)
            console.log('[FoX][DL] tile', idx, 'durum:', tile.state, '→ doğrulanıyor (complete olabilir, ~16sn sabır)');
          await sleep(verifyMs);
          continue;
        }
        const reason = tile.state === 'failed' ? 'BAŞARISIZ (politika/içerik — kalıcı)' : tile.state;
        console.log('[FoX][DL] tile', idx, 'kalıcı', reason, '→ atlanıyor (slot', genIdx, 'tüketildi)');
        state.dlFailedKeys[key] = true; trigFail = 0; skipSeen = 0; await persist();
        // v124: bu çıktı ÜRETİLEMEDİ → dosyası da inmeyecek. Koşu sonundaki doğrulama
        // eksiği görüp promptu yeniden gönderecek; kullanıcı Logs'ta neden olduğunu görsün.
        if (!manual && tile.state === 'failed')
          logEvent('failed', 'An output failed to generate — it will be regenerated and downloaded before the run finishes');
        continue;
      }
      skipSeen = 0;

      // GÖRÜNMEZ-KUYRUK GUARD'ı — VİDEO KONUM NUMARASI İÇİN (v107): konum sayımı, daha eski
      // bir tile henüz DOM'a düşmemişse (kuyrukta, % göstergesi yok) EKSİK kalır → bu video
      // yanlış (küçük) numara alırdı. Otomatik akışta beklenen çıktı sayısını biliyoruz
      // (başarıyla gönderilen prompt × adet); görünür referans-dışı tile bundan AZKEN indirme
      // BEKLETİLİR (cap ~5 dk → sonra eski davranış, akış asla sonsuz beklemez). Manuelde
      // üretim bitmiştir → guard yok.
      if (modeVideoNum && !manual && mappedPi < 0 && Array.isArray(state.prompts) && state.prompts.length) { // v114: eşleme varsa bekletme gereksiz (numara kesin)
        const cnt2 = Math.max(1, (state.genSettings && state.genSettings.count) || 1);
        let skippedN2 = 0; const sp2 = state.skippedPrompts || {};
        for (const kk in sp2) if (sp2[kk] && Number(kk) < state.currentIndex) skippedN2++;
        const expOut2 = Math.max(0, Math.min(state.currentIndex, state.prompts.length) - skippedN2) * cnt2;
        // v109: aynı medyanın kopyası (önizleme/panel) sayımı şişirip guard'ı erken bırakmasın →
        // kimlik-tekilleştirilmiş sayım (kimliksiz tile'lar tek tek sayılır, eski davranış).
        const seenVis = new Set();
        let visNonRef2 = 0;
        for (const t of tiles) {
          if (refLike(t)) continue;
          const sv = t.key ? stableId(t.key) : '';
          if (sv) { if (seenVis.has(sv)) continue; seenVis.add(sv); }
          visNonRef2++;
        }
        // v111: İLERLEME-DUYARLI SABIR (kullanıcı raporu + ekran görüntüsü: "Ses üretilemedi"
        // hatası üretim DAKİKALARCA sürdükten sonra çıkıyor; o pencerede başarısız işin ekranda
        // HİÇ tile'ı yok → 8. video 6'nın hemen ardı sanılıp 0007 alıyordu). Eski guard hedef
        // başına TOPLAM ~5 dk sayıyordu; açık eksik sürerken bile tükenip yanlış numarayla devam
        // ediyordu. Artık sayaç yalnız HİÇBİR ŞEY DEĞİŞMEZKEN işler: beklenen/görünen sayısı
        // değiştikçe (yeni prompt gönderildi, yeni tile/% çıktı, hata kartı düştü) sabır TAZELENİR.
        // Böylece bekleyiş, başarısız işin hata kartı DOM'a düşene dek sürer → kart düşünce ya
        // eksik kapanır (deficit=0) ya da kart v109 zincirinde hayalet/boşluk olarak sayılır →
        // 8. video 0008 alır. Gerçek takılmada (hiçbir değişim yok) ~5 dk sonra eski davranış.
        const holdSig2 = expOut2 + ':' + visNonRef2;
        if (holdSig2 !== holdSig) { holdSig = holdSig2; holdSeen = 0; }
        if (expOut2 > 0 && visNonRef2 < expOut2 && ++holdSeen <= 100) {
          if (holdSeen % 10 === 1)
            console.log('[FoX][DL] görünür tile', visNonRef2, '< beklenen', expOut2,
                        '→ numara güvenliği için indirme bekletiliyor (sabit ' + holdSeen + '/100)');
          await sleep(3000);
          continue;
        }
      }

      // ── SLOT-ZİNCİRİ NUMARASI + HAYALET BEKLETME (v109; AUTO VİDEO) ─────────────
      // KULLANICI RAPORU (LevelDB kanıtlı): oto video akışında dlNumMap 0,2,3,4 çıktı — slot 1
      // (0002) HİÇ atanmadı, dlFailedKeys BOŞ. Yani indirme anında hedefin ÖNÜNDE geçici bir
      // "hayalet" tile (erken/yanlış konumlu başarısız tile, kimliksiz yer tutucu, önizleme
      // kopyası...) canlı konum sayımını +1 şişirdi; koşu sonunda yerleşim oturunca son video
      // doğru slotu aldı. ÇÖZÜM: numara artık ham konumdan değil ZİNCİRDEN gelir —
      //   slot(X) = slot(çapa P: X'ten eski, dlNumMap'te kayıtlı EN YAKIN complete)
      //             + 1 + (P-X arası kayıtsız complete'ler)  [sırasız tamamlanma: gerçek çıktılar]
      //             + (P-X arası kararlı hayaletler)          [gerçek başarısız → boşluk korunur]
      // P-X arasında hayalet varken bölge imzası ~6 taramada sabitlenene dek indirme BEKLETİLİR
      // (gerçek hata ~18-20 sn'de kesinleşip slotunu alır; geçici hayalet kaybolur/kayar →
      // imza değişir → sayaç sıfırlanır → temiz sayımla devam). Cap ~3 dk: hiçbir akış sonsuz
      // beklemez, cap dolarsa mevcut sayımla (eski davranış) devam. Çapa yoksa (ilk video)
      // genIdxPos (kimlik-tekilleştirilmiş) kullanılır. Kayıtlı numara (dlNumMap) her durumda
      // en son söz sahibidir (retry aynı numarayı alır).
      // v110: GÖNDERİLEMEYİP ATLANAN prompt (skippedPrompts: yapıştırma/gönderme başarısız)
      // numara slotunu YİNE tüketir — kullanıcı kuralı: çıktısı olmayan HER prompt boşluk
      // bırakır (dosya no = prompt sırası). nextSlot: s'den sonraki UYGUN slota ilerler
      // (atlanan promptun TÜM slotları üstünden atlanır); advSlots: steps kez ilerletir.
      // dlSequential (farklı proje) → düz sıralı, atlama uygulanmaz.
      const cntSlots = state.dlSequential ? 1 : Math.max(1, (state.genSettings && state.genSettings.count) || 1);
      const nextSlot = (s) => {
        let n = s + 1;
        while (!state.dlSequential && state.skippedPrompts && state.skippedPrompts[Math.floor(n / cntSlots)])
          n = (Math.floor(n / cntSlots) + 1) * cntSlots;
        return n;
      };
      const advSlots = (from, steps) => { let s = from; for (let i = 0; i < steps; i++) s = nextSlot(s); return s; };
      let vidSlotIdx = -1;
      if (modeVideoNum && !manual && mappedPi < 0 && idx >= 0) { // v114: eşleme varsa zincir/hayalet-bekletme devre dışı (numara kesin)
        const sidX = stableId(tile.key || '');
        let pj = -1, pSlot = -1;
        for (let j = idx - 1; j >= 0; j--) {
          const tj = tiles[j];
          if (refLike(tj) || tj.state !== 'complete') continue;
          const sj = stableId(tj.key || '');
          if (sj && sj !== sidX && Object.prototype.hasOwnProperty.call(state.dlNumMap || {}, sj)) {
            pj = j; pSlot = state.dlNumMap[sj]; break;
          }
        }
        if (pj >= 0) {
          const seenMid = new Set(sidX ? [sidX] : []);
          let midComplete = 0; const ghosts = [];
          for (let j = pj + 1; j < idx; j++) {
            const tj = tiles[j];
            if (refLike(tj)) continue;
            if (tj.state === 'complete') {
              const sj = stableId(tj.key || '');
              if (sj) { if (seenMid.has(sj)) continue; seenMid.add(sj); }
              midComplete++;
            } else {
              ghosts.push(tj.state + '|' + (tj.key || ('@' + tj.top + ',' + tj.left)));
            }
          }
          const sig = pSlot + '#' + midComplete + '#' + ghosts.join(';');
          if (sig !== ghostSig) { ghostSig = sig; ghostStable = 0; } else ghostStable++;
          // ~10 tarama (30sn) aynı imza → gerçek boşluk kabul et; geçici hayalet bu sürede
          // kaybolur/yer değiştirir (imza değişir → sayaç sıfırlanır → temiz sayım).
          if (ghosts.length && ghostStable < 10 && ++ghostHold <= 60) {
            if (ghostHold % 8 === 1)
              console.log('[FoX][DL] numara güvenliği: çapa(slot ' + pSlot + ') ile hedef arasında',
                          ghosts.length, 'kararsız tile → sabitlenmesi bekleniyor (' + ghostHold + '/60)');
            await sleep(3000);
            continue;
          }
          // v110: ilerletme advSlots ile — çapa ile hedef arasındaki her gerçek çıktı/boşluk
          // bir slot; atlanan (gönderilemeyen) promptların slotları da otomatik atlanır.
          vidSlotIdx = advSlots(pSlot, 1 + midComplete + ghosts.length);
        }
      }

      // 5) TAMAMLANDI → indir
      // Video tespiti DOM'a güvenilmez: Flow üretilen videoyu çoğu zaman <video>
      // değil <img> poster olarak gösterir → tile.isVideo yanlış 'false' olur ve
      // kalite anahtarı imgToken ('1k') seçilip video menüsündeki '720p' ile
      // EŞLEŞMEZ. Bu yüzden akışın MODU varsa onu KESİN kaynak kabul ederiz.
      // state.videoOnly da video kabul edilir: "Sonradan indir" Foto→Video sekmesinden
      // basıldığında genSettings.mode VIDEO olmayabilir (üretim bu oturumda yapılmadıysa) →
      // videoOnly bayrağı tek başına video kalite menüsünü (720p) garanti eder.
      const modeVideo = (state.genSettings && state.genSettings.mode === 'VIDEO') || !!state.videoOnly;
      const isVideo = modeVideo || !!tile.isVideo;
      const token   = isVideo ? vidToken(state.dlQualityVid) : imgToken(state.dlQualityImg);

      // MANUEL "Sonradan indir" → ÖNCELİKLİ (kullanıcı bastı, üretim zaten bitti; öncelik
      // beklemesine takılmasın). OTO indirme → öncelik-dışı (üretime yol verir).
      const got = await acquireUi(8000, manual);
      if (!got) { await sleep(1000); continue; }
      if (dlCancel) { releaseUi(manual); console.log('[FoX][DL] iptal (tetik öncesi)'); break; }

      const folder = state.dlFolder || makeDownloadFolder();
      // PROMPT-BAZLI numara: dosya no = kaçıncı PROMPT, harf = o promptun kaçıncı çıktısı.
      // genIdx = inen + GERÇEK başarısız (done+failed) → başarısız KENDİ slotunu tüketir (boşluk,
      // kaymaz: 0001 sonrası 0001b hatalı→0002). 1 adet:0001,0002…; 2 adet:0001,0001b,0002,0002b…
      const dlCount  = state.dlSequential ? 1 : Math.max(1, (state.genSettings && state.genSettings.count) || 1);
      // NUMARA KAYNAĞI:
      //  • 1K GÖRSEL + AUTO (direct, MENÜSÜZ → reorder YOK) → KONUM-BAZLI (genIdxPos): canlı
      //    taramadaki konum. Phantom 'başarısız' fazının dlFailedKeys kalıntısı numarayı
      //    ŞİŞİREMEZ (her tile=1 konum) → 100 prompt = tam 0001..0100, atlama/şişme YOK.
      //  • VİDEO / 2K / 4K / MANUEL (menü → reorder VAR, ya da galeri kaydırılır) → SAYAÇ-BAZLI
      //    (genIdx=done+failed): reorder/scroll'a dayanıklı; gerçek hata slot tüketir (gap).
      // directImg: gerçekten DIRECT inen (menüsüz → reorder YOK) 1K görsel. directUrl koşuluyla
      // BİREBİR (token 1k + görsel + http key) → blob-key'li 1K menüye düşerse (reorder) konum
      // KULLANILMAZ, sayaç kalır. Böylece konum-bazlı YALNIZ reorder olmayan durumda devrede.
      const directImg = (token === '1k' && !isVideo && !manual && tile.key && /^https?:\/\//.test(tile.key));
      // v107: VİDEO modu da KONUM-BAZLI — sayaç (genIdx=done+failed) referans tile'larının
      // geçici 'başarısız' fazlarıyla şişip numarayı kaydırıyordu ("5. video 0008"); konum
      // sayımı refLike'ı dışlar, başarısız tile konum tüketir (boşluk kalır, kaymaz) ve
      // sırasız (oluştukça) indirmede de her video KENDİ numarasını alır.
      let useIdx = (directImg || modeVideoNum) ? genIdxPos : genIdx;
      // SHARED/MAP REFERANS — SADECE sayaç-bazlı yolda (2K/4K/video/manuel) VE referans VARSA:
      // referans tile'ı feed'de picker'dan FARKLI kimlik taşıdığından (nearRefLabel/refIds
      // kaçırabiliyor) kısa süre 'başarısız' sayılıp dlFailedKeys'e girip İLK numarayı itiyordu
      // (shared ref → ilk görsel 0002, 0001 boşluk). LEADING-BASELINE: ilk indirmeden önceki failed
      // sayısını BİR KEZ sabitle → o leading phantom'lar (referans) numarayı itmez → ilk inen 0001;
      // sonraki GERÇEK hatalar yine sayılır (mid-stream gap korunur). REFERANS YOKSA baseline YOK →
      // gerçek leading hatalar sayılır (kullanıcının "ilk 2 gerçek hatalı→3.=0003" isteği korunur).
      if (!directImg && !modeVideoNum && state.refImages && state.refImages.length > 0) { // v107: video konum-bazlı → baseline gereksiz
        if (state.dlBaseline == null && Object.keys(state.dlDoneKeys).length === 0)
          state.dlBaseline = Object.keys(state.dlFailedKeys).length;
        useIdx = Math.max(0, genIdx - (state.dlBaseline || 0));
      }
      // v110: AUTO'da ham sıra numarası (kaçıncı çıktı) → slot'a çevrilir; gönderilemeyip
      // atlanan promptların (skippedPrompts) slotları boşluk olarak korunur (atlama yoksa
      // advSlots birebir aynı değeri döndürür — davranış değişmez).
      if (!manual) useIdx = advSlots(-1, useIdx + 1);
      // v109: AUTO video yolunda zincir hesabı (çapa+ara sayım) ham konum sayımını EZER
      // (advSlots zincir içinde zaten uygulandı — mutlak slot döner).
      if (vidSlotIdx >= 0) useIdx = vidSlotIdx;
      // ── v114 KESİN NUMARA (nihai çözüm) ────────────────────────────────────────
      // Üretim API yanıtından bağlanan prompt indeksi varsa numara DOĞRUDAN oradan:
      // slot = promptIdx*adet + o prompta verilmiş çıktı sayısı. DOM sayımı, hata kartı
      // tespiti, görünmez kuyruk: hiçbiri numarayı etkileyemez. Üretilemeyen prompt hiç
      // medya üretmediğinden numarası yapısal olarak boş kalır (6'dan sonra 7-8 hatalıysa
      // 9. video 0009). Kayıtlı numara (dlNumMap, aşağıda) yine en son söz sahibi (retry).
      if (mappedPi >= 0) useIdx = mappedSlotFor(sidMap, mappedPi, dlCount, state.dlNumMap);
      // KAYITLI NUMARA ESASTIR (v108; kullanıcı raporu: oto 1,2,3,5 verdi ama "Sonradan indir"
      // 1,4,5,6 verdi — 2 ve 3 atlandı). Üretim BİTTİKTEN sonra feed'deki başarısız/hayalet
      // tile'ların metin-bazlı tespiti ve top/left sıralaması GÜVENİLMEZ → canlı konum sayımı
      // (genIdxPos) manuel indirmede numaraları kaydırabiliyor. Her indirme, medya kimliği
      // (?name=) → numara slotunu dlNumMap'e yazar (aşağıda); AYNI projede tekrar indirmede
      // (oto→manuel, manuel→manuel, sahte-başarı sonrası yeniden deneme) kayıtlı numara AYNEN
      // kullanılır → numara asla kaymaz. Kayıtsız tile (oto pipeline kaçırdıysa) son kayıtlı
      // numaradan +1 devam eder. Kayıt hiç yoksa (bağımsız manuel indirme) eski davranış korunur.
      // FARKLI projede (dlSequential) kayıt KULLANILMAZ (o proje düz sıralı numaralanır).
      if (!state.dlNumMap) state.dlNumMap = {};
      const sidNum = stableId(tile.key || '');
      if (!state.dlSequential && sidNum && Object.prototype.hasOwnProperty.call(state.dlNumMap, sidNum)) {
        useIdx = state.dlNumMap[sidNum];
      } else if (manual && mappedPi < 0 && lastNumIdx >= 0 && Object.keys(state.dlNumMap).length > 0) { // v114: eşlenmiş numara lastNumIdx+1 ile EZİLMEZ
        useIdx = lastNumIdx + 1;
      }
      // (lastNumIdx yalnız BAŞARILI tetikte ilerletilir — aşağıda; yoksa aynı tile'ın
      //  yeniden denemeleri numarayı her turda +1 kaydırırdı.)
      // ── v124 ONARIM — REZERVE SLOT ────────────────────────────────────────────
      // Üretilemeyen bir çıktı için prompt yeniden gönderildiğinde, o çıktının BOŞ KALAN
      // numarası (regenQueueSlots) rezerve edilir. Yeni gelen görselin numarası normalde
      // üretim yanıtı eşlemesinden gelir (mappedPi — kesin); eşleme yakalanamadıysa bu
      // rezerve slot kullanılır → yeniden üretilen görsel galerinin SONUNDA doğsa bile
      // dosya adı eksik olanla AYNI olur (5. prompt yeniden üretildi → yine "5.1").
      // Kuyruktan silme, indirme GERÇEKTEN tetiklendikten sonra yapılır (aşağıda) →
      // başarısız bir deneme rezervasyonu harcamaz.
      if (!manual && state.phase === 'repair' && sidNum && mappedPi < 0 &&
          !Object.prototype.hasOwnProperty.call(state.dlNumMap, sidNum) &&
          !(state.regenSeenIds && state.regenSeenIds[sidNum]) &&
          (state.regenQueueSlots || []).length) {
        useIdx = state.regenQueueSlots[0];
      }
      const promptNo  = Math.floor(useIdx / dlCount) + 1;
      const sub       = useIdx % dlCount;
      // FoX NUMBERING
      // If the prompt line carried its own label ("1.1 || a press conference..."),
      // that label IS the file name; extra outputs of the same prompt get a
      // letter: 1.1, 1.1a, 1.1b. With no label we fall back to position-based
      // numbering: <prompt no>.<output no> -> 1.1, 1.2, 2.1, 2.2 ...
      const label     = (state.promptLabels && state.promptLabels[promptNo - 1]) || '';
      const num       = label
        ? label + (sub === 0 ? '' : String.fromCharCode(96 + sub))
        : `${promptNo}.${sub + 1}`;

      let resolveDone;
      const donePromise = new Promise(r => (resolveDone = r));
      pendingDownloadBase = { folder, num, isVideo, id: null, resolveDone };

      let trig = { success: false };
      // GÖRSEL + 1K → DOĞRUDAN İNDİRME (HEM AUTO HEM MANUEL): ⋮ menüsü / kaydırma / çakışma YOK.
      // Görselin medya URL'ini doğrudan chrome.downloads ile indiriyoruz → hızlı, kesin sıralı,
      // doğru numaralı, kırılgan menü etkileşimine bağımlı DEĞİL (zip/yanlış-başarısız/isimsiz
      // dosya derdi YOK). Doğrudan URL ÜRETİLEN (1K, ~1376x768) görseli verir; 2K/4K SUNUCU
      // upscale gerektirdiğinden onlar FLOW MENÜSÜ üzerinden iner (kırılgan). Video da menü yolunu kullanır.
      // ⇒ %100 güvenilir indirme için 1K önerilir; auto modda da artık direct.
      const directUrl = (token === '1k' && !isVideo && tile.key && /^https?:\/\//.test(tile.key)) ? tile.key : null;
      console.log('[FoX][DL] YOL:', directUrl ? 'DOĞRUDAN (güvenli)' : 'FLOW MENÜSÜ (kırılgan)',
                  '| token:', token, '| video:', isVideo,
                  '| key:', (tile.key || '').slice(0, 40));
      if (directUrl) {
        // Bu tile'ı GÖRÜNÜR yap → sonraki tarama bir sonraki (daha yeni) tile'ı görsün;
        // galeri sanallaştırdığından traversal böyle eskiden→yeniye ilerler. (Menü yolu da
        // scrollIntoView yapıyor; doğrudan indirmede de aynı ilerlemeyi sağlıyoruz.)
        try {
          await chrome.scripting.executeScript({
            target: { tabId: state.tabId }, world: 'MAIN',
            func: (url) => {
              const m = [...document.querySelectorAll('img,video')]
                .find(e => (e.currentSrc || e.src || '') === url);
              if (m) m.scrollIntoView({ block: 'center' });
            },
            args: [directUrl]
          });
          await sleep(200);
        } catch (_) {}
        try {
          // KRİTİK: dosya adını/klasörünü DOĞRUDAN download()'a veriyoruz → onDeterminingFilename
          // dinleyicisine HİÇ bağımlı DEĞİL. (MV3'te bu dinleyici SW yeniden başlayınca "tek
          // dinleyici" kuralına takılıp bozuk duruma düşebiliyor → dosyalar UUID adıyla klasör
          // DIŞINA iniyordu. filename'i burada vermek 1K indirmeyi %100 garantiye alır.)
          const dext = (directUrl.match(/\.(jpe?g|png|webp|gif)(?:[?#&]|$)/i) || [])[1] || 'jpg';
          pendingDownloadBase.directUrl = directUrl;  // so onCreated can claim the id early
          const dlId = await chrome.downloads.download({
            url: directUrl,
            filename: `${folder}/${num}.${dext}`,
            conflictAction: 'uniquify'
          });
          if (typeof dlId === 'number') { noteDownloadId(dlId); trig = { success: true, direct: true }; }
          else trig = { success: false, error: 'direct-no-id' };
        } catch (e) {
          trig = { success: false, error: 'direct-err' };
          console.warn('[FoX][DL] doğrudan indirme hatası:', e.message);
        }
      } else {
        // MENU PATH (2K/4K, or a tile whose key is not a plain URL). Flow's own
        // ⋮ menu starts this download, so onDeterminingFilename is the ONLY way
        // to name it — we must be a determiner for exactly this file.
        //
        // The DIRECT path above needs no listener at all: chrome.downloads
        // .download({filename}) names that file by itself. Staying unregistered
        // there matters, because a registered listener destroys OTHER
        // extensions' filenames no matter what it answers. Arming for one file
        // at a time keeps that blast radius as small as the API allows.
        armFilenameListener();
        let trigRaceDone = false; // ANINDA DURDUR: tetik sürerken "Durdur"a basılırsa beklemeyi kes
        try {
          const res = await Promise.race([
            chrome.scripting.executeScript({
              target: { tabId: state.tabId }, world: 'MAIN',
              func: flowDownloadNth, args: [{ idx, top: tile.top, left: tile.left, key: tile.key }, token, isVideo, !manual]
            }).then(r => { trigRaceDone = true; return r; }),
            (async () => { while (!trigRaceDone && !(dlCancel)) await sleep(150); return 'CANCEL'; })()
          ]);
          trigRaceDone = true;
          if (res === 'CANCEL') { releaseUi(manual); pendingDownloadBase = null; console.log('[FoX][DL] tetik sırasında iptal'); break; }
          trig = res?.[0]?.result || { success: false };
        } catch (e) { console.warn('[FoX][DL] trigger err:', e.message); }
      }

      releaseUi(manual); // kısa etkileşim bitti → üretim devam edebilir
      if (dlCancel) { pendingDownloadBase = null; console.log('[FoX][DL] iptal (tetik sonrası)'); break; }

      console.log('[FoX][DL] tile', idx, '→', num, 'tetik:', JSON.stringify(trig),
                  '| token:', token, '| video:', isVideo);

      if (trig.success) logEvent('downloading', '#' + num + ' downloading ' + token);

      if (!trig.success) {
        pendingDownloadBase = null;
        // Referans picker'ı açıktı → üretim UI'yı kullanıyor. ÇAKIŞMADAN kısa bekle ve
        // AYNI tile'ı tekrar dene; trigFail ARTIRMA (yoksa birkaç çakışmada yanlışlıkla
        // 'başarısız' işaretlenir). Üretim picker'ı kapatınca indirme sorunsuz tetiklenir.
        if (trig.error === 'picker-open') {
          await sleep(800);
          continue;
        }
        // Hedef görsel iki tarama arasında DOM'dan kaydı/sanallaştı (yanlış tile'a
        // tıklamamak için flowDownloadNth konuma DÜŞMEDİ). Kısa bekle, AYNI tile'ı
        // taze konum+kimlikle yeniden hedefle; trigFail ARTIRMA (gerçek hata değil,
        // geçici yarış). scrollIntoView ile tile görünür kalacağından hızla çözülür.
        if (trig.error === 'target-gone') {
          if (++goneSeen > 10) { // çok uzun süre bulunamıyorsa (gerçekten gitti) atla
            console.warn('[FoX][DL] tile', idx, 'hedef sürekli bulunamadı → atlanıyor');
            state.dlFailedKeys[key] = true; goneSeen = 0; await persist();
          }
          await sleep(700);
          continue;
        }
        // menu-no-indir: bu tile ZATEN 'complete' doğrulandı (yukarıda); ⋮ menüsünde "İndir"
        // bulunamaması GEÇİCİ bir menü aksaklığıdır (Flow re-render / ⋮ açılmadı / sayfa
        // düğmeleri toplandı), GERÇEK "indirilemez" değil. Eskiden KALICI başarısız işaretliyordu
        // → SAĞLAM görsel siliniyor + numara kayıyordu (log: tile 5 menu-no-indir → atlandı).
        // Artık birkaç kez YENİDEN DENE (taze ⋮); ancak çok ısrarcıysa (gerçekten menüsüz) atla.
        if (trig.error === 'menu-no-indir') {
          if (++trigFail >= 6) {
            console.warn('[FoX][DL] tile', idx, 'menu-no-indir 6 denemede çözülmedi → atlanıyor');
            state.dlFailedKeys[key] = true; trigFail = 0; await persist();
          } else {
            console.log('[FoX][DL] tile', idx, 'menu-no-indir → menü açılmadı, yeniden denenecek (' + trigFail + ')');
          }
          await sleep(1200);
          continue;
        }
        // GÜVENLİK AĞI — REFERANS TİLE: indirme menüsünde "orijinal boyut" var (yüklenen referansın
        // upscale'i yoktur; üretilen görselde 1K/2K/4K seçenekleri olur, "orijinal boyut" OLMAZ) ve
        // istenen kalite submenüde bulunamadı → bu bir REFERANS. ASLA indirme, ASLA tekrar deneme,
        // numara slotu TÜKETME (dlRefKeys ayrı küme — genIdx'e sayılmaz). Kimlik-hariç-tutma kaçırsa
        // bile (feed id != picker id) bu, kullanıcının "hiç denemesin" isteğini garantiler.
        // REFERANS: flowDownloadNth erken-çıkışla 'is-reference' döndü, VEYA submenu-not-found +
        // menüde "orjinal/orijinal boyut". İkisinde de → REFERANS: kalıcı atla, ASLA tekrar deneme,
        // numara slotu TÜKETME (dlRefKeys ayrı küme — genIdx'e sayılmaz).
        {
          const menuTxt = (Array.isArray(trig.menu) ? trig.menu.join(' ') : '').toLowerCase();
          const isRefTile = trig.error === 'is-reference' ||
                            (trig.error === 'submenu-not-found' && /or[i]?jinal|original/.test(menuTxt));
          if (isRefTile) {
            state.dlRefKeys[key] = true; trigFail = 0;
            // Kimliği KALICI referans haritasına da yaz + sayfaya bildir (v107): collector
            // sonraki taramada 'reference' işaretler → konum-bazlı video numarası ve
            // görünür-tile sayımı da bu tile'ı dışlar (numara kayması olmaz).
            const rid = ((tile.key || '').match(/[?&]name=([^&]+)/) || [])[1];
            if (rid) {
              (state.refIdMap || (state.refIdMap = {}))[rid] = 1;
              try {
                await chrome.scripting.executeScript({
                  target: { tabId: state.tabId }, world: 'MAIN',
                  func: (id) => { window.__afRefIds = window.__afRefIds || {}; window.__afRefIds[id] = 1; },
                  args: [rid]
                });
              } catch (_) {}
            }
            await persist();
            console.log('[FoX][DL] tile', idx, 'REFERANS algılandı (orijinal/orjinal boyut) → atlanıyor, tekrar denenmeyecek, numara etkilenmez');
            continue;
          }
        }
        if (++trigFail >= 4) {
          console.warn('[FoX][DL] tile', idx, '4 denemede indirilemedi → atlanıyor');
          state.dlFailedKeys[key] = true; trigFail = 0; await persist();
        }
        await sleep(2500);
        continue; // aynı tile yeniden denenir (kimliğe göre, sıra korunur)
      }
      // İndirme BAŞARIYLA tetiklendi → bu tile'ı KİMLİĞİYLE indirildi işaretle.
      // onDeterminingFilename dosyayı bu 'num' ile adlandırdı; zaman aşımı olsa bile
      // işaretli kalır → aynı görsel tekrar seçilmez/tetiklenmez.
      // (trigFail burada SIFIRLANMAZ — aşağıdaki tetik doğrulaması geçince sıfırlanır.
      //  Aksi halde sahte başarı 4-deneme sayacını her turda sıfırlayıp sonsuz döngü yapardı.)
      state.dlDoneKeys[key] = true;
      // v108: verilen numarayı medya kimliğine KALICI bağla → "Sonradan indir" aynı projede aynı
      // medyayı AYNI numarayla indirir; sahte-başarı geri alımından sonraki deneme de aynı numarayı
      // kullanır. lastNumIdx yalnız burada ilerler (başarısız denemeler numara kaydırmaz).
      if (sidNum) state.dlNumMap[sidNum] = useIdx;
      lastNumIdx = useIdx;
      // v124: bu numara rezerve edilmişse (onarım) artık sahiplenildi → kuyruktan düşür.
      if (state.regenQueueSlots && state.regenQueueSlots.length) {
        const qi = state.regenQueueSlots.indexOf(useIdx);
        if (qi >= 0) state.regenQueueSlots.splice(qi, 1);
      }
      await persist();

      const upscaleQuality = (token === '2k' || token === '4k' || token === '1080');

      // ── TETİK DOĞRULAMA (SAHTE BAŞARI KORUMASI) ──────────────────────
      // KÖK NEDEN (kullanıcı: "Sonradan indir işlemiyor"): sayfa-içi zincir "İndir/720"
      // METNİNİ sayfanın SABİT bir öğesinde bulup tıklayınca 'ok' raporluyordu ama tarayıcıda
      // İNDİRME HİÇ OLUŞMUYORDU (Chrome indirme geçmişi 16:18-16:19'da BOŞ; oysa log 3 kez
      // "downloading 720" yazdı). Upscale GEREKTİRMEYEN kalitelerde (720/270 video — dosya
      // zaten hazır) indirme tık ile ANINDA başlar → ~25 sn içinde chrome.downloads'ta bir
      // Flow indirmesi BELİRMEZSE tık sahteydi: işareti GERİ AL, dürüstçe yeniden dene;
      // 4 denemede olmazsa tile'ı başarısız işaretle ve MENÜ İÇERİĞİNİ Logs'a yaz (teşhis).
      // 2K/4K/1080 upscale dakikalar sürebildiğinden bu hızlı doğrulama onlara UYGULANMAZ
      // (onların takılması zaten upscale-fail toast poll'u ile yakalanıyor).
      if (!directUrl && !upscaleQuality) {
        const trigAt = Date.now();
        let created = false;
        for (let w = 0; w < 50 && !dlCancel; w++) { // ~25 sn
          if (pendingDownloadBase && pendingDownloadBase.id != null) { created = true; break; }
          // onDeterminingFilename bozuk olsa bile yakala: tetikten SONRA başlamış bir Flow
          // indirmesi var mı? (url/referrer Flow medya sunucularını gösterir)
          try {
            const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 5 });
            const hit = (items || []).find(it =>
              it.startTime && new Date(it.startTime).getTime() >= trigAt - 3000 &&
              /labs\.google|flow\.google|googleusercontent|googlevideo/.test(
                ((it.url || '') + ' ' + (it.finalUrl || '') + ' ' + (it.referrer || '')).toLowerCase()));
            if (hit) {
              if (pendingDownloadBase && pendingDownloadBase.id == null) pendingDownloadBase.id = hit.id;
              created = true; break;
            }
          } catch (_) {}
          await sleep(500);
        }
        if (dlCancel) { pendingDownloadBase = null; console.log('[FoX][DL] tetik doğrulaması sırasında iptal'); break; }
        if (!created) {
          delete state.dlDoneKeys[key]; // işareti geri al → aynı tile yeniden hedeflenir
          pendingDownloadBase = null;
          const menuTxt = (Array.isArray(trig.menu) ? trig.menu : []).slice(0, 10).join(' | ');
          console.warn('[FoX][DL] tile', idx, 'SAHTE BAŞARI: tık raporlandı ama indirme başlamadı | menü:', menuTxt || '(boş)');
          if (++trigFail >= 4) {
            state.dlFailedKeys[key] = true; trigFail = 0;
            logEvent('failed', '#' + num + ' indirme hiç başlamadı → atlandı' + (menuTxt ? ' [menü: ' + menuTxt + ']' : ''));
          } else {
            logEvent('error', '#' + num + ' tık sonrası indirme başlamadı → yeniden denenecek (' + trigFail + '/4)' + (menuTxt ? ' [menü: ' + menuTxt + ']' : ''));
          }
          await persist();
          await sleep(1500);
          continue;
        }
      }
      trigFail = 0;

      // İndirme tamamlanmasını bekle. 2K/4K "çözünürlüğü artırılmış" seçenekler
      // sunucu tarafında upscale yaptığından DOSYANIN GELMESİ dakikalar sürebilir
      // (kullanıcı ~4-5 dk sonra indiğini gözledi). Sıra bozulmasın diye dosya
      // GERÇEKTEN inene kadar bir sonraki tile'a GEÇMEYİZ. Kalite başına süre:
      let maxWaitMs = token === '4k'   ? 600000   // 4K  → 10 dk
                      : (token === '2k' || token === '1080') ? 420000  // 2K/1080 → 7 dk
                      : 240000;                                         // 1K/720  → 4 dk
      // Video hazırlama + indirme görselden yavaş; dosya gecikmeli inse de
      // pendingDownloadBase canlı kalsın diye taban süreyi yükselt.
      if (isVideo) maxWaitMs = Math.max(maxWaitMs, 420000); // video → en az 7 dk
      // ÇÖZÜNÜRLÜK ARTIRMA gerektiren kaliteler (2K/4K görsel, 1080p video — upscaleQuality
      // yukarıda hesaplandı) sunucuda upscale yapar; başarısız olunca Flow sağ-üstte
      // "çözünürlük artırılamadı" TOAST'ı gösterir ve DOSYA HİÇ İNMEZ → pipeline 7-10 dk
      // boşuna bekleyip TAKILI görünüyordu. Bu kalitelerde toast'ı poll et; çıkarsa beklemeyi
      // hemen kes → sonrakine geç. Tile zaten dlDoneKeys'te (slot tüketildi) → numara KAYMAZ.
      let raceDone = false; // cancel-poll zombi kalmasın diye race çözülünce durdur
      const racers = [
        donePromise.then(v => { raceDone = true; return v; }),
        sleep(maxWaitMs).then(() => { raceDone = true; return 'timeout'; }),
        // İPTAL: kullanıcı "Durdur"a basarsa uzun beklemeyi (2K/4K dakikalar sürebilir) hemen kes
        (async () => { while (!raceDone && !(dlCancel)) await sleep(400); return 'cancel'; })()
      ];
      if (upscaleQuality) {
        racers.push((async () => {
          await sleep(1500); // ilk kısa gecikme: önceki tile'ın toast'ı kalmışsa yeni tetiğe karışmasın
          while (!raceDone) {
            let errSeen = false;
            try {
              const r = await chrome.scripting.executeScript({
                target: { tabId: state.tabId }, world: 'MAIN', func: flowDetectUpscaleError
              });
              errSeen = !!(r?.[0]?.result);
            } catch (_) {}
            if (errSeen) { raceDone = true; return 'upscale-fail'; }
            await sleep(2000);
          }
          return 'timeout';
        })());
      }
      const outcome = await Promise.race(racers);
      raceDone = true;
      pendingDownloadBase = null;
      if (outcome === 'cancel') { console.log('[FoX][DL] beklerken iptal edildi'); break; }
      if (outcome === 'upscale-fail') {
        // Tile zaten dlDoneKeys'te işaretli (slot tüketildi) → numara kaymadan sonrakine geç.
        console.warn('[FoX][DL] tile', idx, 'çözünürlük artırılamadı (Flow) → atlanıp sonrakine geçiliyor (slot', genIdx, 'tüketildi)');
        logEvent('failed', '#' + num + ' kalite (' + token + ') artırılamadı → atlandı');
        await persist();
        await sleep(2500); // toast'ın kapanması için kısa tampon (sonraki tile'a karışmasın)
        continue;
      }
      console.log('[FoX][DL] tile', idx, 'dosya', num, 'sonuç:', outcome);

      // Numara prompt-bazlı (genIdx) hesaplandı; slot başarılı tetikte işaretlendi
      // (yukarıda). Zaman aşımı olsa bile dosya başlangıçta adlandırıldı; çakışmada
      // conflictAction:'uniquify' yedek.
      if (outcome === 'complete') {
        // v124: DOSYA GERÇEKTEN İNDİ. Slot bazlı kayıt → koşu sonundaki doğrulama neyin
        // eksik olduğunu buradan bilir ve aynı dosya iki kez sayılmaz (yeniden indirme
        // aynı slotu yazar). dlDone artık "gerçekten diskte olan farklı dosya sayısı".
        if (!state.dlSavedSlots) state.dlSavedSlots = {};
        state.dlSavedSlots[useIdx] = num;
        state.dlDone = Object.keys(state.dlSavedSlots).length;
        // Timestamp every finished file; the panel derives throughput from the
        // gaps between these. Capped so the state stays small.
        if (!Array.isArray(state.dlTimes)) state.dlTimes = [];
        state.dlTimes.push(Date.now());
        if (state.dlTimes.length > 40) state.dlTimes.splice(0, state.dlTimes.length - 40);
        logEvent('saved', '#' + num + ' saved');
        if (sub === dlCount - 1) logEvent('complete', 'Prompt #' + promptNo + ' complete (' + dlCount + '/' + dlCount + ')');
      } else {
        console.warn('[FoX][DL] tile', idx, 'zaman aşımı → sonraki tile');
        // v124: dosya gelmedi (zaman aşımı/kesinti). Koşu sonundaki doğrulama diskte
        // olmadığını görüp AYNI numarayla yeniden indirecek.
        if (!manual) logEvent('error', '#' + num + ' did not finish downloading (' + outcome +
          ') → it will be downloaded again before the run finishes');
      }
      // tile zaten dlDoneKeys ile işaretli (yukarıda) → imleç ilerletmeye gerek yok
      await persist();
      // HIZ / DENGE: ÜRETİM BİTTİYSE dosya iner inmez sıradakine geç (seri, en hızlı).
      // ÜRETİM SÜRERKEN biraz daha bekle ki indirme üretimi AÇ BIRAKMASIN (1k anında
      // iniyor; arka arkaya indirme üretime sıra bırakmaz) — kullanıcı: "üretim sürerken
      // yavaşlasın, bitince serileşsin".
      // v124: onarım fazında üretim döngüsü prompt GÖNDERMİYOR (yalnız eksikleri tamirliyor)
      // → indirmeyi yavaşlatmaya gerek yok, kalan dosyalar seri iner.
      const genBusy = (state.status === 'running' && state.phase !== 'repair');
      await sleep(genBusy ? 1500 : 150);
    }

    console.log('[FoX][DL] pipeline bitti. İnen dosya:', state.dlDone || 0);
  } catch (e) {
    console.error('[FoX][DL] pipeline error:', e);
  } finally {
    // YALNIZCA bu döngü hâlâ güncelse durumu sıfırla. Daha yeni bir pipeline başladıysa
    // (token arttı) onun dlLoopActive/bulkDownloading'ini EZME.
    if (dlRunToken === myToken) {
      dlLoopActive = false;
      disarmFilenameListener();   // we are done naming; leave other extensions alone
      pendingDownloadBase = null; // GÜVENCE: dangling kalırsa sonraki kullanıcı indirmeleri
                                  // yanlışlıkla FoX klasörüne/numarasına yeniden adlandırılır.
      if (!manual) state.autoDlActive = false; // oto pipeline bitti → "Oto indirmeyi durdur" butonu kalkar
      state.bulkDownloading = false;
      dlCancel = false;
      try { await restoreZoomIfForced(); } catch (_) {} // %33 zoom'u geri al (auto; bayrak guard'lı)
      // Üretim de bittiyse sekme yeniden atılabilir (üretim sürüyorsa koruma kalsın)
      if (state.status !== 'running') { try { await setTabAutoDiscard(state.tabId, true); } catch (_) {} }
      try { persist(); broadcast(); } catch (_) {}
    }
  }
}

// ── Teşhis: üretilen görsellerin sayfada nasıl render edildiğini raporla ──
// MAIN world — self-contained, yan etkisiz. SW konsoluna döner.
function flowDebugDump() {
  const inRange = el => {
    const r = el.getBoundingClientRect();
    return r.width >= 150 && r.height >= 90 && r.width <= 900 && r.height <= 900;
  };
  const imgs = [...document.querySelectorAll('img')].filter(inRange);
  const schemes = {};
  imgs.forEach(im => {
    const s = (im.src || '').split(':')[0] || 'empty';
    schemes[s] = (schemes[s] || 0) + 1;
  });
  let bg = 0;
  [...document.querySelectorAll('div, a, span')].forEach(el => {
    if (!inRange(el)) return;
    const b = getComputedStyle(el).backgroundImage || '';
    if (b.includes('url(')) bg++;
  });
  const failedTextEls = [...document.querySelectorAll('div, span, p')].filter(el => {
    const t = (el.textContent || '').toLowerCase();
    return t.includes('başarısız') || t.includes('olağan dışı') || t.includes('unusual activity');
  }).length;
  return {
    imgInRange: imgs.length, imgSchemes: schemes,
    videos: [...document.querySelectorAll('video')].filter(inRange).length,
    bgImageDivs: bg, failedTextEls,
    sampleSrcs: imgs.slice(0, 8).map(im => (im.src || '').slice(0, 70))
  };
}

// ── TEŞHİS (tek sefer): yakalanan referans kimlikleri + feed'deki complete tile kimlikleri ──
// "Referans yine iniyor" sorununu kesinleştirir: kimlik yakalandı mı, feed tile farklı kimlik mi
// taşıyor? MAIN world, salt-okuma. SW konsoluna döner.
function flowRefDiag() {
  const idOf = u => (u && (u.match(/[?&]name=([^&]+)/) || [])[1]) || '';
  const refIds = Object.keys(window.__afRefIds || {});
  const refNames = (window.__afRefImages || []).map(r => (r && r.name) || '');
  const tiles = [];
  document.querySelectorAll('img, video').forEach(m => {
    const r = m.getBoundingClientRect();
    if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) return;
    if (m.closest('[role="dialog"], [aria-modal="true"]')) return;
    const tag = m.tagName.toLowerCase();
    const src = tag === 'img' ? (m.src || '') : (m.currentSrc || m.src || '');
    if (!/^(https?|blob|data):/.test(src)) return;
    const id = idOf(src);
    tiles.push({ tag, id, alt: (m.getAttribute('alt') || '').slice(0, 18),
                 src: src.slice(0, 80), isRef: !!(id && (window.__afRefIds || {})[id]) });
  });
  return { refIdCount: refIds.length, refIds: refIds.slice(0, 10),
           refNames: refNames.slice(0, 10), tileCount: tiles.length, tiles: tiles.slice(0, 18) };
}

// ── TEŞHİS (v112): başarısız-kart metni DOM'da nerede ve dedektör onu görebiliyor mu? ──
// MAIN world, salt-okuma, self-contained. Sonuç kalıcı log'a yazılır (logEvent) → sorun
// sürerse LevelDB'den okunarak "kart neden sayılmadı" kesin cevaplanır: metin ışık DOM'da mı
// shadow'da mı, en-içteki öğenin etiketi ne, kutu-yürüyüşü hangi boyutu buldu, kapıdan geçti mi.
// ── v114: KESİN NUMARA EŞLEMESİ (saf, test edilebilir yardımcılar) ──────────────
// KANIT (15:09 koşusu NET logları): FoX prompt'u gönderdikten ~6 sn sonra
// /v1/video:batchAsyncGenerateVideoReferenceImages yanıtı geliyor ve içindeki uuid,
// videonun feed'deki ?name= kimliğiyle (dlNumMap anahtarı) BİREBİR aynı.
// → uuid'yi gönderim zamanına göre prompt indeksine bağla; indirmede numara ORADAN gelsin.
// Üretim çağrıları seri (aralık >= yanıt süresi) → "yanıt ts'inden önceki SON gönderim"
// ataması kesindir. Yanıt kaçarsa o tek video eski (heuristik) yola düşer, gerisi etkilenmez.
function applyPromptMediaMap(entries, st) {
  let dirty = false;
  const sa = (st && st.promptSentAt) || {};
  for (const e of (entries || [])) {
    // yalnız ÜRETİM çağrısı (batchCheckAsync... durum yoklaması ve uploadImage HARİÇ)
    if (!/video:batchasyncgenerate/i.test(e.p || '') || !Array.isArray(e.ids) || !e.ids.length) continue;
    const ts = e.ts || Date.now();
    let pi = -1, best = -Infinity;
    for (const k in sa) {
      const t0 = sa[k];
      if (typeof t0 === 'number' && t0 <= ts + 2000 && t0 >= best) { best = t0; pi = Number(k); }
    }
    if (pi < 0) continue;
    if (!st.promptMediaMap) st.promptMediaMap = {};
    for (const id of e.ids) if (!(id in st.promptMediaMap)) { st.promptMediaMap[id] = pi; dirty = true; }
  }
  return dirty;
}
// Eşlenen promptun mutlak numara slotu: promptIdx*adet + o prompta şimdiye dek verilen çıktı sayısı.
function mappedSlotFor(sid, pi, dlCount, dlNumMap) {
  let sub = 0;
  for (const k in (dlNumMap || {})) {
    if (k === sid) continue;
    if (Math.floor(dlNumMap[k] / dlCount) === pi) sub++;
  }
  return pi * dlCount + Math.min(sub, Math.max(0, dlCount - 1));
}
// Sayfa tamponunu boşalt: eşlemeye uygula + telemetriyi kalıcı loga yaz (koşu başına ≤25,
// handleStart sıfırlar). Kurulum idempotent (sayfa yenilendiyse sarmalayıcı yeniden kurulur).
let netTeleCnt = 0;
let netTeleSeen = new Set();
async function harvestNetToState(tabId) {
  let entries = [];
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: flowNetTap });
    const nh = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: flowNetHarvest });
    entries = nh?.[0]?.result || [];
  } catch (_) { return; }
  const mapDirty = applyPromptMediaMap(entries, state);
  for (const e of entries) {
    if (netTeleCnt >= 25) break;
    const sig = (e.p || '') + '|' + (e.ids || []).join(',');
    if (netTeleSeen.has(sig)) continue;
    netTeleSeen.add(sig); netTeleCnt++;
    logEvent('net', ('NET ' + e.p + ' len=' + e.n + ' ids=[' + (e.ids || []).join(',') + '] st=' +
                     JSON.stringify(e.sts || {}) + (e.pr ? ' pr="' + e.pr + '"' : '') +
                     (e.ts ? ' ts=' + e.ts : '')).slice(0, 380));
  }
  if (mapDirty) { try { await persist(); } catch (_) {} }
}

// ── AĞ TELEMETRİSİ (v113) — MAIN world, SALT TEŞHİS ─────────────────────────────
// Flow API yanıtlarından kompakt özet biriktirir: uç nokta yolu + medya kimlikleri
// (?name= uuid'leri) + "status" sayımları + ilk prompt kırpığı. Amaç: numaralandırma
// için NİHAİ çözüm olan "prompt ↔ medya kimliği" eşlemesinin GERÇEK şemasını, bir
// sonraki koşunun kalıcı loglarından (LevelDB) çıkarabilmek. Sayfa davranışını
// DEĞİŞTİRMEZ: fetch sarmalayıcı orijinal Promise'i AYNEN döndürür, her adım try/catch,
// yanıt gövdesi clone üzerinden okunur (sayfa gövdeyi tüketmişse sessizce vazgeçilir).
function flowNetTap() {
  if (window.__afNetTapOn) return true;
  window.__afNetTapOn = true;
  window.__afNetLog = [];
  const digest = (u, tx) => {
    try {
      const t = (tx || '').slice(0, 200000);
      const ids = []; let m;
      const reId = /"name"\s*:\s*"([0-9a-f]{8}-[0-9a-f-]{27,})"/g;
      while ((m = reId.exec(t)) && ids.length < 8) if (!ids.includes(m[1])) ids.push(m[1]);
      const sts = {};
      const reSt = /"status"\s*:\s*"([A-Z_]{4,40})"/g;
      while ((m = reSt.exec(t))) sts[m[1]] = (sts[m[1]] || 0) + 1;
      const pr = (t.match(/"prompt"\s*:\s*"((?:[^"\\]|\\.){4,50})/) || [])[1] || '';
      if (!ids.length && !Object.keys(sts).length && !pr) return;
      let path = u;
      try { path = new URL(u, location.href).pathname.slice(0, 60); } catch (_) {}
      window.__afNetLog.push({ p: path, n: t.length, ids, sts, pr, ts: Date.now() }); // ts: v114 eşleme için
      if (window.__afNetLog.length > 40) window.__afNetLog.shift();
    } catch (_) {}
  };
  try {
    const of = window.fetch;
    window.fetch = function () {
      const p = of.apply(this, arguments);
      try {
        const a0 = arguments[0];
        const u = String((a0 && a0.url) || a0 || '');
        if (/\/api\/|trpc|generat|aisandbox|media/i.test(u))
          p.then(r => { try { r.clone().text().then(tx => digest(u, tx)).catch(() => {}); } catch (_) {} }, () => {});
      } catch (_) {}
      return p;
    };
  } catch (_) {}
  return true;
}
// Biriken özetleri al ve sayfa tamponunu boşalt (arka plan logEvent ile persist eder).
function flowNetHarvest() {
  const out = window.__afNetLog || [];
  window.__afNetLog = [];
  return out;
}

function flowFailDiag2() {
  const FAIL_RE = /başarısız|olağan dışı|olagan disi|unusual activity|failed|fehlgeschlagen|ungewöhnlich|échou|inhabituelle|non riuscit|insolit|no se pudo|inusual|falhou|incomum|не удалось|необычн|失敗|失败|실패|विफल|असामान्य|oluşturulam|olusturulam|üretilemedi|uretilemedi|couldn.t (?:be )?(?:creat|generat)|could not (?:be )?(?:creat|generat)|unable to (?:creat|generat)|konnte nicht erstellt|impossible de (?:créer|génér)|no se pudo (?:crear|generar)/;
  const res = { iw: window.innerWidth, zoom: (window.outerWidth ? Math.round(window.innerWidth / window.outerWidth * 100) / 100 : 0),
                light: 0, shadow: 0, dialog: 0, probes: [] };
  const roots = [document];
  const findShadowRoots = (root) => {
    let all = [];
    try { all = root.querySelectorAll('*'); } catch (_) { return; }
    for (const el of all) if (el.shadowRoot) { roots.push(el.shadowRoot); findShadowRoots(el.shadowRoot); }
  };
  try { findShadowRoots(document); } catch (_) {}
  for (const root of roots) {
    try {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const tv = (n.nodeValue || '').toLowerCase();
        if (!tv || !FAIL_RE.test(tv)) continue;
        const el = n.parentElement;
        if (!el) continue;
        // v113: script/style veri metni teşhisi kirletmesin (collector'larla aynı kural)
        if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(el.tagName)) continue;
        if (el.closest && el.closest('[role="dialog"], [aria-modal="true"]')) { res.dialog++; continue; }
        if (root === document) res.light++; else res.shadow++;
        if (res.probes.length < 4) {
          let box = el, r = el.getBoundingClientRect(), steps = 0;
          for (let i = 0; i < 8 && box; i++) {
            const br = box.getBoundingClientRect();
            if (br.width >= 120 && br.height >= 90) { r = br; steps = i; break; }
            box = box.parentElement;
          }
          const pass = !(r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900);
          res.probes.push({ tag: el.tagName, tx: tv.slice(0, 24), own: Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height),
                            box: Math.round(r.width) + 'x' + Math.round(r.height), steps, pass, sh: root !== document });
        }
      }
    } catch (_) {}
  }
  return res;
}

// ── Sayfada "çözünürlük artırılamadı / yükseltilemedi / couldn't enhance" TOAST'ı var mı? ──
// 2K/4K görsel veya 1080p video upscale SUNUCU tarafında başarısız olunca Flow sağ-üstte bu
// toast'ı gösterir ve DOSYA İNMEZ. Pipeline bunu algılayıp 7-10 dk beklemeden sonrakine geçer.
// MAIN world, salt-okuma. Yalnız GÖRÜNÜR + KÜÇÜK (toast boyutu) + KISA metinli elemanda arar →
// yanlış-pozitif önlenir.
function flowDetectUpscaleError() {
  // ÇOK DİLLİ: toast metni her dilde farklı; eski regex TR/EN'di → diğer dillerde upscale
  // hatası hiç algılanmayıp pipeline 7-10 dk boşuna bekliyordu ("takıldı" görüntüsü).
  const re = /art[ıi]r[ıi]lamad[ıi]|y[üu]kseltilemed[ıi]|enhance\w*\s*fail|upscale\w*\s*fail|couldn'?t\s+(be\s+)?(enhance|upscal)|hochskal\w*\s*fehl|konnte nicht hochskaliert|impossible d'am[ée]liorer|n'a pas pu être am[ée]lior|no se pudo (mejorar|aumentar|escalar)|não foi possível (melhorar|aumentar)|impossibile migliorar|не удалось (улучшить|повысить|увеличить)|アップスケール.{0,8}失敗|画質を向上できません|업스케일.{0,8}실패/i;
  const els = document.querySelectorAll('div, span, p, li, section, output, [role="alert"], [role="status"]');
  for (const el of els) {
    if (el.closest('[role="dialog"], [aria-modal="true"]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.width > 720 || r.height > 320) continue;
    const t = (el.textContent || '').trim();
    if (!t || t.length > 220) continue;
    if (re.test(t)) return true;
  }
  return false;
}

// ── Sayfa içinde: tüm tile'ları "en eski → en yeni" sırada döndür ──────
// Her tile 3 durumdan biri:
//   'complete'   = http medya var (üretilmiş görsel/video)
//   'generating' = "12%" gibi yüzde metni (üretiliyor, medya yok)
//   'failed'     = "Başarısız / Olağan dışı etkinlik" uyarısı (politika reddi)
// En yeni sol-üstte; pozisyona göre sırala, ters çevir → en eski ilk.
// Başarısız ve üretilen tile'ları DA listeye katmak şart: aksi halde
// pozisyon imleci kayar ve sıra bozulur.
// MAIN world — self-contained, yan etkisiz.
function flowCollectTiles() {
  // GİZLİ sekmede tarayıcı render adımları çalışmaz → loading="lazy" görseller HİÇ yüklenmez
  // (tile medyası/URL'i gecikir, indirme bekler). Eager'a çevir: yalnız yüklemeyi öne alır,
  // görünür sekmede davranış farkı yaratmaz. Her taramada çalışır → yeni tile'ları da kapsar.
  try { document.querySelectorAll('img[loading="lazy"]').forEach(i => { i.loading = 'eager'; }); } catch (_) {}
  const refNames = (window.__afRefImages || [])
    .map(r => ((r && r.name) || '').toLowerCase()).filter(n => n.length >= 4);
  const refStems = refNames.map(n => n.replace(/\.[a-z0-9]+$/, '')).filter(s => s.length >= 4);
  // KESİN referans kimliği: seçim sırasında yakalanan Flow medya kimlikleri (?name=). Feed
  // thumbnail'ında dosya adı yazmadığından ad-bazlı eşleşme referansları kaçırıyor; kimlik sabit.
  const refIds = window.__afRefIds || {};
  const refIdOf = u => (u && (u.match(/[?&]name=([^&]+)/) || [])[1]) || '';
  // BAŞARISIZ / OLAĞAN DIŞI metinleri — ÇOK DİLLİ. Arayüz dili Google hesabına bağlı;
  // eski liste yalnız TR/EN'di → diğer dillerde başarısız tile HİÇ algılanmıyor, numara
  // ve bekleme davranışı şaşıyordu. Latin-dışı script'ler TR/EN arayüzünde görünemez →
  // eklemek güvenli (i18n kuralı); Latin kelimeler ayırt edici seçildi. Grid-tile boyut
  // filtresi (150-900×90-900) yanlış pozitifleri zaten eler.
  const FAIL_RE = /başarısız|olağan dışı|olagan disi|unusual activity|failed|fehlgeschlagen|ungewöhnlich|échou|inhabituelle|non riuscit|insolit|no se pudo|inusual|falhou|incomum|не удалось|необычн|失敗|失败|실패|विफल|असामान्य|oluşturulam|olusturulam|üretilemedi|uretilemedi|couldn.t (?:be )?(?:creat|generat)|could not (?:be )?(?:creat|generat)|unable to (?:creat|generat)|konnte nicht erstellt|impossible de (?:créer|génér)|no se pudo (?:crear|generar)/;
  // GEÇİCİ (throttle) uyarı metinleri — tile SONRA tamamlanır, sabırla beklenir.
  const THROTTLE_RE = /olağan dışı|olagan disi|unusual activity|yoğun|yogun|ungewöhnlich|inhabituelle|insolit|inusual|incomum|необычн|異常|비정상|असामान्य|high demand/;
  const items = [];
  // ÖNCELİK: gerçek medya (complete) > üretiliyor > başarısız > referans.
  // Gerçek görsel asla 'başarısız' diye atlanmamalı; başarısız bir tile'da
  // gerçek medya yoksa zaten complete'e takılmaz. Üretiliyor, complete'i
  // ezmez ama complete de üretiliyor placeholder'ını ezmez (ikisi de yüksek).
  // REFERANS, geçici durumları (failed/generating) EZER (yüklenen referans kısa süre
  // 'başarısız' görünse bile 'reference' kalsın → numarayı şişirmesin, indirilmesin);
  // ama COMPLETE en üstte (gerçek görsel yanlışlıkla referans sanılıp atlanmasın).
  const rank = { complete: 5, reference: 4, generating: 3, failed: 2 };

  // v113 (yalnız VİDEO modunda): % kutusu ile poster/kart kutusu 24px köşe eşiğinden farklı
  // hizalanabiliyor → AYNI tile 1 'complete' + 1 'generating' olarak İKİ konum tüketip numarayı
  // kaydırıyordu. Kesişim alanı, KÜÇÜK kutunun >= %60'ı ise aynı tile kabul edilir. Görsel
  // (Control) akışında davranış AYNEN eski (yalnız __afVideoOnly açıkken devrede).
  const overlapsSameTile = (it, rect) => {
    if (!window.__afVideoOnly) return false;
    const w1 = it.width || 0, h1 = it.height || 0, w2 = rect.width || 0, h2 = rect.height || 0;
    if (!w1 || !h1 || !w2 || !h2) return false;
    const ix = Math.min(it.left + w1, rect.left + w2) - Math.max(it.left, rect.left);
    const iy = Math.min(it.top + h1, rect.top + h2) - Math.max(it.top, rect.top);
    if (ix <= 0 || iy <= 0) return false;
    return (ix * iy) >= 0.6 * Math.min(w1 * h1, w2 * h2);
  };
  function pushItem(rect, st, isVideo, key, failKind) {
    for (const it of items) {
      if ((Math.abs(it.top - rect.top) < 24 && Math.abs(it.left - rect.left) < 24) || overlapsSameTile(it, rect)) {
        if (rank[st] > rank[it.state]) { it.state = st; if (st === 'complete') { it.isVideo = isVideo; it.key = key || it.key; } if (st === 'failed') it.failKind = failKind || it.failKind; }
        return;
      }
    }
    items.push({ top: rect.top, left: rect.left, width: rect.width, height: rect.height, state: st, isVideo, key: key || '', failKind: failKind || '' });
  }

  // Tile'ın yakınında referans dosya adı etiketi var mı? (Yüklenen referans
  // görseli feed'de görünür; onu indirilebilir 'complete' saymayız.)
  // ZOOM-BAĞIMSIZ: eski eşik `pr.width < 620` idi ama %33 zoom'da responsive container'lar
  // getBoundingClientRect'te ~3x genişliyor (innerWidth ~3x) → referansın container'ı >620
  // oluyor, etiket bulunamıyor → referans 'complete'/'failed' sanılıp indiriliyor + numarayı
  // şişiriyor. textContent.length zoom'dan ETKİLENMEZ → onu kullan: container metni KISA
  // (tek kart = ~dosya adı + birkaç etiket) VE referans adını içeriyorsa → referans. Büyük
  // container (çok tile) metni uzundur → elenir; üretilen tile'ların metni dosya adı içermez.
  function nearRefLabel(el) {
    if (!refNames.length) return false;
    let p = el;
    for (let i = 0; i < 6 && p; i++) {
      const pr = p.getBoundingClientRect();
      const tx = (p.textContent || '').toLowerCase();
      if (pr.width > 0 && tx.length < 260 && refNames.some(n => tx.includes(n))) return true;
      p = p.parentElement;
    }
    return false;
  }

  // 1) Tamamlanmış medya — http/blob/data <img> ve <video>
  document.querySelectorAll('img, video').forEach(m => {
    const r = m.getBoundingClientRect();
    if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) return;
    if (m.closest('[role="dialog"], [aria-modal="true"]')) return;
    const tag = m.tagName.toLowerCase();
    const isVideo = tag === 'video';
    if (tag === 'img') {
      const src = m.src || '';
      if (!/^(https?|blob|data):/.test(src)) return;
      if (/^data:image\/svg/i.test(src)) return;          // svg = ikon
      // Statik placeholder/doku varlıkları (gerçek üretim DEĞİL) → indirme. "perlin" = Flow'un
      // gri-bulanık gürültü placeholder dokusu; gerçek görsel sanılıp 0010 diye iniyordu
      // (kullanıcı zararlı dosya sanabilir). Gerçek görseller .../api/trpc/media?name=... URL'i.
      if (/favicon|avatar|logo|sprite|perlin|placeholder|noise|skeleton|texture|gradient/i.test(src)) return;
      const alt = (m.getAttribute('alt') || '').toLowerCase();
      const tt  = (m.getAttribute('title') || '').toLowerCase();
      if (refStems.some(st => alt.includes(st) || tt.includes(st))) return;
    }
    const mkey = (tag === 'img' ? (m.src || '') : (m.currentSrc || m.src || ''));
    if (nearRefLabel(m)) { pushItem(r, 'reference', false); return; }
    const mid = refIdOf(mkey);
    if (mid && refIds[mid]) { pushItem(r, 'reference', false); return; } // yüklenen referans → indirme
    // VİDEO-ONLY (v105 düzeltmesi): eski kural "her tamamlanmış <img> = referans" idi; ama Flow
    // üretilen videoyu çoğu kez <video> DEĞİL <img> POSTER olarak gösterir → üretilen videolar da
    // referans sanılıp HİÇBİR ŞEY inmiyordu. Doğru kural: referans SİNYALİ (üstteki nearRefLabel /
    // refIds / alt-title stem kontrolleri) olan img → referans; sinyalsiz img → üretilen VİDEO
    // posteri → complete + isVideo=true (VIDEO modunda tek çıktı videodur → 720p menü anahtarı).
    pushItem(r, 'complete', isVideo || !!window.__afVideoOnly, mkey);
  });
  // 1b) background-image ile gösterilen tile'lar (bazı complete tile'lar böyle)
  document.querySelectorAll('div, a, span').forEach(el => {
    const r = el.getBoundingClientRect();
    if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) return;
    if (el.closest('[role="dialog"], [aria-modal="true"]')) return;
    const b = getComputedStyle(el).backgroundImage || '';
    if (!b.includes('url(')) return;
    if (/\.svg|data:image\/svg/i.test(b)) return;
    const bgUrl = (b.match(/url\(["']?([^"')]+)["']?\)/) || [])[1] || '';
    // v113 KÖK DÜZELTME (LevelDB + video-karesi kanıtı): <img> yolundaki placeholder
    // filtresi bu bg-image yolunda YOKTU. Flow, KUYRUKTAKİ video işini perlin.png
    // arka planlı tile olarak gösteriyor → 'complete' sanılıyordu; tüm perlin tile'ları
    // AYNI URL'i taşıdığından kimlik-dedup sonrası konum sayımına tam +1 phantom giriyordu
    // (20.07 koşusu: 2. prompt'un videosu "0003" numarası aldı) ve görünür-tile guard'ını
    // şişirip erken bırakıyordu. Ayrıca bu sahte-complete tile hedef seçilip menü
    // probe'unda dlRefKeys'e 'k:...perlin.png' kaydı düşürüyordu (state'te kanıtı duruyor).
    if (/favicon|avatar|logo|sprite|perlin|placeholder|noise|skeleton|texture|gradient/i.test(bgUrl)) return;
    if (nearRefLabel(el)) { pushItem(r, 'reference', false); return; }
    const bgId = refIdOf(bgUrl);
    if (bgId && refIds[bgId]) { pushItem(r, 'reference', false); return; } // yüklenen referans → indirme
    // VİDEO-ONLY (v105): bg-image tile de video POSTERİ olabilir → referans sinyali yoksa
    // complete + isVideo=true (eski "hep referans say" kuralı videoları da atlatıyordu).
    pushItem(r, 'complete', !!window.__afVideoOnly, bgUrl);
  });

  // 2) Üretiliyor placeholder'ları ("12%")
  document.querySelectorAll('div, span').forEach(el => {
    const t = (el.textContent || '').trim();
    if (!/^\d{1,3}\s*%$/.test(t)) return;
    if (el.querySelector('*')) return; // yaprak eleman
    if (el.closest('[role="dialog"], [aria-modal="true"]')) return;
    let box = el, r = el.getBoundingClientRect();
    for (let i = 0; i < 6 && box; i++) {
      const br = box.getBoundingClientRect();
      if (br.width >= 120 && br.height >= 90) { r = br; break; }
      box = box.parentElement;
    }
    if (r.width < 80) return;
    pushItem(r, 'generating', false);
  });

  // 3) Başarısız tile'lar — DERİN TARAMA (v112). ESKİ dedektör yalnız document
  // .querySelectorAll('div,span,p') görüyordu: hata kartının metni SHADOW DOM içindeyse
  // veya "Başarısız" başlığı div/span/p DIŞI bir öğedeyse (h4/strong/custom element) kart
  // HİÇ algılanmıyordu → boşluk sayılamıyor, sonraki video hatalının numarasını alıyordu
  // (kullanıcı ekran görüntüsü: kartta "Başarısız / Ses üretilemedi" yazdığı halde numara
  // atlamıyordu; 0003→0004 arası 12sn = ne guard ne hayalet-bekletme tetiklenmiş = kart
  // taramada YOK). YENİ: TreeWalker ile METİN düğümleri taranır (etiketten bağımsız,
  // doğal olarak en-içteki) + tüm shadow root'lar da gezilir. Kutu-yürüyüşü ve grid-boyut
  // kapıları AYNEN korunur (banner/toast yine elenir).
  {
    const failEls = [];
    const roots = [document];
    const findShadowRoots = (root) => {
      let all = [];
      try { all = root.querySelectorAll('*'); } catch (_) { return; }
      for (const el of all) if (el.shadowRoot) { roots.push(el.shadowRoot); findShadowRoots(el.shadowRoot); }
    };
    try { findShadowRoots(document); } catch (_) {}
    for (const root of roots) {
      try {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
          const tv = (n.nodeValue || '').toLowerCase();
          if (!tv || !FAIL_RE.test(tv)) continue;
          const el = n.parentElement;
          if (!el) continue;
          // v113: <script>/<style> içeriği de METİN DÜĞÜMÜDÜR — sayfanın Next.js veri bloğu
          // FAIL_RE'yle eşleşip (kanıt: FAILDIAG probes tag:SCRIPT box:3952x2873) taramayı
          // kirletiyordu. Kart metni bu etiketlerde olamaz → atla.
          if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(el.tagName)) continue;
          if (el.closest && el.closest('[role="dialog"], [aria-modal="true"]')) continue;
          failEls.push(el);
        }
      } catch (_) {}
    }
    for (const el of failEls) {
      const t = (el.textContent || '').toLowerCase();
      let box = el, r = el.getBoundingClientRect();
      for (let i = 0; i < 8 && box; i++) {
        const br = box.getBoundingClientRect();
        if (br.width >= 120 && br.height >= 90) { r = br; break; }
        box = box.parentElement;
      }
      // SADECE GRID BOYUTUNDAKİ başarısız tile (complete ile AYNI ölçü aralığı 150-900×90-900).
      // Geniş "olağan dışı etkinlik" banner/toast'ları yanlışlıkla 'failed' sayılıp numarayı
      // şişirmesin diye elenir (v106 davranışı korunur).
      if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) continue;
      // REFERANS: yüklenen referans görseli yüklenirken kısa süre 'başarısız' görünebiliyor;
      // dosya-adı etiketi yakındaysa 'reference' işaretle (slot tüketmez, indirilmez).
      if (nearRefLabel(box || el)) { pushItem(r, 'reference', false); continue; }
      // THROTTLE ("olağan dışı/yoğun" — GEÇİCİ) ile GERÇEK hatayı ayır (v1.1.1 davranışı).
      const throttle = THROTTLE_RE.test(t);
      pushItem(r, 'failed', false, '', throttle ? 'throttle' : 'genuine');
    }
  }

  // BAŞARISIZ tile'lara KARARLI kimlik ver. Başarısız tile'ın görsel URL'i (key) YOKTUR →
  // pipeline onu KONUMLA anahtarlıyordu; galeri büyüyünce konum kayıp AYNI başarısız tile
  // birden çok kez sayılıyor, genIdx şişip numara kayıyordu. Çözüm: sıralı (en eski→yeni)
  // listede her başarısız tile'ı, kendisinden ÖNCEKİ son COMPLETE tile'ın KALICI kimliğine
  // (name=) + ofsete sabitle. Grid sırası kaymadığından bu anahtar kararlı → tek kez sayılır.
  // (Bu blok aşağıdaki sıralamadan ÖNCE — items henüz oluşturma sırasında; aşağıda yeniden
  //  sıralanıp ters çevriliyor, o yüzden kimliği SIRALAMA SONRASI atamalıyız → aşağı taşındı.)

  // SIRALAMA: en yeni sol-üstte → top, sonra left ile sırala (en yeni ilk), ters çevir
  // (en eski ilk). flowDownloadNth ile BİREBİR AYNI olmalı ki pipeline'ın idx'i ile
  // tıklanan tile aynı olsun. (Kusursuz çalışan ORİJİNAL sıralama budur — DEĞİŞTİRME.)
  items.sort((a, b) => a.top - b.top || a.left - b.left);
  items.reverse();
  // BAŞARISIZ tile'lara KARARLI kimlik (en eski→yeni sıralı listede): kendisinden önceki
  // son COMPLETE tile'ın name kimliği + ofset. Konum-bazlı anahtarın kaymasından doğan
  // tekrar-sayma (genIdx şişmesi → numara kayması) böylece ortadan kalkar.
  {
    const nmeOf = u => (u && u.match(/[?&]name=([^&]+)/) || [])[1] || u || '';
    let anchor = 'head', off = 0;
    for (const it of items) {
      if (it.state === 'complete' && it.key) { anchor = nmeOf(it.key); off = 0; }
      else if (it.state === 'failed' && !it.key) { it.key = 'F|' + anchor + '|' + (off++); }
    }
  }
  return items.map(it => ({
    state: it.state, isVideo: !!it.isVideo, key: it.key || '', failKind: it.failKind || '',
    top: Math.round(it.top), left: Math.round(it.left)
  }));
}

// ── Sayfa içinde: oldestIndex'teki tile'ı sağ tık → İndir → kalite ile indir ──
// flowCollectTiles ile AYNI sıralama mantığı (eleman referanslı).
// qualityToken: '1k'|'2k'|'4k' (görsel) veya '720'|'1080'|'4k' (video).
// MAIN world — self-contained.
async function flowDownloadNth(targetInfo, qualityToken, forceVideo, pickerGuard) {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme
  const norm = s => (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').trim();
  const refNames = (window.__afRefImages || [])
    .map(r => ((r && r.name) || '').toLowerCase()).filter(n => n.length >= 4);
  const refStems = refNames.map(n => n.replace(/\.[a-z0-9]+$/, '')).filter(s => s.length >= 4);
  // KESİN referans kimlikleri (seçim sırasında yakalanan ?name= id'leri) — flowCollectTiles
  // ile AYNI hariç tutma burada da uygulanır (eskiden yalnız collect'te vardı → menü yolunda
  // referans tile 'complete' sanılabiliyordu).
  const refIds = window.__afRefIds || {};
  const refIdOf = u => (u && (u.match(/[?&]name=([^&]+)/) || [])[1]) || '';
  // flowCollectTiles ile AYNI çok dilli başarısız-metin listesi (iki fonksiyon özdeş kural).
  const FAIL_RE = /başarısız|olağan dışı|olagan disi|unusual activity|failed|fehlgeschlagen|ungewöhnlich|échou|inhabituelle|non riuscit|insolit|no se pudo|inusual|falhou|incomum|не удалось|необычн|失敗|失败|실패|विफल|असामान्य|oluşturulam|olusturulam|üretilemedi|uretilemedi|couldn.t (?:be )?(?:creat|generat)|could not (?:be )?(?:creat|generat)|unable to (?:creat|generat)|konnte nicht erstellt|impossible de (?:créer|génér)|no se pudo (?:crear|generar)/;

  // GÜVENLİK (eş zamanlılık): referans picker'ı (medya kütüphanesi dialog'u) AÇIKSA
  // indirme menüsünü AÇMA. Aksi halde ⋮ menüsü ile picker birbirini kapatır (kullanıcı
  // raporu: "indir'e basamadan picker açılınca menü kapanıyor"). Üretim önceliklidir →
  // indirme YOL VERİR; pipeline kısa süre sonra tekrar dener. Normal akışta (picker
  // kapalı) bu kontrolün hiçbir etkisi yoktur.
  // YALNIZCA OTO modda (pickerGuard=true): manuel "Tümünü indir"de üretim çalışmaz →
  // picker hiç açılamaz; orada bu kontrolü ÇALIŞTIRMAYIZ ki yanlış-pozitif (ör. sayfada
  // "tüm medya" metni) indirmeyi sonsuza dek 'picker-open' ile bekletmesin.
  if (pickerGuard) {
    const pickerDialogOpen = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')]
      .some(d => {
        const r = d.getBoundingClientRect();
        if (r.width < 340 || r.height < 220) return false;
        if (window.getComputedStyle(d).display === 'none') return false;
        return /steme ekle|add to prompt|öğeleri ara|search items|tüm medya|all media|yüklemeler|upload media/i
          .test(d.textContent || '');
      });
    if (pickerDialogOpen) return { success: false, error: 'picker-open' };
  }

  // KARARLI KİMLİK: flowCollectTiles ile AYNI mantık (medya URL'inin ?name=XXX kimliği).
  // Hedef tile'ı KONUM yerine KİMLİĞE göre seçmek için (konum iki tarama arasında kayar).
  const stableId = (u) => { const m = (u || '').match(/[?&]name=([^&]+)/); return m ? m[1] : (u || ''); };

  // ── tile listesini eleman referanslı oluştur (flowCollectTiles ile AYNI) ──
  const items = [];
  const rank = { complete: 5, reference: 4, generating: 3, failed: 2 }; // referans > failed/generating (flowCollectTiles ile AYNI)
  // v113: flowCollectTiles ile AYNI örtüşme-dedup'u (yalnız __afVideoOnly modunda; iki
  // toplayıcının konum/sıra listesi BİREBİR aynı kalmalı ki idx'ler eşleşsin).
  const overlapsSameTile = (it, rect) => {
    if (!window.__afVideoOnly) return false;
    const w1 = it.width || 0, h1 = it.height || 0, w2 = rect.width || 0, h2 = rect.height || 0;
    if (!w1 || !h1 || !w2 || !h2) return false;
    const ix = Math.min(it.left + w1, rect.left + w2) - Math.max(it.left, rect.left);
    const iy = Math.min(it.top + h1, rect.top + h2) - Math.max(it.top, rect.top);
    if (ix <= 0 || iy <= 0) return false;
    return (ix * iy) >= 0.6 * Math.min(w1 * h1, w2 * h2);
  };
  function pushItem(el, rect, st, isVideo, key) {
    for (const it of items) {
      if ((Math.abs(it.top - rect.top) < 24 && Math.abs(it.left - rect.left) < 24) || overlapsSameTile(it, rect)) {
        if (rank[st] > rank[it.state]) { it.state = st; if (st === 'complete') { it.isVideo = isVideo; it.el = el; it.key = key || it.key; } }
        return;
      }
    }
    items.push({ el, top: rect.top, left: rect.left, width: rect.width, height: rect.height, state: st, isVideo, key: key || '' });
  }
  function nearRefLabel(el) {
    // flowCollectTiles ile AYNI (zoom-bağımsız): eski `pr.width < 620` eşiği %33 zoom'da
    // bozuluyordu (container rect ~3x büyür → referans etiketi bulunamaz → referans
    // 'complete' sanılır). textContent uzunluğu zoom'dan etkilenmez.
    if (!refNames.length) return false;
    let p = el;
    for (let i = 0; i < 6 && p; i++) {
      const pr = p.getBoundingClientRect();
      const tx = (p.textContent || '').toLowerCase();
      if (pr.width > 0 && tx.length < 260 && refNames.some(n => tx.includes(n))) return true;
      p = p.parentElement;
    }
    return false;
  }
  // 1) complete medya — http/blob/data <img>, <video>
  document.querySelectorAll('img, video').forEach(m => {
    const r = m.getBoundingClientRect();
    if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) return;
    if (m.closest('[role="dialog"], [aria-modal="true"]')) return;
    const tag = m.tagName.toLowerCase();
    const isVideo = tag === 'video';
    if (tag === 'img') {
      const src = m.src || '';
      if (!/^(https?|blob|data):/.test(src)) return;
      if (/^data:image\/svg/i.test(src)) return;
      // Statik placeholder/doku varlıkları (gerçek üretim DEĞİL) → indirme. "perlin" = Flow'un
      // gri-bulanık gürültü placeholder dokusu; gerçek görsel sanılıp 0010 diye iniyordu
      // (kullanıcı zararlı dosya sanabilir). Gerçek görseller .../api/trpc/media?name=... URL'i.
      if (/favicon|avatar|logo|sprite|perlin|placeholder|noise|skeleton|texture|gradient/i.test(src)) return;
      const alt = (m.getAttribute('alt') || '').toLowerCase();
      const tt  = (m.getAttribute('title') || '').toLowerCase();
      if (refStems.some(st => alt.includes(st) || tt.includes(st))) return;
    }
    const mkey = (tag === 'img' ? (m.src || '') : (m.currentSrc || m.src || ''));
    if (nearRefLabel(m)) { pushItem(m, r, 'reference', false); return; }
    const mid = refIdOf(mkey);
    if (mid && refIds[mid]) { pushItem(m, r, 'reference', false); return; } // yüklenen referans → indirme
    // VİDEO-ONLY (v105): flowCollectTiles ile AYNI kural — sinyalsiz <img> video POSTERİ sayılır.
    pushItem(m, r, 'complete', isVideo || !!window.__afVideoOnly, mkey);
  });
  // 1b) background-image tile'ları
  document.querySelectorAll('div, a, span').forEach(el => {
    const r = el.getBoundingClientRect();
    if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) return;
    if (el.closest('[role="dialog"], [aria-modal="true"]')) return;
    const b = getComputedStyle(el).backgroundImage || '';
    if (!b.includes('url(')) return;
    if (/\.svg|data:image\/svg/i.test(b)) return;
    const bgUrl = (b.match(/url\(["']?([^"')]+)["']?\)/) || [])[1] || '';
    // v113: flowCollectTiles ile AYNI placeholder filtresi (perlin = kuyruk placeholder'ı,
    // 'complete' sanılıp konum/sayım şişiriyordu — iki toplayıcı özdeş kural taşımalı)
    if (/favicon|avatar|logo|sprite|perlin|placeholder|noise|skeleton|texture|gradient/i.test(bgUrl)) return;
    if (nearRefLabel(el)) { pushItem(el, r, 'reference', false); return; }
    const bgId = refIdOf(bgUrl);
    if (bgId && refIds[bgId]) { pushItem(el, r, 'reference', false); return; } // yüklenen referans → indirme
    // VİDEO-ONLY (v105): flowCollectTiles ile AYNI kural.
    pushItem(el, r, 'complete', !!window.__afVideoOnly, bgUrl);
  });
  // 2) üretiliyor (%)
  document.querySelectorAll('div, span').forEach(el => {
    const t = (el.textContent || '').trim();
    if (!/^\d{1,3}\s*%$/.test(t)) return;
    if (el.querySelector('*')) return;
    if (el.closest('[role="dialog"], [aria-modal="true"]')) return;
    let box = el, r = el.getBoundingClientRect();
    for (let i = 0; i < 6 && box; i++) {
      const br = box.getBoundingClientRect();
      if (br.width >= 120 && br.height >= 90) { r = br; break; }
      box = box.parentElement;
    }
    if (r.width < 80) return;
    pushItem(box || el, r, 'generating', false);
  });
  // 3) başarısız — DERİN TARAMA (v112, flowCollectTiles ile AYNI kural): TreeWalker ile
  // metin düğümleri (etiketten bağımsız) + shadow root'lar; kutu/boyut kapıları aynı.
  {
    const failEls = [];
    const roots = [document];
    const findShadowRoots = (root) => {
      let all = [];
      try { all = root.querySelectorAll('*'); } catch (_) { return; }
      for (const el of all) if (el.shadowRoot) { roots.push(el.shadowRoot); findShadowRoots(el.shadowRoot); }
    };
    try { findShadowRoots(document); } catch (_) {}
    for (const root of roots) {
      try {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
          const tv = (n.nodeValue || '').toLowerCase();
          if (!tv || !FAIL_RE.test(tv)) continue;
          const el = n.parentElement;
          if (!el) continue;
          // v113: <script>/<style> içeriği de METİN DÜĞÜMÜDÜR — sayfanın Next.js veri bloğu
          // FAIL_RE'yle eşleşip (kanıt: FAILDIAG probes tag:SCRIPT box:3952x2873) taramayı
          // kirletiyordu. Kart metni bu etiketlerde olamaz → atla.
          if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(el.tagName)) continue;
          if (el.closest && el.closest('[role="dialog"], [aria-modal="true"]')) continue;
          failEls.push(el);
        }
      } catch (_) {}
    }
    for (const el of failEls) {
      let box = el, r = el.getBoundingClientRect();
      for (let i = 0; i < 8 && box; i++) {
        const br = box.getBoundingClientRect();
        if (br.width >= 120 && br.height >= 90) { r = br; break; }
        box = box.parentElement;
      }
      if (r.width < 150 || r.height < 90 || r.width > 900 || r.height > 900) continue;
      pushItem(box || el, r, 'failed', false);
    }
  }
  // KRİTİK: flowCollectTiles ile BİREBİR AYNI sıralama kullanılmalı; aksi halde
  // pipeline'ın 'idx'i ile buradaki items[idx] FARKLI tile'a denk gelir → yanlış tile'a
  // tıklanır / complete tile atlanır. (Kusursuz çalışan ORİJİNAL sıralama: top || left.)
  items.sort((a, b) => a.top - b.top || a.left - b.left);
  items.reverse(); // en eski ilk

  // Hedef tile'ı KİMLİĞE göre seç — KÖK DÜZELTME. Eskiden KONUMA (top/left) göre
  // seçiliyordu; ama galeri iki tarama arasında kayınca (yeni görsel render, Flow
  // sanallaştırması, bulk indirmede en-alta kaydırma) en yakın konumdaki tile BAŞKA
  // bir görsel oluyordu → yanlış tile indiriliyor, doğru tile atlanıyor, başkası
  // İKİNCİ kez iniyordu (sırasız + tekrar + kusurlu numara). Kimlik (?name=XXX) konumdan
  // BAĞIMSIZ ve kalıcıdır → her zaman DOĞRU görsel tıklanır. Konum yalnızca kimlik
  // yokken (eski çağrı / name'siz blob) yedek; o da olmazsa idx.
  let tile = null;
  if (targetInfo && typeof targetInfo === 'object') {
    if (targetInfo.key) {
      const want = stableId(targetInfo.key);
      if (want) {
        tile = items.find(it => it.state === 'complete' && it.key && stableId(it.key) === want) || null;
        // Kimlik verildi ama bu görsel ŞU AN DOM'da yok (sanallaştırıldı/kaydı) →
        // KONUMA DÜŞME (yanlış tile indirebilir). 'target-gone' dön → pipeline yeniden
        // tarayıp doğru tile'ı taze konum+kimlikle bulur (sıra/numara bozulmaz).
        if (!tile) return { success: false, error: 'target-gone', count: items.length };
      }
    }
    if (!tile) {
      let best = null, bestD = Infinity;
      for (const it of items) {
        const d = Math.abs(it.top - targetInfo.top) + Math.abs(it.left - targetInfo.left);
        if (d < bestD) { bestD = d; best = it; }
      }
      tile = (best && bestD <= 60) ? best : items[targetInfo.idx];
    }
  } else {
    tile = items[targetInfo];
  }
  if (!tile)                      return { success: false, error: 'tile-missing', count: items.length };
  if (tile.state !== 'complete')  return { success: false, error: 'not-complete', state: tile.state };
  const target = tile.el;

  // ── SADECE HOVER (sağ tık YOK) ──
  // Sağ tık / tile gövdesine basmak Flow'da ÇOKLU SEÇİM moduna sokuyor
  // ("sil" çubuğu) ve toplu düşük çözünürlüklü ZIP indiriyordu. Bunun yerine
  // tile'ın üstüne SADECE gelerek (hover) köşedeki ⋮ (more_vert) butonunu
  // görünür kılıp ona tıklıyoruz. Tile gövdesine ASLA basmıyoruz.
  // Flow sağ-üst bildirimleri ("Çözünürlük artırma işlemi tamamlandı / Görüntünüz
  // indirildi") o köşedeki tile'ın üstünü kapatıp hover'ı/menüyü engelliyor → ÖNCE
  // bu bildirimleri kapat. Aksi halde o tile indirilemiyor.
  function dismissToasts() {
    // NOT: norm() aksanları siler; bu yüzden anahtar kelimeler ASCII (normalize) halde.
    const KW = ['goruntunuz indirildi', 'cozunurluk artirma', 'image downloaded',
                'resolution upscal', 'goruntunuz', 'cozunurluk', 'indirildi', 'downloaded'];
    const hasKW = txt => { const n = norm(txt); return KW.some(k => n.includes(k)); };
    let acted = 0;

    // 1) Varsa "Kapat/Close" butonuna bas (sağ-üst toast bölgesi)
    [...document.querySelectorAll('button, [role="button"], a')].forEach(b => {
      const t = norm(b.textContent), al = norm(b.getAttribute('aria-label') || '');
      const isClose = t === 'kapat' || t === 'close' || t === 'dismiss' ||
                      al.includes('kapat') || al.includes('close') || al.includes('dismiss');
      if (!isClose) return;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.top > window.innerHeight * 0.55 || r.right < window.innerWidth * 0.45) return;
      let p = b, ok = false;
      for (let i = 0; i < 6 && p; i++) { if (hasKW(p.textContent)) { ok = true; break; } p = p.parentElement; }
      if (ok) { try { b.click(); acted++; } catch (_) {} }
    });

    // 2) Kapatma butonu olmayan/inatçı toast'ları DOM'da ETKİSİZLEŞTİR:
    //    anahtar kelimeli metnin, position fixed/absolute olan üst kapsayıcısını gizle.
    //    pointer-events:none → elementFromPoint/hover artık alttaki tile'ı yakalar.
    const seen = new Set();
    [...document.querySelectorAll('span, div, p, li')].forEach(el => {
      // sadece KENDİ doğrudan metni anahtar kelime içeren yaprak benzeri elemanlar
      const ownText = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('');
      if (!ownText.trim() || !hasKW(ownText)) return;
      // pozisyonlanmış (fixed/absolute) en yakın üst kapsayıcıyı bul
      let p = el, host = null;
      for (let i = 0; i < 8 && p; i++) {
        const cs = window.getComputedStyle(p);
        if (cs.position === 'fixed' || cs.position === 'absolute') host = p;
        p = p.parentElement;
      }
      const node = host || el;
      if (seen.has(node)) return; seen.add(node);
      const r = node.getBoundingClientRect();
      // tüm sayfayı/galeriyi kaplayan kapsayıcıya DOKUNMA (yanlışlıkla içeriği gizleme)
      if (r.width > window.innerWidth * 0.9 && r.height > window.innerHeight * 0.85) return;
      // sadece üst bölgedeki toast'lar
      if (r.top > window.innerHeight * 0.5) return;
      try {
        node.style.setProperty('pointer-events', 'none', 'important');
        node.style.setProperty('opacity', '0', 'important');
        node.style.setProperty('display', 'none', 'important');
        acted++;
      } catch (_) {}
    });

    // 3) DİLDEN BAĞIMSIZ YAPISAL (RU vb.): üst-sağ köşede KÜÇÜK (toast boyutu) pozisyonlanmış
    //    bir kapsayıcı içindeki "close" ligature'lı kapat butonuna bas. Metin tanınmasa da
    //    çalışır (RU "closeЗакрыть", DE "closeSchließen" ...). İndirme akışında üst-sağdaki
    //    tek küçük öğe toast olduğundan güvenli. TR/EN yukarıdaki adımlarla zaten kapanır.
    [...document.querySelectorAll('button, [role="button"]')].forEach(b => {
      const t = norm(b.textContent), al = norm(b.getAttribute('aria-label') || '');
      const isClose = t.includes('close') || t === 'kapat' || t === 'dismiss' ||
                      al.includes('close') || al.includes('kapat') || al.includes('dismiss') ||
                      /закрыть|закрий|schliessen|schließen|cerrar|fermer|fechar|chiudi|sluiten|閉じ|閉じる|닫기|关闭|關閉|إغلاق|đóng/.test(t + ' ' + al);
      if (!isClose) return;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      if (r.top > window.innerHeight * 0.45 || r.right < window.innerWidth * 0.5) return; // üst-sağ köşe
      // küçük + pozisyonlanmış (fixed/absolute) bir toast kapsayıcısı içinde mi?
      let p = b, host = null;
      for (let i = 0; i < 8 && p; i++) {
        const cs = window.getComputedStyle(p);
        if (cs.position === 'fixed' || cs.position === 'absolute') { host = p; break; }
        p = p.parentElement;
      }
      if (!host) return;
      const hr = host.getBoundingClientRect();
      if (hr.width > window.innerWidth * 0.6 || hr.height > window.innerHeight * 0.5) return; // toast küçük olmalı
      try { b.click(); acted++; } catch (_) {}
    });
    return acted;
  }
  dismissToasts();

  try { target.scrollIntoView({ block: 'center' }); } catch (_) {}
  // v110 HIZ: MANUEL toplu indirmede (pickerGuard=false → üretim çalışmıyor, sayfa sakin)
  // menü etkileşim beklemeleri kısaltılır — kullanıcı isteği: "indirme biter bitmez sonrakine
  // geç". OTO modda (üretimle eş zamanlı, sayfa hareketli) eski süreler AYNEN korunur.
  const fastUi = !pickerGuard;
  await wait(fastUi ? 250 : 450);
  dismissToasts(); // scroll sonrası yeni gelmiş olabilir
  const rr = target.getBoundingClientRect();
  const cx = rr.left + rr.width / 2, cy = rr.top + rr.height / 2;
  let hit = document.elementFromPoint(cx, cy) || target;

  // ── menü satırı bul (kendi metni eşleşen en kısa/yaprak eleman) ──
  function findRow(pred) {
    const cands = [...document.querySelectorAll('[role="menuitem"],[role="option"],li,button,a,span,div')];
    const pool = cands.filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (window.getComputedStyle(el).display === 'none') return false;
      const t = norm(el.textContent);
      return t && pred(t);
    });
    pool.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
    // AÇIK MENÜ KATMANI ÖNCELİĞİ: sayfanın SABİT metinleri (tile üzerindeki "720p" rozeti,
    // araç çubuğundaki download ikonu vb.) menü satırı SANILMASIN — menü hiç açılmadan
    // eşleşip tıklanınca indirme tetiklenmeden "başarılı" raporlanıyordu (sahte başarı).
    // Gerçek açık menü/popup/dialog içindeki eşleşme varsa ONU kullan; yoksa eski davranışa
    // (en kısa metin) düş → dil/yapı farklı olsa da eski çalışma şekli bozulmaz.
    const MENU_SCOPE = '[role="menu"],[role="listbox"],[role="dialog"],[aria-modal="true"],[data-radix-popper-content-wrapper]';
    const inMenu = pool.filter(el => el.closest(MENU_SCOPE));
    return inMenu[0] || pool[0] || null;
  }
  function hover(el) {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove'].forEach(t =>
      el.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: x, clientY: y })));
  }
  function click(el) {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(t =>
      el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })));
  }

  // Teşhis: o an görünen tüm menü satırlarının metinleri
  function visibleMenuTexts() {
    return [...document.querySelectorAll('[role="menuitem"],[role="menuitemradio"],[role="option"],li,button,a')]
      .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .map(el => norm(el.textContent).slice(0, 28))
      .filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i)
      .slice(0, 50);
  }

  // ── Tile içindeki tıklanabilir elemanlar (teşhis + ⋮ butonu bulma) ──
  function within(el) {
    const b = el.getBoundingClientRect();
    if (b.width <= 0 || b.height <= 0) return false;
    const ex = b.left + b.width / 2, ey = b.top + b.height / 2;
    return ex >= rr.left - 6 && ex <= rr.right + 6 && ey >= rr.top - 6 && ey <= rr.bottom + 6;
  }
  function tileButtons() {
    return [...document.querySelectorAll('button,[role="button"],[aria-haspopup],a,[tabindex]')]
      .filter(within)
      .map(el => ({
        t:  norm(el.textContent).slice(0, 18),
        al: norm(el.getAttribute('aria-label') || '').slice(0, 18),
        w:  Math.round(el.getBoundingClientRect().width),
        h:  Math.round(el.getBoundingClientRect().height)
      }))
      .slice(0, 18);
  }
  function findTileMenuBtn() {
    // KESİN ⋮ butonu: KÜÇÜK (≤60px), tile'ın ÜST-SAĞ bölgesinde, metni
    // "more_vert" içeren (veya aria-label diğer/seçenek). Sayfa çubuğundaki
    // filtre/ayar/arama gibi butonları (geniş veya farklı konumda) ELEMEZ.
    const BLACK = ['search', 'ara', 'filter', 'filtre', 'settings', 'ayar',
                   'favorite', 'favori', 'redo', 'undo', 'yeniden', 'delete',
                   'sil', 'share', 'paylas', 'animasyon', 'help', 'add'];
    const cands = [...document.querySelectorAll('button,[role="button"],[aria-haspopup]')]
      .filter(within)
      .filter(el => {
        const b = el.getBoundingClientRect();
        if (b.width > 60 || b.height > 60) return false;                 // küçük ikon butonu
        const ex = b.left + b.width / 2, ey = b.top + b.height / 2;
        if (ex < rr.left + rr.width * 0.4) return false;                 // sağ yarı
        if (ey > rr.top + rr.height * 0.6) return false;                 // üst bölge
        const t  = norm(el.textContent);
        const al = norm(el.getAttribute('aria-label') || '');
        const isMore = t.includes('more_vert') || al.includes('diğer') ||
                       al.includes('diger') || al.includes('seçenek') ||
                       al.includes('secenek') || al.includes('options') || al.includes('menu');
        if (!isMore) return false;
        if (BLACK.some(w => t.includes(w) && !t.includes('more_vert'))) return false;
        return true;
      });
    // sağ-üst köşeye en yakın olanı tercih et
    cands.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const da = Math.abs(rr.right - ra.right) + Math.abs(ra.top - rr.top);
      const db = Math.abs(rr.right - rb.right) + Math.abs(rb.top - rr.top);
      return da - db;
    });
    return cands[0] || null;
  }
  // Açık menüde İndir YOK ama Yeniden adlandır/Çöp/Sil VAR → indirilemez tile
  // (referans yüklemesi / başarısız). Hızlı atlamak için ayrı işaret.
  function menuHasOnlyManage() {
    const txts = visibleMenuTexts();
    const joined = txts.join(' | ');
    const hasManage = /yeniden adlandir|cop kutusu|cöp kutusu|^sil| sil/.test(joined);
    const hasIndir  = txts.some(t => t.includes('indir') || t.includes('download'));
    return hasManage && !hasIndir;
  }
  function hoverHit() {
    ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove'].forEach(t =>
      hit.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: cx, clientY: cy })));
  }

  // "İndir" / "Download" — ikon ligatürü önek olabilir (ör. "downloadindir").
  const indirPred = t => t.includes('indir') || t.includes('download');
  const isVid     = !!forceVideo || !!tile.isVideo;
  const qpred     = t => t.includes(qualityToken);

  // Bağlam menüsü (⋮) şu an açık mı? — re-render onu kapattıysa anlamak için.
  function ctxMenuOpen() {
    if (findRow(indirPred)) return true;
    return [...document.querySelectorAll('[role="menu"]')].some(m => {
      const r = m.getBoundingClientRect(); return r.width > 0 && r.height > 0;
    });
  }

  // TEK denemede tüm zincir: ⋮ aç → İndir bul → çözünürlük alt-menüsü aç → kaliteyi tıkla.
  // KÖK NEDEN (log: İndir bulunuyor ama çözünürlük bulunamıyor → submenu-not-found,
  // İnen dosya 0): Flow yeni bir üretim TAMAMLANINCA galeriyi YENİDEN ÇİZİYOR ve o anda
  // AÇIK olan ⋮/alt menüyü KAPATIYOR. Eskiden çözünürlük adımı menüyü yeniden açmadığı
  // için tek bir re-render indirmeyi düşürüyordu. Artık zincir TEK birim: kopması hâlinde
  // DIŞ DÖNGÜ taze ⋮ açıp tekrar dener → indirme, sakin bir ana denk gelince tamamlanır.
  async function openMenuAndPickQuality() {
    // a) ⋮ menüsünü aç + İndir'i bul
    let indir = null;
    for (let attempt = 0; attempt < 3 && !indir; attempt++) {
      // Bu sırada yeni bir toast gelmiş olabilir → temizle ve hit'i tazele
      // (toast tile'ı kapatırsa hover ⋮ butonunu açığa çıkarmaz).
      dismissToasts();
      hit = document.elementFromPoint(cx, cy) || target;
      hoverHit();
      await wait(fastUi ? (attempt === 0 ? 220 : 180) : (attempt === 0 ? 350 : 250));
      const mb = findTileMenuBtn();
      if (!mb) continue;
      click(mb);
      // Menü açılır açılmaz İndir'i YAKALA — hızlı yokla (genelde 100-300ms'de belirir).
      for (let k = 0; k < 12 && !indir; k++) { await wait(110); indir = findRow(indirPred); }
      // Menü açıldı ama İndir yok, sadece yönetim (yeniden adlandır/sil) → indirilemez tile.
      if (!indir && menuHasOnlyManage()) return { status: 'no-indir' };
    }
    if (!indir) return { status: 'no-menu' };

    // b) Alt menüyü AÇ: İndir üzerine gel, hover'ı canlı tut (Radix/MUI alt menüsü
    //    pointerenter ile kısa gecikmeyle açılır). Olmazsa İndir'e tıklayıp dene.
    let qrow = null;
    for (let i = 0; i < 12 && !qrow; i++) { hover(indir); await wait(140); qrow = findRow(qpred); }
    if (!qrow) {
      click(indir); await wait(fastUi ? 320 : 500);
      for (let i = 0; i < 6 && !qrow; i++) { qrow = findRow(qpred); if (!qrow) await wait(250); }
    }
    // REFERANS TESPİTİ — VIDEO YOLUNDA DA (v107, "Sonradan indir hiç başlamıyor" kök nedeni):
    // videoOnly modunda referans kimlikleri kayıpsa (sayfa yenilendi / SW yeniden başladı;
    // feed thumbnail'ında dosya adı da yazmaz) REFERANS GÖRSELİ 'video' sanılır. GERÇEK
    // videoda İndir tıklanınca indirme doğrudan tetiklenir ve menü KAPANIR; görselde ise
    // alt menü AÇIK kalır ve 'orijinal boyut' satırı görünür. Eskiden isVid dalı bu kontrole
    // ulaşmadan 'video-direct' (SAHTE başarı) dönüyordu → tetik doğrulaması tile başına
    // 4×~25 sn boşa dönüyor, galerinin dibindeki onlarca referans bitmeden hiçbir video
    // inmiyordu. Kontrol AÇIK MENÜ katmanına sınırlı → sayfadaki rastgele metin tetikleyemez.
    if (!qrow) {
      const MSCOPE = '[role="menu"],[role="listbox"],[role="dialog"],[aria-modal="true"],[data-radix-popper-content-wrapper]';
      const openMenuTxt = [...document.querySelectorAll(MSCOPE)]
        .filter(d => { const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .map(d => norm(d.textContent)).join(' ');
      if (/or[i]?jinal|original|оригинал/.test(openMenuTxt))
        return { status: 'is-reference', menu: visibleMenuTexts() };
    }
    // VIDEO: istenen kalite yoksa açık herhangi bir çözünürlük satırını seç.
    if (!qrow && isVid) qrow = findRow(t => /\d{3,4}\s*p/.test(t));

    if (!qrow) {
      // VIDEO: yukarıda İndir'e TIKLANDI → Flow videoyu DOĞRUDAN indirir (kalite alt menüsü
      // yoktur). Bu durumda menünün KAPANMIŞ olması NORMAL = indirme tetiklendi → BAŞARI say.
      // (Bu kontrol ctxMenuOpen'dan ÖNCE olmalı; aksi halde kapanan menü 'dismissed' sanılıp
      //  video sonsuza dek yeniden denenir ve hiç indirilmez.)
      if (isVid) return { status: 'video-direct' };
      // REFERANS ERKEN ÇIKIŞ: İndir alt menüsünde istenen kalite (ör. 4K) YOK ama "orjinal/
      // orijinal boyut" VAR (yüklenen referansın upscale'i yoktur). 3 tur boşuna deneme — HEMEN
      // referans olarak bildir → pipeline tek denemede atlar (kullanıcı: "3 kez deniyor").
      const mt = visibleMenuTexts().join(' ').toLowerCase();
      if (/or[i]?jinal|original/.test(mt)) return { status: 'is-reference', menu: visibleMenuTexts() };
      // Görsel: menü bu sırada KAPANDI mı? Kapandıysa (re-render) → dışarıda yeniden açılır.
      if (!ctxMenuOpen()) return { status: 'dismissed' };
      return { status: 'no-submenu' };
    }

    // c) Kaliteyi seç → indirme tetiklenir. Menünün anlık görüntüsü teşhis için döndürülür:
    // tık "başarılı" görünüp tarayıcıda indirme BAŞLAMAZSA pipeline bunu Logs'a yazar →
    // neye tıklandığı sonradan görülebilir (sahte başarı kök nedeni).
    const menuSnap = visibleMenuTexts();
    hover(qrow); await wait(fastUi ? 110 : 140); click(qrow); await wait(fastUi ? 300 : 500);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { status: 'ok', menu: menuSnap };
  }

  // DIŞ DÖNGÜ: menü re-render ile kapanırsa baştan (taze ⋮) aç ve tekrar dene.
  let lastMenu = [];
  for (let round = 0; round < 3; round++) {
    const res = await openMenuAndPickQuality();
    if (res.status === 'ok')           return { success: true, menu: res.menu };
    if (res.status === 'video-direct') {
      // VIDEO indirme İndir tıklamasıyla zaten TETİKLENDİ. Menüyü AÇIK BIRAKMA — aksi halde
      // ekranda ⋮ menüsü açık kalıyor ve kullanıcı "indir'e basılmadı, takıldı" sanıp Durdur'a
      // basıyor (log: "beklerken iptal edildi"). Escape menüyü kapatır; indirme etkilenmez.
      const menu = visibleMenuTexts();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { success: true, videoDirect: true, menu };
    }
    if (res.status === 'no-indir') {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { success: false, error: 'menu-no-indir', menu: visibleMenuTexts() };
    }
    if (res.status === 'is-reference') {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { success: false, error: 'is-reference', menu: res.menu || visibleMenuTexts() };
    }
    lastMenu = visibleMenuTexts();
    // dismissed / no-submenu / no-menu → menüyü kapat, kısa bekle, baştan dene.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(400);
  }
  return { success: false, error: 'submenu-not-found', token: qualityToken, menu: lastMenu };
}

// ── Ajan modunu kapat → normal üretim moduna geç — MAIN world, self-contained ──
// Yeni Flow projesi "ajan" modunda açılır. İki adımda normal moda geçer:
//   1) Sağdaki ajan sohbet panelini kapat (başlıktaki X — "close" ikonu, sağ-üst)
//   2) Alt bardaki "Ajan" pilini kapat (button[aria-pressed="true"])
// Durum sinyali aria-pressed olduğu için dilden ve class adından bağımsızdır.
// Zaten normal moddaysak hiçbir şey yapmaz (idempotent). Hata olsa bile akışı
// engellemez; en kötü ihtimalle eski davranışa (ajan kutusuna yapıştırma) düşer.
async function ensureNormalModeOnFlow() {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme

  function isVis(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 &&
           s.display !== 'none' && s.visibility !== 'hidden' &&
           parseFloat(s.opacity) > 0;
  }

  // React onClick'i doğrudan tetikle (kod tabanının her yerinde kullanılan yöntem)
  function fiberClick(el) {
    try {
      const fkey = Object.keys(el).find(k =>
        k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      if (!fkey) return false;
      let fiber = el[fkey];
      while (fiber) {
        const props = fiber.pendingProps || fiber.memoizedProps || {};
        if (typeof props.onClick === 'function') {
          props.onClick({
            type: 'click', isTrusted: true, target: el, currentTarget: el,
            bubbles: true, cancelable: true,
            preventDefault() {}, stopPropagation() {},
            stopImmediatePropagation() {}, persist() {},
            nativeEvent: { isTrusted: true, target: el, type: 'click' }
          });
          return true;
        }
        fiber = fiber.return;
      }
    } catch (_) {}
    return false;
  }
  // Gerçek kullanıcı tıklaması gibi tam olay dizisi gönder (Radix/React bunu bekler)
  function realClick(el) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const base = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    const seq = ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    for (const type of seq) {
      try {
        const Ev = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ev(type, { ...base, buttons: type.includes('up') || type === 'click' ? 0 : 1 }));
      } catch (_) {
        try { el.dispatchEvent(new MouseEvent(type === 'click' ? 'click' : 'mousedown', base)); } catch (_) {}
      }
    }
  }
  function clickEl(el) {
    realClick(el);
    try { el.click(); } catch (_) {}
    fiberClick(el);
  }

  // ── Adım 1: Ajan (sağ) panelini kapat ──────────────────────────────
  // X butonu: sağ-üst bölgede, içinde "close" ikonu OLAN ya da metni/etiketi
  // kapatma anlamına gelen buton. Birden fazlaysa en sağdaki (panel başlığındaki).
  function findAgentCloseBtn() {
    const closeRe = /\bclose\b|kapat|schließen|cerrar|fermer|закры|chiudi|fechar/i;
    const cands = [...document.querySelectorAll('button')].filter(isVis).filter(b => {
      const r = b.getBoundingClientRect();
      if (!(r.top < 220 && r.left > window.innerWidth * 0.45)) return false;
      const icon = b.querySelector('i');
      const iconTxt = icon ? icon.textContent.trim().toLowerCase() : '';
      const lbl = (b.getAttribute('aria-label') || b.title || b.textContent || '').toLowerCase();
      return iconTxt === 'close' || closeRe.test(lbl);
    });
    cands.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    return cands[0] || null;
  }

  // "Ajan" aç/kapa pili: aria-pressed taşıyan buton. Metni "Ajan"/"Agent" olanı
  // tercih et; yoksa alt yarıda (kompozisyon barı) duran pressed butonu al.
  // Bu pil YALNIZCA panel kapalıyken görünür → "panel kapandı" sinyali olarak da kullanılır.
  function findAgentToggle() {
    const btns = [...document.querySelectorAll('button[aria-pressed]')].filter(isVis);
    return btns.find(b => ['ajan', 'agent'].includes((b.textContent || '').trim().toLowerCase()))
        || btns.find(b => b.getBoundingClientRect().top > window.innerHeight * 0.5)
        || null;
  }

  const log = (...a) => console.log('[FoX][ajan]', ...a);
  log('başladı | buton sayısı:', document.querySelectorAll('button').length,
      '| pressed buton:', document.querySelectorAll('button[aria-pressed]').length);

  // ── Adım 1: Ajan panelini kapat ────────────────────────────────────
  // Panel (ve dolayısıyla kapatma butonu) sayfa yüklenirken gecikebilir; bekle.
  // "Ajan" pili göründüyse panel zaten kapalıdır → kapatmaya gerek yok.
  let panelClosed = false;
  for (let i = 0; i < 20; i++) {
    if (findAgentToggle()) { log('pil görünür → panel kapalı, adım 1 atlanıyor'); panelClosed = true; break; }
    const cb = findAgentCloseBtn();
    if (cb) {
      log('kapatma butonu bulundu, tıklanıyor →', (cb.outerHTML || '').slice(0, 90));
      clickEl(cb);
      await wait(900);
      if (findAgentToggle()) { log('panel kapandı (pil belirdi)'); panelClosed = true; break; }
      log('tıklandı ama pil belirmedi, tekrar denenecek');
    } else {
      log('kapatma butonu yok (deneme', i + 1, ')');
    }
    await wait(500);
  }
  if (!panelClosed) log('UYARI: panel kapatılamadı (buton bulunamadı veya tıklama işe yaramadı)');

  // ── Adım 2: "Ajan" pilini kapat ────────────────────────────────────
  for (let i = 0; i < 12; i++) {
    const tg = findAgentToggle();
    if (!tg) { await wait(400); continue; }
    const pressed = tg.getAttribute('aria-pressed');
    log('pil durumu:', pressed);
    if (pressed === 'true') {
      log('"Ajan" pili kapatılıyor');
      clickEl(tg);
      await wait(700);
    } else {
      break; // false → normal mod hazır
    }
  }

  const finalTg = findAgentToggle();
  log('bitti | son pil durumu:', finalTg ? finalTg.getAttribute('aria-pressed') : '(pil yok)');
  return { success: true };
}

// ── Ortak ayar-paneli yardımcıları (MAIN world fonksiyonlarına gömülür) ──
// NOT: executeScript ile enjekte edilen fonksiyonlar self-contained olmalı, bu
// yüzden yardımcılar her fonksiyonun içinde tekrar tanımlanır.

// ── Üretim ayarlarını UYGULA — MAIN world, self-contained ──
// settings: { mode:'IMAGE'|'VIDEO', aspect:'<kod>', count:Sayı, duration:Saniye, model:'<isim>' }
// Mod/oran sabit id (…-trigger-KOD) ile; adet/süre sayısal sekme ETİKETİ ('x' vs 's')
// ile bulunur (ikisi de sayısal id taşıdığından id ile ayırt edilemez); model ikon
// temizlenmiş metinle eşleştirilir. Hepsi dilden/class'tan bağımsız.
async function applyGenerationSettings(settings) {
  const s = settings || {};
  const log = (...a) => console.log('[FoX][ayar]', ...a);
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme
  const isVis = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0;
  };
  const norm = t => (t || '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
  const cleanText = el => { const c = el.cloneNode(true); c.querySelectorAll('i').forEach(i => i.remove()); return (c.textContent || '').replace(/\s+/g, ' ').trim(); };
  function realClick(el) {
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const type of ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try { const Ev = type.startsWith('pointer') ? PointerEvent : MouseEvent; el.dispatchEvent(new Ev(type, { ...base, buttons: (type.includes('up') || type === 'click') ? 0 : 1 })); } catch (_) {}
    }
  }
  function fiberClick(el) {
    try {
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      let f = el[fk];
      while (f) { const p = f.pendingProps || f.memoizedProps || {}; if (typeof p.onClick === 'function') { p.onClick({ type: 'click', isTrusted: true, target: el, currentTarget: el, bubbles: true, preventDefault() {}, stopPropagation() {}, nativeEvent: {} }); return; } f = f.return; }
    } catch (_) {}
  }
  const clickEl = el => { realClick(el); try { el.click(); } catch (_) {} fiberClick(el); };

  function findOpener() {
    return [...document.querySelectorAll('button[aria-haspopup="menu"]')].filter(isVis)
      .find(b => { const r = b.getBoundingClientRect(); return r.top > innerHeight * 0.55 && r.left > innerWidth * 0.3; }) || null;
  }
  function clickTabBySuffix(suffix) {
    const t = [...document.querySelectorAll(`[role="tab"][id$="-trigger-${suffix}"]`)].filter(isVis)[0];
    if (t) { clickEl(t); return true; }
    log('sekme bulunamadı (id):', suffix); return false;
  }
  // Sayısal sekme: kind 'count' → etikette 'x', 'duration' → etikette 's' (oran ':' hariç)
  function clickNumericTab(num, kind) {
    const tabs = [...document.querySelectorAll('[role="tab"]')].filter(isVis);
    const t = tabs.find(tab => {
      const l = cleanText(tab);
      if (l.includes(':')) return false;
      if (l.replace(/\D/g, '') !== String(num)) return false;
      return kind === 'count' ? /x/i.test(l) : (/s/i.test(l) && !/x/i.test(l));
    });
    if (t) { clickEl(t); return true; }
    log(kind + ' sekmesi bulunamadı:', num); return false;
  }

  const opener = findOpener();
  if (!opener) { log('UYARI: ayar paneli açan buton yok'); return { success: false, error: 'opener_not_found' }; }
  if (opener.getAttribute('aria-expanded') !== 'true') { clickEl(opener); await wait(650); }

  if (s.mode)     { clickTabBySuffix(s.mode);          await wait(750); } // mod değişince liste yenilenir
  // v119: VİDEO alt sekmesi — 'VIDEO_FRAMES' (Kareler) | 'VIDEO_REFERENCES' (Malzemeler).
  // Panel ZATEN açık olduğundan ek açma gerekmez. Alan yoksa (eski payload / IMAGE modu)
  // hiç dokunulmaz → mevcut davranış birebir korunur.
  if (s.frameTab) { clickTabBySuffix(s.frameTab);      await wait(650); }
  if (s.aspect)   { clickTabBySuffix(s.aspect);        await wait(450); }
  if (s.count)    { clickNumericTab(s.count, 'count'); await wait(450); }
  if (s.duration) { clickNumericTab(s.duration, 'duration'); await wait(450); }

  if (s.model) {
    const openerRect = opener.getBoundingClientRect();
    const modelTrigger = [...document.querySelectorAll('button[aria-haspopup="menu"]')].filter(isVis)
      .find(b => { const r = b.getBoundingClientRect(); return b !== opener && r.top > innerHeight * 0.55 && r.bottom <= openerRect.top + 5; });
    if (modelTrigger) {
      if (modelTrigger.getAttribute('aria-expanded') !== 'true') { clickEl(modelTrigger); await wait(550); }
      const items = [...document.querySelectorAll('[role="menuitem"]')].filter(isVis);
      const want = norm(s.model);
      const item = items.find(i => norm(cleanText(i)) === want) || items.find(i => norm(cleanText(i)).includes(want));
      if (item) {
        log('model seçiliyor:', cleanText(item)); clickEl(item); await wait(500);
        // MODELE ÖZEL SÜRE: 10s sekmesi Flow'da yalnız Omni Flash seçiliyken listelenir,
        // yani yukarıdaki ilk deneme (model henüz değişmemişken) sekmeyi bulamaz. Model
        // değişince süre sekmeleri yenilendiği için burada TEKRAR uygulanır. 4/6/8 sn
        // akışları bu bloğa hiç girmez → mevcut davranış birebir korunur.
        if (s.duration > 8) { clickNumericTab(s.duration, 'duration'); await wait(450); }
      }
      else log('model bulunamadı:', s.model, '| mevcut:', items.map(i => cleanText(i)));
    } else log('model açılır menüsü yok');
  }

  // Paneli kapat
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
  await wait(150);
  log('uygulandı:', JSON.stringify(s));
  return { success: true };
}

// ── Flow ayar panelinden HER İKİ MODUN seçeneklerini OKU — MAIN world, self-contained ──
// IMAGE ve VIDEO modlarını sırayla okur, sonra Flow'u BAŞLANGIÇTAKİ moduna geri döndürür
// (eklenti açılışında bir kez çağrılır; kullanıcı UI'da mod değiştirince Flow'a dokunulmaz).
// Döner: { success, current:'IMAGE'|'VIDEO', modes: { IMAGE:{aspects,counts,durations,models},
//          VIDEO:{...} } }
async function readFlowGenOptionsAll() {
  const log = (...a) => console.log('[FoX][oku]', ...a);
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme
  const isVis = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0;
  };
  const cleanText = el => { const c = el.cloneNode(true); c.querySelectorAll('i').forEach(i => i.remove()); return (c.textContent || '').replace(/\s+/g, ' ').trim(); };
  function realClick(el) {
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const type of ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try { const Ev = type.startsWith('pointer') ? PointerEvent : MouseEvent; el.dispatchEvent(new Ev(type, { ...base, buttons: (type.includes('up') || type === 'click') ? 0 : 1 })); } catch (_) {}
    }
  }
  function fiberClick(el) {
    try {
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      let f = el[fk];
      while (f) { const p = f.pendingProps || f.memoizedProps || {}; if (typeof p.onClick === 'function') { p.onClick({ type: 'click', isTrusted: true, target: el, currentTarget: el, bubbles: true, preventDefault() {}, stopPropagation() {}, nativeEvent: {} }); return; } f = f.return; }
    } catch (_) {}
  }
  const clickEl = el => { realClick(el); try { el.click(); } catch (_) {} fiberClick(el); };

  function findOpener() {
    return [...document.querySelectorAll('button[aria-haspopup="menu"]')].filter(isVis)
      .find(b => { const r = b.getBoundingClientRect(); return r.top > innerHeight * 0.55 && r.left > innerWidth * 0.3; }) || null;
  }
  function tabSuffix(tab) { const m = (tab.id || '').match(/-trigger-(.+)$/); return m ? m[1] : ''; }
  function tabPrefix(tab) { const m = (tab.id || '').match(/^(.*)-trigger-/); return m ? m[1] : (tab.id || ''); }

  const opener = findOpener();
  if (!opener) return { success: false, error: 'opener_not_found' };
  if (opener.getAttribute('aria-expanded') !== 'true') { clickEl(opener); await wait(650); }

  function currentMode() {
    const sel = [...document.querySelectorAll('[role="tab"][id*="-trigger-"]')].filter(isVis)
      .find(t => { const s = tabSuffix(t); return (s === 'IMAGE' || s === 'VIDEO') && t.getAttribute('aria-selected') === 'true'; });
    return sel ? tabSuffix(sel) : 'IMAGE';
  }
  async function switchMode(m) {
    const mt = [...document.querySelectorAll(`[role="tab"][id$="-trigger-${m}"]`)].filter(isVis)[0];
    if (mt && mt.getAttribute('aria-selected') !== 'true') { clickEl(mt); await wait(800); }
  }
  // O an görünen modun oran/adet/süre/model seçeneklerini oku
  async function readCurrent() {
    const tabs = [...document.querySelectorAll('[role="tab"][id*="-trigger-"]')].filter(isVis);
    const groups = {};
    for (const tab of tabs) { const p = tabPrefix(tab); (groups[p] = groups[p] || []).push(tab); }
    let aspects = [], counts = [], durations = [];
    for (const p in groups) {
      const gt = groups[p];
      const codes = gt.map(tabSuffix);
      const labels = gt.map(cleanText);
      const mk = t => ({ selected: t.getAttribute('aria-selected') === 'true' });
      if (codes.includes('IMAGE') || codes.includes('VIDEO')) continue; // mode grubu
      else if (codes.some(c => /LANDSCAPE|PORTRAIT|SQUARE|RATIO|ASPECT/i.test(c)) || labels.some(l => l.includes(':'))) {
        aspects = gt.map(t => ({ code: tabSuffix(t), label: cleanText(t), ...mk(t) }));
      } else if (labels.some(l => /\d/.test(l))) {
        const isDuration = labels.some(l => /\d/.test(l) && /s/i.test(l) && !/x/i.test(l));
        if (isDuration) durations = gt.map(t => { const l = cleanText(t); return { sec: parseInt(l.replace(/\D/g, '')) || 0, label: l, ...mk(t) }; });
        else counts = gt.map(t => { const l = cleanText(t); return { n: parseInt(l.replace(/\D/g, '')) || 0, label: l, ...mk(t) }; });
      }
    }
    // Model listesi: açılır menüyü aç, oku (ikon temizlenmiş), kapat
    const models = [];
    const openerRect = opener.getBoundingClientRect();
    const modelTrigger = [...document.querySelectorAll('button[aria-haspopup="menu"]')].filter(isVis)
      .find(b => { const r = b.getBoundingClientRect(); return b !== opener && r.top > innerHeight * 0.55 && r.bottom <= openerRect.top + 5; });
    if (modelTrigger) {
      const currentModel = cleanText(modelTrigger);
      if (modelTrigger.getAttribute('aria-expanded') !== 'true') { clickEl(modelTrigger); await wait(550); }
      const items = [...document.querySelectorAll('[role="menuitem"]')].filter(isVis);
      for (const it of items) { const name = cleanText(it); if (name) models.push({ name, selected: name === currentModel }); }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      await wait(250);
    }
    return { aspects, counts, durations, models };
  }

  const original = currentMode();
  const modes = {};
  for (const m of ['IMAGE', 'VIDEO']) {
    await switchMode(m);
    modes[m] = await readCurrent();
  }
  // Flow'u başlangıçtaki moda geri döndür (kullanıcı için görünür değişiklik kalmasın)
  await switchMode(original);

  // Paneli kapat
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
  await wait(150);

  const result = { success: true, current: original, modes };
  log('okundu (iki mod):', JSON.stringify(result));
  return result;
}

// ── Prompt metnini yazar ama GÖNDERMEZ — MAIN world, self-contained ────
async function stagePromptToFlow(promptText) {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme

  function isVis(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 &&
           s.display !== 'none' && s.visibility !== 'hidden' &&
           parseFloat(s.opacity) > 0;
  }
  function getContent(el) {
    return (el.isContentEditable ? el.textContent : el.value).trim();
  }
  function hasText(el, text) {
    const c = getContent(el);
    return c.length > 0 && c.includes(text.slice(0, Math.min(20, text.length)));
  }
  function findGenerateBtn() {
    const all = [...document.querySelectorAll('button, [role="button"]')].filter(isVis);
    // KÖK DÜZELTME (büyük galeride gönderim takılması): (1) "creat"→"create" — "creat" galeri
    // tile'ının "Creator" metnini yakalıyordu; "create" "creator"u İÇERMEZ. (2) Galeri overlay +
    // uyarı/başarısız/tekrar-üret terimlerini KARA LİSTEYLE ele (yanlış buton tıklanmasın).
    // (3) Gönder butonu prompt KUTUSUNUN yanındadır (kompozitör); galeri büyüyünce tile'lar
    // kutunun altına düşüp "en alttaki" seçimini bozuyordu → kutuya DİKEY yakınlıkla filtrele.
    const KW    = ['oluştur', 'olustur', 'generate', 'gönder', 'gonder', 'send', 'create'];
    const BLACK = ['play_circle', 'creator', 'write', 'indir', 'download', 'more_vert',
                   'favorite', 'favori', 'share', 'paylas', 'animasyon',
                   'warning', 'başarısız', 'basarisiz', 'failed', 'içerik', 'icerik',
                   'unusual', 'olağan', 'olagan', 'uyarı', 'uyari', 'tekrar', 'retry', 'regenerate'];
    const hit = s => {
      s = (s || '').toLowerCase();
      if (BLACK.some(b => s.includes(b))) return false;
      return KW.some(k => s.includes(k));
    };
    const cand = all.filter(b => {
      // UZUN öğeleri (galeri kartları, >120px boy) ELE: prompt metni "sending/create/generate"
      // gibi kelime içerince üretilen kartın AÇIKLAMASI KW'ye (send/create) takılıp yanlış gönder
      // butonu seçiliyordu. Gönder butonu KISA (~32-48px), galeri kartı UZUN (>300px). DİLDEN
      // BAĞIMSIZ ve TR/EN'i bozmaz (gönder butonu hiçbir dilde uzun değil).
      if (b.getBoundingClientRect().height > 120) return false;
      return hit(b.textContent) || hit(b.getAttribute('aria-label') || b.title || '');
    });
    if (!cand.length) {
      // DİLDEN BAĞIMSIZ YEDEK — yalnızca metinle HİÇ aday yokken (TR/EN DIŞI arayüz) çalışır;
      // TR/EN'de cand DOLU olduğundan bu blok ASLA çalışmaz → mevcut davranış birebir korunur.
      // Gönder butonu kompozitörde KÜÇÜK bir ikon buttondur ve "arrow_forward/send" gönder-ok
      // ligature'ı (dilden bağımsız) taşır. KRİTİK: galeri kartları GENİŞ olduğundan sağ kenarları
      // gönder butonundan daha sağda kalıp yanlış seçiliyordu → boyutla (>120px) ELE. "İstemi temizle"
      // (close/clear/cancel) de ELE → yanlışlıkla kart açıp prompt silme/içerik silme önlenir.
      const SEND_IC = /arrow_forward|arrow_upward|arrow_right_alt|subdirectory_arrow_left|north_east|\bsend\b/;
      const CLEARIC = /\bclose\b|\bclear\b|backspace|\bdelete\b|cancel|temizle|очис/;
      const bxs = [...document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]')].filter(isVis);
      bxs.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      const bx = bxs[0] ? bxs[0].getBoundingClientRect() : null;
      if (!bx) return null;
      const cyy = bx.top + bx.height / 2;
      const near = all.filter(b => {
        // disabled OLSA BİLE bul: editör-hazır tespiti (stagePromptToFlow) ve clickSendOnFlow,
        // prompt yazılmadan disabled olan gönder butonunu bulup AKTİF olmasını bekler. Disabled'ı
        // burada elersek buton hiç bulunamaz → "editor ready" gelmez → 3 dk takılır.
        const r = b.getBoundingClientRect();
        if (r.width > 120 || r.height > 120) return false;            // galeri kartı/büyük öğe DEĞİL
        const ss = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || b.title || '')).toLowerCase();
        if (BLACK.some(k => ss.includes(k)) || CLEARIC.test(ss)) return false; // temizle/iptal/blacklist değil
        return Math.abs((r.top + r.height / 2) - cyy) < Math.max(180, bx.height * 2.5) &&
               (r.left + r.width / 2) > (bx.left + bx.width * 0.5);      // kutunun sağ yarısından sağda
      });
      if (!near.length) return null;
      // gönder-ok ligature'lı olanı TERCİH et; yoksa en sağdaki küçük kompozitör butonu.
      const arrows = near.filter(b =>
        SEND_IC.test(((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase()));
      const pool2 = arrows.length ? arrows : near;
      pool2.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
      return pool2[0];
    }
    // Prompt kutusunu (en alttaki görünür contenteditable/textarea) bul → kompozitör çapası.
    const inputs = [...document.querySelectorAll('[contenteditable="true"], textarea')].filter(isVis);
    inputs.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    const box = inputs[0] ? inputs[0].getBoundingClientRect() : null;
    if (box) {
      const cy = box.top + box.height / 2;
      const near = cand.filter(b => {
        const r = b.getBoundingClientRect();
        return Math.abs((r.top + r.height / 2) - cy) < Math.max(180, box.height * 2.5);
      });
      const pool = near.length ? near : cand;
      pool.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right); // en SAĞ = gönder
      return pool[0];
    }
    cand.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.bottom - ra.bottom) || (rb.right - ra.right);
    });
    return cand[0];
  }

  // 1. Editör hazır olana kadar bekle (max 3dk)
  let editorReady = false;
  for (let i = 0; i < 90; i++) {
    if (findGenerateBtn()) { editorReady = true; break; }
    await wait(2000);
  }
  if (!editorReady) return { success: false, error: 'Editor not ready after 3min' };
  console.log('[FoX] Stage: editor ready');

  // 2. Outer input
  const findOuter = () => {
    const cands = [
      ...document.querySelectorAll('[contenteditable="true"]'),
      ...document.querySelectorAll('textarea')
    ].filter(el => isVis(el) && !el.closest('[aria-hidden="true"]'));
    if (!cands.length) return null;
    cands.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    return cands[0];
  };
  let outer = null;
  for (let i = 0; i < 20; i++) { outer = findOuter(); if (outer) break; await wait(400); }
  if (!outer) return { success: false, error: 'Input not found' };

  // 3. İç editör
  const innerSel = outer.querySelector('.ProseMirror, [data-lexical-editor="true"], [contenteditable="true"]');
  const editor = (innerSel && innerSel !== outer) ? innerSel : outer;

  // 4. Focus
  outer.click(); editor.click(); editor.focus();
  await wait(300);

  // 5. Strateji A: selectAll + beforeinput insertText
  let ok = false;
  document.execCommand('selectAll', false, null);
  await wait(60);
  editor.dispatchEvent(new InputEvent('beforeinput', {
    inputType: 'insertText', data: promptText, bubbles: true, cancelable: true
  }));
  await wait(500);
  ok = hasText(editor, promptText);
  console.log('[FoX] Stage A:', ok, '|', getContent(editor).slice(0, 60));

  // 6. Strateji B: Ctrl+A + paste
  if (!ok) {
    editor.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'a', code: 'KeyA', keyCode: 65, ctrlKey: true, bubbles: true, cancelable: true
    }));
    await wait(80);
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', promptText);
      editor.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt, bubbles: true, cancelable: true
      }));
      await wait(500);
      ok = hasText(editor, promptText);
      console.log('[FoX] Stage B:', ok, '|', getContent(editor).slice(0, 60));
    } catch (e) { console.log('[FoX] paste err:', e.message); }
  }

  // 7. Strateji C: ProseMirror transaction
  if (!ok) {
    function findPMView(el) {
      let node = el;
      while (node && node !== document.body) {
        if (node.pmViewDesc) {
          try { const v = node.pmViewDesc.view; if (v?.state && v.dispatch) return v; } catch(_) {}
        }
        node = node.parentElement;
      }
      const w = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
      let c;
      while ((c = w.nextNode())) {
        if (c.pmViewDesc) {
          try { const v = c.pmViewDesc.view; if (v?.state && v.dispatch) return v; } catch(_) {}
        }
      }
      return null;
    }
    const pmv = findPMView(editor) || findPMView(outer);
    if (pmv) {
      try {
        const s = pmv.state;
        pmv.dispatch(s.tr.delete(0, s.doc.content.size).insertText(promptText, 0));
        ok = true;
        await wait(400);
      } catch (e) { console.log('[FoX] PM err:', e.message); }
    }
  }

  if (!ok) return { success: false, error: 'All insert strategies failed' };
  console.log('[FoX] Stage done:', promptText.slice(0, 40));
  return { success: true };
}

// ── Sadece Gönder butonuna basar — MAIN world, self-contained ──────────
async function clickSendOnFlow() {
  const wait = ms => (window.__afWait ? window.__afWait(ms) : new Promise(r => setTimeout(r, ms))); // arka plan sekmede kısılmayan bekleme

  function isVis(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 &&
           s.display !== 'none' && s.visibility !== 'hidden' &&
           parseFloat(s.opacity) > 0;
  }
  function findGenerateBtn() {
    const all = [...document.querySelectorAll('button, [role="button"]')].filter(isVis);
    // KÖK DÜZELTME (büyük galeride gönderim takılması): (1) "creat"→"create" — "creat" galeri
    // tile'ının "Creator" metnini yakalıyordu; "create" "creator"u İÇERMEZ. (2) Galeri overlay +
    // uyarı/başarısız/tekrar-üret terimlerini KARA LİSTEYLE ele (yanlış buton tıklanmasın).
    // (3) Gönder butonu prompt KUTUSUNUN yanındadır (kompozitör); galeri büyüyünce tile'lar
    // kutunun altına düşüp "en alttaki" seçimini bozuyordu → kutuya DİKEY yakınlıkla filtrele.
    const KW    = ['oluştur', 'olustur', 'generate', 'gönder', 'gonder', 'send', 'create'];
    const BLACK = ['play_circle', 'creator', 'write', 'indir', 'download', 'more_vert',
                   'favorite', 'favori', 'share', 'paylas', 'animasyon',
                   'warning', 'başarısız', 'basarisiz', 'failed', 'içerik', 'icerik',
                   'unusual', 'olağan', 'olagan', 'uyarı', 'uyari', 'tekrar', 'retry', 'regenerate'];
    const hit = s => {
      s = (s || '').toLowerCase();
      if (BLACK.some(b => s.includes(b))) return false;
      return KW.some(k => s.includes(k));
    };
    const cand = all.filter(b => {
      // UZUN öğeleri (galeri kartları, >120px boy) ELE: prompt metni "sending/create/generate"
      // gibi kelime içerince üretilen kartın AÇIKLAMASI KW'ye (send/create) takılıp yanlış gönder
      // butonu seçiliyordu. Gönder butonu KISA (~32-48px), galeri kartı UZUN (>300px). DİLDEN
      // BAĞIMSIZ ve TR/EN'i bozmaz (gönder butonu hiçbir dilde uzun değil).
      if (b.getBoundingClientRect().height > 120) return false;
      return hit(b.textContent) || hit(b.getAttribute('aria-label') || b.title || '');
    });
    if (!cand.length) {
      // DİLDEN BAĞIMSIZ YEDEK — yalnızca metinle HİÇ aday yokken (TR/EN DIŞI arayüz) çalışır;
      // TR/EN'de cand DOLU olduğundan bu blok ASLA çalışmaz → mevcut davranış birebir korunur.
      // Gönder butonu kompozitörde KÜÇÜK bir ikon buttondur ve "arrow_forward/send" gönder-ok
      // ligature'ı (dilden bağımsız) taşır. KRİTİK: galeri kartları GENİŞ olduğundan sağ kenarları
      // gönder butonundan daha sağda kalıp yanlış seçiliyordu → boyutla (>120px) ELE. "İstemi temizle"
      // (close/clear/cancel) de ELE → yanlışlıkla kart açıp prompt silme/içerik silme önlenir.
      const SEND_IC = /arrow_forward|arrow_upward|arrow_right_alt|subdirectory_arrow_left|north_east|\bsend\b/;
      const CLEARIC = /\bclose\b|\bclear\b|backspace|\bdelete\b|cancel|temizle|очис/;
      const bxs = [...document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]')].filter(isVis);
      bxs.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      const bx = bxs[0] ? bxs[0].getBoundingClientRect() : null;
      if (!bx) return null;
      const cyy = bx.top + bx.height / 2;
      const near = all.filter(b => {
        // disabled OLSA BİLE bul: editör-hazır tespiti (stagePromptToFlow) ve clickSendOnFlow,
        // prompt yazılmadan disabled olan gönder butonunu bulup AKTİF olmasını bekler. Disabled'ı
        // burada elersek buton hiç bulunamaz → "editor ready" gelmez → 3 dk takılır.
        const r = b.getBoundingClientRect();
        if (r.width > 120 || r.height > 120) return false;            // galeri kartı/büyük öğe DEĞİL
        const ss = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || b.title || '')).toLowerCase();
        if (BLACK.some(k => ss.includes(k)) || CLEARIC.test(ss)) return false; // temizle/iptal/blacklist değil
        return Math.abs((r.top + r.height / 2) - cyy) < Math.max(180, bx.height * 2.5) &&
               (r.left + r.width / 2) > (bx.left + bx.width * 0.5);      // kutunun sağ yarısından sağda
      });
      if (!near.length) return null;
      // gönder-ok ligature'lı olanı TERCİH et; yoksa en sağdaki küçük kompozitör butonu.
      const arrows = near.filter(b =>
        SEND_IC.test(((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase()));
      const pool2 = arrows.length ? arrows : near;
      pool2.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
      return pool2[0];
    }
    // Prompt kutusunu (en alttaki görünür contenteditable/textarea) bul → kompozitör çapası.
    const inputs = [...document.querySelectorAll('[contenteditable="true"], textarea')].filter(isVis);
    inputs.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    const box = inputs[0] ? inputs[0].getBoundingClientRect() : null;
    if (box) {
      const cy = box.top + box.height / 2;
      const near = cand.filter(b => {
        const r = b.getBoundingClientRect();
        return Math.abs((r.top + r.height / 2) - cy) < Math.max(180, box.height * 2.5);
      });
      const pool = near.length ? near : cand;
      pool.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right); // en SAĞ = gönder
      return pool[0];
    }
    cand.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.bottom - ra.bottom) || (rb.right - ra.right);
    });
    return cand[0];
  }
  function fiberClick(el) {
    try {
      const fkey = Object.keys(el).find(k =>
        k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      if (!fkey) return false;
      let fiber = el[fkey];
      while (fiber) {
        const props = fiber.pendingProps || fiber.memoizedProps || {};
        if (typeof props.onClick === 'function') {
          props.onClick({
            type: 'click', isTrusted: true,
            target: el, currentTarget: el,
            bubbles: true, cancelable: true,
            preventDefault() {}, stopPropagation() {},
            stopImmediatePropagation() {}, persist() {},
            nativeEvent: { isTrusted: true, target: el, type: 'click' }
          });
          return true;
        }
        fiber = fiber.return;
      }
    } catch (e) { console.log('[FoX] fiberClick err:', e.message); }
    return false;
  }

  // Buton GERÇEKTEN tıklanabilir mi? (üretim sürerken Flow onu devre dışı bırakır)
  function isEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    const s = window.getComputedStyle(btn);
    if (s.pointerEvents === 'none') return false;
    if (parseFloat(s.opacity) < 0.15) return false;
    return true;
  }

  // ── Gönder butonu AKTİF olana kadar bekle (max ~150s) ──────────────────
  // KÖK SORUN: bir önceki prompt hâlâ üretilirken buton disabled olur.
  // Disabled butona tıklamak hiçbir şey yapmaz ama eski kod "gönderildi"
  // sayıp ilerliyordu → promptların yarısı atlanıyordu. Aktif olana dek bekle.
  let sendBtn = null;
  for (let i = 0; i < 100; i++) {
    const b = findGenerateBtn();
    if (b && isEnabled(b)) { sendBtn = b; break; }
    if (i === 0 && b) {
      const bs0 = window.getComputedStyle(b);
      console.log('[FoX] Send: buton bulundu ama pasif, bekleniyor | pe:',
        bs0.pointerEvents, '| op:', bs0.opacity, '| disabled:', b.disabled);
    }
    await wait(1500);
  }

  if (!sendBtn) {
    // Fallback: Enter
    const ed = [...document.querySelectorAll('[contenteditable="true"]')]
      .find(el => { const r = el.getBoundingClientRect(); return r.width > 100 && r.height > 0; });
    if (ed) {
      ed.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true
      }));
      console.warn('[FoX] Send: aktif buton yok, Enter denendi');
      return { success: true, method: 'enter-fallback' };
    }
    console.warn('[FoX] Send: aktif buton bulunamadı');
    return { success: false, error: 'Send btn not enabled' };
  }

  const bs = window.getComputedStyle(sendBtn);
  console.log('[FoX] Send: AKTİF buton | pe:', bs.pointerEvents, '| op:', bs.opacity,
              '| text:', sendBtn.textContent.trim().slice(0, 20));

  // GÜVENİLİR SİNYALLER (tıklamadan ÖNCE base): büyük/hızlı galeride buton bazen pasifleşmiyor
  // (Flow sıradakini hemen kabul ediyor) → tek-sinyalli onay false-negative verip AYNI promptu
  // sonsuza dek yeniden yapıştırıyordu (#32 takılması). Üç sinyalden HERHANGİ biri = gönderildi:
  // (a) buton VAR ama pasif, (b) yeni "%/üretiliyor" göstergesi, (c) prompt kutusu boşaldı.
  const editorFull = () => [...document.querySelectorAll('[contenteditable="true"], textarea')]
    .some(el => ((el.isContentEditable ? el.textContent : el.value) || '').trim().length > 3);
  const genCount = () => [...document.querySelectorAll('div, span')]
    .filter(el => { const t = (el.textContent || '').trim(); return /^\d{1,3}\s*%$/.test(t) && !el.querySelector('*'); }).length;
  const baseGen     = genCount();
  const baseHadText = editorFull();

  sendBtn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  sendBtn.dispatchEvent(new MouseEvent('mouseover',     { bubbles: true }));
  await wait(60);
  sendBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  sendBtn.dispatchEvent(new MouseEvent('mousedown',     { bubbles: true, cancelable: true }));
  await wait(80);
  sendBtn.dispatchEvent(new PointerEvent('pointerup',   { bubbles: true }));
  sendBtn.dispatchEvent(new MouseEvent('mouseup',       { bubbles: true }));
  sendBtn.click();
  await wait(300);
  const fibered = fiberClick(sendBtn);

  // ── Gönderim gerçekleşti mi? SPESİFİK sinyaller (sahte-pozitif YOK), ~15sn pencere ──
  let started = false, sig = '';
  for (let i = 0; i < 22; i++) {
    await wait(700);
    const b = findGenerateBtn();
    const btnBusy = !!b && !isEnabled(b);            // buton VAR ama pasif = üretim başladı
    const moreGen = genCount() > baseGen;            // yeni "%/üretiliyor" göstergesi
    const cleared = baseHadText && !editorFull();    // Flow gönderince prompt kutusunu boşalttı
    if (btnBusy || moreGen || cleared) {
      started = true;
      sig = btnBusy ? 'btn-pasif' : moreGen ? 'uretiliyor' : 'kutu-bos';
      break;
    }
  }
  const fb = findGenerateBtn();
  console.log('[FoX] Send: fiberClick:', fibered, '| başladı:', started, '| sinyal:', sig,
              '| btnEnabled:', fb ? isEnabled(fb) : false, '| baseGen:', baseGen, '| endGen:', genCount());

  if (!started) return { success: false, error: 'Send not confirmed' };
  return { success: true, method: fibered ? 'fiber' : 'click', sig };
}

// ── FINISH VERIFICATION (repair phase) ─────────────────
// A run is not finished when the last prompt has been SENT — it is finished when
// every prompt has produced its images AND every image is on disk. Between those
// two points Flow can still fail an output (a policy/quota card instead of a
// picture) and a download can still be lost (the trigger was clicked but nothing
// started, an upscale was refused, the browser interrupted the transfer). The old
// code called complete() at the first point: the panel said "Completed", the clock
// froze, and whatever was missing stayed missing.
//
// This phase closes that gap. It waits for generating and downloading to go quiet,
// compares what SHOULD exist against what is really in the download folder, then
//   • re-downloads a file whose media is still in the gallery — reusing the number
//     already bound to that media (dlNumMap), so the file name never moves, and
//   • re-sends the prompt whose output was never produced at all, reserving the
//     empty slot so the regenerated image lands on its own number,
// and loops until nothing is missing or the per-item attempt caps are used up.
// Only then does complete() run — which is what stops the clock.
const REGEN_MAX     = 3;   // aynı prompt en fazla kaç kez YENİDEN ÜRETİLİR
const REDL_MAX      = 3;   // aynı dosya en fazla kaç kez YENİDEN İNDİRİLİR
const REPAIR_ROUNDS = 8;   // onarım turu üst sınırı (her tur: sus → doğrula → onar)

// Kararlı medya kimliği (?name=…) — indirme pipeline'ındaki stableId ile AYNI kural.
function mediaId(u) {
  const m = (u || '').match(/[?&]name=([^&]+)/);
  return m ? m[1] : (u || '');
}

// Bu koşunun ÜRETMESİ GEREKEN dosyaların tam listesi: her prompt × adet.
// Dosya adı kuralı indirme yolundakiyle BİREBİR aynı (etiket varsa etiket+harf,
// yoksa <prompt no>.<çıktı no>) → disk ile karşılaştırma birebir tutar.
function expectedOutputs() {
  const cnt = Math.max(1, (state.genSettings && state.genSettings.count) || 1);
  const out = [];
  for (let p = 0; p < ((state.prompts && state.prompts.length) || 0); p++) {
    for (let s = 0; s < cnt; s++) {
      const label = (state.promptLabels && state.promptLabels[p]) || '';
      out.push({
        p, s, slot: p * cnt + s,
        num: label ? label + (s === 0 ? '' : String.fromCharCode(96 + s)) : `${p + 1}.${s + 1}`
      });
    }
  }
  return out;
}

// GERÇEKTEN İNEN dosyalar: koşu klasöründeki TAMAMLANMIŞ indirmelerin adı (uzantısız).
// Kaynak chrome.downloads — "indirdim sandım" değil, tarayıcının kendi kaydı; tetiklenip
// hiç başlamayan, yarıda kesilen veya silinen dosya burada GÖRÜNMEZ.
async function savedFileNames() {
  const set = new Set();
  const folder = state.dlFolder || '';
  if (!folder) return set;
  try {
    const items = await chrome.downloads.search({
      filenameRegex: folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), limit: 0
    });
    for (const it of items || []) {
      if (!it || it.state !== 'complete' || it.exists === false) continue;
      const base = baseName(it.filename).replace(/\.[^.]+$/, '');
      if (base) set.add(base);
    }
  } catch (e) { console.warn('[FoX][FIN] downloads.search hatası:', e && e.message); }
  return set;
}

// Galeriyi bir kez oku (salt-okuma, UI kilidi gerekmez — flowCollectTiles yan etkisiz).
async function collectTilesNow(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: flowCollectTiles
    });
    return res?.[0]?.result || [];
  } catch (e) { console.warn('[FoX][FIN] collect hatası:', e && e.message); return []; }
}

// Bu numara slotu hangi medyaya verilmişti? (dlNumMap ters arama)
// Bulunursa medya HÂLÂ üretilmiş demektir → eksik olan yalnız İNDİRME.
function sidForSlot(slot) {
  const m = state.dlNumMap || {};
  for (const k in m) if (m[k] === slot) return k;
  return '';
}

// Eksik dosyalar — İNDİRME AÇIK. İKİ KANIT birleştirilir: (a) klasördeki tamamlanmış
// indirmeler, (b) pipeline'ın "indi" diye kaydettiği slotlar (dlSavedSlots). Bir dosya
// ancak İKİSİNDE DE yoksa eksik sayılır → kullanıcı indirme geçmişini temizlese bile
// (search hiçbir şey bulamaz) koşu tüm dosyaları yeniden indirmeye kalkmaz; pipeline'ın
// zaman aşımından sonra sessizce inen dosya da "eksik" sanılmaz.
async function missingByDisk(expected) {
  const saved = await savedFileNames();
  const slots = state.dlSavedSlots || {};
  return expected.filter(e => !saved.has(e.num) && !slots[e.slot]);
}

// Eksik dosyalar — İNDİRME KAPALI: disk kanıtı yok, galeriye bakılır. Üretim
// yanıtından eşlenen medya (promptMediaMap) varsa KESİN; yoksa Gallery sekmesiyle
// aynı varsayım kullanılır (tile sırası = prompt sırası).
async function missingByGallery(tabId, expected) {
  const tiles = (await collectTilesNow(tabId)).filter(t => t.state !== 'reference');
  const cnt   = Math.max(1, (state.genSettings && state.genSettings.count) || 1);
  const map   = state.promptMediaMap || {};
  const per   = {};
  let mapped  = 0;
  // KANIT YOKSA ONARIM DA YOK: galeri hiç okunamıyorsa (sekme kapandı/yenilendi, sayfa
  // henüz çizmedi) HER çıktı eksik görünür → tüm parti yeniden üretilirdi. Boş okuma
  // "hiçbiri üretilmedi" demek DEĞİLDİR; bu turu atla.
  if (!tiles.some(t => t.state === 'complete')) {
    console.warn('[FoX][FIN] galeride tamamlanmış tile yok → onarım atlanıyor (yanlış eksik raporu önlendi)');
    return [];
  }
  for (const t of tiles) {
    if (t.state !== 'complete' || !t.key) continue;
    const pi = map[mediaId(t.key)];
    if (typeof pi === 'number') { per[pi] = (per[pi] || 0) + 1; mapped++; }
  }
  if (!mapped) {
    tiles.forEach((t, i) => {
      if (t.state !== 'complete') return;
      const p = Math.floor(i / cnt);
      per[p] = (per[p] || 0) + 1;
    });
  }
  return expected.filter(e => (per[e.p] || 0) < e.s + 1);
}

// Üretim ve indirme SUSANA kadar bekle: ekranda 'üretiliyor'/geçici uyarı tile'ı yok,
// elde bekleyen indirme yok, onarım için serbest bırakılan tile'lar işlendi ve sayımlar
// birkaç tur üst üste değişmedi. Böylece doğrulama, hâlâ yolda olan bir dosyayı "eksik"
// sanmaz (yoksa deneme hakları boşa yanardı). maxMs dolarsa yine devam eder — hiçbir
// koşu sonsuza kadar beklemez.
async function waitForQuiet(tabId, maxMs) {
  const t0 = Date.now();
  let last = '', stable = 0, ticks = 0;
  while (Date.now() - t0 < maxMs) {
    if (!running()) return false;
    const tiles = await collectTilesNow(tabId);
    const busyGen = tiles.some(t => t.state === 'generating' ||
                                    (t.state === 'failed' && t.failKind === 'throttle'));
    const settled = (k) => (state.dlDoneKeys && state.dlDoneKeys[k]) ||
                           (state.dlFailedKeys && state.dlFailedKeys[k]) ||
                           (state.dlRefKeys && state.dlRefKeys[k]) ||
                           (state.dlSurplusKeys && state.dlSurplusKeys[k]);
    // Onarım için serbest bırakılan tile'lar işlendi mi?
    const waiting = (state.repairWaitKeys || []).filter(k => !settled(k)).length;
    // İndirme döngüsünün SIRADA işi var mı? (galeride, henüz sonuçlanmamış tamamlanmış tile)
    // Bu olmadan doğrulama, pipeline daha o dosyayı indirmeye SIRA GELMEDEN çalışıp
    // "eksik" raporlayabiliyor ve deneme haklarını boşa harcıyordu.
    // YALNIZ oto indirme AÇIKKEN: indirme kapalıyken tile'ları sonuçlandıran bir döngü
    // YOKTUR → bu sayaç asla sıfırlanmaz ve doğrulama hiç başlamazdı (üst sınıra kadar bekler).
    const queued = state.autoDownload
      ? tiles.filter(t => t.state === 'complete' && t.key && !settled('k:' + mediaId(t.key))).length
      : 0;
    const sig = (busyGen ? 'g' : '-') + tiles.filter(t => t.state === 'complete').length +
                ':' + queued +
                ':' + Object.keys(state.dlSavedSlots || {}).length +
                ':' + waiting + ':' + (pendingDownloadBase ? 'd' : '-');
    if (sig === last) stable++; else { last = sig; stable = 0; }
    if (!busyGen && !waiting && !queued && !pendingDownloadBase && stable >= 5) return true;
    if (++ticks % 15 === 0) console.log('[FoX][FIN] durulma bekleniyor…', sig, '| stable:', stable);
    await sleep(4000);
  }
  console.log('[FoX][FIN] durulma üst sınırına ulaşıldı → doğrulamaya geçiliyor');
  return true;
}

// Tek bir promptu YENİDEN gönder (üretilemeyen çıktı için). Ana döngünün adımlarının
// aynısı — referansı seç, promptu yapıştır, gönder — ama sırayı/currentIndex'i BOZMAZ.
// promptSentAt güncellenir: üretim yanıtındaki yeni medya kimlikleri bu prompta eşlenir
// (promptMediaMap) → yeniden üretilen görsel KENDİ numarasını alır.
async function regenPrompt(tabId, idx, framesMode) {
  const prompt = (state.prompts || [])[idx];
  if (!prompt) return false;
  state.currentPrompt = prompt;
  broadcast();
  try {
    if (state.refImages && state.refImages.length) {
      await transferRefs(tabId);
      let sel = framesMode
        ? await withUi(() => runFuncRaw(tabId, selectFramesForPrompt, [idx]))
        : await withUi(() => runFuncRaw(tabId, selectRefsForPrompt, [idx]));
      if (framesMode && sel && sel.wanted && (sel.placed || 0) < sel.wanted) {
        await pageSleep(tabId, FRAME_WAIT);
        if (!running()) return false;
        sel = await withUi(() => runFuncRaw(tabId, selectFramesForPrompt, [idx]));
      }
    }
    if (!running()) return false;
    await pageSleep(tabId, 1000);
    const pasted = await withUi(() => runFuncResult(tabId, stagePromptToFlow, [prompt]));
    if (!pasted) return false;
    await pageSleep(tabId, 1200);
    if (!running()) return false;
    const sent = await withUi(() => runFuncResult(tabId, clickSendOnFlow));
    if (!sent) return false;
    if (!state.promptSentAt) state.promptSentAt = {};
    state.promptSentAt[idx] = Date.now();
    if (state.skippedPrompts) delete state.skippedPrompts[idx]; // yeniden gönderildi → Queue kırmızısı kalksın
    state.currentUsage = (state.currentUsage || 0) + 1;
    await persist();
    broadcast(state.currentUsage);
    try { await harvestNetToState(tabId); } catch (_) {}
    return true;
  } catch (e) {
    console.warn('[FoX][FIN] yeniden üretim hatası:', e && e.message);
    return false;
  }
}

// Onarım fazı: her tur "sus → doğrula → eksikleri onar". Eksik kalmayınca (ya da deneme
// hakları bitince) çıkar; çağıran complete() ile koşuyu KAPATIR (saat orada durur).
async function verifyAndRepair(tabId, framesMode) {
  if (!Array.isArray(state.prompts) || !state.prompts.length) return;
  if (!state.regenTried)      state.regenTried      = {};
  if (!state.redlTried)       state.redlTried       = {};
  if (!state.regenQueueSlots) state.regenQueueSlots = [];
  if (!state.dlSurplusKeys)   state.dlSurplusKeys   = {};
  if (!state.dlSavedSlots)    state.dlSavedSlots    = {};
  state.phase = 'repair';
  await persist(); broadcast();
  const expected = expectedOutputs();
  logEvent('done', 'All ' + state.prompts.length + ' prompts sent — checking every one of the ' +
    expected.length + ' expected files before finishing');

  const wantDl = !!state.autoDownload;
  let quietMs = 20 * 60000;   // ilk tur: son üretimler + kuyruktaki indirmeler bitsin
  for (let round = 1; round <= REPAIR_ROUNDS; round++) {
    if (!running()) break;
    // Kullanıcı "Oto indirmeyi durdur" dediyse onarım da biter: indirmeyi kendisi
    // kapattıysa eksik dosyaları kovalamak (ve prompt yeniden göndermek) YANLIŞ olur.
    if (wantDl && !state.autoDownload) {
      logEvent('done', 'Auto-download was stopped — finishing without checking the remaining files');
      break;
    }
    await waitForQuiet(tabId, quietMs);
    if (!running()) break;

    const missing = state.autoDownload
      ? await missingByDisk(expected)
      : await missingByGallery(tabId, expected);
    state.repairMissing = missing.length;
    state.repairTotal   = expected.length;
    await persist(); broadcast();

    if (!missing.length) {
      logEvent('done', 'Verified — all ' + expected.length + ' files were generated' +
        (state.autoDownload ? ' and downloaded' : ''));
      break;
    }
    logEvent('error', missing.length + '/' + expected.length + ' missing (' +
      missing.slice(0, 8).map(m => '#' + m.num).join(', ') + (missing.length > 8 ? ' …' : '') +
      ') → repairing, round ' + round + '/' + REPAIR_ROUNDS);

    // SINIFLANDIR: medyası hâlâ galeride olan → yalnız İNDİRME eksik (aynı numarayla
    // yeniden indirilir). Hiç medya üretilmemiş olan → PROMPT yeniden gönderilir.
    // ÜRETİLDİ Mİ, İNMEDİ Mİ? Eksik dosyanın promptu için üretim yanıtında medya varsa
    // (promptMediaMap) görsel ÜRETİLMİŞ, eksik olan yalnız indirmedir → yeniden ÜRETME,
    // süpür. Eşleme hiç yakalanamadıysa kaba ölçüt: galeride bu koşuya ait tamamlanmış
    // çıktı sayısı beklenene ulaşmış mı. (Bu güvenlik olmadan indirme bozukken tüm parti
    // yeniden üretilirdi.)
    const galleryTiles = await collectTilesNow(tabId);
    const mine = new Set([...Object.keys(state.dlNumMap || {}), ...Object.keys(state.promptMediaMap || {})]);
    const completeTiles = galleryTiles.filter(t => t.state === 'complete');
    const produced = mine.size
      ? completeTiles.filter(t => t.key && mine.has(mediaId(t.key))).length
      : completeTiles.length;
    const enoughMade = produced >= expected.length;
    const mapKnown   = Object.keys(state.promptMediaMap || {}).length > 0;
    const madeFor = {};   // promptIdx → o prompt için üretilmiş medya sayısı
    for (const id in (state.promptMediaMap || {})) {
      const p = state.promptMediaMap[id];
      madeFor[p] = (madeFor[p] || 0) + 1;
    }
    let acted = false, regenerated = false, sweep = false;
    const regen = new Map();          // promptIdx → rezerve edilecek slotlar
    state.repairWaitKeys = [];
    for (const m of missing) {
      const sid = state.autoDownload ? sidForSlot(m.slot) : '';
      // üretildi ama inmedi (numarası kayıtlı değil) → süpürmeye bırak
      const wasMade = mapKnown ? ((madeFor[m.p] || 0) >= m.s + 1) : enoughMade;
      if (!sid && wasMade && state.autoDownload) { sweep = true; continue; }
      if (sid) {
        if ((state.redlTried[m.slot] || 0) >= REDL_MAX) {
          logEvent('failed', '#' + m.num + ' could not be downloaded after ' + REDL_MAX + ' tries');
          continue;
        }
        state.redlTried[m.slot] = (state.redlTried[m.slot] || 0) + 1;
        const k = 'k:' + sid;
        delete state.dlDoneKeys[k];
        delete state.dlFailedKeys[k];
        state.repairWaitKeys.push(k);
        logEvent('error', '#' + m.num + ' was generated but never saved → downloading it again (' +
          state.redlTried[m.slot] + '/' + REDL_MAX + ')');
        acted = true;
      } else {
        if ((state.regenTried[m.p] || 0) >= REGEN_MAX) {
          logEvent('failed', '#' + m.num + ' could not be generated after ' + REGEN_MAX + ' tries');
          continue;
        }
        if (!regen.has(m.p)) regen.set(m.p, []);
        regen.get(m.p).push(m.slot);
      }
    }

    // SÜPÜRME: görsel galeride DURUYOR ama dosyası hiç inmemiş ve hangi medyaya ait olduğu
    // kayıtlı değil (pipeline menü/tetik hatasından vazgeçmişti). Vazgeçilen tile'ları bir
    // kez serbest bırak ve eksik numaraları REZERVE et → aynı görsel, eksik olan dosya adıyla
    // iner. En çok 2 kez (yoksa çözülmeyen bir tile sonsuz dönebilirdi).
    if (sweep && (state.sweepTried || 0) < 2) {
      state.sweepTried = (state.sweepTried || 0) + 1;
      const freed = Object.keys(state.dlFailedKeys || {});
      for (const k of freed) {
        delete state.dlFailedKeys[k];
        state.repairWaitKeys.push(k);
        // rezerve slot kuralı yalnız "yeni" medyaya çalışır → serbest bırakılanı yeni say
        if (state.regenSeenIds) delete state.regenSeenIds[k.slice(2)];
      }
      for (const m of missing) {
        if (sidForSlot(m.slot)) continue;
        if (state.regenQueueSlots.indexOf(m.slot) < 0) state.regenQueueSlots.push(m.slot);
      }
      state.regenQueueSlots.sort((a, b) => a - b);
      if (freed.length) {
        acted = true;
        logEvent('error', 'Images are in the gallery but ' + missing.length +
          ' file(s) never downloaded → releasing ' + freed.length +
          ' skipped tiles for another download pass (' + state.sweepTried + '/2)');
      }
    }

    if (regen.size) {
      // ŞU AN bilinen medya kimlikleri: rezerve slotlar yalnız bundan SONRA doğan
      // (gerçekten yeni) medyaya verilir → eski bir tile yanlışlıkla slotu kapmaz.
      const seen = {};
      for (const t of await collectTilesNow(tabId)) {
        const s = t.key ? mediaId(t.key) : '';
        if (s) seen[s] = 1;
      }
      for (const k in (state.dlNumMap || {})) seen[k] = 1;
      state.regenSeenIds = seen;
      for (const [p, slots] of regen) {
        if (!running()) break;
        state.regenTried[p] = (state.regenTried[p] || 0) + 1;
        for (const s of slots) if (state.regenQueueSlots.indexOf(s) < 0) state.regenQueueSlots.push(s);
        state.regenQueueSlots.sort((a, b) => a - b);
        await persist();
        const ok = await regenPrompt(tabId, p, framesMode);
        logEvent(ok ? 'prompt' : 'error', 'Prompt #' + (p + 1) + ' produced no image → ' +
          (ok ? 'sent again' : 'could NOT be sent again') +
          ' (attempt ' + state.regenTried[p] + '/' + REGEN_MAX + ')');
        if (ok) { acted = true; regenerated = true; }
        await sleep(1500);
      }
    }

    if (!acted) {
      logEvent('failed', 'Nothing left to retry — ' + missing.length +
        ' file(s) stayed missing: ' + missing.map(m => '#' + m.num).slice(0, 20).join(', '));
      break;
    }
    // Onarılan tile'ları alması için indirme döngüsü ayakta olmalı.
    if (state.autoDownload && !dlLoopActive) downloadPipeline();
    quietMs = regenerated ? 15 * 60000 : 6 * 60000;
    await sleep(5000);
  }
  state.phase = '';
  state.repairMissing = 0;
  await persist(); broadcast();
}

// ── Helpers ────────────────────────────────────────────
async function complete() {
  // KOŞU BURADA BİTER — ve buraya YALNIZCA verifyAndRepair'den sonra gelinir: her
  // prompt üretildi ve (oto indirme açıksa) her dosya diskte. Saat burada donar,
  // panel "Tamamlandı" der. (Eskiden son prompt GÖNDERİLİNCE çağrılıyordu: üretim
  // ve indirme sürerken koşu "bitti" görünüyordu.)
  state.status = 'completed';
  state.finishedAt = Date.now();   // freeze the elapsed readout
  state.phase = '';
  await persist(); broadcast();
  const total = expectedOutputs().length;
  const saved = Math.min(Object.keys(state.dlSavedSlots || {}).length, total);
  logEvent('done', state.autoDownload
    ? ('Finished — ' + saved + '/' + total + ' files generated and downloaded' +
       (saved < total ? ' (' + (total - saved) + ' could not be recovered)' : ''))
    : ('Finished — all ' + state.prompts.length + ' prompts generated'));
  if (state.autoDownload && !dlLoopActive) downloadPipeline(); // güvence: durmuşsa yeniden başlat
  if (!state.autoDownload) await setTabAutoDiscard(state.tabId, true); // indirme yoksa iş bitti → koruma kalksın
  try {
    chrome.notifications.create('af-done', {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon48.png'),
      title: 'FoX Google Flow Easy',
      message: state.autoDownload
        ? `${saved}/${total} dosya üretildi ve indirildi.`
        : `${state.prompts.length} prompt tamamlandı!`
    }, () => { void chrome.runtime.lastError; }); // ikon yüklenemese de hata yutulur
  } catch (_) {}
}

function broadcast(usageCount) {
  // Ağır alanları (referans dataURL'leri) yayından çıkar — sidepanel'in ihtiyacı yok
  // ve poller 3 sn'de bir yayınlıyor (büyük base64'ler gereksiz yük olur).
  const { refImages, promptRefNames, ...lite } = state;
  const payload = { type: 'stateUpdate', state: lite };
  if (typeof usageCount === 'number') payload.usageCount = usageCount;
  chrome.runtime.sendMessage(payload).catch(() => {});
}

// ── Logs (olay akışı) ──────────────────────────────────
function logEvent(kind, msg) {
  const entry = { t: Date.now(), kind, msg };
  if (!state.logs) state.logs = [];
  state.logs.push(entry);
  if (state.logs.length > 200) state.logs.splice(0, state.logs.length - 200);
  console.log('[FoX][LOG]', kind, msg);
  try { chrome.runtime.sendMessage({ type: 'log', entry }).catch(() => {}); } catch (_) {}
}

// ── Gallery durum toplayıcı (oto-indirmeden BAĞIMSIZ) ──
// flowCollectTiles (salt-okuma) ile tile'ları okuyup prompt başına gruplar; UI kilidi gerekmez.
let galleryLoopActive = false;
async function galleryPoll() {
  if (galleryLoopActive) return;
  galleryLoopActive = true;
  try {
    while (state.status === 'running' || state.status === 'completed') {
      if (!state.tabId) break;
      let tiles = [];
      try {
        const res = await chrome.scripting.executeScript({
          target: { tabId: state.tabId }, world: 'MAIN', func: flowCollectTiles
        });
        tiles = res?.[0]?.result || [];
      } catch (_) {}
      const count = Math.max(1, (state.genSettings && state.genSettings.count) || 1);
      const groups = [];
      tiles.forEach((tile, idx) => {
        const p = Math.floor(idx / count), o = idx % count;
        if (!groups[p]) groups[p] = { no: p + 1, prompt: state.prompts[p] || '', outputs: [] };
        groups[p].outputs[o] = {
          idx, state: tile.state, isVideo: !!tile.isVideo,
          excluded: !!(state.galleryExcluded && state.galleryExcluded[idx])
        };
      });
      state.gallery = groups;
      broadcast();
      if (state.status !== 'running' && !tiles.some(tl => tl.state === 'generating')) break;
      await sleep(3000);
    }
  } catch (e) { console.warn('[FoX][GAL] poll err:', e.message); }
  finally { galleryLoopActive = false; }
}

// ── Toplu indirme (oto-indirme kapalıyken "Tümünü İndir") ──
async function handleDownloadAll(msg) {
  await initReady; // state depodan yüklenene kadar bekle (soğuk başlangıç yarışı engellenir)
  console.log('[FoX][DL] handleDownloadAll | dlLoopActive=' + dlLoopActive +
              ' | msg.tabId=' + (msg && msg.tabId) + ' | state.tabId=' + state.tabId);
  if (dlLoopActive) {
    // GERÇEKTEN manuel toplu indirme çalışıyor → buton zaten "Durdur"; tekrar başlatma.
    if (state.bulkDownloading) {
      console.log('[FoX][DL] → BUSY: manuel toplu indirme zaten çalışıyor');
      try { broadcast(); } catch (_) {}
      return { success: false, error: 'busy' };
    }
    // ÜRETİM HÂLÂ SÜRÜYOR → auto indirme aktif olarak gerekli, kesme.
    if (state.status === 'running') {
      console.log('[FoX][DL] → BUSY: üretim sürüyor (auto indirme aktif)');
      return { success: false, error: 'busy' };
    }
    // ÜRETİM BİTTİ ama AUTO indirme pipeline'ı hâlâ "grace"te lingering (dlLoopActive=true,
    // son görselleri bekliyor; 1-10 dk sürebilir). Eskiden bu pencerede toplu indirmeye
    // basınca İLK TIK 'busy' dönüyor, kullanıcı önce Durdur'a basıp tekrar denemek zorunda
    // kalıyordu. Artık lingering auto pipeline'ı SONLANDIRIP (token++ ile eski döngü çıkar)
    // manuel indirmeye HEMEN geçiyoruz → ilk tıkta çalışır.
    console.log('[FoX][DL] auto pipeline grace\'te lingering → sonlandırılıp manuel indirme başlatılıyor');
    dlRunToken++;          // eski auto döngü token uyuşmazlığından bir sonraki kontrolde çıkar
    dlLoopActive = false;  // manuel pipeline başlayabilsin
    dlCancel = false;
  }
  // "Sonradan indir" butonundan gelen güncel sekme/kalite/üretim ayarlarını uygula.
  // (Eski Logs-sekmesi butonu msg göndermez → mevcut state korunur — geriye uyumlu.)
  if (msg) {
    if (msg.tabId)        state.tabId        = msg.tabId;
    if (msg.dlQualityImg) state.dlQualityImg = msg.dlQualityImg;
    if (msg.dlQualityVid) state.dlQualityVid = msg.dlQualityVid;
    if (msg.genSettings)  state.genSettings  = msg.genSettings; // count → b/c/d numaralandırma
    if (typeof msg.videoOnly === 'boolean') state.videoOnly = msg.videoOnly; // VİDEO indirmede referans görselleri atla
    // NUMARALANDIRMA KARARI: indirme yapılan proje, ÜRETİM yapılan proje ile AYNI mı?
    //   AYNI  → üretimdeki adete göre grupla (0001,0001b,0001c…).
    //   FARKLI (veya üretim bu oturumda bilinmiyor) → düz sıralı (0001,0002,0003…).
    const sameProject = !!(msg.flowUrl && state.genUrl &&
                           projectKey(msg.flowUrl) === projectKey(state.genUrl));
    state.dlSequential = !sameProject;
    console.log('[FoX][DL] numaralandırma:', sameProject ? 'üretim projesine göre (b/c/d)' : 'düz sıralı (farklı/bilinmeyen proje)');
  }
  if (!state.tabId) { console.log('[FoX][DL] → no_tab'); return { success: false, error: 'no_tab' }; }
  console.log('[FoX][DL] → manuel pipeline başlatılıyor');
  downloadPipeline(true); // manual mod: status'tan bağımsız, en eskiden başlayıp sırayla indirir
  return { success: true };
}

async function persist() {
  await chrome.storage.local.set({ automationState: { ...state } });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  try {
    // Her başlangıçta alarmları temizle — eski bir otomasyon devam etmesin
    chrome.alarms.clearAll();
    const s = await chrome.storage.local.get('automationState');
    if (s.automationState) {
      state = s.automationState;
      // running veya paused → idle. Kullanıcı her zaman manuel başlatmalı.
      if (state.status === 'running' || state.status === 'paused') {
        state.status = 'idle';
      }
      // SW yeniden başladıysa (reload) çalışan indirme döngüsü ölmüştür; kalıcıda
      // bulkDownloading 'true' takılı kalmış olabilir → zombi "Durdur"u temizle.
      // (Manuel indirme handleDownloadAll içinde initReady'yi BEKLEDİĞİNDEN bu sıfırlama
      //  pipeline'ın bulkDownloading=true'sunu EZMEZ — yarış yok.)
      state.bulkDownloading = false;
      await persist();
    }
  } catch (e) { console.warn('[FoX] init err:', e && e.message); }
  finally { resolveInit(); } // state yüklendi → manuel indirme artık güvenle başlayabilir
})();
