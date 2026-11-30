// Entry point: routes argv to help, version, or a command handler, and turns
// any failure into the JSON error the CLI documents on stderr.

import { COMMAND_SPECS, isCommandName, parseArgs } from "./args.ts";
import { createRequest } from "./client.ts";
import type { CommandHandler } from "./command.ts";
import type { CommandName } from "./commands.ts";
import { configure, version, whoami } from "./commands-auth.ts";
import { meetingContent, retrieve } from "./commands-meetings.ts";
import { cancel, reschedule, schedule, schedules, search } from "./commands-schedules.ts";
import { CliError, errorCode, errorMessage } from "./errors.ts";
import { commandHelp, globalHelp } from "./help.ts";

// Typed against every entry in COMMAND_SPECS, so adding a command without a
// handler fails to compile.
const HANDLERS = {
  configure,
  whoami,
  search,
  schedules,
  schedule,
  reschedule,
  cancel,
  meeting: meetingContent([]),
  summary: meetingContent(["summary"]),
  transcript: meetingContent(["transcript"]),
  recording: meetingContent(["recordings"]),
  recordings: meetingContent(["recordings"]),
  whiteboard: meetingContent(["whiteboard_pdf"]),
  retrieve,
  version,
} as const satisfies Record<CommandName, CommandHandler>;

function requestsCommandHelp(argv: readonly string[]): boolean {
  for (const token of argv.slice(1)) {
    if (token === "--") return false;
    if (token === "--help" || token === "-h") return true;
  }
  return false;
}

async function main(argv: readonly string[]): Promise<void> {
  const [command] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(globalHelp());
    return;
  }
  if (command === "help") {
    process.stdout.write(argv[1] ? commandHelp(argv[1]) : globalHelp());
    return;
  }
  if (command === "--version") return version();
  if (!isCommandName(command)) throw new Error(`Unknown command: ${command}. Run: orbmeet help`);
  // Help is terminal behavior, so malformed options before it must not prevent
  // users from reaching the documentation. Stop at `--`: everything after the
  // end-of-options marker is literal positional input.
  if (requestsCommandHelp(argv)) {
    process.stdout.write(commandHelp(command));
    return;
  }
  const args = parseArgs(argv, COMMAND_SPECS[command]);
  await HANDLERS[command]({ args, request: createRequest() });
}

export function run(argv: readonly string[]): Promise<void> {
  return main(argv).catch((error: unknown) => {
    process.exitCode = 1;
    const details = error instanceof CliError ? error.details : undefined;
    process.stderr.write(`${JSON.stringify({
      error: {
        code: (error instanceof CliError ? error.code : errorCode(error)) || "CLI_ERROR",
        message: errorMessage(error),
        ...(details ? { details } : {}),
      },
    }, null, 2)}\n`);
  });
}
