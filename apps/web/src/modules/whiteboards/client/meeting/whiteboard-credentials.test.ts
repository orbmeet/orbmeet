import { expect, it, vi } from "vitest";
import { WhiteboardCredentials } from "./whiteboard-credentials";

const CONNECTION = "connection-1";
const HOUR_MS = 3_600_000;
const JOINED_AT = 1_800_000_000_000;

/** A join's whiteboard token, good for an hour. */
function joinToken(): string {
  const iat = Math.floor(JOINED_AT / 1000);
  const payload = { iat, exp: iat + 3600, connectionId: CONNECTION, documentId: "wb_1" };
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function credentialsBuiltAt(now: number) {
  return new WhiteboardCredentials({
    connectionId: CONNECTION,
    initial: {
      token: joinToken(),
      url: "https://whiteboard.example",
      documentId: "wb_1",
      documentTitle: null,
      receivedAt: JOINED_AT,
    },
    mint: vi.fn(),
    onChange: () => {},
    now: () => now,
  });
}

const surface = { whiteboardId: "wb_1", revision: 0 };

it("ages the join's token from when the join arrived, not from when it is built", () => {
  // Built an hour after the join, as a "Reload view" remount does.
  const late = credentialsBuiltAt(JOINED_AT + HOUR_MS);
  expect(late.isUsableFor(surface)).toBe(false);
  expect(late.refreshAt).toBeLessThan(JOINED_AT + HOUR_MS);

  const prompt = credentialsBuiltAt(JOINED_AT + 1_000);
  expect(prompt.isUsableFor(surface)).toBe(true);
});

it("rejects webSocketUri when the minted token is for a different document than expected", async () => {
  const wrongBoardToken = () => {
    const iat = Math.floor(JOINED_AT / 1000);
    const payload = { iat, exp: iat + 3600, connectionId: CONNECTION, documentId: "wb_2" };
    return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
  };
  const credentials = new WhiteboardCredentials({
    connectionId: CONNECTION,
    initial: { token: null, url: null, documentId: null, documentTitle: null, receivedAt: JOINED_AT },
    mint: vi.fn(async () => ({
      token: wrongBoardToken(),
      whiteboardUrl: "https://whiteboard.example",
      documentId: "wb_2",
      documentTitle: "Board 2",
    })),
    onChange: () => {},
    now: () => JOINED_AT,
  });

  await expect(
    credentials.webSocketUri({ whiteboardId: "wb_1", revision: 1 }, { tokenRejected: false }, "wb_1"),
  ).rejects.toThrow("Whiteboard token document mismatch");
});

it("allows webSocketUri for a newer-revision credential when LiveKit room metadata still lags on the old board (N1-6/C7)", async () => {
  const boardToken = (documentId: string) => {
    const iat = Math.floor(JOINED_AT / 1000);
    const payload = { iat, exp: iat + 3600, connectionId: CONNECTION, documentId };
    return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
  };
  const mint = vi.fn();
  const credentials = new WhiteboardCredentials({
    connectionId: CONNECTION,
    initial: { token: null, url: null, documentId: null, documentTitle: null, receivedAt: JOINED_AT },
    mint,
    onChange: () => {},
    now: () => JOINED_AT,
  });

  // Credential was received for wb_2 at revision 2 while room metadata still reports wb_1 at revision 1.
  credentials.accept(
    {
      token: boardToken("wb_2"),
      whiteboardUrl: "https://whiteboard.example",
      documentId: "wb_2",
      documentTitle: "Board 2",
    },
    2,
  );
  const laggingSurface = { whiteboardId: "wb_1", revision: 1 };
  expect(credentials.hasCredentialFor(laggingSurface)).toBe(true);

  const uri = await credentials.webSocketUri(laggingSurface, { tokenRejected: false }, "wb_2");
  expect(uri).toContain("wss://whiteboard.example");
  expect(mint).not.toHaveBeenCalled();

  // Conversely, when room metadata is actually newer (revision 3 -> wb_3), connecting for wb_2 is rejected.
  await expect(
    credentials.webSocketUri({ whiteboardId: "wb_3", revision: 3 }, { tokenRejected: false }, "wb_2"),
  ).rejects.toThrow("Whiteboard surface switched away from wb_2 to wb_3");
});
