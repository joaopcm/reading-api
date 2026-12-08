import type { Config } from './config';

const SEND_TIMEOUT_MS = 300_000;

export class ResendError extends Error {}

export type Email = {
  to: string;
  subject: string;
  text: string;
  replyTo?: string;
  attachment?: { filename: string; content: Uint8Array };
};

export async function sendEmail(
  config: Config,
  email: Email,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchFn('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${config.resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: config.fromEmail,
      to: [email.to],
      subject: email.subject,
      text: email.text,
      ...(email.replyTo ? { reply_to: email.replyTo } : {}),
      ...(email.attachment
        ? {
            attachments: [
              {
                filename: email.attachment.filename,
                content: Buffer.from(email.attachment.content).toString(
                  'base64',
                ),
              },
            ],
          }
        : {}),
    }),
  });
  if (response.ok) return;
  const body = (await response.json().catch(() => ({}))) as {
    message?: string;
  };
  throw new ResendError(
    `${response.status} ${body.message ?? response.statusText}`,
  );
}
