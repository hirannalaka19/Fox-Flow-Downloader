// FoX Flow Downloader: file names, and deciding which browser download belongs to which image.
// Pure functions only (no chrome.*, no DOM): loaded by the service worker (importScripts), by the
// side panel (<script>) and by the tests.
(function (root) {
  'use strict';

  const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif)$/i;
  const FLOW_PAGE_HOST_RE = /^(flow\.google\.com|flow\.google|labs\.google)$/i;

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

  // "1k" / "4K upscaled" / "2 K" → "1K" / "4K" / "2K"; anything else → ''.
  function qualityLabel(text) {
    const m = /(?:^|[^0-9a-z])([1248])\s?k(?![a-z0-9])/i.exec(' ' + String(text || ''));
    return m ? m[1] + 'K' : '';
  }

  const isUpscale = quality => qualityLabel(quality) !== '' && qualityLabel(quality) !== '1K';

  function extensionOf(fileName, mime) {
    const m = IMAGE_EXT_RE.exec(String(fileName || ''));
    if (m) return m[1].toLowerCase().replace('jpeg', 'jpg');
    const type = String(mime || '').toLowerCase();
    if (type.includes('png')) return 'png';
    if (type.includes('webp')) return 'webp';
    if (type.includes('gif')) return 'gif';
    return 'jpg';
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
  function buildNames(items, mode, total) {
    const pad = Math.max(2, String(total || items.length).length);
    const taken = new Map();
    return items.map((item, i) => {
      const number = String(item.number || i + 1).padStart(pad, '0');
      const title = sanitizeName(item.title, 70);
      let base;
      if (mode === 'number') base = title ? number + ' - ' + title : number;
      else base = title || 'image ' + number;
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

  // Is this browser download a picture that a Flow page just handed to the browser?
  // Flow saves through a blob: URL made by its own page, so the URL (or the referrer) names Flow.
  // A download another extension started is never ours.
  function isFlowImageDownload(download, ownExtensionId, pageHostRe) {
    const d = download || {};
    if (d.byExtensionId && d.byExtensionId !== ownExtensionId) return false;
    const hostRe = pageHostRe || FLOW_PAGE_HOST_RE;
    const fromFlow = [d.url, d.finalUrl, d.referrer].map(hostOf).some(h => h && hostRe.test(h));
    if (!fromFlow) return false;
    const mime = String(d.mime || '').toLowerCase();
    if (mime) return mime.startsWith('image/');
    const name = String(d.filename || '').split(/[\\/]/).pop();
    return IMAGE_EXT_RE.test(name);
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

  // What a file name is compared by: "24.25 TP-25.JPG" → "24.25 tp-25". Other files → ''.
  function fileKey(fileName) {
    const base = String(fileName || '').split(/[\\/]/).pop();
    if (!IMAGE_EXT_RE.test(base)) return '';
    return base.replace(IMAGE_EXT_RE, '').trim().toLowerCase();
  }

  // The keys of the pictures in a folder the user showed ("I already have these"). "T (2).jpg" counts
  // twice: as the second picture called T, and as a second copy of T that the browser renamed.
  function folderKeys(fileNames) {
    const keys = new Set();
    for (const name of fileNames || []) {
      const key = fileKey(name);
      if (!key) continue;
      keys.add(key);
      keys.add(key.replace(/ \(\d+\)$/, ''));
    }
    return Array.from(keys);
  }

  // Is a picture already in that folder? It may have been saved under either naming style.
  function inFolder(keys, names) {
    return (names || []).some(name => name && keys.has(String(name).trim().toLowerCase()));
  }

  // How long to wait so that requests of one kind are at least gapMs apart.
  function gapWaitMs(lastAt, now, gapMs) {
    if (!lastAt || lastAt > now) return 0;
    return Math.max(0, lastAt + gapMs - now);
  }

  root.FOX_NAMING = Object.freeze({
    sanitizeName, projectIdFromUrl, isProjectUrl, qualityLabel, isUpscale, extensionOf,
    idPrefix, buildNames, isFlowImageDownload, itemNamedIn, fileKey, folderKeys, inFolder, gapWaitMs
  });
})(typeof self !== 'undefined' ? self : this);
