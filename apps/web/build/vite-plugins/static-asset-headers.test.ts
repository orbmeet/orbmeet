import { describe, expect, it } from "vitest";
import { buildSecurityHeaders } from "../../src/platform/http/csp.ts";
import { renderHeadersFile } from "./static-asset-headers.ts";

describe("renderHeadersFile", () => {
  const rendered = renderHeadersFile();

  it("serves the policy the Worker applies to a public document", () => {
    const worker = buildSecurityHeaders({
      enableHSTS: true,
    });
    for (const [name, value] of Object.entries(worker)) {
      expect(rendered).toContain(`  ${name}: ${value}\n`);
    }
  });

  it("never requires a request-time nonce, which static files cannot carry", () => {
    expect(rendered).not.toMatch(/script-src[^\n]*'nonce-/);
  });
});
