import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "whiteboard-pdf",
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
