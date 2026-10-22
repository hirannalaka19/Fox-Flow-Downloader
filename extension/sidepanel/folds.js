// FoX Google Flow Easy — collapsible sections + live summaries
//
// This file is purely presentational. It never talks to the background worker
// and never changes automation state: it only reads the DOM that sidepanel.js
// already maintains, folds the sections, and writes summary text. If anything
// here fails, the extension keeps working exactly as before.

(function () {
  'use strict';

  const FOLD_KEY = 'foxFoldState';
  // Sections that start open the very first time the panel is used.
  const DEFAULT_OPEN = { setup: true };

  // Small helper: text of the active button inside a segmented group.
  function activeText(groupId) {
    const g = document.getElementById(groupId);
    if (!g) return '';
    const b = g.querySelector('.seg-btn.active, .qchip.active');
    return b ? b.textContent.trim() : '';
  }

  function tr(key, fallback) {
    try {
      if (typeof t === 'function') {
        const v = t(key);
        if (v && v !== key) return v;
      }
    } catch (_) {}
    return fallback;
  }

  // ── Summaries ────────────────────────────────────────────────────
  // Each returns the short line shown on a collapsed section header.

  function sumSetup() {
    const parts = [];
    const model = document.getElementById('gen-model');
    if (model && model.selectedIndex >= 0) {
      const label = (model.options[model.selectedIndex] || {}).text || '';
      if (label && label !== '—') parts.push(label);
    }

    const aspect = activeText('gen-aspect-group');
    if (aspect) parts.push(aspect);

    const durField = document.getElementById('gen-duration-field');
    if (durField && durField.style.display !== 'none') {
      const d = activeText('gen-duration-group');
      if (d) parts.push(d);
    }

    const count = activeText('gen-count-group');
    if (count) parts.push(count);

    return parts.join(' · ');
  }

  function sumReference() {
    const meta = document.getElementById('ref-meta');
    const txt = meta ? meta.textContent.trim() : '';
    if (txt) return txt;
    const mode = document.querySelector('#ref-mode-group .seg-btn.active');
    return mode ? mode.textContent.trim() : '';
  }

  function sumDownload() {
    const on = !!(document.getElementById('chk-download') || {}).checked;
    const state = on ? tr('sum_on', 'On') : tr('sum_off', 'Off');
    if (!on) return state;
    const q = activeText('img-quality-group');
    return q ? state + ' · ' + q : state;
  }

  function sumTiming() {
    // İnsan temposu seçiliyse özet onun adıdır; "Hızlı"da eski bekleme aralığı yazılır.
    const pb = document.querySelector('#pace-group .seg-btn.active');
    if (pb && pb.dataset.pace !== 'off') return pb.textContent.trim();
    const inp = document.getElementById('interval-input');
    if (!inp || !inp.value) return '';
    const s = parseInt(inp.value, 10);
    if (!s || s < 1) return '';
    // Bekleme sabit değil: motor [s, s+spread] arasından rastgele seçer → özet de
    // tek sayı yerine ARALIK yazar (5-15s). Karışık birim ("1dk-70s") olmasın diye
    // ikisi de saniye cinsinden gösterilir.
    const spread = window.FOX_INTERVAL_SPREAD || 10;
    return s + '-' + (s + spread) + tr('unit_sec', 's');
  }

  const SUMMARY = {
    setup:     sumSetup,
    reference: sumReference,
    download:  sumDownload,
    later:     () => '',
    timing:    sumTiming
  };

  // ── Filename preview ─────────────────────────────────────────────
  // Shows the user exactly which files the current queue will produce,
  // in the 1.1 / 1.2 / 2.1 scheme the downloader uses.
  function countPerPrompt() {
    const raw = activeText('gen-count-group');       // e.g. "x2" / "×2" / "2"
    const m = raw.match(/(\d+)/);
    return m ? Math.max(1, parseInt(m[1], 10)) : 1;
  }

  // Last markup written, so a redraw that changes nothing does not touch the
  // DOM. Without this the MutationObserver below would see every write as a
  // change and call straight back into here — a runaway loop.
  let lastPreview = null;

  function renderNamePreview() {
    const el = document.getElementById('name-preview');
    const box = document.getElementById('prompt-input');
    if (!el || !box) return;

    // Same parser the run itself uses, so the preview cannot drift from what
    // actually gets downloaded.
    const parsed = (typeof parsePrompts === 'function')
      ? parsePrompts(box.value)
      : { texts: box.value.split('\n').map(s => s.trim()).filter(Boolean), labels: [] };

    const lines = parsed.texts.length;
    if (!lines) {
      if (lastPreview !== '') { el.textContent = ''; el.classList.remove('on'); lastPreview = ''; }
      return;
    }

    const per = countPerPrompt();
    const total = lines * per;

    // p and c are 0-based. A labelled prompt keeps its label for the first
    // output and takes a letter for the rest; an unlabelled one is numbered
    // by position.
    const nameFor = (p, c) => {
      const lab = parsed.labels[p] || '';
      return lab ? lab + (c === 0 ? '' : String.fromCharCode(96 + c))
                 : (p + 1) + '.' + (c + 1);
    };

    // First few names, then the last one.
    const names = [];
    outer:
    for (let p = 0; p < lines; p++) {
      for (let c = 0; c < per; c++) {
        names.push(nameFor(p, c));
        if (names.length >= 4) break outer;
      }
    }
    const last = nameFor(lines - 1, per - 1);
    const shown = (total > names.length) ? names.join(', ') + ' … ' + last : names.join(', ');

    const tpl = tr('name_preview', '{n} files: {list}');
    let html = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
      + 'stroke-width="2.2"><path d="M4 4h6l2 2h8v12H4z"/></svg><span>'
      + tpl.replace('{n}', total).replace('{p}', lines).replace('{c}', per)
           .replace('{list}', '<b>' + shown + '</b>');

    // Two lines sharing a label would collide on disk; Chrome would silently
    // append " (1)". Better to say so before the run starts.
    const dupes = (typeof duplicateLabels === 'function') ? duplicateLabels(parsed.labels) : [];
    if (dupes.length) {
      html += '<br><em>' + tr('name_dupes', 'Repeated labels: {list}')
        .replace('{list}', dupes.slice(0, 6).join(', ') + (dupes.length > 6 ? ' …' : '')) + '</em>';
    }
    html += '</span>';

    if (html === lastPreview) return;
    el.innerHTML = html;
    el.classList.add('on');
    lastPreview = html;
  }

  // ── Fold mechanics ───────────────────────────────────────────────
  let saved = null;

  function loadState(cb) {
    try {
      chrome.storage.local.get(FOLD_KEY, o => {
        saved = (o && o[FOLD_KEY]) || null;
        cb();
      });
    } catch (_) { saved = null; cb(); }
  }

  function saveState() {
    const out = {};
    document.querySelectorAll('.fold[data-fold]').forEach(f => {
      out[f.dataset.fold] = f.classList.contains('open');
    });
    try { chrome.storage.local.set({ [FOLD_KEY]: out }); } catch (_) {}
  }

  function setOpen(section, open) {
    section.classList.toggle('open', open);
    const btn = section.querySelector('.fold-btn');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  let refreshing = false;
  function refresh() {
    if (refreshing) return;         // never re-enter from our own DOM writes
    refreshing = true;
    try { doRefresh(); } finally { refreshing = false; }
  }

  // Some controls only appear while a run is in progress. If one of them shows
  // up inside a collapsed section the user could not reach it, so the section
  // opens itself. It stays open afterwards — closing it again is their call.
  const URGENT = ['btn-stop-autodl'];

  function revealUrgent() {
    URGENT.forEach(id => {
      // Test the inline style the panel sets, not the rendered box: inside a
      // collapsed section the element has no layout, so offsetParent is null
      // even when it is supposed to be showing.
      const el = document.getElementById(id);
      if (!el || !el.style.display || el.style.display === 'none') return;
      const fold = el.closest('.fold[data-fold]');
      if (fold && !fold.classList.contains('open')) { setOpen(fold, true); saveState(); }
    });
  }

  function doRefresh() {
    revealUrgent();
    document.querySelectorAll('.fold[data-fold]').forEach(f => {
      const key = f.dataset.fold;
      const el = f.querySelector('.fold-sum');
      if (!el) return;
      let txt = '';
      try { txt = (SUMMARY[key] ? SUMMARY[key]() : '') || ''; } catch (_) {}
      if (el.textContent !== txt) el.textContent = txt;
    });
    renderNamePreview();
  }

  function init() {
    const folds = document.querySelectorAll('.fold[data-fold]');
    if (!folds.length) return;

    folds.forEach(f => {
      const key = f.dataset.fold;
      const want = saved && Object.prototype.hasOwnProperty.call(saved, key)
        ? !!saved[key]
        : !!DEFAULT_OPEN[key];
      setOpen(f, want);

      const btn = f.querySelector('.fold-btn');
      if (btn) btn.addEventListener('click', () => {
        setOpen(f, !f.classList.contains('open'));
        saveState();
      });
    });

    // Keep summaries in step with the rest of the panel. The generation
    // settings are read live from the Flow page, so they can change without
    // any user interaction here — hence the observer plus a slow poll.
    const panel = document.querySelector('[data-panel="control"]') || document.body;
    try {
      new MutationObserver(refresh).observe(panel, {
        subtree: true, attributes: true, childList: true,
        attributeFilter: ['class', 'style', 'value', 'checked']
      });
    } catch (_) {}

    // Saved state is now on the DOM; enable the open/close animations.
    requestAnimationFrame(() => document.body.classList.add('folds-ready'));

    document.addEventListener('input', refresh, true);
    document.addEventListener('change', refresh, true);
    document.addEventListener('click', () => setTimeout(refresh, 60), true);
    setInterval(refresh, 1200);
    refresh();
  }

  function boot() { loadState(init); }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
