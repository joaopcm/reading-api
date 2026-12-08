import { describe, expect, it } from 'bun:test';
import { strToU8, zipSync } from 'fflate';
import { EpubError, readEpub } from './epub';
import { makeEpub } from './test/make-epub';

const cover = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
const page = (body: string) =>
  `<html><head><title>x</title></head><body class="c">${body}</body></html>`;

describe('readEpub', () => {
  it('reads title and author', () => {
    const facts = readEpub(
      makeEpub({ title: 'Silo', author: 'Howey, Hugh', spine: [page('')] }),
    );
    expect(facts.title).toBe('Silo');
    expect(facts.author).toBe('Howey, Hugh');
  });

  it('sums body html bytes in spine order', () => {
    const facts = readEpub(
      makeEpub({ spine: [page('<p>olá</p>'), page('<p>a</p>')] }),
    );
    expect(facts.bodyBytes).toBe(19);
  });

  it('counts a whole file without a body tag', () => {
    expect(readEpub(makeEpub({ spine: ['<p>x</p>'] })).bodyBytes).toBe(8);
  });

  it('finds an epub2 cover', () => {
    const facts = readEpub(
      makeEpub({ spine: [page('')], cover: { bytes: cover, style: 'epub2' } }),
    );
    expect(facts.cover).toEqual(cover);
  });

  it('finds an epub3 cover', () => {
    const facts = readEpub(
      makeEpub({ spine: [page('')], cover: { bytes: cover, style: 'epub3' } }),
    );
    expect(facts.cover).toEqual(cover);
  });

  it('null cover when none', () => {
    expect(readEpub(makeEpub({ spine: [page('')] })).cover).toBeNull();
  });

  it('throws EpubError on a non-zip', () => {
    expect(() => readEpub(strToU8('not a zip'))).toThrow(EpubError);
  });

  it('throws EpubError without container.xml', () => {
    expect(() => readEpub(zipSync({ a: strToU8('b') }))).toThrow(
      'META-INF/container.xml',
    );
  });
});
