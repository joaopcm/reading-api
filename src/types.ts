export type Book = {
  id: number;
  title: string;
  author: string;
  private: boolean;
  documentTitle: string;
  bodyBytes: number;
  filePath: string;
  coverVersion: string | null;
  spineColor: string | null;
  uploadedAt: string;
  sentAt: string | null;
  asin: string | null;
  position: number | null;
  readStatus: string | null;
  lastChangedAt: string | null;
  unmatchedLoggedAt: string | null;
};
