// Commands about the CLI and its credentials: configure, whoami, version.

import { readFile } from "node:fs/promises";
import { publicApiMeResponseSchema, publicApiRoutes } from "@orbmeet/public-api-contract";

import { parseResponse } from "./api.ts";
import { option, type ParsedArgs } from "./args.ts";
import { emit, emitResult, type CommandHandler } from "./command.ts";
import { apiBaseUrl, CONFIG_PATH, decodeTokenText, readPiped, saveToken } from "./config.ts";
import { errorCode } from "./errors.ts";
import { assertTimeZone, localTimeZone, type TimeZoneSource } from "./time.ts";

/**
 * With ORBMEET_TOKEN set, how long a silent stdin is waited on before the
 * environment's token is taken. A token piped in arrives at once.
 */
const SILENT_STDIN_MS = 500;

/**
 * The token to store: from `--token-file`, else stdin, else ORBMEET_TOKEN.
 *
 * A token piped in is the one asked for, even with another in the
 * environment. But Git Bash's terminal on Windows (mintty) hands programs a
 * pipe, not a TTY, that never ends; with a token in the environment to fall
 * back on, a stdin that stays silent is given up on.
 */
async function readConfigureToken(args: ParsedArgs): Promise<string> {
  const tokenFile = option(args, "token-file");
  if (tokenFile) return decodeTokenText(await readFile(tokenFile));
  const environmentToken = process.env.ORBMEET_TOKEN;
  if (!process.stdin.isTTY) {
    const bytes = await readPiped(process.stdin, environmentToken ? SILENT_STDIN_MS : undefined);
    const piped = bytes ? decodeTokenText(bytes) : "";
    if (piped.trim()) return piped;
  }
  if (environmentToken) return environmentToken;
  throw new Error(
    "Provide the token on stdin, through ORBMEET_TOKEN, or with --token-file. Tokens are not accepted on the command line.",
  );
}

export const configure: CommandHandler = async ({ args }) => {
  await saveToken(await readConfigureToken(args));
  emit({ configured: true, cloud: apiBaseUrl(), configPath: CONFIG_PATH });
};

export const whoami: CommandHandler = async ({ args, request }) => {
  const result = await request(publicApiRoutes.me);
  const data = parseResponse(publicApiMeResponseSchema, result).data;
  const machineTimeZone = localTimeZone();
  const environmentTimeZone = process.env.ORBMEET_TIMEZONE
    ? assertTimeZone(process.env.ORBMEET_TIMEZONE, "ORBMEET_TIMEZONE")
    : null;
  const effectiveTimeZone = environmentTimeZone ?? data.user.timeZone ?? machineTimeZone;
  const timeZoneSource: Exclude<TimeZoneSource, "option"> = environmentTimeZone
    ? "environment"
    : data.user.timeZone
      ? "account"
      : "machine";
  emitResult(args, result, {
    user: data.user,
    scopes: data.scopes,
    serverTime: data.serverTime,
    homeTimeZone: data.user.timeZone,
    machineTimeZone,
    // Kept for scripts written against the initial whoami output.
    localTimeZone: machineTimeZone,
    effectiveTimeZone,
    timeZoneSource,
  });
};

/**
 * Find the package manifest by walking up from this module. The published
 * build nests sources one directory deeper than the repository does, so a
 * fixed relative path would only be correct in one of the two layouts.
 */
async function readManifest(): Promise<{ version?: string }> {
  let directory = new URL("./", import.meta.url);
  for (let depth = 0; depth < 4; depth++) {
    try {
      return JSON.parse(await readFile(new URL("package.json", directory), "utf8"));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      directory = new URL("../", directory);
    }
  }
  throw new Error("Could not locate the orbmeet package manifest");
}

export async function version(): Promise<void> {
  emit({ name: "orbmeet", version: (await readManifest()).version });
}
