import { join } from 'node:path';
import { createAmazon } from './amazon';
import { loadConfig } from './config';
import { findCover } from './cover';
import { loadCredentials, openDb } from './db';
import { pollOnce } from './poll';
import { sendEmail } from './resend';
import { createApp } from './server';

const POLL_INTERVAL_MS = 600_000;
const MAX_REQUEST_BYTES = 32_000_000;

const config = loadConfig(process.env);
const db = openDb(join(config.dataDir, 'reading.db'));

const app = createApp({
  db,
  config,
  findCover,
  now: () => new Date(),
  send: (book, epub) =>
    sendEmail(config, {
      to: config.kindleEmail,
      subject: book.title,
      text: book.title,
      replyTo: config.replyTo,
      attachment: { filename: `${book.documentTitle}.epub`, content: epub },
    }),
});

Bun.serve({
  port: config.port,
  fetch: app,
  maxRequestBodySize: MAX_REQUEST_BYTES,
});
console.log(`[server] listening on ${config.port}`);

const alert = (subject: string, text: string) =>
  sendEmail(config, { to: config.alertEmail, subject, text });

let polling = false;

async function tick() {
  if (polling) return;
  const credentials = loadCredentials(db);
  if (!credentials) {
    console.log('[poll] not registered: run bun src/register.ts start');
    return;
  }
  polling = true;
  try {
    await pollOnce({
      db,
      amazon: createAmazon(credentials),
      alert,
      now: new Date(),
    });
  } catch (error) {
    console.error('[poll] failed:', error);
  } finally {
    polling = false;
  }
}

await tick();
setInterval(tick, POLL_INTERVAL_MS);
