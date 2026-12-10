import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { ReadOnlyWhiteboard } from "@orbmeet/whiteboard-client/react";

/** A meeting's board on the guest/participant handoff page, read-only and server-filtered. */
export function HandoffBoard({
  snapshot,
  resolveAssetUrl,
}: {
  snapshot: BoardDocument;
  resolveAssetUrl: (src: string) => string;
}) {
  return (
    <ReadOnlyWhiteboard
      document={snapshot}
      resolveAssetUrl={resolveAssetUrl}
    />
  );
}
