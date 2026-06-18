'use client';

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useEnv } from '@/context/EnvContext';
import { useLibraryStore } from '@/store/libraryStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { navigateToReader } from '@/utils/nav';
import { isCJKStr } from '@/utils/lang';
import {
  searchLibraryFullText,
  type LibraryFullTextHit,
} from '@/services/libraryFullTextSearch';

const MIN_QUERY_LEN_DEFAULT = 2;
const MIN_QUERY_LEN_CJK = 1;

function queryMeetsMinLength(q: string): boolean {
  const min = isCJKStr(q) ? MIN_QUERY_LEN_CJK : MIN_QUERY_LEN_DEFAULT;
  return q.trim().length >= min;
}

export default function LibraryFullSearchPanel() {
  const _ = useTranslation();
  const router = useAppRouter();
  const searchParams = useSearchParams();
  const { envConfig } = useEnv();
  const libraryBooks = useLibraryStore((s) => s.library);

  const q = (searchParams?.get('q') ?? '').trim();
  const fulltextOn = searchParams?.get('fulltext') === '1';

  const libraryFingerprint = useMemo(
    () =>
      libraryBooks
        .filter((b) => !b.deletedAt)
        .map((b) => b.hash)
        .sort()
        .join(','),
    [libraryBooks],
  );

  const [hits, setHits] = useState<LibraryFullTextHit[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!fulltextOn || !queryMeetsMinLength(q)) {
      setHits([]);
      setProgress(null);
      setBusy(false);
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }

    const ac = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ac;

    let cancelled = false;
    const booksSnapshot = useLibraryStore.getState().library;

    (async () => {
      setBusy(true);
      setHits([]);
      setProgress(null);

      try {
        const results = await searchLibraryFullText(
          booksSnapshot,
          q,
          envConfig,
          ac.signal,
          (done, total) => {
            if (!cancelled && !ac.signal.aborted) {
              setProgress({ done, total });
            }
          },
        );
        if (!cancelled && !ac.signal.aborted) {
          setHits(results);
        }
      } finally {
        if (!cancelled && !ac.signal.aborted) {
          setBusy(false);
          setProgress(null);
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [fulltextOn, q, libraryFingerprint, envConfig]);

  if (!fulltextOn || !queryMeetsMinLength(q)) {
    return null;
  }

  const openHit = (hit: LibraryFullTextHit) => {
    navigateToReader(router, [hit.bookHash], `cfi=${encodeURIComponent(hit.cfi)}`);
  };

  return (
    <section
      aria-label={_('Matches inside books')}
      className='border-base-300 bg-base-100 mb-2 rounded-lg border px-4 py-3 shadow-sm'
    >
      <div className='mb-2 flex items-center justify-between gap-2'>
        <h2 className='text-base-content/90 font-sans text-sm font-medium'>
          {_('Matches inside books')}
        </h2>
        {busy && (
          <span className='text-base-content/60 flex items-center gap-2 font-sans text-xs'>
            <span className='loading loading-spinner loading-xs' aria-hidden />
            {progress
              ? _('Scanning {{done}} / {{total}} books', {
                  done: progress.done,
                  total: progress.total,
                })
              : _('Scanning…')}
          </span>
        )}
      </div>

      {!busy && hits.length === 0 && (
        <p className='text-base-content/60 font-sans text-sm font-light'>
          {_('No matches inside book contents for this search.')}
        </p>
      )}

      {hits.length > 0 && (
        <ul className='max-h-60 divide-base-200 divide-y overflow-y-auto overscroll-contain'>
          {hits.map((hit, i) => (
            <li key={`${hit.bookHash}-${hit.cfi}-${i}`}>
              <button
                type='button'
                onClick={() => openHit(hit)}
                className={clsx(
                  'hover:bg-base-200/80 w-full rounded-md px-2 py-2 text-left transition-colors',
                  'focus-visible:ring-base-content/30 focus-visible:ring-2 focus-visible:outline-none',
                )}
              >
                <div className='text-base-content mb-1 truncate font-sans text-xs font-semibold'>
                  {hit.bookTitle}
                </div>
                <div className='text-base-content/85 line-clamp-2 font-sans text-xs font-light'>
                  <span>{hit.excerpt.pre}</span>
                  <span className='font-semibold text-red-500'>{hit.excerpt.match}</span>
                  <span>{hit.excerpt.post}</span>
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
