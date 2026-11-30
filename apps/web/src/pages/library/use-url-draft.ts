import { useCallback, useState } from "react";

/**
 * A search box whose text the URL follows a beat behind.
 *
 * What the box last put in the URL is remembered until the URL has caught up
 * with it. That one change is not news — adopting it would undo whatever was
 * typed while it caught up — and is consumed when it arrives. Every other
 * change of the URL (back, another control's search) replaces the draft, even
 * one that lands on a query this box sent at some earlier point.
 */
export function useUrlDraft(routeQuery: string) {
  const [previousRouteQuery, setPreviousRouteQuery] = useState(routeQuery);
  const [draft, setDraft] = useState(routeQuery);
  const [sentQuery, setSentQuery] = useState<string | null>(null);
  if (previousRouteQuery !== routeQuery) {
    setPreviousRouteQuery(routeQuery);
    if (routeQuery === sentQuery) setSentQuery(null);
    else {
      setSentQuery(null);
      setDraft(routeQuery);
    }
  }
  /** The box is about to put `query` in the URL. */
  const noteSent = useCallback((query: string) => setSentQuery(query), []);
  return { draft, setDraft, noteSent };
}
