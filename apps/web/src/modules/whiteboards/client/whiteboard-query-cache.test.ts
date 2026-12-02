import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { queryKeys } from "@/lib/query-keys";
import {
  STANDALONE_WHITEBOARD_ACCESS_REFRESH_MS,
  standaloneWhiteboardAccessQueryOptions,
} from "./whiteboards.queries";

describe("Whiteboard query-key boundaries", () => {
  it("proactively refreshes standalone whiteboard access well before the 60m JWT TTL", () => {
    const options = standaloneWhiteboardAccessQueryOptions("whiteboard_1");
    expect(options.refetchInterval).toBe(STANDALONE_WHITEBOARD_ACCESS_REFRESH_MS);
    expect(STANDALONE_WHITEBOARD_ACCESS_REFRESH_MS).toBeGreaterThan(0);
    expect(STANDALONE_WHITEBOARD_ACCESS_REFRESH_MS).toBeLessThan(60 * 60_000);
  });

  it("refreshing the document list does not invalidate active access authority", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const accessKey = queryKeys.whiteboards.standaloneAccess("whiteboard_1");
    let accessFetches = 0;
    queryClient.setQueryData(accessKey, { token: "existing" });
    const observer = new QueryObserver(queryClient, {
      queryKey: accessKey,
      queryFn: async () => ({ token: `refetched-${++accessFetches}` }),
      staleTime: 30 * 60_000,
    });
    const unsubscribe = observer.subscribe(() => {});

    try {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.whiteboards.list(),
      });

      expect(accessFetches).toBe(0);
      expect(queryClient.getQueryData(accessKey)).toEqual({ token: "existing" });
      expect(queryClient.getQueryState(accessKey)?.isInvalidated).toBe(false);
    } finally {
      unsubscribe();
      queryClient.clear();
    }
  });
});
