import { describe, expect, it } from "vitest";
import {
  checkRequestOrigin,
  trustedProxyConfigurationWarning,
} from "./config.ts";

describe("checkRequestOrigin", () => {
  const configured = {
    allowedOrigins: ["https://app.example"],
    allowInsecureAllOrigins: false,
  };

  it("admits a configured origin and refuses any other", () => {
    expect(checkRequestOrigin("https://app.example", configured)).toBeNull();
    expect(checkRequestOrigin("https://evil.example", configured)).toBe("forbidden origin");
  });

  it("refuses a missing origin rather than exempting it", () => {
    expect(checkRequestOrigin(null, configured)).toBe("missing origin");
    expect(checkRequestOrigin("", configured)).toBe("missing origin");
    expect(
      checkRequestOrigin(null, { allowedOrigins: [], allowInsecureAllOrigins: true }),
    ).toBe("missing origin");
  });

  it("refuses everything when no origins are configured and the insecure opt-out is off", () => {
    const unconfigured = { allowedOrigins: [], allowInsecureAllOrigins: false };
    expect(checkRequestOrigin("https://app.example", unconfigured)).toBe(
      "no allowed origins configured",
    );
  });

  it("admits any present origin under the development opt-out", () => {
    const permissive = { allowedOrigins: [], allowInsecureAllOrigins: true };
    expect(checkRequestOrigin("http://localhost:3000", permissive)).toBeNull();
  });
});

describe("trustedProxyConfigurationWarning", () => {
  it("warns only for a non-local deployment with no trusted proxies", () => {
    expect(trustedProxyConfigurationWarning("https://app.example", 0)).toMatch(
      /TRUST_PROXY_IPS/,
    );
    expect(trustedProxyConfigurationWarning("https://app.example", 1)).toBeNull();
    expect(trustedProxyConfigurationWarning("http://localhost:3000", 0)).toBeNull();
  });
});
