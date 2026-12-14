import { readFileSync } from "node:fs";
import { parseKeyring, type Keyring } from "@orbmeet/primitives";
import { AwsClient } from "aws4fetch";
import { createWhiteboardPdfServer } from "./server.ts";

function readSecret(envVar: string): string {
  const fileVar = process.env[`${envVar}_FILE`];
  if (fileVar) return readFileSync(fileVar, "utf8").trim();
  return process.env[envVar] ?? "";
}

function startServer(): void {
  const port = Number(process.env.PORT ?? 8788);
  const commandKeyring: Keyring | null = parseKeyring(readSecret("WHITEBOARD_COMMAND_KEYS"));
  if (!commandKeyring) {
    console.error("[whiteboard-pdf] WHITEBOARD_COMMAND_KEYS is required");
    process.exit(1);
  }

  const r2AccountId = readSecret("R2_ACCOUNT_ID");
  const r2Bucket = readSecret("R2_BUCKET_NAME");
  const r2 = new AwsClient({
    accessKeyId: readSecret("R2_ACCESS_KEY_ID"),
    secretAccessKey: readSecret("R2_SECRET_ACCESS_KEY"),
  });
  const r2Url = (key: string) =>
    `https://${r2AccountId}.r2.cloudflarestorage.com/${r2Bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;

  const server = createWhiteboardPdfServer({
    commandKeyring,
    r2Fetch: (key, init) => r2.fetch(r2Url(key), init),
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`[whiteboard-pdf] listening on 0.0.0.0:${port}`);
  });
}

startServer();
