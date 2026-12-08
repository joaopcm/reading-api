import type { Book } from './types';

const KINDLE_POSITIONS_PER_BODY_BYTE = 0.968;

export type Snapshot = {
  title: string;
  author: string;
  percentage: number;
  lastReadAt: string;
  coverVersion: string | null;
  spineColor: string | null;
};

export function flipAuthor(author: string): string {
  const parts = author.split(',');
  if (parts.length !== 2) return author;
  const [last = '', first = ''] = parts.map((part) => part.trim());
  return first && last ? `${first} ${last}` : author;
}

export function documentFileName(title: string, author: string): string {
  return `${title} - ${author}.epub`.replace(/[/\\:*?"<>|]/g, '-');
}

export function percentage(
  position: number | null,
  bodyBytes: number,
  readStatus: string | null,
): number {
  if (readStatus === 'READ') return 1;
  if (position === null || bodyBytes <= 0) return 0;
  return Math.min(1, position / (KINDLE_POSITIONS_PER_BODY_BYTE * bodyBytes));
}

export function toSnapshot(book: Book): Snapshot {
  if (!book.lastChangedAt) {
    throw new Error(`book ${book.id} has never been read`);
  }
  return {
    title: book.title,
    author: book.author,
    percentage: percentage(book.position, book.bodyBytes, book.readStatus),
    lastReadAt: book.lastChangedAt,
    coverVersion: book.coverVersion,
    spineColor: book.spineColor,
  };
}
