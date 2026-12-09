// FoX Flow Downloader: file names, and deciding which browser download belongs to which picture or video.
// Pure functions only (no chrome.*, no DOM): loaded by the service worker (importScripts), by the
// side panel (<script>) and by the tests.
(function (root) {
  'use strict';

  const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif)$/i;
  const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v)$/i;
  const MEDIA_EXT_RE = /\.(jpe?g|png|webp|gif|avif|mp4|webm|mov|m4v)$/i;
  const FLOW_PAGE_HOST_RE = /^(flow\.google\.com|flow\.google|labs\.google)$/i;
  // Where Google serves Flow's files when a download is not handed over through the page itself
  // (videos may come straight from these, with the referrer stripped).
  const GOOGLE_MEDIA_HOST_RE = /(^|\.)(googleusercontent\.com|storage\.googleapis\.com|googlevideo\.com)$/i;

  // One folder or file name that Windows, macOS and Linux all accept.
  function sanitizeName(text, maxLength) {
    const limit = maxLength || 80;
    let out = String(text == null ? '' : text)
      .normalize('NFC')
      .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '')   // invisible direction marks
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+/, '')
      .replace(/[\s.]+$/, '');
    out = Array.from(out).slice(0, limit).join('').replace(/[\s.]+$/, '');
    if (RESERVED_RE.test(out)) out = '_' + out;
    return out;
  }

  function projectIdFromUrl(url) {
    const m = /\/project\/([A-Za-z0-9_-]+)/.exec(String(url || ''));
    return m ? m[1] : '';
  }

  function isProjectUrl(url) {
    try {
      const u = new URL(String(url || ''));
      return FLOW_PAGE_HOST_RE.test(u.hostname) && !!projectIdFromUrl(u.pathname);
    } catch (_) { return false; }
  }

  // "1k" / "4K upscaled" / "2 K" → "1K" / "4K" / "2K"; "720p Original" / "1080p" / "270p GIF" → "720p" /
  // "1080p" / "270p"; anything else → ''.
  function qualityLabel(text) {
    const value = ' ' + String(text || '');
    const k = /(?:^|[^0-9a-z])([1248])\s?k(?![a-z0-9])/i.exec(value);
    if (k) return k[1] + 'K';
    const p = /(?:^|[^0-9a-z])(270|360|480|720|1080|1440|2160)\s?p(?![a-z0-9])/i.exec(value);
    return p ? p[1] + 'p' : '';
  }

  // The sizes that are always the file as Flow generated it: 1K for a picture, 720p for a video.
  // Everything else MAY be made by Flow's servers on request (an upscale). Newer models generate
  // bigger files (Nano Banana 3: 2K), so Flow's own words in its menu decide: see upscaleOf.
  const ORIGINALS = ['1K', '720p'];
  const isUpscale = quality => qualityLabel(quality) !== '' && !ORIGINALS.includes(qualityLabel(quality));

  // Is this size an upscale, by Flow's caption in its Download menu ("2K Original size (2K)",
  // "4K Upscaled")? Without a caption FoX falls back to isUpscale.
  function upscaleOf(quality, offered) {
    const label = qualityLabel(quality);
    const offer = (offered || []).find(q => q && q.label === label);
    const caption = String((offer && offer.caption) || '');
    if (/original/i.test(caption)) return false;
    if (/upscal/i.test(caption)) return true;
    return isUpscale(label);
  }

  // fallbackKind: what the file must be when neither its name nor its type says ('video' → mp4)
  function extensionOf(fileName, mime, fallbackKind) {
    const m = MEDIA_EXT_RE.exec(String(fileName || ''));
    if (m) return m[1].toLowerCase().replace('jpeg', 'jpg').replace('m4v', 'mp4');
    const type = String(mime || '').toLowerCase();
    if (type.includes('png')) return 'png';
    if (type.includes('webp')) return 'webp';
    if (type.includes('gif')) return 'gif';
    if (type.includes('webm')) return 'webm';
    if (type.includes('quicktime')) return 'mov';
    if (type.startsWith('video/')) return 'mp4';
    return fallbackKind === 'video' ? 'mp4' : 'jpg';
  }

  // The first 8 characters of a Flow media id, when the id is a real one (Flow may put them in
  // the file names it suggests: "caption_1a2b3c4d_4K.png").
  function idPrefix(id) {
    const s = String(id || '');
    return UUID_RE.test(s) ? s.slice(0, 8).toLowerCase() : '';
  }

  // A base name (no folder, no extension) for every item. Returns new objects; the input is
  // not changed. mode: 'title' (Flow's title, a number only when there is none) | 'number'
  // (number + title). Items are numbered in the order given; `total` sets the padding.
  // Call it once per kind: pictures and videos are numbered separately.
  function buildNames(items, mode, total) {
    const pad = Math.max(2, String(total || items.length).length);
    const taken = new Map();
    return items.map((item, i) => {
      const number = String(item.number || i + 1).padStart(pad, '0');
      const title = sanitizeName(item.title, 70);
      let base;
      if (mode === 'number') base = title ? number + ' - ' + title : number;
      else base = title || (item.kind === 'video' ? 'video ' : 'image ') + number;
      const key = base.toLowerCase();
      const seen = (taken.get(key) || 0) + 1;
      taken.set(key, seen);
      return Object.assign({}, item, { name: seen > 1 ? base + ' (' + seen + ')' : base });
    });
  }

  function hostOf(url) {
    try {
      let x = String(url || '');
      if (/^blob:/i.test(x)) x = x.slice(5);
      return new URL(x).hostname.toLowerCase();
    } catch (_) { return ''; }
  }

  // Where a browser download comes from: 'page' (a Flow page handed it over: Flow's address is in
  // its URL or referrer), 'google' (only Google's file servers are named: it may be Flow's video, or
  // any other Google download of the user, such as a Photos picture), or '' (not Flow's). A download
  // another extension started is never ours.
  function mediaSource(download, ownExtensionId, pageHostRe) {
    const d = download || {};
    if (d.byExtensionId && d.byExtensionId !== ownExtensionId) return '';
    const hostRe = pageHostRe || FLOW_PAGE_HOST_RE;
    if ([d.url, d.finalUrl, d.referrer].map(hostOf).some(h => h && hostRe.test(h))) return 'page';
    if ([d.url, d.finalUrl].map(hostOf).some(h => h && GOOGLE_MEDIA_HOST_RE.test(h))) return 'google';
    return '';
  }

  // 'video' | 'image' from the file's type or name; 'blank' when it carries neither a type nor an
  // extension (then only the file FoX is waiting for may explain it); '' for anything else.
  function mediaKindOf(download) {
    const d = download || {};
    const mime = String(d.mime || '').toLowerCase();
    const name = String(d.filename || '').split(/[\\/]/).pop();
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('image/')) return 'image';
    if (mime && mime !== 'application/octet-stream') return '';
    if (VIDEO_EXT_RE.test(name)) return 'video';
    if (IMAGE_EXT_RE.test(name)) return 'image';
    return /\.[a-z0-9]{1,5}$/i.test(name) ? '' : 'blank';
  }

  // Is this browser download a picture or a video from Flow (or Google's file servers)?
  function isFlowMediaDownload(download, ownExtensionId, pageHostRe) {
    const kind = mediaKindOf(download);
    return !!mediaSource(download, ownExtensionId, pageHostRe) && (kind === 'image' || kind === 'video');
  }

  // The item whose media id is written in the file name Flow suggested, or null.
  function itemNamedIn(fileName, items) {
    const name = String(fileName || '').toLowerCase();
    if (!name) return null;
    for (const item of items || []) {
      const prefix = idPrefix(item.id);
      if (prefix && name.includes(prefix)) return item;
    }
    return null;
  }

  // What a file name is compared by: "24.25 TP-25.JPG" → "24.25 tp-25". Files that are not pictures
  // or videos → ''.
  function fileKey(fileName) {
    const base = String(fileName || '').split(/[\\/]/).pop();
    if (!MEDIA_EXT_RE.test(base)) return '';
    return base.replace(MEDIA_EXT_RE, '').trim().toLowerCase();
  }

  // The keys of the files in a folder the user showed ("I already have these"). "T (2).jpg" counts
  // twice: as the second picture called T, and as a second copy of T that the browser renamed.
  // A video's key starts with "v:", so a picture called T never hides a video called T.
  function folderKeys(fileNames) {
    const keys = new Set();
    for (const name of fileNames || []) {
      const key = fileKey(name);
      if (!key) continue;
      const kind = VIDEO_EXT_RE.test(String(name).split(/[\\/]/).pop()) ? 'v:' : '';
      keys.add(kind + key);
      keys.add(kind + key.replace(/ \(\d+\)$/, ''));
    }
    return Array.from(keys);
  }

  // Is a file already in that folder? It may have been saved under either naming style.
  function inFolder(keys, names, kind) {
    const prefix = kind === 'video' ? 'v:' : '';
    return (names || []).some(name => name && keys.has(prefix + String(name).trim().toLowerCase()));
  }

  // How long to wait so that requests of one kind are at least gapMs apart.
  function gapWaitMs(lastAt, now, gapMs) {
    if (!lastAt || lastAt > now) return 0;
    return Math.max(0, lastAt + gapMs - now);
  }

  root.FOX_NAMING = Object.freeze({
    sanitizeName, projectIdFromUrl, isProjectUrl, qualityLabel, isUpscale, upscaleOf, extensionOf,
    idPrefix, buildNames, mediaSource, mediaKindOf, isFlowMediaDownload, itemNamedIn, fileKey, folderKeys, inFolder, gapWaitMs, VIDEO_EXT_RE
  });
})(typeof self !== 'undefined' ? self : this);
