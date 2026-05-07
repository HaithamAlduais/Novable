import * as CFI from 'foliate-js/epubcfi.js';
import type { Book, BookFormat, SearchExcerpt } from '@/types/book';
import type { AppService } from '@/types/system';
import { DocumentLoader, BookDoc } from '@/libs/document';
import { formatTitle } from '@/utils/book';
import { createRejectFilter } from '@/utils/node';
import { isPseStreamFileName } from '@/services/opds/pseStream';
import {
  computeBookNav,
  hydrateBookNav,
  BOOK_NAV_VERSION,
  updateToc,
} from '@/services/nav';
import { DEFAULT_BOOK_SEARCH_CONFIG } from '@/services/constants';
import type { EnvConfigType } from '@/services/environment';

const MAX_TOTAL_HITS = 120;
const MAX_HITS_PER_BOOK = 10;

export interface LibraryFullTextHit {
  bookHash: string;
  bookTitle: string;
  format: BookFormat;
  cfi: string;
  excerpt: SearchExcerpt;
}

const SKIPPED_FORMATS: ReadonlySet<BookFormat> = new Set(['CBZ']);

function sectionCfi(bookDoc: BookDoc, sectionIndex: number, range: Range): string {
  const section = bookDoc.sections[sectionIndex];
  const baseCFI = section?.cfi ?? CFI.fake.fromIndex(sectionIndex);
  return CFI.joinIndir(baseCFI, CFI.fromRange(range));
}

async function maybeHydrateReflowableEpubNav(bookDoc: BookDoc, book: Book, appService: AppService) {
  if (book.format !== 'EPUB') return;
  if (bookDoc.rendition?.layout === 'pre-paginated') return;
  if (!bookDoc.sections.some((s) => !s.cfi)) return;
  try {
    const cachedNav = await appService.loadBookNav(book);
    if (cachedNav?.version === BOOK_NAV_VERSION && process.env.NODE_ENV === 'production') {
      hydrateBookNav(bookDoc, cachedNav);
    } else {
      const freshNav = await computeBookNav(bookDoc);
      hydrateBookNav(bookDoc, freshNav);
      try {
        await appService.saveBookNav(book, freshNav);
      } catch {
        /* best-effort cache */
      }
    }
    await updateToc(bookDoc, false, 'none');
  } catch (e) {
    console.warn('libraryFullTextSearch: nav hydrate skipped', book.hash, e);
  }
}

async function collectHitsFromBookDoc(
  bookDoc: BookDoc,
  book: Book,
  query: string,
  signal: AbortSignal,
): Promise<LibraryFullTextHit[]> {
  const [{ searchMatcher }, { textWalker }] = await Promise.all([
    import('foliate-js/search.js'),
    import('foliate-js/text-walker.js'),
  ]);

  const jaRuby = book.primaryLanguage?.startsWith('ja');
  const matcher = searchMatcher(textWalker, {
    ...DEFAULT_BOOK_SEARCH_CONFIG,
    defaultLocale: book.primaryLanguage || 'en',
    acceptNode: createRejectFilter({
      tags: jaRuby ? ['rt'] : [],
    }),
  });

  const hits: LibraryFullTextHit[] = [];
  const title = formatTitle(book.title);

  for (let index = 0; index < bookDoc.sections.length; index++) {
    if (signal.aborted || hits.length >= MAX_HITS_PER_BOOK) break;
    const section = bookDoc.sections[index];
    if (!section?.createDocument) continue;

    try {
      const doc = await section.createDocument();
      for (const { range, excerpt } of matcher(doc, query)) {
        if (signal.aborted || hits.length >= MAX_HITS_PER_BOOK) break;
        hits.push({
          bookHash: book.hash,
          bookTitle: title,
          format: book.format,
          cfi: sectionCfi(bookDoc, index, range as Range),
          excerpt,
        });
      }
    } catch (e) {
      console.warn('libraryFullTextSearch: section scan failed', book.hash, index, e);
    }
  }

  return hits;
}

function shouldSkipBook(book: Book): boolean {
  if (book.deletedAt) return true;
  if (book.url && isPseStreamFileName(book.url)) return true;
  if (SKIPPED_FORMATS.has(book.format)) return true;
  return false;
}

export async function searchLibraryFullText(
  books: Book[],
  query: string,
  envConfig: EnvConfigType,
  signal: AbortSignal,
  onProgress?: (scanned: number, total: number) => void,
): Promise<LibraryFullTextHit[]> {
  const candidates = books.filter((b) => !shouldSkipBook(b));
  const appService = await envConfig.getAppService();
  const out: LibraryFullTextHit[] = [];
  let scanned = 0;

  const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

  onProgress?.(0, candidates.length);

  for (const book of candidates) {
    if (signal.aborted || out.length >= MAX_TOTAL_HITS) break;

    try {
      const content = await appService.loadBookContent(book);
      const loader = new DocumentLoader(content.file);
      const { book: bookDoc } = await loader.open();

      await maybeHydrateReflowableEpubNav(bookDoc, book, appService);

      const hits = await collectHitsFromBookDoc(bookDoc, book, query, signal);
      for (const h of hits) {
        if (out.length >= MAX_TOTAL_HITS) break;
        out.push(h);
      }
    } catch (e) {
      console.warn('libraryFullTextSearch: book skipped', book.hash, e);
    }

    scanned += 1;
    onProgress?.(scanned, candidates.length);
    await yieldToUi();
  }

  return out;
}
