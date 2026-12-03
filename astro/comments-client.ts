// The comment form, with JavaScript: posts in place, remembers the commenter if asked, and moves the
// form under a comment to reply to it. Without this script everything still works by form post.

const KEY = 'psc-commenter';
const ERRORS: Record<string, string> = {
  missing: 'Please fill in your name, email and comment.',
  email: 'That email address doesn’t look right.',
  url: 'That website address doesn’t look right.',
  length: 'Comments can be up to 5,000 characters.',
  turnstile: 'We couldn’t confirm you’re not a bot. Please try again.',
  rate: 'You’ve posted a few comments in a row. Please wait a few minutes.',
};

for (const root of document.querySelectorAll<HTMLElement>('[data-psc]')) {
  const form = root.querySelector<HTMLFormElement>('[data-psc-form]');
  if (!form) continue;
  const respond = root.querySelector<HTMLElement>('.psc__respond')!;
  const home = respond.parentElement!;
  const homeNext = respond.nextSibling;
  const status = root.querySelector<HTMLElement>('[data-psc-status]')!;
  const title = root.querySelector<HTMLElement>('[data-psc-title]')!;
  const cancel = root.querySelector<HTMLElement>('[data-psc-cancel]')!;
  const parent = form.elements.namedItem('parent') as HTMLInputElement;
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement;
  const titleText = title.textContent;

  // Remembered details.
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (saved) {
      for (const k of ['name', 'email', 'url']) if (saved[k]) field(k).value = saved[k];
      field('remember').checked = true;
    }
  } catch {}

  const note = (id: string) => {
    for (const n of root.querySelectorAll('.psc__note')) n.classList.toggle('is-shown', n.id === id);
  };
  const err = new URLSearchParams(location.search).get('comment-error');
  if (err) status.textContent = ERRORS[err] ?? 'Your comment could not be posted.';

  const replyTo = (id: string, name: string) => {
    const li = root.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    if (!li) return;
    parent.value = id;
    title.textContent = `Reply to ${name}`;
    cancel.hidden = false;
    li.querySelector(':scope > .psc__comment')!.after(respond);
    field('comment').focus();
  };
  const reset = () => {
    parent.value = '';
    title.textContent = titleText;
    cancel.hidden = true;
    home.insertBefore(respond, homeNext);
  };
  root.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-reply]');
    if (a) {
      e.preventDefault();
      replyTo(a.dataset.reply!, a.dataset.name ?? '');
    } else if ((e.target as HTMLElement).closest('[data-psc-cancel]')) {
      e.preventDefault();
      reset();
    }
  });
  // WordPress's own reply links (?replytocom=123) still open the reply form.
  const wp = new URLSearchParams(location.search).get('replytocom');
  if (wp) {
    const li = root.querySelector<HTMLElement>(`#comment-${CSS.escape(wp)}`);
    if (li?.dataset.id) replyTo(li.dataset.id, li.querySelector('.psc__name')?.textContent ?? '');
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    button.disabled = true;
    status.textContent = 'Posting…';
    const data = new FormData(form);
    try {
      if (field('remember').checked) localStorage.setItem(KEY, JSON.stringify({ name: data.get('name'), email: data.get('email'), url: data.get('url') }));
      else localStorage.removeItem(KEY);
    } catch {}
    try {
      const res = await fetch(form.action, { method: 'POST', body: data, headers: { accept: 'application/json' } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        status.textContent = body.message ?? 'Your comment could not be posted. Please try again.';
        (window as any).turnstile?.reset?.();
        return;
      }
      field('comment').value = '';
      status.textContent = '';
      if (body.status === 'approved') {
        status.textContent = 'Posted. It will appear here in a minute or two.';
      } else note(body.status === 'confirm' ? 'comment-confirm' : 'comment-held');
      reset();
      (window as any).turnstile?.reset?.();
    } catch {
      status.textContent = 'Your comment could not be sent. Check your connection and try again.';
    } finally {
      button.disabled = false;
    }
  });
}
