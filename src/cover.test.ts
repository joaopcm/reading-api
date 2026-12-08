import { beforeAll, describe, expect, it, spyOn } from 'bun:test';
import sharp from 'sharp';
import { findCover, prepareCover } from './cover';

let png: Uint8Array;

beforeAll(async () => {
  spyOn(console, 'error').mockImplementation(() => {});
  const left = await sharp({
    create: { width: 150, height: 450, channels: 3, background: '#112233' },
  })
    .png()
    .toBuffer();
  png = new Uint8Array(
    await sharp({
      create: { width: 300, height: 450, channels: 3, background: '#ffffff' },
    })
      .composite([{ input: left, left: 0, top: 0 }])
      .png()
      .toBuffer(),
  );
});

type Route = (url: URL) => Response | undefined;

function stubFetch(route: Route) {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push(url.toString());
    return route(url) ?? new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

const json = (body: unknown) => Response.json(body);

describe('prepareCover', () => {
  it('resizes to 240 wide jpeg with a 12-char version and the left edge colour', async () => {
    const cover = await prepareCover(png);
    if (!cover) throw new Error('expected a cover');
    const { width, format } = await sharp(cover.jpeg).metadata();
    expect(width).toBe(240);
    expect(format).toBe('jpeg');
    expect(cover.version).toMatch(/^[0-9a-f]{12}$/);
    const [r, g, b] = [1, 3, 5].map((i) =>
      Number.parseInt(cover.spineColor.slice(i, i + 2), 16),
    );
    expect(Math.abs((r ?? 0) - 0x11)).toBeLessThanOrEqual(2);
    expect(Math.abs((g ?? 0) - 0x22)).toBeLessThanOrEqual(2);
    expect(Math.abs((b ?? 0) - 0x33)).toBeLessThanOrEqual(2);
  });

  it("null on bytes sharp can't read", async () => {
    expect(await prepareCover(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe('findCover', () => {
  const book = { title: 'Silo', author: 'Hugh Howey' };

  it('uses the embedded cover first', async () => {
    const { fetchFn, calls } = stubFetch(() => undefined);
    expect(await findCover({ ...book, embedded: png }, fetchFn)).not.toBeNull();
    expect(calls).toEqual([]);
  });

  it('falls back to Open Library', async () => {
    const { fetchFn, calls } = stubFetch((url) => {
      if (url.host === 'openlibrary.org')
        return json({ docs: [{ cover_i: 42 }] });
      if (
        url.host === 'covers.openlibrary.org' &&
        url.pathname === '/b/id/42-L.jpg'
      )
        return new Response(png);
    });
    expect(
      await findCover({ ...book, embedded: null }, fetchFn),
    ).not.toBeNull();
    expect(calls.some((call) => call.includes('googleapis'))).toBe(false);
  });

  it('falls back to Google Books', async () => {
    const { fetchFn, calls } = stubFetch((url) => {
      if (url.host === 'openlibrary.org') return json({ docs: [] });
      if (url.host === 'www.googleapis.com')
        return json({
          items: [
            {
              volumeInfo: {
                imageLinks: { thumbnail: 'http://books.google.com/cover?id=1' },
              },
            },
          ],
        });
      if (url.toString() === 'https://books.google.com/cover?id=1')
        return new Response(png);
    });
    expect(
      await findCover({ ...book, embedded: null }, fetchFn),
    ).not.toBeNull();
    expect(calls).toContain('https://books.google.com/cover?id=1');
  });

  it('null when nothing is found', async () => {
    const { fetchFn } = stubFetch((url) => {
      if (url.host === 'openlibrary.org') return json({ docs: [] });
      if (url.host === 'www.googleapis.com') return json({ totalItems: 0 });
    });
    expect(await findCover({ ...book, embedded: null }, fetchFn)).toBeNull();
  });

  it('null when a lookup throws', async () => {
    const fetchFn = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await findCover({ ...book, embedded: null }, fetchFn)).toBeNull();
  });
});

describe('findCover, offline and timeouts', () => {
  it('never looks a book up when online is false', async () => {
    const { fetchFn, calls } = stubFetch(() => json({ docs: [] }));
    expect(
      await findCover(
        { title: 'Silo', author: 'Hugh Howey', embedded: null, online: false },
        fetchFn,
      ),
    ).toBeNull();
    expect(calls).toEqual([]);
  });

  it('looks up with a timeout', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchFn = (async (_input: string, init: RequestInit = {}) => {
      signals.push(init.signal);
      return json({ docs: [] });
    }) as unknown as typeof fetch;
    await findCover(
      { title: 'Silo', author: 'Hugh Howey', embedded: null },
      fetchFn,
    );
    expect(signals.length).toBeGreaterThan(0);
    for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  });
});
