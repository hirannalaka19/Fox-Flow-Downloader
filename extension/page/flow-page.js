// FoX Flow Downloader: the part that runs inside the Flow tab (in the extension's own isolated
// world). It READS Flow's page and presses Flow's own "⋮ → Download → size" menu, the way a person
// would: 1K / 2K / 4K for a picture, 720p / 1080p / 4K for a video. It never writes attributes,
// styles or elements into Flow's page.
//
// Two ways to find the pictures and videos:
//   structured  Flow marks every card with <img data-media-id="…"> (seen in Flow's page from
//               2026-11 on; a video's card holds it as its still picture). The id is exact, so
//               nothing depends on where a card sits on screen. A card inside <flow-video-tile> is
//               a video.
//   loose       no such mark: pictures and videos the size of a grid card, with the id taken from
//               their address.
(() => {
  'use strict';
  if (window.__foxPage) return;

  const DIALOG_SEL = '[role="dialog"], [role="alertdialog"], mat-dialog-container, [aria-modal="true"]';
  const MENU_ITEM_SEL = '[role="menuitem"], [role="menuitemradio"], [role="option"]';
  const NOTICE_SEL = 'flow-snackbar, flow-toast, mat-snack-bar-container, .mat-mdc-snack-bar-container, [role="alert"]';
  const ICON_SEL = 'mat-icon, i, [class*="material-symbols"], [class*="material-icons"], [class*="google-symbols"]';
  const PLACEHOLDER_RE = /favicon|avatar|logo|sprite|perlin|placeholder|noise|skeleton|texture|gradient/i;
  const URL_ID_RE = /(?:[?&]name=|\/(?:image|video)\/)([^&?\/#]+)/;
  const DOWNLOAD_WORD_RE = /^(download|indir|descargar|télécharger|telecharger|herunterladen|scarica|baixar|unduh|tải xuống|डाउनलोड|下载|下載|ダウンロード|다운로드|скачать)/i;
  const MORE_WORD_RE = /more options|more|options|diğer|seçenek|daha fazla|más opciones|plus d.options|weitere/i;
  const UPSELL_RE = /upgrade|subscribe|get more|buy|purchase|yükselt|actualizar|mejorar/i;
  const GENERIC_ALT_RE = /^(generated (image|video)|image|video|thumbnail)?$/i;
  const SCAN_STEP_PAUSE_MS = 260;
  const SCAN_SETTLE_MS = 600;
  const SCAN_SETTLE_MAX_MS = 15000;
  const SCAN_MAX_MS = 240000;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let busy = '';
  let cancelled = false;

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  async function waitFor(read, timeoutMs, stepMs) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      let value = null;
      try { value = read(); } catch (_) { value = null; }
      if (value) return value;
      if (Date.now() >= end) return null;
      await sleep(stepMs || 80);
    }
  }

  const isIcon = el => el.matches(ICON_SEL) || /symbol|icon|material/i.test(getComputedStyle(el).fontFamily || '');
  const iconNames = el => [...el.querySelectorAll('*')].filter(isIcon).map(i => (i.textContent || '').trim().toLowerCase());

  // The words a person reads on a control, without the names of its icons.
  function labelOf(el) {
    const parts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      let holder = walker.currentNode.parentElement;
      let inIcon = false;
      for (; holder && holder !== el; holder = holder.parentElement) if (isIcon(holder)) { inIcon = true; break; }
      if (!inIcon) parts.push(walker.currentNode.nodeValue);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  // ── finding the pictures ────────────────────────────────────────────────────────────────
  const idFromUrl = url => (URL_ID_RE.exec(String(url || '')) || [])[1] || '';
  const sourceOf = img => img.currentSrc || img.src || '';

  function cardSized(el) {
    const r = el.getBoundingClientRect();
    const long = Math.max(r.width, r.height), short = Math.min(r.width, r.height);
    return long >= 150 && short >= 60 && long <= 2.4 * short && long <= 900;
  }

  // Every card element FoX works from is one "anchor": the <img> of a picture, or the <img> / <video>
  // of a video card (or the video card itself when it shows neither yet).
  const kindOf = anchor => (anchor.closest('flow-video-tile') || anchor.tagName === 'VIDEO' || anchor.tagName === 'FLOW-VIDEO-TILE' ? 'video' : 'image');
  const outsideDialogs = el => !el.closest(DIALOG_SEL);

  function structuredMedia() {
    const anchors = [...document.querySelectorAll('img[data-media-id]')].filter(img => img.getAttribute('data-media-id') && outsideDialogs(img));
    // a video card without a marked still picture: its <video>, or the card itself
    for (const tile of document.querySelectorAll('flow-video-tile')) {
      if (tile.querySelector('img[data-media-id]') || !outsideDialogs(tile)) continue;
      anchors.push(tile.querySelector('video') || tile);
    }
    return anchors;
  }

  function looseMedia() {
    const images = [...document.querySelectorAll('img')].filter(img => {
      const src = sourceOf(img);
      return /^(https?|blob|data):/.test(src) && !/^data:image\/svg/i.test(src) && !PLACEHOLDER_RE.test(src) && outsideDialogs(img) &&
             !img.closest('flow-video-tile') && cardSized(img);
    });
    // only video cards of the grid: a hover preview or a page player is not an item
    const videos = [...document.querySelectorAll('flow-video-tile, flow-grid-tile-container video')].filter(el =>
      outsideDialogs(el) && !(el.tagName === 'VIDEO' && el.closest('flow-video-tile')) && cardSized(el));
    return images.concat(videos.map(el => (el.tagName === 'VIDEO' ? el : el.querySelector('video') || el)));
  }

  const pageIsStructured = () => !!document.querySelector('img[data-media-id]');
  const media = structured => (structured ? structuredMedia() : looseMedia());
  const pictures = media;   // (older name, kept for readability in the scrolling code)
  function idOf(anchor) {
    const marked = anchor.getAttribute('data-media-id');
    if (marked) return marked;
    const video = anchor.tagName === 'VIDEO' ? anchor : anchor.querySelector && anchor.querySelector('video');
    const fromAddress = idFromUrl(sourceOf(anchor)) || (video && (idFromUrl(video.currentSrc || video.src) || idFromUrl(video.poster)));
    if (fromAddress) return fromAddress;
    if (kindOf(anchor) === 'video') {   // nothing better: the card's title
      const tile = anchor.closest('flow-grid-tile-container') || anchor.closest('flow-video-tile') || anchor;
      const title = (tile.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return title ? 'video:' + title : '';
    }
    return sourceOf(anchor);
  }
  // A video known only by its title gets its place in the grid added, so two videos with the same
  // title stay two items (the place is in grid coordinates: it does not change while scrolling).
  function keyOf(anchor, scroller) {
    const id = idOf(anchor);
    if (!id.startsWith('video:')) return id;
    const tile = tileOf(anchor);
    const at = gridPosition(tile, scroller || scrollerOf(tile));
    return id + '@' + at.top + ',' + at.left;
  }
  const findImage = (id, structured) => media(structured).find(anchor => keyOf(anchor) === id) || null;

  // The whole card of a picture (its ⋮ button lives next to the picture, not inside it).
  function tileOf(img) {
    const named = img.closest('flow-grid-tile-container') || img.closest('flow-image-tile') || img.closest('flow-video-tile');
    if (named) return named;
    const base = img.getBoundingClientRect();
    let el = img;
    for (let i = 0; i < 6; i++) {
      const parent = el.parentElement;
      if (!parent || parent === document.body) break;
      const r = parent.getBoundingClientRect();
      if (r.width > base.width * 1.7 || r.height > base.height * 1.7) break;
      if ([...parent.querySelectorAll('img')].filter(cardSized).length > 1) break;
      el = parent;
    }
    return el;
  }

  function titleOf(tile, img) {
    const clean = text => String(text || '').replace(/\s+/g, ' ').replace(/…$/, '').trim();
    const footer = tile.querySelector('.footer-title');
    const candidates = [tile.getAttribute('aria-label'), footer && footer.textContent, img.getAttribute && img.getAttribute('alt')];
    for (const text of candidates) {
      const value = clean(text);
      if (value && !GENERIC_ALT_RE.test(value)) return value;
    }
    return '';
  }

  function scrollerOf(el) {
    for (let p = el && el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 10) return p;
    }
    return document.scrollingElement || document.documentElement;
  }

  function findScroller(anyPicture) {
    if (anyPicture) return scrollerOf(anyPicture);
    const named = [...document.querySelectorAll('.cdk-virtual-scrollable, cdk-virtual-scroll-viewport')]
      .find(el => el.scrollHeight > el.clientHeight + 10);
    return named || document.scrollingElement || document.documentElement;
  }

  const isPageScroller = scroller => scroller === document.scrollingElement || scroller === document.documentElement;

  // Where a picture sits in the whole grid (not only in the part that is on screen now).
  function gridPosition(el, scroller) {
    const r = el.getBoundingClientRect();
    if (isPageScroller(scroller)) return { top: Math.round(r.top + window.scrollY), left: Math.round(r.left) };
    const s = scroller.getBoundingClientRect();
    return { top: Math.round(r.top - s.top + scroller.scrollTop), left: Math.round(r.left - s.left) };
  }

  function collect(found, scroller, structured) {
    for (const img of pictures(structured)) {
      const id = keyOf(img, scroller);
      if (!id) continue;
      const tile = tileOf(img);
      const known = found.get(id);
      const title = titleOf(tile, img);
      if (known) { if (!known.title && title) found.set(id, Object.assign({}, known, { title })); continue; }
      found.set(id, Object.assign({ id, title, kind: kindOf(img) }, gridPosition(tile, scroller)));
    }
  }

  // At the bottom Flow may still be loading older pictures: wait until the list stops growing.
  async function settleAtBottom(found, scroller, structured) {
    const end = Date.now() + SCAN_SETTLE_MAX_MS;
    let grew = false, stable = 0, height = scroller.scrollHeight, count = found.size;
    while (stable < 3 && Date.now() < end && !cancelled) {
      await sleep(SCAN_SETTLE_MS);
      scroller.scrollTop = scroller.scrollHeight;
      collect(found, scroller, structured);
      if (scroller.scrollHeight !== height || found.size !== count) {
        grew = true; stable = 0; height = scroller.scrollHeight; count = found.size;
      } else stable++;
    }
    return grew;
  }

  // Walk the whole grid top to bottom (Flow only draws the cards near the screen).
  async function walkGrid(found, scroller, structured) {
    const original = scroller.scrollTop;
    const step = Math.max(200, Math.floor(scroller.clientHeight * 0.7));
    const end = Date.now() + SCAN_MAX_MS;
    let y = 0;
    try {
      while (!cancelled && Date.now() < end) {
        scroller.scrollTop = y;
        await sleep(SCAN_STEP_PAUSE_MS);
        collect(found, scroller, structured);
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
        if (!atBottom) { y = Math.min(scroller.scrollTop + step, scroller.scrollHeight); continue; }
        if (!(await settleAtBottom(found, scroller, structured))) break;
        y = scroller.scrollTop;
      }
    } finally {
      scroller.scrollTop = original;
    }
  }

  function projectName() {
    return String(document.title || '')
      .replace(/^\s*(google\s+)?flow\s*[-–—|:]\s*/i, '')
      .replace(/\s*[-–—|:]\s*(google\s+)?flow\s*$/i, '')
      .replace(/^(google\s+)?flow$/i, '')
      .trim();
  }

  function census() {
    const count = sel => { try { return document.querySelectorAll(sel).length; } catch (_) { return -1; } };
    return {
      mediaId: count('img[data-media-id]'), imageTile: count('flow-image-tile'), videoTile: count('flow-video-tile'),
      gridTile: count('flow-grid-tile-container'), errorTile: count('flow-error-tile'), videos: count('video'),
      more: count('button[aria-label="More options"]'), cardMedia: looseMedia().length
    };
  }

  async function scan() {
    if (busy) return { ok: false, code: 'busy' };
    busy = 'scan'; cancelled = false;
    try {
      const structured = pageIsStructured();
      const found = new Map();
      const scroller = findScroller(pictures(structured)[0] || null);
      collect(found, scroller, structured);
      if (scroller.scrollHeight > scroller.clientHeight + 10) await walkGrid(found, scroller, structured);
      if (cancelled) return { ok: false, code: 'cancelled' };
      const items = [...found.values()].sort((a, b) => a.top - b.top || a.left - b.left);
      return { ok: true, structured, items, name: projectName(), path: location.pathname, census: census() };
    } finally {
      busy = '';
    }
  }

  // ── Flow's menu ─────────────────────────────────────────────────────────────────────────
  // Where the mouse "is" for an element, with the fields a real mouse event carries. Flow's
  // menus check them: a submenu opens on pointer movement only when pointerType is "mouse".
  function mouseAt(el) {
    const r = el.getBoundingClientRect();
    return { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 0,
             clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  }

  // A whole mouse press, the way a hand does it. Flow's ⋮ menu (built like Radix UI) opens on
  // "button down" and ignores a bare click; other menus open on the click. The click is the
  // element's own click(), so it happens exactly once.
  function press(el) {
    const up = mouseAt(el);
    const down = Object.assign({}, up, { buttons: 1 });
    el.dispatchEvent(new PointerEvent('pointerdown', down));
    el.dispatchEvent(new MouseEvent('mousedown', down));
    el.dispatchEvent(new PointerEvent('pointerup', up));
    el.dispatchEvent(new MouseEvent('mouseup', up));
    el.click();
  }

  function hover(el) {
    const at = mouseAt(el);
    for (const type of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) {
      el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, at));
    }
    el.dispatchEvent(new PointerEvent('pointerenter', Object.assign({}, at, { bubbles: false })));
    el.dispatchEvent(new MouseEvent('mouseenter', Object.assign({}, at, { bubbles: false })));
  }

  const visibleMenuItems = () => [...document.querySelectorAll(MENU_ITEM_SEL)].filter(visible);
  const anyMenuOpen = () => [...document.querySelectorAll('[role="menu"]')].some(visible) || visibleMenuItems().length > 0;

  function panelOf(trigger) {
    const id = trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns');
    const panel = id ? document.getElementById(id) : null;
    return panel && visible(panel) ? panel : null;
  }

  // The items of the menu that this trigger just opened (never a menu left over from before).
  function itemsOpenedBy(trigger, before) {
    const panel = panelOf(trigger);
    const items = panel ? [...panel.querySelectorAll(MENU_ITEM_SEL)].filter(visible)
                        : visibleMenuItems().filter(el => !before.has(el));
    return items.length ? items : null;
  }

  // Is this menu entry switched off? Its own state decides: the disabled property / attribute,
  // aria-disabled, or a class that says the ENTRY is disabled. Flow puts "mat-mdc-tooltip-disabled"
  // on every entry (its tooltip is off): a class that merely ends in "-disabled" says nothing.
  const DISABLED_CLASS_RE = /^(disabled|is-disabled|mui-disabled|mat-(mdc-)?(menu|list)-item-disabled)$/i;
  const isDisabled = el => !!el.disabled || el.getAttribute('aria-disabled') === 'true' ||
                           (el.hasAttribute('disabled') && el.getAttribute('disabled') !== 'false') ||
                           (el.hasAttribute('data-disabled') && el.getAttribute('data-disabled') !== 'false') ||
                           [...el.classList].some(name => DISABLED_CLASS_RE.test(name));

  function isMoreButton(button) {
    const icons = iconNames(button);
    if (icons.includes('more_vert') || icons.includes('more_horiz')) return true;
    const text = (button.textContent || '').trim().toLowerCase();
    if (text === 'more_vert' || text === 'more_horiz') return true;
    return !!button.getAttribute('aria-haspopup') && MORE_WORD_RE.test(button.getAttribute('aria-label') || '');
  }

  function findMoreButton(tile, img) {
    const inTile = [...tile.querySelectorAll('button, [role="button"]')].filter(isMoreButton);
    if (inTile.length) return inTile.find(visible) || inTile[0];
    const box = img.getBoundingClientRect();   // loose page: a small ⋮ drawn over the picture
    return [...document.querySelectorAll('button, [role="button"]')].filter(visible).find(button => {
      const r = button.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return r.width <= 64 && r.height <= 64 && isMoreButton(button) &&
             x >= box.left - 8 && x <= box.right + 8 && y >= box.top - 8 && y <= box.bottom + 8;
    }) || null;
  }

  // For the diagnosis FoX keeps for itself (never written into Flow's page): an element as its tag
  // and attributes plus a few words of its text, and a small tree of a card.
  const outline = el => '<' + el.tagName.toLowerCase() + [...el.attributes].filter(a => a.name !== 'style' && a.name !== 'src')
    .map(a => ' ' + a.name + '="' + a.value.slice(0, 70) + '"').join('') + '>' + (el.disabled ? ' [disabled property]' : '') + ' ' + labelOf(el).slice(0, 40);
  function outlineTree(root, maxNodes) {
    const lines = [];
    const walk = (el, depth) => {
      if (lines.length >= maxNodes || depth > 6) return;
      lines.push('  '.repeat(depth) + outline(el).slice(0, 230));
      for (const child of el.children) walk(child, depth + 1);
    };
    walk(root, 0);
    return lines;
  }

  // For the log, when FoX cannot find its way: what a control says (never shown to Flow).
  const describe = el => ((el.getAttribute('aria-label') || '') + '|' + (el.textContent || '').replace(/\s+/g, ' ').trim()).slice(0, 40);
  function buttonsNear(tile, img) {
    const box = img.getBoundingClientRect();
    const near = [...document.querySelectorAll('button, [role="button"]')].filter(visible).filter(button => {
      const r = button.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return x >= box.left - 8 && x <= box.right + 8 && y >= box.top - 8 && y <= box.bottom + 8;
    });
    return 'buttons on the card: ' + (near.slice(0, 6).map(describe).join(' ; ') || 'none') + ' (in its tile: ' + tile.querySelectorAll('button, [role="button"]').length + ')';
  }

  function isDownloadItem(item) {
    const icons = iconNames(item);
    return icons.includes('download') || icons.includes('file_download') || DOWNLOAD_WORD_RE.test(labelOf(item));
  }

  // "2K Upscaled" → "2K", "1080p Upscaled" → "1080p", "270p GIF" → "270p" (same rule as naming.js).
  function qualityOf(text) {
    const value = ' ' + String(text || '');
    const k = /(?:^|[^0-9a-z])([1248])\s?k(?![a-z0-9])/i.exec(value);
    if (k) return k[1] + 'K';
    const p = /(?:^|[^0-9a-z])(270|360|480|720|1080|1440|2160)\s?p(?![a-z0-9])/i.exec(value);
    return p ? p[1] + 'p' : '';
  }

  function describeQuality(item) {
    const labelEl = item.querySelector('.label');
    const captionEl = item.querySelector('.caption');
    const text = (item.textContent || '').replace(/\s+/g, ' ').trim();
    const label = qualityOf(labelEl ? labelEl.textContent : labelOf(item)) || qualityOf(text);
    const credits = /(\d[\d.,]*)\s*credit/i.exec(text);
    return {
      el: item, label,
      caption: (captionEl ? captionEl.textContent : labelOf(item).replace(/^\s*([1248]\s?k|\d{3,4}\s?p)\s*/i, '')).replace(/\s+/g, ' ').trim().slice(0, 60),
      disabled: isDisabled(item),
      upsell: UPSELL_RE.test(text) || !!item.querySelector('a[href*="one.google.com"]'),
      credits: credits ? Number(credits[1].replace(/[.,]/g, '')) : 0
    };
  }

  function qualityItems(downloadItem) {
    const panel = panelOf(downloadItem);
    const pool = panel ? [...panel.querySelectorAll(MENU_ITEM_SEL)].filter(visible) : visibleMenuItems();
    const found = pool.filter(el => el !== downloadItem).map(describeQuality).filter(q => q.label);
    return found.length ? found : null;
  }

  const opensSubmenu = item => !!item.getAttribute('aria-haspopup') ||
    /submenu/i.test(String(item.className || '')) ||
    iconNames(item).some(n => n === 'chevron_right' || n === 'arrow_right' || n === 'navigate_next');

  async function closeMenus() {
    for (let i = 0; i < 3 && anyMenuOpen(); i++) {
      const escape = () => new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true });
      for (const target of [...document.querySelectorAll('[role="menu"]'), document.activeElement, document.body]) {
        if (target) target.dispatchEvent(escape());
      }
      await sleep(200);
      if (!anyMenuOpen()) break;
      // Flow's menus often ignore Escape; a click on the menu's own backdrop closes them. With a
      // dialog open only the menus' transparent backdrop is pressed, never the dialog's.
      const backdrops = visibleDialogs().length ? '.cdk-overlay-transparent-backdrop' : '.cdk-overlay-backdrop';
      document.querySelectorAll(backdrops).forEach(backdrop => backdrop.click());
      await sleep(200);
    }
    return !anyMenuOpen();
  }

  const visibleDialogs = () => [...document.querySelectorAll(DIALOG_SEL)].filter(visible);

  // Bring a picture's card on screen (Flow removes cards that are far from the screen).
  async function reveal(target, structured) {
    let img = findImage(target.id, structured);
    const scroller = findScroller(img || pictures(structured)[0] || null);
    if (!img && typeof target.top === 'number') {
      scroller.scrollTop = Math.max(0, target.top - 120);
      img = await waitFor(() => findImage(target.id, structured), 2500);
    }
    if (!img) {   // the grid moved since the scan: look through all of it
      const step = Math.max(200, Math.floor(scroller.clientHeight * 0.7));
      for (let y = 0; y <= scroller.scrollHeight && !img && !cancelled; y += step) {
        scroller.scrollTop = y;
        img = await waitFor(() => findImage(target.id, structured), 450);
      }
    }
    if (!img) return null;
    img.scrollIntoView({ block: 'center' });
    await sleep(180);
    return findImage(target.id, structured);
  }

  // One try: ⋮ → Download → the quality list. Leaves the menu open on success.
  async function openQualityList(target, structured) {
    const img = await reveal(target, structured);
    if (!img) return { code: 'gone' };
    const tile = tileOf(img);
    const box = img.getBoundingClientRect();
    const onTop = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    hover(tile); hover(img);
    if (onTop && onTop !== img && tile.contains(onTop)) hover(onTop);   // a layer Flow draws over the picture
    const more = await waitFor(() => findMoreButton(tile, img), 900);   // the ⋮ may exist only while hovered
    if (!more) return { code: 'no-more-button', retry: true, seen: buttonsNear(tile, img) };
    const before = new Set(visibleMenuItems());
    press(more);
    const opened = await waitFor(() => itemsOpenedBy(more, before), 3000);
    if (!opened) return { code: 'menu-did-not-open', retry: true, seen: 'pressed "' + describe(more) + '"; menus on the page: ' + document.querySelectorAll('[role="menu"]').length };
    const detail = { tile: outlineTree(tile, 28), more: outline(more), items: opened.slice(0, 12).map(outline) };
    const downloads = opened.filter(isDownloadItem);
    // several entries may carry a download icon: the one that opens a list of sizes is the one meant
    const download = downloads.find(opensSubmenu) || downloads.find(item => !isDisabled(item)) || downloads[0];
    if (!download) return { code: 'no-download-item', seen: 'menu: ' + opened.map(labelOf).slice(0, 8).join(' ; '), detail };
    detail.download = outline(download);
    hover(download);
    let qualities = await waitFor(() => qualityItems(download), opensSubmenu(download) ? 600 : 1200);
    if (!qualities && opensSubmenu(download)) {
      press(download);
      qualities = await waitFor(() => qualityItems(download), 2500);
      // "Download" was pressed to open its list and no list came: pressing it again could save
      // an unwanted file, so this counts as a failed try, never as "no quality list".
      if (!qualities && !isDisabled(download)) return { code: 'no-quality-list', retry: true, seen: 'after Download: ' + visibleMenuItems().map(labelOf).slice(0, 8).join(' ; '), detail };
    }
    // "Disabled" is believed only when the entry looks disabled AND nothing opened: a look alone
    // (a class name, an attribute) stopped FoX on 2026-12-04 although Flow offered 2K and 4K.
    if (!qualities && isDisabled(download)) return { code: 'download-disabled', seen: outline(download).slice(0, 200), detail };
    if (qualities) detail.sizes = qualities.map(q => outline(q.el));
    return { download, qualities, detail };
  }

  const publicQuality = q => ({ label: q.label, caption: q.caption, disabled: q.disabled, upsell: q.upsell, credits: q.credits });

  // request({ id, top, quality, structured, probe, maxCredits })
  //   probe: only read which qualities Flow offers for this picture or video; press nothing that downloads.
  //   else : press `quality`; Flow then hands the file to the browser.
  async function request(target) {
    if (busy) return { ok: false, code: 'busy' };
    busy = 'menu'; cancelled = false;
    try {
      const structured = target.structured !== false && pageIsStructured();
      let last = { code: 'menu-did-not-open' };
      for (let attempt = 0; attempt < 3 && !cancelled; attempt++) {
        await closeMenus();
        const step = await openQualityList(target, structured);
        if (step.code) {
          last = step;
          if (!step.retry) break;
          await sleep(350 * (attempt + 1));
          continue;
        }
        const offered = (step.qualities || []).map(publicQuality);
        if (target.probe) { await closeMenus(); return { ok: true, offered, direct: !step.qualities, detail: step.detail }; }
        if (!step.qualities) {   // this Flow has no quality list: "Download" saves the picture itself
          press(step.download);
          await sleep(400);
          await closeMenus();
          return { ok: true, direct: true, offered };
        }
        const wanted = step.qualities.find(q => q.label === qualityOf(target.quality));
        if (!wanted) { await closeMenus(); return { ok: false, code: 'not-offered', offered }; }
        if (wanted.disabled || wanted.upsell) { await closeMenus(); return { ok: false, code: 'not-available', offered }; }
        // Flow writes a price on this size and the user did not agree to (that much): press nothing.
        if (wanted.credits > (Number(target.maxCredits) || 0)) { await closeMenus(); return { ok: false, code: 'credits', credits: wanted.credits, offered }; }
        const dialogsBefore = new Set(visibleDialogs());
        press(wanted.el);
        const dialog = await waitFor(() => visibleDialogs().find(d => !dialogsBefore.has(d)), 1500);
        await closeMenus();
        if (dialog) {   // Flow asks something (credits, upgrade). FoX never answers such a question.
          const text = (dialog.innerText || dialog.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
          dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
          return { ok: false, code: 'dialog', text };
        }
        return { ok: true, label: wanted.label, caption: wanted.caption, credits: wanted.credits, offered };
      }
      await closeMenus();
      return { ok: false, code: last.code, seen: last.seen, detail: last.detail };
    } finally {
      busy = '';
    }
  }

  // Short messages Flow shows on top of the page ("Upscaling failed", "Image downloaded").
  function notices() {
    const texts = [];
    for (const el of document.querySelectorAll(NOTICE_SEL)) {
      if (!visible(el)) continue;
      const text = labelOf(el).slice(0, 240);
      if (text && text.length < 240 && !texts.includes(text)) texts.push(text);
    }
    return texts;
  }

  const state = () => ({ visible: document.visibilityState !== 'hidden', path: location.pathname, name: projectName(), busy });
  const cancel = () => { cancelled = true; return true; };

  window.__foxPage = Object.freeze({ scan, request, notices, state, cancel, census });
})();
