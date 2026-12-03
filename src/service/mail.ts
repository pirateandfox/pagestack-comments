// Email through Resend. Plain text plus a light HTML version, as personal-looking as the rest of
// PageStack's email.

import { escapeHtml } from '../core/sanitize.ts';

export interface Mail {
  to: string[];
  subject: string;
  text: string;
  /** A button: label and link, shown under the text. */
  action?: { label: string; url: string };
  replyTo?: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export function mailHtml(mail: Mail): string {
  const paras = mail.text.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
  const button = mail.action
    ? `<p style="margin:20px 0"><a href="${escapeHtml(mail.action.url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block">${escapeHtml(mail.action.label)}</a></p>`
    : '';
  return `<div style="font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111;max-width:560px">${paras}${button}</div>`;
}

export class ResendMailer implements Mailer {
  private apiKey: string;
  private from: string;
  private fetchFn: typeof fetch;
  constructor(apiKey: string, from: string, fetchFn: typeof fetch = (input, init) => fetch(input, init)) {
    // Not `fetch` itself: Workers refuse it when it's called as a method of another object.
    this.apiKey = apiKey;
    this.from = from;
    this.fetchFn = fetchFn;
  }
  async send(mail: Mail) {
    const text = mail.action ? `${mail.text}\n\n${mail.action.label}: ${mail.action.url}` : mail.text;
    const res = await this.fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: mail.to, subject: mail.subject, text, html: mailHtml(mail), ...(mail.replyTo ? { reply_to: mail.replyTo } : {}) }),
    });
    if (!res.ok) throw new Error(`Resend: ${res.status} ${await res.text()}`);
  }
}

export class MemoryMailer implements Mailer {
  sent: Mail[] = [];
  async send(mail: Mail) { this.sent.push(mail); }
}
