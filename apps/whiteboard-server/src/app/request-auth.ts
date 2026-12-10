import type { IncomingMessage } from "node:http";
import { SIGNATURE_HEADER, verifySignedRequest, type Keyring } from "@orbmeet/primitives";
import { header, parseJsonObject, readBoundedBody } from "../http/http.ts";
import { Reply } from "../http/reply.ts";
import { logWarn } from "../lib/log.ts";

const MAX_COMMAND_BODY_BYTES = 1 * 1024 * 1024;

export class RequestAuth {
  private readonly commandKeyring: Keyring;

  constructor(commandKeyring: Keyring) {
    this.commandKeyring = commandKeyring;
  }

  async readCommand(
    req: IncomingMessage,
    url: URL,
  ): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; reply: Reply }> {
    let bytes: Buffer<ArrayBuffer>;
    try {
      bytes = await readBoundedBody(req, MAX_COMMAND_BODY_BYTES);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "payload_too_large";
      return {
        ok: false,
        reply: tooLarge ? Reply.text("Payload too large", 413) : Reply.text("Bad request", 400),
      };
    }

    const verification = await verifySignedRequest({
      header: header(req, SIGNATURE_HEADER),
      method: req.method ?? "",
      target: `${url.pathname}${url.search}`,
      body: bytes,
      keyring: this.commandKeyring,
    });
    if (!verification.ok) {
      logWarn(`[commands] rejected ${url.pathname}: ${verification.reason}`);
      return { ok: false, reply: Reply.text("Unauthorized", 401) };
    }
    try {
      return { ok: true, body: parseJsonObject<Record<string, unknown>>(bytes) };
    } catch {
      return { ok: false, reply: Reply.text("Invalid JSON", 400) };
    }
  }
}
