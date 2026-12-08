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
const CLOCK_SKEW_MS = 5 * 60_000;
const QUIET_FAILURE_ALERT_MS = 24 * 60 * 60_000;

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
    const sentAt = new Date(book.sentAt ?? book.uploadedAt);
    const document = documents
      .filter(
        (doc) =>
          doc.title === book.documentTitle &&
          !taken.has(doc.asin) &&
          doc.acquiredAt >= sentAt.getTime() - CLOCK_SKEW_MS,
      )
      .sort((a, b) => b.acquiredAt - a.acquiredAt)[0];
    if (document) {
      matchBook(db, book.id, document.asin);
      taken.add(document.asin);
      log(`[poll] matched "${book.documentTitle}" to ${document.asin}`);
      continue;
    }
    if (
      !book.unmatchedLoggedAt &&
      now.getTime() - sentAt.getTime() > UNMATCHED_AFTER_MS
    ) {
      log(
        `[poll] "${book.documentTitle}.epub", sent ${sentAt.toISOString()}, is still not on Amazon after an hour. Check the approved senders list and the Kindle email, then upload it again.`,
      );
      markUnmatchedLogged(db, book.id, now);
    }
  }
}

async function readPositions(deps: PollDeps, documents: AmazonDocument[]) {
  const { db, amazon, now, log = console.log } = deps;
  const statuses = new Map(documents.map((doc) => [doc.asin, doc.readStatus]));
  for (const book of booksToPoll(db, now)) {
    if (!book.asin) continue;
    const readStatus = statuses.get(book.asin);
    if (readStatus === undefined) continue;
    try {
      const position = await amazon.readPosition(book.asin);
      recordObservation(db, book.id, { position, readStatus }, now);
    } catch (error) {
      if (error instanceof AmazonAuthError) throw error;
      log(`[poll] "${book.documentTitle}": ${(error as Error).message}`);
    }
  }
}

async function alerted(deps: PollDeps, subject: string, text: string) {
  try {
    await deps.alert(subject, text);
    return true;
  } catch (error) {
    (deps.log ?? console.error)(`[poll] alert email failed: ${error}`);
    return false;
  }
}

async function onSuccess(deps: PollDeps, state: AmazonState, at: string) {
  if (state.status === 'failing') {
    await alerted(
      deps,
      'reading-api: Amazon is back',
      `Polling works again since ${at}. It had been failing since ${state.since}.`,
    );
  }
  setAmazonState(deps.db, {
    status: 'ok',
    since: state.status === 'ok' ? state.since : at,
    lastError: null,
    lastPollAt: at,
    errorSince: null,
  });
}

async function onFailure(
  deps: PollDeps,
  state: AmazonState,
  error: unknown,
  at: string,
) {
  const message = error instanceof Error ? error.message : String(error);
  (deps.log ?? console.log)(`[poll] ${message}`);
  const errorSince = state.errorSince ?? at;
  const next: AmazonState = {
    ...state,
    lastError: message,
    lastPollAt: at,
    errorSince,
  };

  if (state.status === 'failing') {
    setAmazonState(deps.db, next);
    return;
  }

  const rejected = error instanceof AmazonAuthError;
  const stale =
    deps.now.getTime() - new Date(errorSince).getTime() >
    QUIET_FAILURE_ALERT_MS;
  const sent = rejected
    ? await alerted(
        deps,
        'reading-api: Amazon rejected the device',
        `Amazon rejected reading-api's device login at ${at}:\n\n${message}\n\nThe site keeps showing the last book it knew. To fix it, open the reading-api terminal in Coolify, run bun src/register.ts start, sign in, then run bun src/register.ts finish '<the address you land on>'.`,
      )
    : stale &&
      (await alerted(
        deps,
        'reading-api: no successful poll in 24 hours',
        `Every poll since ${errorSince} failed. The latest error:\n\n${message}\n\nThe site keeps showing the last book it knew until the 30-day rule hides it. GET /status has the details.`,
      ));

  setAmazonState(
    deps.db,
    sent ? { ...next, status: 'failing', since: at } : next,
  );
}

export async function pollOnce(deps: PollDeps): Promise<void> {
  const state = getAmazonState(deps.db);
  const at = deps.now.toISOString();
  try {
    const documents = await deps.amazon.listDocuments();
    matchSends(deps, documents);
    await readPositions(deps, documents);
  } catch (error) {
    await onFailure(deps, state, error, at);
    return;
  }
  await onSuccess(deps, state, at);
}
