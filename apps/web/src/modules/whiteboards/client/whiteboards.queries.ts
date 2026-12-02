import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import {
  getWhiteboard,
  listMyWhiteboards,
  listSpaceWhiteboards,
} from "@/modules/whiteboards/server/api.functions";
import { getStandaloneWhiteboardAccess } from "@/modules/whiteboards/server/standalone.functions";
import { queryKeys } from "@/lib/query-keys";

export interface MyWhiteboardsFilter {
  search?: string;
  scope?: "personal" | "spaces";
  spaceId?: string;
  updatedAfter?: number;
}

export const myWhiteboardsQueryOptions = (
  status: "active" | "archived",
  filters?: MyWhiteboardsFilter,
) => {
  const activeFilters = filters && (
    filters.search || filters.scope || filters.spaceId || filters.updatedAfter !== undefined
  )
    ? {
        ...(filters.search ? { search: filters.search } : {}),
        ...(filters.scope ? { scope: filters.scope } : {}),
        ...(filters.spaceId ? { spaceId: filters.spaceId } : {}),
        ...(filters.updatedAfter !== undefined ? { updatedAfter: filters.updatedAfter } : {}),
      }
    : undefined;
  return infiniteQueryOptions({
    queryKey: queryKeys.whiteboards.list(status, activeFilters),
    queryFn: ({ pageParam, signal }) =>
      listMyWhiteboards({ data: { status, ...activeFilters, cursor: pageParam }, signal }),
    initialPageParam: undefined as { updatedAt: number; id: string } | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 15 * 1000,
    gcTime: 5 * 60 * 1000,
  });
};

export const spaceWhiteboardsQueryOptions = (spaceId: string) =>
  infiniteQueryOptions({
    queryKey: queryKeys.spaces.whiteboards(spaceId),
    queryFn: ({ pageParam, signal }) =>
      listSpaceWhiteboards({ data: { spaceId, cursor: pageParam }, signal }),
    initialPageParam: undefined as { updatedAt: number; id: string } | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 15 * 1000,
    gcTime: 1000 * 60 * 5,
  });

// Revision contents are immutable, but this payload also carries mutable title,
// lifecycle, and access metadata. Five minutes avoids repeating the session +
// three-table lookup on every card hover while fetchQuery still refreshes stale
// or explicitly invalidated entries before route decisions.
export const whiteboardQueryOptions = (whiteboardId: string) =>
  queryOptions({
    queryKey: queryKeys.whiteboards.detail(whiteboardId),
    queryFn: ({ signal }) =>
      getWhiteboard({ data: { whiteboardId }, signal }),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: false,
  });

// Standalone-board socket/asset authority. This is the query the board route
// needs before its first asset can render, so the route loader prefetches it
// beside the document instead of the client re-rolling it after first paint.
// The WebSocket connect still mints a fresh token on every attempt (see
// `getStandaloneWebSocketUri`); this cached entry authorizes assets and the
// first paint. Sharing the key keeps the board-list invalidation boundary that
// whiteboard-query-cache.test.ts pins: list refreshes must not re-roll tokens.
// Proactive refresh interval for standalone whiteboard JWTs (well under the 60m TTL)
// so HTTP actions (PDF import, code run, MathInk, bookmark unfurl) never 401 on a
// focused tab left open past an hour.
export const STANDALONE_WHITEBOARD_ACCESS_REFRESH_MS = 45 * 60_000;

export const standaloneWhiteboardAccessQueryOptions = (whiteboardId: string) =>
  queryOptions({
    queryKey: queryKeys.whiteboards.standaloneAccess(whiteboardId),
    queryFn: ({ client, queryKey, signal }) => {
      // Preserve the tab's existing `solo_<uuid>` connectionId on proactive
      // 45-minute refreshes so HTTP side-channels (like Assistant tool calls)
      // stay bound to the live WebSocket session.
      const existingConnectionId = client.getQueryData<{ connectionId?: string }>(queryKey)?.connectionId;
      return getStandaloneWhiteboardAccess({
        data: {
          whiteboardId,
          ...(existingConnectionId ? { connectionId: existingConnectionId } : {}),
        },
        signal,
      });
    },
    staleTime: 30 * 60_000,
    refetchInterval: STANDALONE_WHITEBOARD_ACCESS_REFRESH_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
