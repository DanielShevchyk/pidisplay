// Google accounts on the display: add one (sign in on this screen), rename the person, pick which of their
// calendars show and where new events go, or remove it.
import { h } from '../../core/dom';
import { openSheet } from '../../core/sheet';
import { icon } from '../../core/icons';
import { api, googleLogin, type GoogleAccount, type GoogleStatus } from './shared';

export async function openAccounts(onChanged: () => void) {
  const root = h('div', { class: 'cal-accounts' });
  openSheet('Google accounts', [root], { onClose: onChanged });
  let status: GoogleStatus;
  let message = '';
  try {
    status = await api<GoogleStatus>('GET', '/api/google/status');
  } catch (err) {
    root.replaceChildren(h('p', { class: 'menu-text' }, err instanceof Error ? err.message : String(err)));
    return;
  }

  const put = async (a: GoogleAccount, body: Record<string, unknown>) => {
    try {
      const next = await api<GoogleAccount>('PUT', `/api/google/account/${encodeURIComponent(a.id)}`, body);
      status.accounts = status.accounts.map((x) => (x.id === a.id ? next : x));
      message = '';
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    paint();
  };

  const accountCard = (a: GoogleAccount) => {
    const name = h('input', { type: 'text', value: a.name, maxlength: 40, 'aria-label': 'Name on the display' }) as HTMLInputElement;
    name.addEventListener('change', () => name.value.trim() && put(a, { name: name.value.trim() }));
    let confirmRemove = false;
    const actions = h('div', { class: 'menu-actions' });
    const paintActions = () =>
      actions.replaceChildren(
        a.error ? h('button', { class: 'btn btn-primary', onclick: () => googleLogin(a.email) }, 'Sign in again') : '',
        h(
          'button',
          {
            class: 'btn',
            onclick: async () => {
              try {
                const next = await api<GoogleAccount>('POST', `/api/google/account/${encodeURIComponent(a.id)}`);
                status.accounts = status.accounts.map((x) => (x.id === a.id ? next : x));
                message = 'Calendar list refreshed.';
              } catch (err) {
                message = err instanceof Error ? err.message : String(err);
              }
              paint();
            },
          },
          icon('refresh-cw'),
          ' Reload calendars',
        ),
        h('span', { class: 'spacer' }),
        confirmRemove
          ? h(
              'button',
              {
                class: 'btn btn-danger',
                onclick: async () => {
                  try {
                    status = await api<GoogleStatus>('DELETE', `/api/google/account/${encodeURIComponent(a.id)}`);
                  } catch (err) {
                    message = err instanceof Error ? err.message : String(err);
                  }
                  paint();
                },
              },
              `Remove ${a.name}`,
            )
          : h('button', { class: 'btn btn-ghost', onclick: () => ((confirmRemove = true), paintActions()) }, icon('trash-2'), ' Remove'),
      );
    paintActions();
    const writable = a.calendars.filter((c) => c.writable);
    return h(
      'div',
      { class: 'cal-account', style: `--c: ${a.color}` },
      h('div', { class: 'cal-account-head' }, h('span', { class: 'cal-dot' }), h('b', {}, a.email)),
      a.error && h('p', { class: 'cal-ed-error' }, a.error),
      h('label', { class: 'field' }, h('span', {}, 'Name on the display'), name),
      h('div', { class: 'cal-ed-label' }, 'Show these calendars'),
      ...a.calendars.map((c) => {
        const box = h('input', { type: 'checkbox', class: 'toggle', checked: c.show }) as HTMLInputElement;
        box.addEventListener('change', () => put(a, { show: { [c.id]: box.checked } }));
        return h('label', { class: 'field' }, h('span', {}, c.primary ? `${c.summary} (own calendar)` : c.summary, !c.writable && h('small', { class: 'cal-ro' }, ' read-only')), box);
      }),
      writable.length > 1 &&
        h(
          'label',
          { class: 'field' },
          h('span', {}, 'New events go to'),
          h(
            'select',
            { onchange: (e: Event) => put(a, { target: (e.target as HTMLSelectElement).value }) },
            ...writable.map((c) => h('option', { value: c.id, selected: c.id === a.target }, c.summary)),
          ),
        ),
      actions,
    );
  };

  const paint = () => {
    if (!status.configured) {
      root.replaceChildren(
        h('p', { class: 'menu-text' }, 'Google sign-in is not set up on this display yet.'),
        h(
          'p',
          { class: 'menu-text dim' },
          'Once, on the laptop: create a free Google Cloud OAuth client, then run .\\deploy\\calendar-google.ps1 -ClientId <id>. The steps are in docs/CALENDAR.md.',
        ),
      );
      return;
    }
    root.replaceChildren(
      ...status.accounts.map(accountCard),
      message ? h('p', { class: 'menu-text dim' }, message) : '',
      h(
        'button',
        { class: 'btn btn-primary btn-wide', onclick: () => googleLogin() },
        icon('plus'),
        status.accounts.length ? ' Add another Google account' : ' Sign in with Google',
      ),
      h('p', { class: 'menu-text dim' }, 'Sign-in opens Google on this screen, then comes back here. Each person signs in with their own Gmail.'),
    );
  };
  paint();
}
