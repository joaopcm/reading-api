import { describe, expect, it } from 'bun:test';
import { documentFileName, flipAuthor, percentage, toSnapshot } from './book';
import type { Book } from './types';

describe('flipAuthor', () => {
  it('flips one Last, First pair', () => {
    expect(flipAuthor('Howey, Hugh')).toBe('Hugh Howey');
  });

  it('leaves names without a comma', () => {
    expect(flipAuthor('Hugh Howey')).toBe('Hugh Howey');
  });

  it('leaves names with two commas', () => {
    expect(flipAuthor('Smith, J., Jr.')).toBe('Smith, J., Jr.');
  });
});

describe('documentFileName', () => {
  it('builds the file name', () => {
    expect(documentFileName('Silo', 'Hugh Howey')).toBe(
      'Silo - Hugh Howey.epub',
    );
  });

  it('replaces characters Amazon or filesystems reject', () => {
    expect(documentFileName('A/B: "C"?', 'D')).toBe('A-B- -C-- - D.epub');
  });
});

describe('percentage', () => {
  it('estimates Silo', () => {
    expect(percentage(38513, 1144951, 'UNKNOWN')).toBeCloseTo(0.03475, 5);
  });

  it('caps at 1', () => {
    expect(percentage(2_000_000, 1_000_000, null)).toBe(1);
  });

  it('read means finished', () => {
    expect(percentage(10, 1_000_000, 'READ')).toBe(1);
  });

  it('no position yet', () => {
    expect(percentage(null, 1000, null)).toBe(0);
  });
});

describe('toSnapshot', () => {
  it('shapes a book for the site', () => {
    const book: Book = {
      id: 1,
      title: 'Silo',
      author: 'Hugh Howey',
      private: false,
      documentTitle: 'Silo - Hugh Howey',
      bodyBytes: 1144951,
      filePath: '/data/books/1.epub',
      coverVersion: 'abcdefabcdef',
      spineColor: '#112233',
      uploadedAt: '2026-12-08T17:00:00.000Z',
      sentAt: '2026-12-08T17:00:01.000Z',
      asin: 'A1',
      position: 38513,
      readStatus: 'UNKNOWN',
      lastChangedAt: '2026-12-08T18:00:00.000Z',
      unmatchedLoggedAt: null,
    };
    expect(toSnapshot(book)).toEqual({
      title: 'Silo',
      author: 'Hugh Howey',
      percentage: percentage(38513, 1144951, 'UNKNOWN'),
      lastReadAt: '2026-12-08T18:00:00.000Z',
      coverVersion: 'abcdefabcdef',
      spineColor: '#112233',
    });
  });
});
