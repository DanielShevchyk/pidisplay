import { h } from '../../core/dom';
import { icon } from '../../core/icons';
import { defineWidget } from '../../core/types';
import { binIcon, openChangeSheet, openSetupSheet } from './panel';
import { daysAway, fromKey, shortDate, trash, whenLabel, DAY_NAMES, type Pickup } from './store';
import './trash.css';

const fail = (err: unknown) => console.error(err);

export default defineWidget({
  type: 'trash',
  name: 'Trash day',
  description: 'Which bins go out next, with reminders the night before',
  icon: '🗑️',
  sizes: ['small', 'medium', 'tall', 'large'],
  defaultSize: 'small',
  defaultConfig: {},

  mount(el, { placement }) {
    const root = h('div', { class: `trash size-${placement}` });
    el.append(root);
    let key = '';

    const bins = (p: Pickup, labels: boolean) =>
      h(
        'div',
        { class: 'trash-bins' },
        ...p.bins.map((id) => {
          const b = trash.bin(id);
          return b ? h('span', { class: 'trash-binchip' }, binIcon(b.color), labels && h('span', {}, b.name)) : null;
        }),
      );

    const outButton = (p: Pickup, days: number) => {
      if (p.outAt) {
        return h(
          'div',
          { class: 'trash-outrow' },
          h('span', { class: 'trash-out' }, icon('check'), ' Bins are out'),
          h('button', { class: 'btn btn-ghost trash-undo', onclick: () => void trash.setOut(p.date, false).catch(fail) }, 'Undo'),
        );
      }
      // Only offer it from the day before; earlier taps are almost always mistakes.
      if (days > 1) return null;
      return h('button', { class: 'btn btn-primary trash-outbtn', onclick: () => void trash.setOut(p.date, true).catch(fail) }, icon('check'), ' Bins are out');
    };

    const render = () => {
      const s = trash.state;
      if (!s) return;
      const day = new Date(s.now).toDateString();
      const k = JSON.stringify([s.config, s.upcoming, day]);
      if (k === key) return;
      key = k;

      if (s.config.pickupDay === null) {
        root.replaceChildren(
          h(
            'button',
            { class: 'trash-empty', onclick: () => openSetupSheet() },
            binIcon('gray', 'trash-bin trash-bin-xl'),
            h('span', {}, 'Set your pickup day'),
          ),
        );
        return;
      }

      const p = trash.next();
      if (!p) {
        root.replaceChildren(h('button', { class: 'trash-empty', onclick: () => openSetupSheet() }, h('span', {}, 'No pickups coming up')));
        return;
      }
      const days = daysAway(p.date, s.now);
      const soon = days <= 1 && !p.outAt;
      root.classList.toggle('soon', soon);
      const when = whenLabel(p.date, s.now);
      const names = p.bins.map((id) => trash.bin(id)?.name).filter(Boolean).join(' + ');

      if (placement === 'small') {
        root.replaceChildren(
          h(
            'button',
            { class: 'trash-sum', onclick: () => (days <= 1 && !p.outAt ? void trash.setOut(p.date, true).catch(fail) : openSetupSheet()) },
            bins(p, false),
            h('span', { class: 'trash-when' }, when),
            h('span', { class: 'trash-sub' }, p.outAt ? 'Bins are out' : soon ? 'Tap when they’re out' : names),
          ),
        );
        return;
      }

      const later = s.upcoming.filter((x) => x !== p && x.date > p.date).slice(0, placement === 'medium' ? 0 : 4);
      root.replaceChildren(
        h(
          'div',
          { class: 'trash-head' },
          h('span', { class: 'trash-title' }, 'Trash day'),
          h('button', { class: 'btn btn-ghost trash-gear', 'aria-label': 'Trash day settings', onclick: () => openSetupSheet() }, icon('settings')),
        ),
        h(
          'button',
          { class: 'trash-hero', onclick: () => openChangeSheet(p) },
          h('span', { class: 'trash-when' }, when),
          h(
            'span',
            { class: 'trash-sub' },
            days > 1 && days < 7 ? shortDate(p.date) : DAY_NAMES[fromKey(p.date).getDay()],
            p.moved && ` · moved from ${DAY_NAMES[fromKey(p.regular).getDay()]}`,
          ),
        ),
        bins(p, true),
        outButton(p, days) ?? h('span', {}),
        later.length === 0
          ? h('span', {})
          : h(
            'div',
            { class: 'trash-later' },
            ...later.map((x) =>
              h(
                'button',
                { class: `trash-row${x.skipped ? ' skipped' : ''}`, onclick: () => openChangeSheet(x) },
                h('span', { class: 'trash-row-date' }, shortDate(x.date)),
                x.skipped ? h('span', { class: 'trash-tag' }, 'No pickup') : bins(x, false),
                x.moved && h('span', { class: 'trash-tag' }, 'Moved'),
              ),
            ),
          ),
      );
      fit();
    };

    /** Drop later-pickup rows that don't fit whole, so none shows cut in half. */
    const fit = () => {
      const list = root.querySelector<HTMLElement>('.trash-later');
      while (list && list.childElementCount > 0 && list.scrollHeight > list.clientHeight + 1) list.lastElementChild!.remove();
    };
    const resize = new ResizeObserver(() => {
      key = '';
      render();
    });
    resize.observe(el);

    const off = trash.subscribe(render);
    // Roll "Tomorrow" over to "Today" even if no event comes.
    const timer = window.setInterval(render, 60000);
    return {
      destroy() {
        off();
        resize.disconnect();
        clearInterval(timer);
      },
    };
  },
});
