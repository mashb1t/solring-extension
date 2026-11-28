// Inject a "CommanderSalt" item into the deck page's purple nav bar (Playtest / Primer / Share /
// More / Buy). LIVE-VERIFY 2026-11-28: Moxfield's redesign dropped the old Advanced / EDHRecs /
// Tips links row; the nav bar is found via Playtest's stable data-testid, and the item copies
// the classes of the bar's own link items (hashed). Marked data-solring-root so the router's
// teardown removes it on navigation (re-injected per deck with the right md5).

import { el, registerDisposable } from './dom.js';

const CS_URL = (md5) => `https://commandersalt.com/details/deck/${md5}`;

function findNav() {
  const play = document.querySelector('a[data-testid="deck-menu-playtest"]');
  return play && play.closest('ul.navbar-nav');
}

export function installCommanderSaltLink(md5) {
  const tryInject = () => {
    if (document.querySelector('.solring-cs-link')) return true;
    const nav = findNav();
    const tmpl = nav && [...nav.querySelectorAll(':scope > li.nav-item > a[href]')].pop();
    if (!tmpl) return false;
    const [icon, label] = [tmpl.firstElementChild, tmpl.lastElementChild];
    const iconClass = icon ? icon.className.split(/\s+/).filter((c) => !/^fa/.test(c)).join(' ') : '';
    nav.appendChild(el('li', { class: 'nav-item', attrs: { 'data-solring-root': '' } }, [
      el('a', {
        class: `${tmpl.className} solring-cs-link`,
        attrs: { href: CS_URL(md5), target: '_blank', rel: 'noopener' },
      }, [
        el('span', { class: `fal fa-chart-bar ${iconClass}`, attrs: { 'aria-hidden': 'true' } }),
        el('span', { class: label ? label.className : '', text: 'CommanderSalt' }),
      ]),
    ]));
    return true;
  };
  if (tryInject()) return;
  const obs = new MutationObserver(() => { if (tryInject()) obs.disconnect(); });
  obs.observe(document.body, { childList: true, subtree: true });
  // Router drains this on nav so a fallback observer never outlives its deck page.
  registerDisposable(() => obs.disconnect());
}
