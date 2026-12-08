import { describe, expect, it } from 'bun:test';
import {
  booksToPoll,
  currentBook,
  findUnfinishedByDocumentTitle,
  getAmazonState,
  getCover,
  insertBook,
  loadCredentials,
  markSent,
  matchBook,
  type NewBook,
  openDb,
  recordObservation,
  saveCredentials,
  setAmazonState,
} from './db';

const DAY = 86_400_000;
const now = new Date('2026-12-08T18:00:00.000Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

function newBook(overrides: Partial<NewBook> = {}): NewBook {
  return {
    title: 'Silo',
    author: 'Hugh Howey',
    private: false,
    documentTitle: 'Silo - Hugh Howey',
    bodyBytes: 1144951,
    filePath: '/data/books/silo.epub',
    coverVersion: 'abcdefabcdef',
    spineColor: '#112233',
    coverJpeg: new Uint8Array([0xff, 0xd8, 1]),
    uploadedAt: daysAgo(1).toISOString(),
    ...overrides,
  };
}

describe('db', () => {
  it('round-trips a book with its cover', () => {
    const db = openDb(':memory:');
    const book = insertBook(db, newBook());
    expect(book.id).toBeGreaterThan(0);
    expect(book.title).toBe('Silo');
    expect(book.private).toBe(false);
    expect(book.sentAt).toBeNull();
    expect(getCover(db, 'abcdefabcdef')).toEqual(
      new Uint8Array([0xff, 0xd8, 1]),
    );
    expect(getCover(db, '000000000000')).toBeNull();
  });

  it('recordObservation is false when nothing changed and true on a new position or read status', () => {
    const db = openDb(':memory:');
    const { id } = insertBook(db, newBook());
    const later = new Date(now.getTime() + 600_000);
    expect(
      recordObservation(db, id, { position: 100, readStatus: 'UNKNOWN' }, now),
    ).toBe(true);
    expect(
      recordObservation(
        db,
        id,
        { position: 100, readStatus: 'UNKNOWN' },
        later,
      ),
    ).toBe(false);
    expect(currentBook(db)?.lastChangedAt).toBe(now.toISOString());
    expect(
      recordObservation(db, id, { position: 100, readStatus: 'READ' }, later),
    ).toBe(true);
    expect(currentBook(db)?.lastChangedAt).toBe(later.toISOString());
  });

  it('booksToPoll skips READ books and books idle for over 30 days', () => {
    const db = openDb(':memory:');
    const idle = insertBook(db, newBook({ documentTitle: 'idle' }));
    markSent(db, idle.id, daysAgo(40));
    recordObservation(
      db,
      idle.id,
      { position: 1, readStatus: null },
      daysAgo(31),
    );
    const recent = insertBook(db, newBook({ documentTitle: 'recent' }));
    markSent(db, recent.id, daysAgo(40));
    recordObservation(
      db,
      recent.id,
      { position: 1, readStatus: null },
      daysAgo(29),
    );
    const finished = insertBook(db, newBook({ documentTitle: 'finished' }));
    markSent(db, finished.id, daysAgo(40));
    recordObservation(
      db,
      finished.id,
      { position: 1, readStatus: 'READ' },
      daysAgo(1),
    );
    const sentOnly = insertBook(db, newBook({ documentTitle: 'sent' }));
    markSent(db, sentOnly.id, daysAgo(2));
    const sentLongAgo = insertBook(db, newBook({ documentTitle: 'old send' }));
    markSent(db, sentLongAgo.id, daysAgo(40));

    expect(
      booksToPoll(db, now)
        .map((book) => book.documentTitle)
        .sort(),
    ).toEqual(['recent', 'sent']);
  });

  it('currentBook picks the latest change and skips private books', () => {
    const db = openDb(':memory:');
    const older = insertBook(db, newBook({ title: 'older' }));
    recordObservation(
      db,
      older.id,
      { position: 1, readStatus: null },
      daysAgo(2),
    );
    const hidden = insertBook(db, newBook({ title: 'hidden', private: true }));
    recordObservation(
      db,
      hidden.id,
      { position: 1, readStatus: null },
      daysAgo(0),
    );
    const newer = insertBook(db, newBook({ title: 'newer' }));
    recordObservation(
      db,
      newer.id,
      { position: 1, readStatus: null },
      daysAgo(1),
    );
    expect(currentBook(db)?.title).toBe('newer');
  });

  it('currentBook is null before anything was read', () => {
    const db = openDb(':memory:');
    insertBook(db, newBook());
    expect(currentBook(db)).toBeNull();
  });

  it('findUnfinishedByDocumentTitle ignores READ books', () => {
    const db = openDb(':memory:');
    const { id } = insertBook(db, newBook());
    expect(findUnfinishedByDocumentTitle(db, 'Silo - Hugh Howey')?.id).toBe(id);
    matchBook(db, id, 'A1');
    recordObservation(db, id, { position: 1, readStatus: 'READ' }, now);
    expect(findUnfinishedByDocumentTitle(db, 'Silo - Hugh Howey')).toBeNull();
  });

  it('credentials and amazon state round-trip', () => {
    const db = openDb(':memory:');
    expect(loadCredentials(db)).toBeNull();
    const credentials = {
      serial: 'S',
      refreshToken: 'Atnr|x',
      adpToken: '{enc:x}',
      devicePrivateKey: 'MII',
    };
    saveCredentials(db, credentials);
    expect(loadCredentials(db)).toEqual(credentials);

    expect(getAmazonState(db).status).toBe('ok');
    const failing = {
      status: 'failing' as const,
      since: now.toISOString(),
      lastError: '401',
      lastPollAt: now.toISOString(),
      errorSince: null,
    };
    setAmazonState(db, failing);
    expect(getAmazonState(db)).toEqual(failing);
  });
});

describe('recordObservation and last read', () => {
  it('stores a new read status without counting it as reading', () => {
    const db = openDb(':memory:');
    const { id } = insertBook(db, newBook());
    markSent(db, id, daysAgo(1));
    expect(
      recordObservation(db, id, { position: null, readStatus: 'UNKNOWN' }, now),
    ).toBe(false);
    expect(currentBook(db)).toBeNull();
    expect(booksToPoll(db, now)[0]?.readStatus).toBe('UNKNOWN');
  });
});
