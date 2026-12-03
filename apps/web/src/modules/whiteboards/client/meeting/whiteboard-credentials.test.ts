import { expect, it, vi } from "vitest";
import { WhiteboardCredentials } from "./whiteboard-credentials";

const CONNECTION = "connection-1";
const JOINED_AT = 1_800_000_000_000;

it("rejects webSocketUri when the minted token is for a different document than expected", async () => {
  const wrongBoardToken = () => {
    const iat = Math.floor(JOINED_AT / 1000);
    const payload = { iat, exp: iat + 3600, connectionId: CONNECTION, documentId: "wb_2" };
    return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
  };
  const credentials = new WhiteboardCredentials({
    connectionId: CONNECTION,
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
