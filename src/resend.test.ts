import { describe, expect, it } from 'bun:test';
import type { Config } from './config';
import { ResendError, sendEmail } from './resend';

const config: Config = {
  port: 3000,
  dataDir: '/data',
  readKey: 'r'.repeat(32),
  adminKey: 'a'.repeat(32),
  resendApiKey: 're_test',
  kindleEmail: 'reader@kindle.com',
  fromEmail: 'kindle@mail.jopcmelo.com',
  replyTo: 'me@example.com',
  alertEmail: 'me@example.com',
};

describe('sendEmail', () => {
  it('posts to resend with the attachment as base64', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      request = { url, init };
      return Response.json({ id: 'email_1' });
    }) as unknown as typeof fetch;

    await sendEmail(
      config,
      {
        to: 'reader@kindle.com',
        subject: 'Silo',
        text: 'Silo',
        replyTo: 'me@example.com',
        attachment: {
          filename: 'Silo - Hugh Howey.epub',
          content: new Uint8Array([1, 2, 3]),
        },
      },
      fetchFn,
    );

    expect(request?.url).toBe('https://api.resend.com/emails');
    expect(new Headers(request?.init.headers).get('authorization')).toBe(
      'Bearer re_test',
    );
    const body = JSON.parse(String(request?.init.body));
    expect(body.from).toBe('kindle@mail.jopcmelo.com');
    expect(body.to).toEqual(['reader@kindle.com']);
    expect(body.reply_to).toBe('me@example.com');
    expect(body.attachments).toEqual([
      { filename: 'Silo - Hugh Howey.epub', content: 'AQID' },
    ]);
  });

  it("throws ResendError with resend's message", async () => {
    const fetchFn = (async () =>
      Response.json(
        { name: 'validation_error', message: 'invalid from address' },
        { status: 422 },
      )) as unknown as typeof fetch;
    const sending = sendEmail(
      config,
      { to: 'x@kindle.com', subject: 's', text: 't' },
      fetchFn,
    );
    await expect(sending).rejects.toBeInstanceOf(ResendError);
    await expect(sending).rejects.toThrow('422 invalid from address');
  });
});

describe('sendEmail timeout', () => {
  it('sends with a timeout', async () => {
    let signal: AbortSignal | null | undefined;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      signal = init.signal;
      return Response.json({ id: 'email_1' });
    }) as unknown as typeof fetch;
    await sendEmail(
      config,
      { to: 'x@kindle.com', subject: 's', text: 't' },
      fetchFn,
    );
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
