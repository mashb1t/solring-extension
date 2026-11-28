// Per-card CommanderSalt "Info" panel injected into Moxfield's card-detail modal
// (the overlay opened by clicking a card). Lists every per-card metric we hold
// (saltiness, category total, tags, bracket flags, power contribution, salt
// breakdown, synergy), reusing the deck panel's tile/bar/chip/flag design, re-fit
// for the narrow (~220px) sidebar with a fixed 2-up tile grid and stacked bar rows.
//
// CommanderSalt is keyed by md5(deck URL), so we only have per-card data while a
// deck is analyzed. Fields are read live via a getter. A bare /cards/ page with no
// deck shows nothing.

import { el, isDark, registerDisposable } from './dom.js';
import { num } from './format.js';
import { flagChips, tagChips } from './components.js';
import { prettifyStat } from './labels.js';
import { normName } from './render-cards.js';
import { readDeck, frontKey } from './moxfield-edit.js';
import { powerMark, saltMark, deckAvgPower } from './ratings.js';
import { onPrefChange } from './prefs.js';

const MODAL_SEL = '.modal.show';
// LIVE-VERIFY 2026-11-28: the reworked modal's left column (image, set line, buy buttons,
// other printings, links) has hashed class names, so it's found from the stable image wrapper
// via the Bootstrap utility wrapper around image + set line. The panel goes right below the
// buy buttons (the column's `.d-grid`), else at the column's end.
const IMG_SEL = '.deckview-image-wrapper';
function panelSlot(modal) {
  const img = modal.querySelector(IMG_SEL);
  const top = img && img.closest('.d-flex.flex-column');
  const col = top && top.parentElement;
  if (!col || !col.closest('.modal-content')) return null;
  return { col, buy: [...col.children].find((c) => c.matches('.d-grid')) || null };
}

let getFields = () => null;
let getOpts = () => ({});
let observer = null;
let raf = null;

// Match a card name to a per-card entry: try raw name, then normalized, then a
// DFC-tolerant scan (the cards map keys by full "Front // Back", normName strips it).
// Exported so the deck-page sidebar mirror can resolve the same way.
export function lookupCard(fields, name) {
  if (!fields || !fields.cards || !name) return null;
  const cards = fields.cards;
  const raw = name.toLowerCase().trim();
  if (cards[raw]) return cards[raw];
  const n = normName(name);
  if (cards[n]) return cards[n];
  for (const k of Object.keys(cards)) if (normName(k) === n) return cards[k];
  return null;
}

// value is a string (wrapped in .solring-num plus optional valueClass for color) or a
// prebuilt node. valueClass uses solring-tier-*, where 'a' is red for high salt or
// above-2x-average power. saltTier/powerTier live in ratings.js.
function tile(label, value, sub, valueClass) {
  const node = typeof value === 'string'
    ? el('span', { class: `solring-num${valueClass ? ` ${valueClass}` : ''}`, text: value })
    : value;
  return el('div', { class: 'solring-tile' }, [
    el('div', { class: 'solring-tile-label', text: label }),
    el('div', { class: 'solring-tile-value' }, [].concat(node)),
    sub ? el('div', { class: 'solring-tile-sub', text: sub }) : null,
  ]);
}

// Deck-wide totals (denominators for each card's "/ total") plus average power.
// Both use the deck's authoritative totals: power's scoring.total (powerScoreTotal)
// and salt's saltRating (fields.salt IS the deck total saltiness). Summed per-card
// values are a fallback for older cached decks. Exported for the sidebar mirror.
export function deckStats(fields) {
  const cards = (fields && fields.cards) || {};
  const ids = Object.keys(cards);
  let powerSum = 0;
  let saltSum = 0;
  for (const k of ids) { powerSum += cards[k].powerTotal || 0; saltSum += cards[k].salt || 0; }
  const powerTotal = (fields && fields.powerScoreTotal) || powerSum;
  const saltTotal = (fields && fields.salt) || saltSum;
  return { powerTotal, saltTotal, avgPower: deckAvgPower(cards, fields && fields.powerScoreTotal) };
}

const pct = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}% contribution` : 'contribution');

// Stacked bar row for the narrow column: label and value on one line, full-width bar below.
function stackRow(label, valText, pct) {
  const fill = el('span', { style: `width:${Math.max(0, Math.min(100, pct))}%` });
  return el('div', { class: 'solring-cm-row' }, [
    el('div', { class: 'solring-cm-row-head' }, [
      el('span', { class: 'solring-pl-label', text: label }),
      el('span', { class: 'solring-pl-val', text: valText }),
    ]),
    el('span', { class: 'solring-pl-bar' }, [fill]),
  ]);
}

function sectionBlock(title, children, headSuffix) {
  const head = el('div', { class: 'solring-pl-h' }, headSuffix ? [title, headSuffix] : [title]);
  return el('div', { class: 'solring-cm-section' }, [head, ...children]);
}

// A small "down" caret on a section header marking its list as sorted by weight, high to low.
function sortDownCaret() {
  return el('span', {
    class: 'solring-sort-caret',
    attrs: { title: 'sorted by weight (high → low)', 'aria-hidden': 'true' },
    text: '↓',
  });
}

function chips(items, cls) {
  return el('div', { class: 'solring-cm-chips' }, items.map((t) => el('span', { class: cls, text: t })));
}

// ---- hover preview: show a synergy anchor's exact deck print on hover ----
// A single body-level fixed popover (escapes the panel's overflow:hidden) driven by
// delegated hover. The image loads only on first hover. Installed once, lazily.
// The deck's SELECTED printing per card (front-face key → Moxfield image URL). The
// synthesized card-<id> deck-print URL respects the chosen printing for single-faced cards
// but 404s for double-faced fronts (Moxfield serves card-face-<frontFaceId> instead), so a
// DFC would fall back to CommanderSalt's DEFAULT print — wrong art when the deck picked an
// alternate. readDeck's cardImages already resolves the face URL, so prime it once per deck
// and prefer it on hover. Public GET (no token); fail-silent.
let moxPrints = null;
let moxPrimed = null;
function primeMoxPrints() {
  const id = (location.pathname.match(/\/decks\/([A-Za-z0-9_-]+)/) || [])[1];
  if (!id || moxPrimed === id) return;
  moxPrimed = id;
  readDeck(id).then((d) => {
    const m = {};
    for (const b of Object.values(d.boards || {})) for (const [k, c] of Object.entries(b)) if (c.image) m[k] = c.image;
    moxPrints = m;
  }).catch(() => {});
}

let hoverPop = null;
let hoverInstalled = false;
// Hover/click targets: Solring's card-ref chips, plus any element marked data-solring-card
// (the Guided Deck Builder's tile art/name), which carries the card name in that attribute.
const HOVER_SEL = '.solring-syn-chip[data-img], [data-solring-card][data-img]';
const CHIP_SEL = '.solring-syn-chip[data-href], .solring-syn-chip[data-resolve], [data-solring-card][data-href], [data-solring-card][data-resolve]';
const hidePop = () => { if (hoverPop) hoverPop.classList.remove('solring-cardpop-show'); };

// Show the shared .solring-cardpop for a hover target (its data-img / data-solring-card). Placement:
// above the anchor (below when there's no room) by default; data-pop="left" puts it to the LEFT of
// the anchor's dialog (`.modal-dialog`, else the anchor), vertically centred on the anchor, flipped
// to the right when there's no room on the left. Always clamped into the viewport.
function showPop(chip) {
  if (!hoverPop) {
    hoverPop = el('div', { class: 'solring-cardpop', attrs: { 'aria-hidden': 'true' } }, [el('img', { attrs: { alt: '' } })]);
    document.body.appendChild(hoverPop);
  }
  const img = hoverPop.querySelector('img');
  // Prefer the deck's selected printing (correct DFC face URL) when we have it; else the
  // synthesized deck-print URL, with the CommanderSalt default print as the 404 fallback.
  const mox = moxPrints && moxPrints[frontKey(chip.dataset.solringCard || chip.textContent || '')];
  const primary = mox || chip.dataset.img;
  const fallback = chip.dataset.imgCs; // CommanderSalt print, used if the deck print 404s (e.g. DFCs)
  if (img.getAttribute('src') !== primary) {
    // The synthesized deck-print URL (card-<id>-normal.webp) doesn't exist for
    // double-faced cards (Moxfield serves card-face-<faceId>-... instead). On error,
    // promote the CommanderSalt fallback so we don't retry the dead URL on every hover.
    img.onerror = fallback ? () => { img.onerror = null; chip.dataset.img = fallback; img.setAttribute('src', fallback); } : null;
    img.setAttribute('src', primary);
  }
  hoverPop.classList.add('solring-cardpop-show');
  const r = chip.getBoundingClientRect();
  const pw = hoverPop.offsetWidth || 251;
  const ph = hoverPop.offsetHeight || 351;
  const clampX = (x) => Math.max(4, Math.min(x, window.innerWidth - pw - 4));
  if (chip.dataset.pop === 'left') {
    const box = (chip.closest('.modal-dialog') || chip).getBoundingClientRect();
    const left = box.left - pw - 12 >= 4 ? box.left - pw - 12 : box.right + 12;
    hoverPop.style.left = `${clampX(left)}px`;
    hoverPop.style.top = `${Math.max(4, Math.min(r.top + r.height / 2 - ph / 2, window.innerHeight - ph - 4))}px`;
    return;
  }
  const top = r.top - ph - 8 >= 4 ? r.top - ph - 8 : Math.min(r.bottom + 8, window.innerHeight - ph - 4);
  hoverPop.style.left = `${clampX(r.left)}px`;
  hoverPop.style.top = `${Math.max(4, top)}px`;
}

function installCardHover() {
  if (hoverInstalled) return;
  hoverInstalled = true;
  const hide = hidePop;
  // All delegated listeners use CAPTURE: inside Moxfield's card modal an ancestor
  // calls stopPropagation() on mouseover/click, so a bubble-phase document listener
  // never fires there (it does on the deck sidebar). Capture runs before any
  // descendant can stop it. Verified live: bubble=0, capture=1 in the modal.
  document.addEventListener('mouseover', (e) => {
    const chip = e.target.closest && e.target.closest(HOVER_SEL);
    if (chip) showPop(chip);
  }, true);
  document.addEventListener('mouseout', (e) => {
    if (e.target.closest && e.target.closest(HOVER_SEL)) hide();
  }, true);
  document.addEventListener('scroll', hide, true);
  // Click (or Enter/Space) opens Moxfield's card view for the chip's card. We click
  // the live on-page link so React Router handles it (modal overlay), falling back
  // to a plain navigation if the row was unmounted.
  const open = (chip) => {
    hide();
    // A card not in the deck (a near-miss combo's missing piece) has no on-page link to
    // click; resolve its name to Moxfield's card view and open it in a new tab. Scryfall is
    // the fallback if resolution fails.
    if (chip.dataset.resolve) { openMoxCard(chip.dataset.resolve, chip.dataset.fallback); return; }
    const href = chip.dataset.href;
    if (!href) return;
    if (/^https?:/i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
    // Relative hrefs are Moxfield deck-row links: click the live one so React opens the overlay.
    const live = document.querySelector(`a.table-deck-row-link[href="${href}"]`) || document.querySelector(`a[href="${href}"]`);
    if (live) live.click(); else location.assign(href);
  };
  document.addEventListener('click', (e) => {
    const chip = e.target.closest && e.target.closest(CHIP_SEL);
    if (!chip) return;
    e.preventDefault();
    open(chip);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const chip = e.target.closest && e.target.closest(CHIP_SEL);
    if (!chip) return;
    e.preventDefault();
    open(chip);
  }, true);
}

// Open Moxfield's card view for a card NOT in the deck (a near-miss combo's missing piece)
// in a new tab, so the user keeps their deck. Resolve the name to Moxfield's card id via its
// public search API. The tab is opened synchronously (about:blank) to keep the click's user
// gesture, then redirected once the async lookup resolves — otherwise a popup blocker would
// stop the post-await window.open. Falls back to `fallback` (Scryfall) if the lookup fails.
// Session-cached by name.
const moxCardPath = new Map();
async function openMoxCard(name, fallback) {
  const win = window.open('about:blank', '_blank');
  if (win) win.opener = null; // sever the opener (about:blank is same-origin, so this works)
  let path = moxCardPath.get(normName(name));
  if (!path) {
    try {
      const r = await fetch(`https://api2.moxfield.com/v2/cards/search?q=${encodeURIComponent(name)}`, { headers: { accept: 'application/json' } });
      if (r.ok) {
        const data = ((await r.json()) || {}).data || [];
        const key = name.toLowerCase();
        // Exact match, tolerating that Moxfield names DFCs "front // back" but combos use the front face.
        const card = data.find((c) => c && c.name && (c.name.toLowerCase() === key || c.name.toLowerCase().split(' // ')[0] === key)) || data[0];
        if (card && card.id) { path = `/cards/${card.id}`; moxCardPath.set(normName(name), path); }
      }
    } catch { /* fall through to fallback */ }
  }
  const url = path ? `https://moxfield.com${path}` : fallback;
  if (win) { if (url) win.location.href = url; else win.close(); }
  else if (url) window.open(url, '_blank', 'noopener'); // popup was blocked; try a direct open
}

// Map decklist rows to normalized name to { img, href }. A card's id in its
// /cards/<id>- link is printing-specific, so `img` is the deck's SELECTED art
// (CommanderSalt's imageUri is only a default print, used as a fallback). `href`
// is the on-page card link we click to open Moxfield's card view.
function deckPrintMap() {
  const map = {};
  for (const link of document.querySelectorAll('a.table-deck-row-link[href^="/cards/"]')) {
    const href = link.getAttribute('href') || '';
    const m = href.match(/\/cards\/([^/-]+)-/);
    if (!m) continue;
    const parts = [...link.querySelectorAll('.underline')].map((s) => s.textContent).join('');
    const name = normName(parts || link.textContent || '');
    if (name && !(name in map)) map[name] = { img: `https://assets.moxfield.net/cards/card-${m[1]}-normal.webp`, href };
  }
  return map;
}

// Hover-only preview attrs (no click-to-open: the element keeps its own click, e.g. the picker's
// commander rows select on click) positioned LEFT of the element's dialog. Focus → cardPopFocus.
export function cardPopAttrs(name, image) {
  installCardHover();
  return image ? { 'data-solring-card': name, 'data-img': image, 'data-pop': 'left' } : {};
}
/** Keyboard focus on a cardPopAttrs element: show / hide the same preview. */
export const cardPopFocus = (node, on) => { if (on && node && node.dataset && node.dataset.img) showPop(node); else hidePop(); };

// Attributes that give any element (a builder tile's art or name) the card-ref hover preview
// and click-to-open behavior, without the chip styling: the deck's print + row link when the
// card is on the page, else the supplied image and open-by-name. `focus: false` skips the
// link role/tabindex (for decorative duplicates of an already-focusable ref).
export function cardHoverAttrs(name, image, { focus = true } = {}) {
  installCardHover();
  primeMoxPrints();
  const hit = deckPrintMap()[normName(name)];
  const attrs = { 'data-solring-card': name };
  const primary = (hit && hit.img) || image;
  if (primary) attrs['data-img'] = primary;
  if (hit && hit.img && image && image !== hit.img) attrs['data-img-cs'] = image;
  if (hit && hit.href) attrs['data-href'] = hit.href; else attrs['data-resolve'] = name;
  if (focus) { attrs.role = 'link'; attrs.tabindex = '0'; }
  return attrs;
}

// Build hoverable card-reference spans from [{name, image?}] (or plain name strings).
// Each previews the card's deck print on hover (the deck's selected art when the card is
// on the page, else the supplied image) and opens Moxfield's card view on click for
// cards in the deck. Exported so other panels (bracket-defining cards, combo pieces)
// reuse the same hover/click behavior. `opts.chip` gives pill style (synergy anchors),
// otherwise an inline card-name style for prose lists.
export function cardRefs(items, opts = {}) {
  installCardHover();
  primeMoxPrints();
  const prints = deckPrintMap();
  const cls = opts.chip ? 'solring-tag solring-syn-chip' : 'solring-syn-chip solring-cardname';
  return (items || []).map((it) => {
    const name = typeof it === 'string' ? it : it.name;
    const image = typeof it === 'string' ? null : it.image;
    const href = typeof it === 'string' ? null : it.href; // external fallback link (card not in deck)
    const resolve = typeof it === 'string' ? false : it.resolve; // open Moxfield's card view by name
    const hit = prints[normName(name)];
    const deckImg = hit && hit.img; // deck's selected art, else the supplied print
    const primary = deckImg || image;
    const attrs = {};
    if (primary) attrs['data-img'] = primary;
    // Keep the supplied (CommanderSalt) print as a fallback for when the synthesized
    // deck-print URL 404s (double-faced cards use a different, face-keyed URL).
    if (deckImg && image && image !== deckImg) attrs['data-img-cs'] = image;
    // Deck-row link (opens Moxfield's card overlay) when the card is on the page; else, if
    // asked to resolve, open Moxfield's card view by name (with an external fallback); else
    // just the external link if one was supplied.
    if (hit && hit.href) { attrs['data-href'] = hit.href; attrs.role = 'link'; attrs.tabindex = '0'; }
    else if (resolve) { attrs['data-resolve'] = name; if (href) attrs['data-fallback'] = href; attrs.role = 'link'; attrs.tabindex = '0'; }
    else if (href) { attrs['data-href'] = href; attrs.role = 'link'; attrs.tabindex = '0'; }
    return el('span', { class: cls, text: name, attrs });
  });
}

// Synergy anchor chips: scoreBias-ranked pills. Top SYN_VISIBLE shown, "+N more" reveals
// the rest (already capped upstream at SYN_ANCHOR_CAP).
const SYN_VISIBLE = 8;
function synChips(anchors) {
  const chips = cardRefs(anchors, { chip: true });
  const cont = el('div', { class: 'solring-cm-chips' });
  chips.forEach((chip, i) => {
    if (i >= SYN_VISIBLE) chip.classList.add('solring-syn-hidden');
    cont.append(chip);
  });
  const hidden = chips.length - SYN_VISIBLE;
  if (hidden > 0) {
    const more = el('button', { class: 'solring-syn-more', attrs: { type: 'button' }, text: `+${hidden} more` });
    more.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      cont.querySelectorAll('.solring-syn-hidden').forEach((n) => n.classList.remove('solring-syn-hidden'));
      more.remove();
    });
    cont.append(more);
  }
  return cont;
}

function bars(title, arr) {
  const max = Math.max(...arr.map((x) => x.score), 1);
  return sectionBlock(title, arr.map((x) => stackRow(prettifyStat(x.cat), num(x.score), (x.score / max) * 100)));
}

function buildBody(card, stats) {
  const body = el('div', { class: 'solring-panel-body' });

  // Power/salt get their own mark color above the configured threshold (decoupled
  // from the A-D grade ramp), otherwise the value is plain.
  const pm = powerMark(card.powerTotal, stats.avgPower, stats.powerThreshold) ? 'solring-mark-power' : null;
  const sm = saltMark(card.salt, stats.saltThreshold) ? 'solring-mark-salt' : null;
  // Each value shows the card's contribution next to the deck total ("19.6 / 789.8"),
  // mirroring the deck panel's "x / 10" tile. Only the card's number takes the color,
  // the "/ total" stays muted.
  const withTotal = (value, markCls, total) => el('span', { class: 'solring-num' }, [
    el('span', { class: markCls || undefined, text: value }),
    el('span', { class: 'solring-tile-total', text: ` / ${total}` }),
  ]);
  body.append(el('div', { class: 'solring-tiles' }, [
    tile('Power', withTotal(num(card.powerTotal), pm, num(stats.powerTotal)), pct(card.powerTotal, stats.powerTotal)),
    tile('Saltiness', withTotal(num(card.salt), sm, num(stats.saltTotal)), pct(card.salt, stats.saltTotal)),
  ]));

  // Tags and bracket flags share one "Tags" section: flag chips first, then tag chips.
  const tagItems = [...flagChips(card.flags), ...tagChips(card.tags)];
  if (tagItems.length) body.append(sectionBlock('Tags', [el('div', { class: 'solring-cm-chips' }, tagItems)]));
  if (card.power && card.power.length) body.append(bars('Power contribution', card.power));
  if (card.saltBreakdown && card.saltBreakdown.length) body.append(bars('Salt breakdown', card.saltBreakdown));

  const anchors = (card.combos && card.combos.anchors) || [];
  if (anchors.length || card.deckCombos) {
    const kids = [];
    // The cards this card synergizes with (CommanderSalt "outgoing impact"), then its
    // Commander Spellbook combo count. Chips preview the deck print on hover.
    if (anchors.length) kids.push(synChips(anchors));
    if (card.deckCombos) {
      kids.push(el('div', { class: 'solring-cm-note', text: `${card.deckCombos} combo${card.deckCombos === 1 ? '' : 's'} in this deck` }));
    }
    // The caret marks the chips as ranked by weight (only meaningful with 2+ partners).
    body.append(sectionBlock('Synergy', kids, anchors.length > 1 ? sortDownCaret() : null));
  }
  return body;
}

// Build the full panel for a card. Exported so the deck-page sidebar renders the
// identical layout/info as the card-detail modal.
export function buildPanel(card, key, stats) {
  const bar = el('div', { class: 'solring-panel-bar solring-cm-bar' }, [
    el('span', { class: 'solring-wordmark', text: 'Solring' }),
  ]);
  return el('div', {
    class: `solring-panel solring-open solring-card-modal${isDark() ? ' solring-dark' : ''}`,
    attrs: { 'data-card': key },
  }, [bar, buildBody(card, stats)]);
}

// Re-fit the panel to the currently shown card. Idempotent: if the panel already
// matches the visible card, it returns without touching the DOM, so our own
// insertion never re-triggers the observer into a rebuild loop.
function apply() {
  raf = null;
  const modal = [...document.querySelectorAll(MODAL_SEL)].pop();
  if (!modal) return;
  const slot = panelSlot(modal);
  if (!slot) return;
  const h1 = modal.querySelector('h1');
  const name = h1 ? h1.textContent.trim() : '';
  const key = normName(name);
  const existing = slot.col.querySelector(':scope > .solring-card-modal');
  const opts = getOpts();
  if (opts.cardPanelModal === false) { if (existing) existing.remove(); return; } // panel disabled
  if (existing && existing.getAttribute('data-card') === key) return; // already current
  const fields = getFields();
  const card = lookupCard(fields, name);
  if (existing) existing.remove();
  if (!card) return;
  const stats = { ...deckStats(fields), powerThreshold: opts.powerThreshold, saltThreshold: opts.saltThreshold };
  // Width is handled in CSS: `contain: inline-size` keeps our content from stretching the
  // column. See styles/solring.css.
  const panel = buildPanel(card, key, stats);
  if (slot.buy) slot.buy.after(panel); else slot.col.appendChild(panel);
}

function schedule() {
  if (raf) return;
  if (!document.querySelector(MODAL_SEL)) return; // cheap early-out: no modal open
  raf = requestAnimationFrame(() => {
    try { apply(); } catch (e) { console.warn('[solring] card-modal', e); }
  });
}

/** Install the modal observer once. `fieldsGetter` returns the live deck fields
    (or null when no deck is analyzed). `optsGetter` returns the live options. */
export function installCardModal(fieldsGetter, optsGetter) {
  getFields = fieldsGetter || (() => null);
  if (optsGetter) getOpts = optsGetter;
  if (observer) return;
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true });
  // Re-apply on toggle/threshold change. The owner's options getter refreshes after its own async
  // storage read, so re-run once more after it has landed (an immediate pass alone can read stale opts).
  const offPref = onPrefChange((which) => { if (which === 'options') { schedule(); setTimeout(schedule, 120); } });
  // Router drains this on nav: disconnect the body observer, drop the prefs listener,
  // and null the once-guard so a later deck re-installs cleanly.
  registerDisposable(() => { if (observer) observer.disconnect(); offPref(); observer = null; });
}
