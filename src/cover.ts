import { createHash } from 'node:crypto';
import sharp from 'sharp';

const COVER_WIDTH = 240;
const SPINE_SAMPLE_WIDTH = 8;
const LOOKUP_TIMEOUT_MS = 15_000;

export type PreparedCover = {
  jpeg: Uint8Array;
  version: string;
  spineColor: string;
};

type CoverInput = {
  embedded: Uint8Array | null;
  title: string;
  author: string;
  online?: boolean;
};

function hex(value: number) {
  return Math.round(value).toString(16).padStart(2, '0');
}

export async function prepareCover(
  image: Uint8Array,
): Promise<PreparedCover | null> {
  let jpeg: Buffer;
  try {
    jpeg = await sharp(image)
      .resize({ width: COVER_WIDTH })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();
  } catch (error) {
    console.error("[cover] can't read the image:", error);
    return null;
  }
  const { height = 1 } = await sharp(jpeg).metadata();
  const spine = await sharp(jpeg)
    .extract({ left: 0, top: 0, width: SPINE_SAMPLE_WIDTH, height })
    .toBuffer();
  const { channels } = await sharp(spine).stats();
  const [r, g, b] = channels.map((channel) => channel.mean);
  return {
    jpeg: new Uint8Array(jpeg),
    version: createHash('sha1').update(jpeg).digest('hex').slice(0, 12),
    spineColor: `#${hex(r ?? 0)}${hex(g ?? 0)}${hex(b ?? 0)}`,
  };
}

async function download(url: string, fetchFn: typeof fetch) {
  const response = await fetchFn(url, {
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  return new Uint8Array(await response.arrayBuffer());
}

async function fromOpenLibrary(input: CoverInput, fetchFn: typeof fetch) {
  const search = new URL('https://openlibrary.org/search.json');
  search.search = new URLSearchParams({
    title: input.title,
    author: input.author,
    limit: '1',
    fields: 'cover_i',
  }).toString();
  const response = await fetchFn(search.toString(), {
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { docs?: { cover_i?: number }[] };
  const coverId = body.docs?.[0]?.cover_i;
  if (!coverId) return null;
  return download(
    `https://covers.openlibrary.org/b/id/${coverId}-L.jpg?default=false`,
    fetchFn,
  );
}

async function fromGoogleBooks(input: CoverInput, fetchFn: typeof fetch) {
  const search = new URL('https://www.googleapis.com/books/v1/volumes');
  search.search = new URLSearchParams({
    q: `intitle:${input.title} inauthor:${input.author}`,
    maxResults: '1',
  }).toString();
  const response = await fetchFn(search.toString(), {
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as {
    items?: { volumeInfo?: { imageLinks?: { thumbnail?: string } } }[];
  };
  const thumbnail = body.items?.[0]?.volumeInfo?.imageLinks?.thumbnail;
  if (!thumbnail) return null;
  return download(thumbnail.replace(/^http:\/\//, 'https://'), fetchFn);
}

export async function findCover(
  input: CoverInput,
  fetchFn: typeof fetch = fetch,
): Promise<PreparedCover | null> {
  if (input.embedded) {
    const cover = await prepareCover(input.embedded);
    if (cover) return cover;
  }
  if (input.online === false) return null;
  for (const [name, lookup] of [
    ['Open Library', fromOpenLibrary],
    ['Google Books', fromGoogleBooks],
  ] as const) {
    try {
      const image = await lookup(input, fetchFn);
      const cover = image ? await prepareCover(image) : null;
      if (cover) return cover;
    } catch (error) {
      console.error(
        `[cover] ${name} lookup for "${input.title}" failed:`,
        error,
      );
    }
  }
  return null;
}
