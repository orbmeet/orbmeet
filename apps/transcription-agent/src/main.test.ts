import { describe, expect, it } from "vitest";
import {
  createServerOptions,
  DRAIN_TIMEOUT_MS,
  SESSION_END_TIMEOUT_MS,
  SHUTDOWN_PROCESS_TIMEOUT_MS,
} from "./main.js";

/** Matches `stop_grace_period: 75s` in `infra/ops/node/compose.yaml`. */
const DOCKER_STOP_GRACE_PERIOD_MS = 75_000;

describe("createServerOptions", () => {
  it("configures shutdown timeouts below Docker's stop_grace_period", () => {
    const options = createServerOptions({ maxActiveJobs: 4 });

    // `@livekit/agents` treats `0` as unbounded in `AgentServer.drain()`.
    expect(options.drainTimeout).toBe(DRAIN_TIMEOUT_MS);
    expect(options.drainTimeout).toBeGreaterThan(0);
    expect(options.sessionEndTimeout).toBe(SESSION_END_TIMEOUT_MS);
    expect(options.shutdownProcessTimeout).toBe(SHUTDOWN_PROCESS_TIMEOUT_MS);
    expect(options.drainTimeout + options.sessionEndTimeout + options.shutdownProcessTimeout)
      .toBeLessThan(DOCKER_STOP_GRACE_PERIOD_MS);
  });
});
