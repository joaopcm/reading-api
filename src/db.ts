import { Database } from 'bun:sqlite';
import type { Book } from './types';

const POLL_WINDOW_MS = 30 * 86_400_000;

export type NewBook = Omit<
  Book,
  | 'id'
  | 'sentAt'
  | 'asin'
  | 'position'
  | 'readStatus'
  | 'lastChangedAt'
  | 'unmatchedLoggedAt'
> & { coverJpeg: Uint8Array | null };

export type Credentials = {
  serial: string;
  refreshToken: string;
  adpToken: string;
  devicePrivateKey: string;
};

export type PendingRegistration = {
  serial: string;
  verifier: string;
  clientId: string;
};

export type AmazonState = {
  status: 'ok' | 'failing';
  since: string;
  lastError: string | null;
  lastPollAt: string | null;
  errorSince: string | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  private INTEGER NOT NULL DEFAULT 0,
  document_title TEXT NOT NULL,
  body_bytes INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  cover_version TEXT,
  spine_color TEXT,
  cover_jpeg BLOB,
  uploaded_at TEXT NOT NULL,
  sent_at TEXT,
  asin TEXT UNIQUE,
  position INTEGER,
  read_status TEXT,
  last_changed_at TEXT,
  unmatched_logged_at TEXT
);
CREATE TABLE IF NOT EXISTS credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_registration (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS amazon_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
`;

type BookRow = {
  id: number;
  title: string;
  author: string;
  private: number;
  document_title: string;
  body_bytes: number;
  file_path: string;
  cover_version: string | null;
  spine_color: string | null;
  uploaded_at: string;
  sent_at: string | null;
  asin: string | null;
  position: number | null;
  read_status: string | null;
  last_changed_at: string | null;
  unmatched_logged_at: string | null;
};

const BOOK_COLUMNS =
  'id, title, author, private, document_title, body_bytes, file_path, cover_version, spine_color, uploaded_at, sent_at, asin, position, read_status, last_changed_at, unmatched_logged_at';

function toBook(row: BookRow): Book {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    private: row.private === 1,
    documentTitle: row.document_title,
    bodyBytes: row.body_bytes,
    filePath: row.file_path,
    coverVersion: row.cover_version,
    spineColor: row.spine_color,
    uploadedAt: row.uploaded_at,
    sentAt: row.sent_at,
    asin: row.asin,
    position: row.position,
    readStatus: row.read_status,
    lastChangedAt: row.last_changed_at,
    unmatchedLoggedAt: row.unmatched_logged_at,
  };
}

function books(db: Database, where: string, ...params: (string | number)[]) {
  return db
    .query<BookRow, (string | number)[]>(
      `SELECT ${BOOK_COLUMNS} FROM books ${where}`,
    )
    .all(...params)
    .map(toBook);
}

function getBook(db: Database, id: number): Book | null {
  return books(db, 'WHERE id = ?', id)[0] ?? null;
}

export function openDb(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

export function insertBook(db: Database, input: NewBook): Book {
  const { id } = db
    .query<{ id: number }, (string | number | Uint8Array | null)[]>(
      `INSERT INTO books (title, author, private, document_title, body_bytes, file_path, cover_version, spine_color, cover_jpeg, uploaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      input.title,
      input.author,
      input.private ? 1 : 0,
      input.documentTitle,
      input.bodyBytes,
      input.filePath,
      input.coverVersion,
      input.spineColor,
      input.coverJpeg,
      input.uploadedAt,
    ) as { id: number };
  return getBook(db, id) as Book;
}

export function deleteBook(db: Database, id: number): void {
  db.query('DELETE FROM books WHERE id = ?').run(id);
}

export function markSent(db: Database, id: number, at: Date): void {
  db.query('UPDATE books SET sent_at = ? WHERE id = ?').run(
    at.toISOString(),
    id,
  );
}

export function updateBook(
  db: Database,
  id: number,
  patch: { title?: string; author?: string; private?: boolean },
): Book | null {
  const book = getBook(db, id);
  if (!book) return null;
  db.query(
    'UPDATE books SET title = ?, author = ?, private = ? WHERE id = ?',
  ).run(
    patch.title ?? book.title,
    patch.author ?? book.author,
    (patch.private ?? book.private) ? 1 : 0,
    id,
  );
  return getBook(db, id);
}

export function findUnfinishedByDocumentTitle(
  db: Database,
  documentTitle: string,
): Book | null {
  return (
    books(
      db,
      "WHERE document_title = ? AND COALESCE(read_status, '') <> 'READ'",
      documentTitle,
    )[0] ?? null
  );
}

export function unmatchedSent(db: Database): Book[] {
  return books(db, 'WHERE sent_at IS NOT NULL AND asin IS NULL ORDER BY id');
}

export function booksToPoll(db: Database, now: Date): Book[] {
  const since = new Date(now.getTime() - POLL_WINDOW_MS).toISOString();
  return books(
    db,
    "WHERE sent_at IS NOT NULL AND COALESCE(read_status, '') <> 'READ' AND COALESCE(last_changed_at, sent_at) >= ? ORDER BY id",
    since,
  );
}

export function matchBook(db: Database, id: number, asin: string): void {
  db.query('UPDATE books SET asin = ? WHERE id = ?').run(asin, id);
}

export function recordObservation(
  db: Database,
  id: number,
  seen: { position: number | null; readStatus: string | null },
  now: Date,
): boolean {
  const book = getBook(db, id);
  if (!book) return false;
  if (book.position === seen.position && book.readStatus === seen.readStatus) {
    return false;
  }
  const moved = seen.position !== null && seen.position !== book.position;
  const finishedChanged =
    (seen.readStatus === 'READ') !== (book.readStatus === 'READ');
  const read = moved || finishedChanged;
  db.query(
    'UPDATE books SET position = ?, read_status = ?, last_changed_at = ? WHERE id = ?',
  ).run(
    seen.position,
    seen.readStatus,
    read ? now.toISOString() : book.lastChangedAt,
    id,
  );
  return read;
}

export function markUnmatchedLogged(db: Database, id: number, at: Date): void {
  db.query('UPDATE books SET unmatched_logged_at = ? WHERE id = ?').run(
    at.toISOString(),
    id,
  );
}

export function currentBook(db: Database): Book | null {
  return (
    books(
      db,
      'WHERE private = 0 AND last_changed_at IS NOT NULL ORDER BY last_changed_at DESC, id DESC LIMIT 1',
    )[0] ?? null
  );
}

export function getCover(db: Database, version: string): Uint8Array | null {
  const row = db
    .query<{ cover_jpeg: Uint8Array | null }, [string]>(
      'SELECT cover_jpeg FROM books WHERE cover_version = ? AND cover_jpeg IS NOT NULL LIMIT 1',
    )
    .get(version);
  return row?.cover_jpeg ? new Uint8Array(row.cover_jpeg) : null;
}

function readSingle<T>(db: Database, table: string): T | null {
  const row = db
    .query<{ value: string }, []>(`SELECT value FROM ${table} WHERE id = 1`)
    .get();
  return row ? (JSON.parse(row.value) as T) : null;
}

function writeSingle(db: Database, table: string, value: unknown): void {
  db.query(
    `INSERT INTO ${table} (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
  ).run(JSON.stringify(value));
}

export function saveCredentials(db: Database, credentials: Credentials): void {
  writeSingle(db, 'credentials', credentials);
}

export function loadCredentials(db: Database): Credentials | null {
  return readSingle<Credentials>(db, 'credentials');
}

export function savePendingRegistration(
  db: Database,
  pending: PendingRegistration,
): void {
  writeSingle(db, 'pending_registration', pending);
}

export function loadPendingRegistration(
  db: Database,
): PendingRegistration | null {
  return readSingle<PendingRegistration>(db, 'pending_registration');
}

export function getAmazonState(db: Database): AmazonState {
  return (
    readSingle<AmazonState>(db, 'amazon_state') ?? {
      status: 'ok',
      since: new Date(0).toISOString(),
      lastError: null,
      lastPollAt: null,
      errorSince: null,
    }
  );
}

export function setAmazonState(db: Database, state: AmazonState): void {
  writeSingle(db, 'amazon_state', state);
}

export function assignedAsins(db: Database): Set<string> {
  return new Set(
    db
      .query<{ asin: string }, []>(
        'SELECT asin FROM books WHERE asin IS NOT NULL',
      )
      .all()
      .map((row) => row.asin),
  );
}

export function countBooks(db: Database): number {
  return (
    db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM books').get()?.n ?? 0
  );
}
