import type { Database } from 'bun:sqlite';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { documentFileName, flipAuthor, toSnapshot } from './book';
import type { Config } from './config';
import type { findCover as FindCover } from './cover';
import {
  countBooks,
  currentBook,
  deleteBook,
  findUnfinishedByDocumentTitle,
  getAmazonState,
  getCover,
  insertBook,
  loadCredentials,
  markSent,
  updateBook,
} from './db';
import { EpubError, readEpub } from './epub';
import type { Book } from './types';

const MAX_EPUB_BYTES = 29_000_000;

type AppDeps = {
  db: Database;
  config: Config;
  send: (book: Book, epub: Uint8Array) => Promise<void>;
  findCover: typeof FindCover;
  now: () => Date;
};

const error = (status: number, message: string) =>
  Response.json({ error: message }, { status });

const bytes = (n: number) => n.toLocaleString('en-US');

function hasKey(request: Request, key: string): boolean {
  const given = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${key}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function withoutExtension(name: string): string {
  return name.replace(/\.epub$/i, '').trim();
}

async function uploadBook(deps: AppDeps, request: Request): Promise<Response> {
  const { db, config } = deps;
  const form = await request.formData().catch(() => null);
  if (!form) {
    return error(400, 'send the book as multipart/form-data with a file field');
  }
  const file = form.get('file');
  if (!(file instanceof File)) {
    return error(400, 'missing the file field with the EPUB');
  }
  if (file.size > MAX_EPUB_BYTES) {
    return error(
      413,
      `the EPUB is ${bytes(file.size)} bytes; the limit is ${bytes(MAX_EPUB_BYTES)} bytes (Resend's 40 MB email limit after Base64)`,
    );
  }

  const privateField = form.get('private');
  const privateValue =
    typeof privateField === 'string' ? privateField.trim().toLowerCase() : '';
  if (!['', 'true', 'false'].includes(privateValue)) {
    return error(400, `private must be true or false, got "${privateField}"`);
  }
  const hidden = privateValue === 'true';

  const epub = new Uint8Array(await file.arrayBuffer());
  let facts: ReturnType<typeof readEpub>;
  try {
    facts = readEpub(epub);
  } catch (cause) {
    if (cause instanceof EpubError) {
      return error(400, `not a readable EPUB: ${cause.message}`);
    }
    throw cause;
  }

  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  const title =
    field('title') ?? facts.title ?? withoutExtension(file.name || 'untitled');
  const author =
    field('author') ?? (facts.author ? flipAuthor(facts.author) : '');
  const documentTitle = withoutExtension(documentFileName(title, author));

  const existing = findUnfinishedByDocumentTitle(db, documentTitle);
  if (existing?.asin) {
    return error(
      409,
      `"${documentTitle}" is already book ${existing.id}, which isn't marked as read; two copies on Amazon couldn't be told apart`,
    );
  }
  if (existing) {
    deleteBook(db, existing.id);
    rmSync(existing.filePath, { force: true });
    console.log(
      `[upload] replacing book ${existing.id}, which Amazon never listed`,
    );
  }

  const cover = await deps.findCover({
    embedded: facts.cover,
    title,
    author,
    online: !hidden,
  });
  const filePath = join(config.dataDir, 'books', `${randomUUID()}.epub`);
  await Bun.write(filePath, epub);
  const book = insertBook(db, {
    title,
    author,
    private: hidden,
    documentTitle,
    bodyBytes: facts.bodyBytes,
    filePath,
    coverVersion: cover?.version ?? null,
    spineColor: cover?.spineColor ?? null,
    coverJpeg: cover?.jpeg ?? null,
    uploadedAt: deps.now().toISOString(),
  });

  try {
    await deps.send(book, epub);
  } catch (cause) {
    deleteBook(db, book.id);
    rmSync(filePath, { force: true });
    const message = cause instanceof Error ? cause.message : String(cause);
    return error(502, `sending to the Kindle failed: ${message}`);
  }
  markSent(db, book.id, deps.now());

  return Response.json(
    { id: book.id, documentTitle, coverVersion: book.coverVersion },
    { status: 201 },
  );
}

async function patchBook(
  deps: AppDeps,
  request: Request,
  id: number,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return error(400, 'send a JSON object with title, author or private');
  }
  const { title, author, private: hidden } = body;
  if (
    (title !== undefined && (typeof title !== 'string' || !title.trim())) ||
    (author !== undefined && typeof author !== 'string') ||
    (hidden !== undefined && typeof hidden !== 'boolean')
  ) {
    return error(
      400,
      'title must be a non-empty string, author a string and private a boolean',
    );
  }
  const book = updateBook(deps.db, id, {
    title: title as string | undefined,
    author: author as string | undefined,
    private: hidden as boolean | undefined,
  });
  return book ? Response.json(book) : error(404, `no book ${id}`);
}

export function createApp(deps: AppDeps) {
  const { db, config } = deps;
  mkdirSync(join(config.dataDir, 'books'), { recursive: true });

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const method = request.method;

    if (method === 'GET' && pathname === '/health') return new Response('ok');

    const coverMatch = pathname.match(/^\/cover\/([0-9a-f]+)$/);
    if (method === 'GET' && (pathname === '/current' || coverMatch)) {
      if (!hasKey(request, config.readKey)) return error(401, 'unauthorized');
      if (coverMatch?.[1]) {
        const cover = getCover(db, coverMatch[1]);
        if (!cover) return error(404, 'no cover with that version');
        return new Response(cover, {
          headers: {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        });
      }
      const book = currentBook(db);
      if (!book) return new Response(null, { status: 204 });
      return Response.json(toSnapshot(book), {
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    const bookMatch = pathname.match(/^\/books\/(\d+)$/);
    const isAdminRoute =
      (method === 'POST' && pathname === '/books') ||
      (method === 'PATCH' && bookMatch) ||
      (method === 'GET' && pathname === '/status');
    if (!isAdminRoute) return error(404, 'not found');
    if (!hasKey(request, config.adminKey)) return error(401, 'unauthorized');

    if (pathname === '/status') {
      return Response.json({
        amazon: getAmazonState(db),
        registered: loadCredentials(db) !== null,
        books: countBooks(db),
      });
    }
    if (bookMatch?.[1]) return patchBook(deps, request, Number(bookMatch[1]));
    return uploadBook(deps, request);
  };
}
