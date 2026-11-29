// EDHREC "cuts" tab on Moxfield's /decks/{id}/recommendations page. Moxfield's native tab
// shows cards to ADD; this adds a second view showing cards to CUT (EDHREC recs `outRecs` — the
// deck's own cards ranked by cut-worthiness), which Moxfield never surfaces. Both views show the
// EDHREC recommendation score (inRecs for adds, outRecs for cuts). Cut cards clone a live
// Moxfield recommendation card for identical grid/styling; a grey "−" button removes the card
// from the deck via moxfield-edit.js (authenticated with the page's own token). Read-only until
// the user clicks the minus.
//
// Note: clicking a cut card opens the full card page (a link), not Moxfield's in-page card modal
// — that modal is Moxfield-internal React state (no URL), so it can't be triggered for an
// injected card.

import { el, registerDisposable } from './dom.js';
import { getOptions, getCardPrefs, getCardSortView, onPrefChange } from './prefs.js';
import { cutRecs, positiveCuts } from './sources/edhrec-recs.js';
import { readDeck, frontKey, hasToken, setCardQuantity, removeCard } from './moxfield-edit.js';
import { deckMd5, canonicalDeckUrl } from './md5.js';
import { getDeck, getEnrichment, getRecs, getBuildData } from './messaging.js';
import { comboBreakers, dropCombosWith } from './combo-breakers.js';
import { cutsViewAction, cutsCount } from './cuts-view.js';
import { breakerBadge, closeBreakerPop, confirmRemove, cancelBreakerConfirm } from './combo-breaker-ui.js';
import { annotate } from './render-cards.js';
import { installCustomizeViewToggles } from './customize-view.js';
import { installCardSidebar } from './render-card-sidebar.js';
import { installCardModal } from './render-card-modal.js';

// The recommendations route carries a suffix that moxfield.parseDeckId (anchored on /decks/{id}$)
// rejects, so match + extract the public id here.
const recoMatch = () => /^\/decks\/([A-Za-z0-9_-]+)\/recommendations\/?$/.exec(location.pathname);
const isRecoRoute = () => !!recoMatch();

let installed = false;
let restoreFoundLine = null; // puts Moxfield's own "We found N recommendations" line back

export function teardownRecommendations() {
  installed = false;
  closeBreakerPop();
  cancelBreakerConfirm(); // an open combo-breaker confirm resolves as Cancel
  if (restoreFoundLine) { try { restoreFoundLine(); } catch { /* never throw into the page */ } restoreFoundLine = null; }
  document.querySelectorAll('.solring-cuts-tabs, .solring-cuts-view, .solring-autosave, .solring-score-badge, .solring-breaker-pop, .solring-breaker-confirm').forEach((n) => n.remove());
  document.querySelectorAll('[data-solring-recohidden]').forEach((n) => { n.style.display = ''; n.removeAttribute('data-solring-recohidden'); });
}

export async function installRecommendations({ waitFor }) {
  if (installed || !isRecoRoute()) return;
  const opts = await getOptions().catch(() => ({}));
  if (opts.sources && opts.sources.edhrec === false) return; // gated on the EDHREC source
  const m = recoMatch();
  const publicId = m && m[1];
  if (!publicId) return;

  if (opts.cutsEnabled === false) {
    // Cuts tab off: no tab, no "−" edit buttons. The Deck Preview still mirrors the deck view's
    // per-card columns (that is CommanderSalt data, not the cuts feature).
    installed = true;
    registerDisposable(teardownRecommendations);
    annotatePreview(publicId);
    installCustomizeViewToggles();
    return;
  }

  const firstCard = await waitFor('.decklist-card');
  if (!firstCard || !isRecoRoute()) return;
  const cell = firstCard.closest('[class*="col"]') || firstCard.parentElement;
  const grid = cell.parentElement; // Moxfield's row of recommendation cells
  if (!grid || grid.querySelector('.solring-cuts-tabs')) return;
  installed = true;
  const template = cell;

  const cutsView = el('div', { class: 'solring-cuts-view', attrs: { hidden: '' } });
  const tabAdd = mkTab('Recommended', true);
  const tabCut = mkTab('Cuts', false);
  const tabs = el('div', { class: 'solring-cuts-tabs' }, [tabAdd, tabCut]);
  // Place the tabs top-right in the "We found N recommendations" row, before the card-type select
  // and Moxfield's list/grid toggle (LIVE-VERIFY 2026-11-28 redesign). Fall back to above the grid.
  const typeSelect = document.querySelector('[data-testid="deck-recommendations-filter-type-select"]');
  if (typeSelect && typeSelect.parentElement) typeSelect.parentElement.insertBefore(tabs, typeSelect);
  else grid.parentElement.insertBefore(tabs, grid);
  grid.parentElement.insertBefore(cutsView, grid.nextSibling);
  registerDisposable(teardownRecommendations);

  // Moxfield's "We found N recommendations from edhrec.com." header line — reword it for the Cuts
  // tab (same <p>, count in <strong>, edhrec.com kept as the original link), restore for Recommended.
  const foundLine = [...document.querySelectorAll('.text-muted')].find((e) => /We found .*recommendations from edhrec/i.test(e.textContent || ''));
  const foundOrig = foundLine ? foundLine.innerHTML : null;
  const foundLink = foundLine ? foundLine.querySelector('a') : null;
  // Teardown (nav, or Cuts turned off live while the Cuts tab shows) must not leave our wording behind.
  if (foundLine && foundOrig != null) restoreFoundLine = () => { if (foundLine.isConnected) foundLine.innerHTML = foundOrig; };

  // The tabs work at once; the cuts load below. `cuts` stays null until then: an early Cuts click
  // shows "Loading cuts…" and the grid renders when the data lands (cuts-view.cutsViewAction).
  // `allCuts` = every EDHREC cut still in the deck; `cuts` = the shown ones (options.cutsPositiveOnly
  // drops score ≤ 0). Removed cards are flagged (`removed`) so a live option toggle re-derives `cuts`
  // without bringing them back.
  let allCuts = null;
  let cuts = null;
  let positiveOnly = opts.cutsPositiveOnly !== false;
  const deriveCuts = () => { cuts = allCuts && positiveCuts(allCuts.filter((c) => !c.removed), positiveOnly); };
  let cutsRendered = false;
  let showingCuts = false;
  const ctx = { publicId, editId: null, breakers: new Map(), view: cutsView, onRemoved: null };
  const reword = () => {
    if (!foundLine) return;
    if (showingCuts && cuts) {
      foundLine.replaceChildren(
        document.createTextNode('We found '),
        el('strong', { text: String(cutsCount(cuts)) }),
        document.createTextNode(' recommended cuts from '),
        foundLink ? foundLink.cloneNode(true) : document.createTextNode('edhrec.com'),
        document.createTextNode(' (least-played in this commander’s decks first).'),
      );
    } else if (foundOrig != null) {
      foundLine.innerHTML = foundOrig;
    }
  };
  const syncCuts = () => {
    const action = cutsViewAction({ active: showingCuts, cuts, rendered: cutsRendered });
    if (action === 'loading' && !cutsView.querySelector('.solring-cuts-loading')) {
      cutsView.replaceChildren(el('div', { class: 'solring-cuts-status solring-cuts-loading', text: 'Loading cuts…' }));
    } else if (action === 'render') {
      cutsRendered = true;
      renderCuts(cutsView, template, grid.className, cuts, ctx, positiveOnly && allCuts.some((c) => !c.removed));
    }
  };
  const show = (showCuts) => {
    showingCuts = showCuts;
    tabAdd.classList.toggle('active', !showCuts);
    tabCut.classList.toggle('active', showCuts);
    grid.style.display = showCuts ? 'none' : '';
    if (showCuts) grid.setAttribute('data-solring-recohidden', '1'); else grid.removeAttribute('data-solring-recohidden');
    if (showCuts) cutsView.removeAttribute('hidden'); else cutsView.setAttribute('hidden', '');
    reword();
    syncCuts();
  };
  tabAdd.addEventListener('click', () => show(false));
  tabCut.addEventListener('click', () => show(true));

  // Load EDHREC recs once (used by both tabs): deck read → recs POST.
  const deck = await readDeck(publicId).catch(() => null);
  if (!installed || !isRecoRoute()) return; // torn down (nav) while reading
  ctx.editId = deck && deck.editId;
  // Combo breakers: cut cards that are pieces of a combo the deck already has. Loads alongside
  // the recs (never blocks the tabs); cells rendered before it lands get their badge when it does.
  if (deck && !(opts.sources && opts.sources.spellbook === false)) ctx.breakersReady = loadBreakers(deck, ctx);
  const json = deck ? await getRecs(deck.commanders, Object.values(deck.boards.mainboard).map((e) => e.name)).catch(() => null) : null;
  if (!installed || !isRecoRoute()) return;
  const inScore = new Map();
  for (const r of (json && json.inRecs) || []) if (r && r.name && typeof r.score === 'number') inScore.set(frontKey(r.name), r.score);
  allCuts = deck
    ? cutRecs(json, Infinity).map((r) => { const e = deck.boards.mainboard[frontKey(r.name)]; return e ? { ...e, score: r.score } : null; }).filter(Boolean)
    : [];
  deriveCuts();
  ctx.onRemoved = () => { if (showingCuts) reword(); }; // "We found N" drops the removed card
  // Live "Only suggest cards with a cut score above 0": re-derive, re-word, re-render (now if the
  // Cuts tab shows, else on its next open).
  const offCutsPref = onPrefChange(async (which) => {
    if (which !== 'options' || !installed) return;
    const o = await getOptions().catch(() => null);
    if (!o || (o.cutsPositiveOnly !== false) === positiveOnly) return;
    positiveOnly = o.cutsPositiveOnly !== false;
    deriveCuts();
    cutsRendered = false;
    closeBreakerPop();
    cancelBreakerConfirm(); // an open confirm's cell is about to be re-rendered away
    reword();
    syncCuts();
  });
  registerDisposable(offCutsPref);

  if (inScore.size) annotateAdds(grid, inScore); // stamp the native "add" cards with their score
  if (showingCuts) reword(); // a Cuts tab opened while loading gets its count line… (never touch Moxfield's line otherwise)
  syncCuts(); // …and its grid (or the empty-state message) now

  annotatePreview(publicId); // mirror the deck view's per-card Solring columns onto the Deck Preview
  installCustomizeViewToggles(); // add the Solring "Include Extra Data" toggles to the preview's Customize View
}

// Show the same per-card Solring columns (Power / Salt / Synergy / Tags / EDHREC%, per the user's
// Customize-View prefs) on the Deck Preview list that the deck view shows. The preview rows use
// the same `a.table-deck-row-link` markup annotate() targets, so once we have the deck's
// CommanderSalt analysis we just call annotate whenever the preview is expanded. No-op if the
// deck was never analyzed.
async function annotatePreview(publicId) {
  const md5 = deckMd5(canonicalDeckUrl(publicId));
  // Live options: the card panels read them through a getter and re-apply on change.
  let opts = await getOptions().catch(() => ({}));
  // Same read policy as the deck view: auto-analysis off = cache only, never a CommanderSalt GET
  // for an uncached deck; the cache lifetime marks older analyses stale.
  const maxAgeMs = opts.cacheLifetimeDays > 0 ? opts.cacheLifetimeDays * 86400000 : 0;
  const res = await getDeck(md5, { allowFetch: opts.autoFetch !== false, maxAgeMs }).catch(() => null);
  const fields = res && res.fields;
  if (!fields || !fields.cards) return;
  try { const e = await getEnrichment('edhrec', md5); if (e && e.inclusion) fields.edhrecInclusion = e.inclusion; } catch { /* EDHREC% column stays blank */ }

  // Card-detail panel (power / saltiness / tags / synergy) below the Deck Preview's card image —
  // the preview uses the same aside.deckview-image-container the deck-view sidebar anchors on.
  installCardSidebar(() => fields, () => opts); // panel below the preview image
  installCardModal(() => fields, () => opts);   // Solring Info panel inside the card-detail modal

  let obs = null, timer = null;
  const apply = async () => {
    if (!document.querySelector('.deck-preview.expanded')) return; // only when the preview list is shown
    const [prefs, cardSort] = await Promise.all([getCardPrefs(), getCardSortView()]);
    if (obs) obs.disconnect(); // annotate() clears+re-adds nodes — don't let that retrigger us
    try { annotate(fields, prefs, opts, cardSort); } finally { if (obs) obs.observe(document.body, { childList: true, subtree: true }); }
  };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(apply, 150); };
  obs = new MutationObserver(schedule);
  obs.observe(document.body, { childList: true, subtree: true });
  // Column-label clicks cycle the card-sort pref → re-annotate immediately (don't wait on the
  // debounced DOM observer, which made sorting feel unresponsive).
  // Options (thresholds, panel toggles) refresh the shared snapshot, then re-mark the rows.
  const offPref = onPrefChange(async (which) => {
    if (which === 'card') apply();
    if (which === 'options') { opts = await getOptions().catch(() => opts); apply(); }
  });
  registerDisposable(() => { if (obs) obs.disconnect(); clearTimeout(timer); offPref(); });
  schedule();
}

// Open Moxfield's native card modal for a deck card by clicking its link in the "Deck Preview"
// panel (whose links open the modal in-page, no URL change). The panel renders its links only
// when expanded, so expand it first, then click once the link appears. Returns true if it took
// over the click (so the caller preventDefaults); false if no preview panel exists (navigate).
function openCardPreview(cardId) {
  const dp = document.querySelector('.deck-preview');
  if (!dp) return false;
  const sel = `a[href^="/cards/${cardId}-"], a[href="/cards/${cardId}"]`;
  const bar = dp.querySelector('a');
  const wasExpanded = dp.classList.contains('expanded');
  // Collapse again afterwards only if WE expanded it (leave it alone if the user had it open).
  // Re-query live nodes — the panel re-renders when the modal toggles, so captured refs go stale.
  const collapse = () => {
    if (wasExpanded) return;
    const live = document.querySelector('.deck-preview');
    if (live && live.classList.contains('expanded')) { const b = live.querySelector('a'); if (b) b.click(); }
  };
  // Collapsing while the modal is open dismisses it (counts as an outside click), so wait until
  // the modal has opened AND been closed, then collapse.
  const collapseWhenModalCloses = () => {
    let sawModal = false, ticks = 0;
    const t = setInterval(() => {
      const open = !!document.querySelector('.modal.show');
      if (open) sawModal = true;
      if (sawModal && !open) { clearInterval(t); collapse(); }
      else if (++ticks > 1200) clearInterval(t); // ~2min safety cap
    }, 100);
  };
  const existing = dp.querySelector(sel);
  if (existing) { existing.click(); return true; }
  if (bar && !wasExpanded) bar.click(); // expand so the card links render
  let tries = 0;
  const timer = setInterval(() => {
    const link = dp.querySelector(sel);
    if (link) { clearInterval(timer); link.click(); collapseWhenModalCloses(); }
    else if (++tries > 25) { clearInterval(timer); collapse(); }
  }, 100);
  return true;
}

function mkTab(label, active) {
  return el('button', { class: `solring-cuts-tab${active ? ' active' : ''}`, attrs: { type: 'button' }, text: label });
}

// A small corner badge with the EDHREC recommendation score.
function scoreBadge(score) {
  const b = el('span', { class: 'badge solring-score-badge', text: score == null ? '—' : String(score) });
  b.title = 'EDHREC recommendation score';
  return b;
}

// Stamp Moxfield's native recommendation ("add") cards with their EDHREC score. Runs now and on
// re-render (Moxfield lazily rebuilds the grid); the observer is paused during its own writes so
// appending a badge can't re-trigger it.
function annotateAdds(grid, inScore) {
  let obs;
  const stamp = () => {
    if (obs) obs.disconnect();
    for (const card of grid.querySelectorAll('.decklist-card')) {
      if (card.querySelector('.solring-score-badge')) continue;
      const nameEl = card.querySelector('.decklist-card-phantomsearch');
      const s = nameEl && inScore.get(frontKey(nameEl.textContent || ''));
      if (s == null) continue;
      const visual = card.querySelector('.img-card-visual') || card;
      visual.style.position = visual.style.position || 'relative';
      visual.appendChild(scoreBadge(s));
    }
    if (obs) obs.observe(grid, { childList: true, subtree: true });
  };
  stamp();
  obs = new MutationObserver(stamp);
  obs.observe(grid, { childList: true, subtree: true });
  registerDisposable(() => obs.disconnect());
}

// `filtered`: cuts exist but options.cutsPositiveOnly hid them all (empty state says so).
function renderCuts(view, template, gridClass, cuts, ctx, filtered = false) {
  // Empty state keeps a header + message; when there ARE cuts the reworded Moxfield header line
  // (“We found N recommended cuts …”) already labels the section, so render just the grid.
  if (!cuts.length) {
    view.replaceChildren(
      el('div', { class: 'solring-cuts-head' }, [el('div', { class: 'solring-cuts-title', text: 'EDHREC suggested cuts' })]),
      el('div', { class: 'solring-cuts-status', text: filtered
        ? 'No cut suggestions with a cut score above 0. Turn off “Only suggest cards with a cut score above 0” in Solring Options to see all.'
        : 'No cut suggestions (could not read the deck or EDHREC returned none).' }),
    );
    return;
  }
  const gridEl = el('div', { class: gridClass }); // same grid classes as Moxfield's recommendation row
  for (const cut of cuts) gridEl.append(buildCutCard(template, cut, ctx));
  view.replaceChildren(gridEl);
}

// Clone a live Moxfield recommendation card for identical styling; keep its image + name, drop
// the price/buy footer and Options, repurpose Moxfield's own "+" add button into a grey "−"
// remove button (so it looks/positions exactly like the native control), and add the score badge.
function buildCutCard(template, cut, ctx) {
  const cell = template.cloneNode(true);
  cell.classList.add('solring-cut-cell');
  cell.setAttribute('data-solring-cut', frontKey(cut.name));
  const card = cell.querySelector('.decklist-card') || cell;
  const ph = card.querySelector('.decklist-card-phantomsearch');
  if (ph) ph.textContent = cut.name;
  const a = card.querySelector('a[href^="/cards/"]');
  if (a) {
    a.setAttribute('href', `/cards/${cut.cardId}`);
    // Open Moxfield's native card modal in-page (via the Deck Preview) instead of navigating to
    // the full card page. Ignore clicks that land on the minus control. Falls through to the
    // link's normal navigation if the preview isn't available.
    a.addEventListener('click', (e) => {
      if (e.target.closest && e.target.closest('.decklist-card-button')) return;
      if (openCardPreview(cut.cardId)) e.preventDefault();
    });
  }
  const img = card.querySelector('img');
  if (img) { img.setAttribute('src', cut.image); img.setAttribute('alt', cut.name); img.removeAttribute('srcset'); }
  card.querySelectorAll('[id^="vsr-"]').forEach((n) => n.removeAttribute('id'));
  // Normalize Moxfield's cloned action overlay to a single "−" remove button, whatever it cloned
  // (a lone "+" add button, or a full "− [qty] +" stepper). Keep one Moxfield button for its exact
  // styling/size, swap its glyph to fa-minus, drop the input / extra buttons. Show a "×N" count
  // when the deck holds more than one copy.
  const overlay = card.querySelector('.decklist-card-button');
  const btn = overlay && (overlay.querySelector('.decklist-card-button-btn') || overlay.querySelector('button'));
  if (overlay && btn) {
    const svg = btn.querySelector('svg');
    if (svg) {
      svg.setAttribute('data-icon', 'minus');
      svg.classList.remove('fa-plus'); svg.classList.add('fa-minus');
      const path = svg.querySelector('path');
      if (path) path.setAttribute('d', 'M0 256c0-17.7 14.3-32 32-32l384 0c17.7 0 32 14.3 32 32s-14.3 32-32 32L32 288c-17.7 0-32-14.3-32-32z');
    }
    btn.classList.add('solring-cut-minus');
    // Match Moxfield's stepper "−" exactly: its minus button carries btn-outline-primary but NOT
    // decklist-card-button-btn (that's only on the "+").
    btn.classList.remove('fa-plus', 'decklist-card-button-btn');
    btn.setAttribute('title', `Remove ${cut.name} from the deck`);
    wireRemove(btn, cut, ctx, cell);
    const wrap = el('div', { class: 'd-inline-flex flex-row flex-nowrap gap-1 align-items-center' }, [btn]);
    if (cut.quantity > 1) wrap.append(el('span', { class: 'solring-cut-count', text: `×${cut.quantity}` }));
    overlay.replaceChildren(wrap); // discard the cloned input / second button
  } else if (overlay) {
    overlay.remove();
  }
  // Keep only the card's name + image block; drop the cloned price/buy footer and Options.
  for (const child of [...card.children]) {
    if (!child.querySelector('img') && !child.classList.contains('decklist-card-phantomsearch')) child.remove();
  }
  // The clone template is a native "add" card that annotateAdds may have already stamped with a
  // score badge — drop any inherited badge before adding this cut's own.
  cell.querySelectorAll('.solring-score-badge').forEach((b) => b.remove());
  const visual = card.querySelector('.img-card-visual') || card;
  visual.appendChild(scoreBadge(cut.score));
  if (cut.faces && cut.faces.length > 1) visual.appendChild(flipButton(img, cut.faces)); // MDFC face switch
  syncBreakerBadge(cell, ctx);
  return cell;
}

// Double-faced card switch — Moxfield's exact transform-button markup (img-card-flip circle with
// a fa-rotate glyph, centered over the art). Clicking it cycles the shown face.
function flipButton(img, faces) {
  let i = 0;
  const icon = el('span', { class: 'fas fa-rotate m-0 no-pointer-events', attrs: { 'aria-label': 'Transform' } });
  const btn = el('a', { class: 'cursor-pointer no-outline solring-cut-flip', attrs: { tabindex: '0', title: 'Flip card face' } }, [
    el('div', { class: 'img-card-flip doubleborder text-white' }, [icon]),
  ]);
  btn.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    i = (i + 1) % faces.length;
    img.setAttribute('src', faces[i]);
  });
  return btn;
}

// The minus: a direct edit via Moxfield's API (bearer token from moxfield-token.js). For a
// single copy → DELETE the card and drop the tile. For multiples → PUT the decremented quantity
// (like the native quantity control) and update the ×N count. No Deck Preview UI is driven.
function wireRemove(btn, cut, ctx, cell) {
  btn.addEventListener('click', async (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!hasToken()) { toast('Interact with Moxfield once so it authenticates, then retry.', true); return; }
    // Removing the last copy of a combo piece breaks the combo: confirm first. (A decrement
    // leaves a copy, so nothing breaks; non-combo cards remove straight away.) If the combo data
    // is still loading, wait for it briefly (never fails; capped so a slow API can't block).
    // In flight from the first click: a double-click while combo data loads can't send two edits.
    if (btn.disabled) return;
    cell.classList.add('solring-cut-busy'); btn.disabled = true;
    const idle = () => { cell.classList.remove('solring-cut-busy'); btn.disabled = false; };
    if (cut.quantity <= 1 && ctx.breakersReady) {
      let timer;
      await Promise.race([ctx.breakersReady, new Promise((r) => { timer = setTimeout(r, 1500); })]);
      clearTimeout(timer);
    }
    const combos = cut.quantity > 1 ? null : ctx.breakers.get(frontKey(cut.name));
    if (combos && combos.length && !(await confirmRemove(cut.name, combos, btn))) { idle(); if (btn.isConnected) btn.focus(); return; } // focus: the confirm's return-focus hit a disabled button
    try {
      if (cut.quantity > 1) {
        const next = cut.quantity - 1;
        await setCardQuantity(ctx.editId, 'mainboard', cut.cardId, next);
        cut.quantity = next;
        const count = cell.querySelector('.solring-cut-count');
        if (next > 1) { if (count) count.textContent = `×${next}`; } else if (count) count.remove();
        toast('Successfully removed one from main deck!');
        idle();
      } else {
        await removeCard(ctx.editId, 'mainboard', cut.cardId);
        toast('Successfully removed one from main deck!');
        cut.removed = true; // a live option toggle re-derives the list without it
        cell.remove();
        if (ctx.breakers.size) { dropCombosWith(ctx.breakers, cut.name); syncBreakerBadges(ctx); } // its partners no longer combo
        bumpCount(-1);
        if (ctx.onRemoved) ctx.onRemoved();
      }
    } catch (err) {
      idle();
      toast(`Couldn’t remove “${cut.name}” (${(err && err.message) || 'error'}).`, true);
    }
  });
}

// ---- Combo breakers ----

// Spellbook find-my-combos for the live deck (worker, cached under sbook:). Any failure → no map,
// no badges, no confirm (fail-silent).
async function loadBreakers(deck, ctx) {
  try {
    const main = Object.values(deck.boards.mainboard).map((e) => e.name);
    const res = await getBuildData({ op: 'combos', commanders: deck.commanders, cards: main });
    if (!res || !res.results || !installed || !isRecoRoute()) return;
    ctx.breakers = comboBreakers(res.results, [...(deck.commanders || []), ...main]);
    syncBreakerBadges(ctx);
  } catch { /* no combo data → no warnings */ }
}

function syncBreakerBadges(ctx) {
  if (!ctx.view || !ctx.view.isConnected) return;
  ctx.view.querySelectorAll('.solring-cut-cell[data-solring-cut]').forEach((cell) => syncBreakerBadge(cell, ctx));
  closeBreakerPop();
}

// Add / drop the red ⓘ on one cut cell to match ctx.breakers.
function syncBreakerBadge(cell, ctx) {
  const current = () => ctx.breakers.get(cell.getAttribute('data-solring-cut')) || [];
  const existing = cell.querySelector('.solring-breaker');
  if (!current().length) { if (existing) existing.remove(); return; }
  if (existing) return;
  const visual = cell.querySelector('.img-card-visual') || cell.querySelector('.decklist-card') || cell;
  visual.appendChild(breakerBadge(current));
}

function bumpCount(delta) {
  const t = document.querySelector('.solring-cuts-title');
  if (!t) return;
  const mm = /·\s*(\d+)/.exec(t.textContent);
  if (mm) t.textContent = t.textContent.replace(/·\s*\d+/, `· ${Math.max(0, Number(mm[1]) + delta)}`);
}

// Toast styled like Moxfield's own autosave notification (reuses the .autosave-notification
// class → fixed bottom-center, blue, z-index). That class rests at opacity:0, so we control the
// fade ourselves; errors get a red background + ⚠️.
let toastTimer = null, toastHide = null;
function toast(msg, isError) {
  let box = document.querySelector('.solring-autosave');
  if (!box) {
    box = el('div', { class: 'autosave-notification solring-autosave' });
    box.style.transition = 'opacity .2s'; box.style.opacity = '0';
    document.body.appendChild(box);
  }
  const inner = el('span');
  inner.append(el('span', { class: 'me-2', text: isError ? '⚠️' : '👍' }));
  inner.append(msg);
  box.replaceChildren(inner);
  box.style.background = isError ? '#b00020' : '';
  requestAnimationFrame(() => { box.style.opacity = '1'; });
  clearTimeout(toastTimer); clearTimeout(toastHide);
  toastTimer = setTimeout(() => { box.style.opacity = '0'; toastHide = setTimeout(() => box.remove(), 300); }, 2600);
}
