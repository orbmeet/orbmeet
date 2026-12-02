// `cf workers types` emits `import("cf/config")` which maps to `@cloudflare/config`
// when `cf` is installed globally rather than as a workspace dependency.
declare module "cf/config" {
  export * from "@cloudflare/config";
}
