import { describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './config';
import { openDb, recordObservation } from './db';
import { ResendError } from './resend';
import { createApp } from './server';
import { makeEpub } from './test/make-epub';
import type { Book } from './types';

const READ = 'r'.repeat(32);
const ADMIN = 'a'.repeat(32);
const now = new Date('2026-12-08T18:00:00.000Z');
const page = (body: string) => `<html><body>${body}</body></html>`;
const coverResult = {
  jpeg: new Uint8Array([0xff, 0xd8, 9]),
  version: 'abcdefabcdef',
  spineColor: '#112233',
};

function setup(
  send: (book: Book, epub: Uint8Array) => Promise<void> = async () => {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'reading-api-'));
  const config: Config = {
    port: 3000,
    dataDir,
    readKey: READ,
    adminKey: ADMIN,
    resendApiKey: 're_test',
    kindleEmail: 'reader@kindle.com',
    fromEmail: 'kindle@mail.jopcmelo.com',
    replyTo: 'me@example.com',
    alertEmail: 'me@example.com',
  };
  const db = openDb(':memory:');
  const sent: Book[] = [];
  const coverLookups: { online?: boolean }[] = [];
  const app = createApp({
    db,
    config,
    send: async (book, epub) => {
      sent.push(book);
      await send(book, epub);
    },
    findCover: async (input) => {
      coverLookups.push(input);
      return coverResult;
    },
    now: () => now,
  });
  return { app, db, dataDir, sent, coverLookups };
}

const request = (path: string, key?: string, init: RequestInit = {}) =>
  new Request(`http://reading-api${path}`, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
  });

function upload(
  file: Blob,
  fields: Record<string, string> = {},
  name = 'silo.epub',
) {
  const form = new FormData();
  form.set('file', new File([file], name));
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return request('/books', ADMIN, { method: 'POST', body: form });
}

type Created = {
  id: number;
  documentTitle: string;
  coverVersion: string | null;
};
type Failure = { error: string };
const json = <T>(response: Response) => response.json() as Promise<T>;

const siloEpub = () =>
  new Blob([
    makeEpub({
      title: 'Silo',
      author: 'Howey, Hugh',
      spine: [page('<p>a</p>')],
    }),
  ]);

describe('createApp', () => {
  it('401 without the right key', async () => {
    const { app } = setup();
    for (const [method, path] of [
      ['GET', '/current'],
      ['GET', '/cover/abcdefabcdef'],
      ['POST', '/books'],
      ['PATCH', '/books/1'],
      ['GET', '/status'],
    ] as const) {
      expect((await app(request(path, undefined, { method }))).status).toBe(
        401,
      );
      expect((await app(request(path, 'wrong', { method }))).status).toBe(401);
    }
  });

  it('the read key cannot upload', async () => {
    const { app } = setup();
    const response = await app(
      request('/books', READ, { method: 'POST', body: new FormData() }),
    );
    expect(response.status).toBe(401);
  });

  it('the admin key cannot read /current', async () => {
    const { app } = setup();
    expect((await app(request('/current', ADMIN))).status).toBe(401);
  });

  it('health is open', async () => {
    const { app } = setup();
    const response = await app(request('/health'));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
  });

  it('204 when nothing is current, then 200 with the snapshot shape', async () => {
    const { app, db } = setup();
    expect((await app(request('/current', READ))).status).toBe(204);

    const created = await json<Created>(await app(upload(siloEpub())));
    recordObservation(
      db,
      created.id,
      { position: 4, readStatus: 'UNKNOWN' },
      now,
    );

    const response = await app(request('/current', READ));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      title: 'Silo',
      author: 'Hugh Howey',
      percentage: 4 / (0.968 * 8),
      lastReadAt: now.toISOString(),
      coverVersion: 'abcdefabcdef',
      spineColor: '#112233',
    });
  });

  it('serves a stored cover immutable', async () => {
    const { app } = setup();
    await app(upload(siloEpub()));
    const response = await app(request('/cover/abcdefabcdef', READ));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      coverResult.jpeg,
    );
  });

  it('404s an unknown version', async () => {
    const { app } = setup();
    expect((await app(request('/cover/000000000000', READ))).status).toBe(404);
  });

  it('uploads, stores and sends', async () => {
    const { app, db, sent } = setup();
    const response = await app(upload(siloEpub()));
    expect(response.status).toBe(201);
    const body = await json<Created>(response);
    expect(body).toEqual({
      id: expect.any(Number),
      documentTitle: 'Silo - Hugh Howey',
      coverVersion: 'abcdefabcdef',
    });
    expect(sent).toHaveLength(1);
    const row = db
      .query<{ file_path: string; sent_at: string }, [number]>(
        'SELECT file_path, sent_at FROM books WHERE id = ?',
      )
      .get(body.id);
    expect(existsSync(row?.file_path ?? '')).toBe(true);
    expect(row?.sent_at).toBe(now.toISOString());
  });

  it('uses the upload overrides and falls back to the file name', async () => {
    const { app } = setup();
    const untitled = new Blob([makeEpub({ spine: [page('x')] })]);
    const response = await app(
      upload(untitled, { author: 'Someone' }, 'Wool Omnibus.epub'),
    );
    expect((await json<Created>(response)).documentTitle).toBe(
      'Wool Omnibus - Someone',
    );
  });

  it('413 over 29,000,000 bytes', async () => {
    const { app, sent } = setup();
    const response = await app(upload(new Blob([new Uint8Array(29_000_001)])));
    expect(response.status).toBe(413);
    const { error } = await json<Failure>(response);
    expect(error).toContain('29,000,000');
    expect(error).toContain('29,000,001');
    expect(sent).toHaveLength(0);
  });

  it('400s a file that is not an epub', async () => {
    const { app, dataDir, sent } = setup();
    const response = await app(upload(new Blob(['not a zip'])));
    expect(response.status).toBe(400);
    expect((await json<Failure>(response)).error).toContain('zip');
    expect(sent).toHaveLength(0);
    expect(readdirSync(join(dataDir, 'books'))).toEqual([]);
  });

  it('rolls back when resend fails', async () => {
    const { app, db, dataDir } = setup(async () => {
      throw new ResendError('422 invalid from');
    });
    const response = await app(upload(siloEpub()));
    expect(response.status).toBe(502);
    expect((await json<Failure>(response)).error).toContain('422 invalid from');
    expect(db.query('SELECT COUNT(*) AS n FROM books').get()).toEqual({ n: 0 });
    expect(readdirSync(join(dataDir, 'books'))).toEqual([]);
  });

  it('PATCH renames and hides', async () => {
    const { app, db } = setup();
    const { id } = await json<Created>(await app(upload(siloEpub())));
    recordObservation(db, id, { position: 4, readStatus: null }, now);

    const renamed = await app(
      request(`/books/${id}`, ADMIN, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Silo (Wool 1)' }),
      }),
    );
    expect(renamed.status).toBe(200);
    expect(
      (await json<{ title: string }>(await app(request('/current', READ))))
        .title,
    ).toBe('Silo (Wool 1)');

    await app(
      request(`/books/${id}`, ADMIN, {
        method: 'PATCH',
        body: JSON.stringify({ private: true }),
      }),
    );
    expect((await app(request('/current', READ))).status).toBe(204);
  });

  it('PATCH 404s an unknown book and 400s bad fields', async () => {
    const { app } = setup();
    const patch = (body: unknown) =>
      app(
        request('/books/99', ADMIN, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
      );
    expect((await patch({ title: 'x' })).status).toBe(404);
    expect((await patch({ private: 'yes' })).status).toBe(400);
  });

  it('status reports amazon state and registration', async () => {
    const { app } = setup();
    const body = await json<{
      registered: boolean;
      books: number;
      amazon: { status: string };
    }>(await app(request('/status', ADMIN)));
    expect(body.registered).toBe(false);
    expect(body.books).toBe(0);
    expect(body.amazon.status).toBe('ok');
  });
});

describe('createApp, fixes', () => {
  it('a re-upload replaces a send Amazon never listed', async () => {
    spyOn(console, 'log').mockImplementation(() => {});
    const { app, db, dataDir, sent } = setup();
    await app(upload(siloEpub()));
    const second = await app(upload(siloEpub()));
    expect(second.status).toBe(201);
    expect(sent).toHaveLength(2);
    expect(db.query('SELECT id FROM books').all()).toEqual([
      { id: (await json<Created>(second)).id },
    ]);
    expect(readdirSync(join(dataDir, 'books'))).toHaveLength(1);
  });

  it('still refuses a duplicate once Amazon has the first copy', async () => {
    const { app, db } = setup();
    const first = await json<Created>(await app(upload(siloEpub())));
    db.query('UPDATE books SET asin = ? WHERE id = ?').run('A1', first.id);
    expect((await app(upload(siloEpub()))).status).toBe(409);
  });

  it('reads private as true or false and refuses anything else', async () => {
    const { app, db } = setup();
    const created = await json<Created>(
      await app(upload(siloEpub(), { private: 'TRUE' })),
    );
    expect(
      db.query('SELECT private FROM books WHERE id = ?').get(created.id),
    ).toEqual({ private: 1 });
    const response = await app(
      upload(new Blob([makeEpub({ title: 'Wool', spine: [page('x')] })]), {
        private: 'yes',
      }),
    );
    expect(response.status).toBe(400);
    expect((await json<Failure>(response)).error).toContain('private');
  });

  it('private books never ask Open Library or Google', async () => {
    const { app, coverLookups } = setup();
    await app(upload(siloEpub(), { private: 'true' }));
    expect(coverLookups[0]?.online).toBe(false);
  });
});
