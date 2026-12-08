import { describe, expect, it } from 'bun:test';
import { AmazonAuthError, type AmazonDocument } from './amazon';
import {
  currentBook,
  getAmazonState,
  insertBook,
  markSent,
  openDb,
} from './db';
import { type AmazonClient, pollOnce } from './poll';

const sentAt = new Date('2026-12-08T17:00:00.000Z');
const minutes = (n: number) => new Date(sentAt.getTime() + n * 60_000);

function setup() {
  const db = openDb(':memory:');
  const book = insertBook(db, {
    title: 'Silo',
    author: 'Hugh Howey',
    private: false,
    documentTitle: 'Silo - Hugh Howey',
    bodyBytes: 1144951,
    filePath: '/data/books/1.epub',
    coverVersion: null,
    spineColor: null,
    coverJpeg: null,
    uploadedAt: sentAt.toISOString(),
  });
  markSent(db, book.id, sentAt);
  const alerts: string[] = [];
  const logs: string[] = [];
  return {
    db,
    book,
    alerts,
    logs,
    alert: async (subject: string) => {
      alerts.push(subject);
    },
    log: (line: string) => {
      logs.push(line);
    },
  };
}

function fakeAmazon(
  documents: AmazonDocument[],
  positions: Record<string, number | null> = {},
): AmazonClient {
  return {
    listDocuments: async () => documents,
    readPosition: async (asin) => positions[asin] ?? null,
  };
}

const silo = (overrides: Partial<AmazonDocument> = {}): AmazonDocument => ({
  asin: 'NEW',
  title: 'Silo - Hugh Howey',
  acquiredAt: minutes(1).getTime(),
  readStatus: 'UNKNOWN',
  ...overrides,
});

describe('pollOnce', () => {
  it('matches a sent book to the newest unassigned document with its title', async () => {
    const t = setup();
    const amazon = fakeAmazon([
      silo({ asin: 'OLD', acquiredAt: minutes(-5000).getTime() }),
      silo({ asin: 'NEW' }),
      { ...silo({ asin: 'OTHER' }), title: 'Wool - Hugh Howey' },
    ]);
    await pollOnce({ ...t, amazon, now: minutes(10) });
    expect(t.db.query('SELECT asin FROM books').get()).toEqual({ asin: 'NEW' });
  });

  it('logs an unmatched send once', async () => {
    const t = setup();
    const amazon = fakeAmazon([]);
    await pollOnce({ ...t, amazon, now: minutes(30) });
    expect(t.logs.filter((line) => line.includes('not on Amazon'))).toEqual([]);
    await pollOnce({ ...t, amazon, now: minutes(61) });
    await pollOnce({ ...t, amazon, now: minutes(71) });
    const unmatched = t.logs.filter((line) => line.includes('not on Amazon'));
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]).toContain('Silo - Hugh Howey.epub');
    expect(unmatched[0]).toContain(sentAt.toISOString());
  });

  it('records position and read status', async () => {
    const t = setup();
    const now = minutes(20);
    await pollOnce({ ...t, amazon: fakeAmazon([silo()], { NEW: 38513 }), now });
    const book = currentBook(t.db);
    expect(book?.position).toBe(38513);
    expect(book?.readStatus).toBe('UNKNOWN');
    expect(book?.lastChangedAt).toBe(now.toISOString());
  });

  it('does not touch lastChangedAt when nothing moved', async () => {
    const t = setup();
    const amazon = fakeAmazon([silo()], { NEW: 38513 });
    await pollOnce({ ...t, amazon, now: minutes(20) });
    await pollOnce({ ...t, amazon, now: minutes(30) });
    expect(currentBook(t.db)?.lastChangedAt).toBe(minutes(20).toISOString());
  });

  it("alerts once when amazon rejects the device, once when it's back", async () => {
    const t = setup();
    let failures = 2;
    const amazon: AmazonClient = {
      listDocuments: async () => {
        if (failures-- > 0) throw new AmazonAuthError('HTTP 401');
        return [];
      },
      readPosition: async () => null,
    };
    await pollOnce({ ...t, amazon, now: minutes(10) });
    expect(getAmazonState(t.db).status).toBe('failing');
    await pollOnce({ ...t, amazon, now: minutes(20) });
    await pollOnce({ ...t, amazon, now: minutes(30) });
    expect(t.alerts).toEqual([
      'reading-api: Amazon rejected the device',
      'reading-api: Amazon is back',
    ]);
    expect(getAmazonState(t.db).status).toBe('ok');
  });

  it('keeps state and stays quiet on other errors', async () => {
    const t = setup();
    const amazon: AmazonClient = {
      listDocuments: async () => {
        throw new Error('ECONNRESET');
      },
      readPosition: async () => null,
    };
    await pollOnce({ ...t, amazon, now: minutes(10) });
    expect(t.alerts).toEqual([]);
    expect(getAmazonState(t.db).status).toBe('ok');
    expect(t.logs.some((line) => line.includes('ECONNRESET'))).toBe(true);
  });
});

describe('pollOnce, robustness', () => {
  it("a sent book that hasn't been opened doesn't become current", async () => {
    const t = setup();
    await pollOnce({ ...t, amazon: fakeAmazon([silo()]), now: minutes(20) });
    expect(currentBook(t.db)).toBeNull();
  });

  it('ignores a same-titled document that predates the send', async () => {
    const t = setup();
    const amazon = fakeAmazon([
      silo({ asin: 'OLD', acquiredAt: minutes(-60).getTime() }),
    ]);
    await pollOnce({ ...t, amazon, now: minutes(10) });
    expect(t.db.query('SELECT asin FROM books').get()).toEqual({ asin: null });
  });

  it('one failing book does not stop the others', async () => {
    const t = setup();
    const second = insertBook(t.db, {
      ...t.book,
      documentTitle: 'Wool - Hugh Howey',
      coverJpeg: null,
    });
    markSent(t.db, second.id, sentAt);
    const requested: string[] = [];
    const amazon: AmazonClient = {
      listDocuments: async () => [
        silo({ asin: 'B1' }),
        { ...silo({ asin: 'B2' }), title: 'Wool - Hugh Howey' },
      ],
      readPosition: async (asin) => {
        requested.push(asin);
        if (asin === 'B1') throw new Error('sidecar B1: HTTP 500');
        return 10;
      },
    };
    await pollOnce({ ...t, amazon, now: minutes(20) });
    expect(requested).toEqual(['B1', 'B2']);
    expect(currentBook(t.db)?.asin).toBe('B2');
    expect(t.logs.some((line) => line.includes('sidecar B1'))).toBe(true);
  });

  it('skips documents gone from Amazon', async () => {
    const t = setup();
    await pollOnce({
      ...t,
      amazon: fakeAmazon([silo()], { NEW: 5 }),
      now: minutes(20),
    });
    const requested: string[] = [];
    await pollOnce({
      ...t,
      amazon: {
        listDocuments: async () => [],
        readPosition: async (asin) => {
          requested.push(asin);
          return 6;
        },
      },
      now: minutes(30),
    });
    expect(requested).toEqual([]);
  });

  it('alerts once after 24 hours of failed polls', async () => {
    const t = setup();
    const amazon: AmazonClient = {
      listDocuments: async () => {
        throw new SyntaxError('Unexpected token <');
      },
      readPosition: async () => null,
    };
    await pollOnce({ ...t, amazon, now: minutes(10) });
    await pollOnce({ ...t, amazon, now: minutes(10 + 23 * 60) });
    expect(t.alerts).toEqual([]);
    await pollOnce({ ...t, amazon, now: minutes(10 + 24 * 60 + 1) });
    await pollOnce({ ...t, amazon, now: minutes(10 + 25 * 60) });
    expect(t.alerts).toEqual(['reading-api: no successful poll in 24 hours']);
    await pollOnce({
      ...t,
      amazon: fakeAmazon([]),
      now: minutes(10 + 26 * 60),
    });
    expect(t.alerts).toEqual([
      'reading-api: no successful poll in 24 hours',
      'reading-api: Amazon is back',
    ]);
  });

  it('retries the rejected alert when the email fails', async () => {
    const t = setup();
    let emailWorks = false;
    const amazon: AmazonClient = {
      listDocuments: async () => {
        throw new AmazonAuthError('HTTP 401');
      },
      readPosition: async () => null,
    };
    const alert = async (subject: string) => {
      if (!emailWorks) throw new Error('resend down');
      t.alerts.push(subject);
    };
    await pollOnce({ ...t, alert, amazon, now: minutes(10) });
    emailWorks = true;
    await pollOnce({ ...t, alert, amazon, now: minutes(20) });
    await pollOnce({ ...t, alert, amazon, now: minutes(30) });
    expect(t.alerts).toEqual(['reading-api: Amazon rejected the device']);
  });
});
