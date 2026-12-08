import type { Database } from 'bun:sqlite';
import { AmazonAuthError, type AmazonDocument } from './amazon';
import {
  type AmazonState,
  assignedAsins,
  booksToPoll,
  getAmazonState,
  markUnmatchedLogged,
  matchBook,
  recordObservation,
  setAmazonState,
  unmatchedSent,
} from './db';

const UNMATCHED_AFTER_MS = 60 * 60_000;

export type AmazonClient = {
  listDocuments(): Promise<AmazonDocument[]>;
  readPosition(asin: string): Promise<number | null>;
};

type PollDeps = {
  db: Database;
  amazon: AmazonClient;
  alert: (subject: string, text: string) => Promise<void>;
  now: Date;
  log?: (line: string) => void;
};

function matchSends(deps: PollDeps, documents: AmazonDocument[]) {
  const { db, now, log = console.log } = deps;
  const taken = assignedAsins(db);
  for (const book of unmatchedSent(db)) {
    const document = documents
      .filter((doc) => doc.title === book.documentTitle && !taken.has(doc.asin))
      .sort((a, b) => b.acquiredAt - a.acquiredAt)[0];
    if (document) {
      matchBook(db, book.id, document.asin);
      taken.add(document.asin);
      log(`[poll] matched "${book.documentTitle}" to ${document.asin}`);
      continue;
    }
    const sentAt = new Date(book.sentAt ?? book.uploadedAt);
    if (
      !book.unmatchedLoggedAt &&
      now.getTime() - sentAt.getTime() > UNMATCHED_AFTER_MS
    ) {
      log(
        `[poll] "${book.documentTitle}.epub", sent ${sentAt.toISOString()}, is still not on Amazon after an hour. Check the approved senders list and the Kindle email.`,
      );
      markUnmatchedLogged(db, book.id, now);
    }
  }
}

async function readPositions(deps: PollDeps, documents: AmazonDocument[]) {
  const { db, amazon, now } = deps;
  const statuses = new Map(documents.map((doc) => [doc.asin, doc.readStatus]));
  for (const book of booksToPoll(db, now)) {
    if (!book.asin) continue;
    const position = await amazon.readPosition(book.asin);
    recordObservation(
      db,
      book.id,
      { position, readStatus: statuses.get(book.asin) ?? book.readStatus },
      now,
    );
  }
}

async function safeAlert(deps: PollDeps, subject: string, text: string) {
  try {
    await deps.alert(subject, text);
  } catch (error) {
    (deps.log ?? console.error)(`[poll] alert email failed: ${error}`);
  }
}

export async function pollOnce(deps: PollDeps): Promise<void> {
  const { db, now, log = console.log } = deps;
  const state = getAmazonState(db);
  const at = now.toISOString();
  try {
    const documents = await deps.amazon.listDocuments();
    matchSends(deps, documents);
    await readPositions(deps, documents);
    const ok: AmazonState = {
      status: 'ok',
      since: state.status === 'ok' ? state.since : at,
      lastError: null,
      lastPollAt: at,
    };
    setAmazonState(db, ok);
    if (state.status === 'failing') {
      await safeAlert(
        deps,
        'reading-api: Amazon is back',
        `Amazon accepted the device again at ${at}. It had been failing since ${state.since}.`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`[poll] ${message}`);
    if (!(error instanceof AmazonAuthError)) {
      setAmazonState(db, { ...state, lastError: message, lastPollAt: at });
      return;
    }
    setAmazonState(db, {
      status: 'failing',
      since: state.status === 'failing' ? state.since : at,
      lastError: message,
      lastPollAt: at,
    });
    if (state.status === 'ok') {
      await safeAlert(
        deps,
        'reading-api: Amazon rejected the device',
        `Amazon rejected reading-api's device login at ${at}:\n\n${message}\n\nThe site keeps showing the last book it knew. To fix it, open the reading-api terminal in Coolify, run bun src/register.ts start, sign in, then run bun src/register.ts finish '<the address you land on>'.`,
      );
    }
  }
}
