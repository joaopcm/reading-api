import { posix } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { strFromU8, unzipSync } from 'fflate';

export type EpubFacts = {
  title: string | null;
  author: string | null;
  bodyBytes: number;
  cover: Uint8Array | null;
};

export class EpubError extends Error {}

type Attributes = Record<string, string | undefined>;
type ManifestItem = {
  '@_id'?: string;
  '@_href'?: string;
  '@_properties'?: string;
};

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  isArray: (name) =>
    ['item', 'itemref', 'meta', 'title', 'creator', 'rootfile'].includes(name),
});

function text(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  if (first === undefined || first === null) return null;
  const raw =
    typeof first === 'object'
      ? (first as { '#text'?: unknown })['#text']
      : first;
  const trimmed = raw === undefined ? '' : String(raw).trim();
  return trimmed || null;
}

function bodyOf(html: string): string {
  return html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
}

export function readEpub(bytes: Uint8Array): EpubFacts {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch (error) {
    throw new EpubError(`not a zip file: ${(error as Error).message}`);
  }

  const read = (path: string, what: string) => {
    const file = files[path];
    if (!file) throw new EpubError(`missing ${what} at ${path}`);
    return file;
  };

  const container = parser.parse(
    strFromU8(read('META-INF/container.xml', 'META-INF/container.xml')),
  );
  const opfPath: string | undefined =
    container?.container?.rootfiles?.rootfile?.[0]?.['@_full-path'];
  if (!opfPath) throw new EpubError('container.xml names no OPF file');

  const opf = parser.parse(strFromU8(read(opfPath, 'the OPF file')))?.package;
  if (!opf) throw new EpubError(`${opfPath} has no <package>`);

  const base = posix.dirname(opfPath);
  const resolve = (href: string) =>
    posix.normalize(posix.join(base, decodeURIComponent(href)));

  const items: ManifestItem[] = opf.manifest?.item ?? [];
  const byId = new Map(items.map((item) => [item['@_id'], item]));

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let bodyBytes = 0;
  for (const ref of (opf.spine?.itemref ?? []) as Attributes[]) {
    const href = byId.get(ref['@_idref'])?.['@_href'];
    if (!href) continue;
    const file = files[resolve(href)];
    if (!file) continue;
    bodyBytes += encoder.encode(bodyOf(decoder.decode(file))).length;
  }

  const metas: Attributes[] = opf.metadata?.meta ?? [];
  const coverId = metas.find((meta) => meta['@_name'] === 'cover')?.[
    '@_content'
  ];
  const coverItem =
    items.find((item) =>
      item['@_properties']?.split(/\s+/).includes('cover-image'),
    ) ?? (coverId ? byId.get(coverId) : undefined);
  const coverHref = coverItem?.['@_href'];

  return {
    title: text(opf.metadata?.title),
    author: text(opf.metadata?.creator),
    bodyBytes,
    cover: coverHref ? (files[resolve(coverHref)] ?? null) : null,
  };
}
