// A search box whose text lives in the URL's `q` (so a search can be bookmarked), updated
// once typing pauses. Shared by the product and order lists.
import { useEffect, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import { withFilter } from './catalogue.ts';

/**
 * Returns the box's text and its setter. Typing updates the URL after `delayMs`; when the
 * URL's `q` changes from outside (Back, a bookmark), the box follows it instead of pushing
 * its old text back (M2 notes, "A search box that fights the Back button").
 */
export function useSearchBox(
  urlQ: string,
  setSearch: SetURLSearchParams,
  delayMs = 300,
): [string, (text: string) => void] {
  const [typed, setTyped] = useState(urlQ);
  // React's "adjust state when a prop changes": remember the last q seen in the URL.
  const [seenQ, setSeenQ] = useState(urlQ);
  if (urlQ !== seenQ) {
    setSeenQ(urlQ);
    if (typed.trim() !== urlQ) setTyped(urlQ);
  }
  useEffect(() => {
    const q = typed.trim();
    if (q === urlQ) return;
    const timer = setTimeout(() => {
      setSearch((current) => withFilter(current, 'q', q), { replace: true });
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [typed, urlQ, setSearch, delayMs]);
  return [typed, setTyped];
}
