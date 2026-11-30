// What every command handler receives, and how it prints its result.

import type { ApiRequest } from "./api.ts";
import { flag, type ParsedArgs } from "./args.ts";

interface CommandContext {
  readonly args: ParsedArgs;
  readonly request: ApiRequest;
}

export type CommandHandler = (context: CommandContext) => Promise<void>;

export function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Print the shaped `value`, or the API's `raw` payload under --raw. */
export function emitResult(args: ParsedArgs, raw: unknown, value: unknown): void {
  emit(flag(args, "raw") ? raw : value);
}
