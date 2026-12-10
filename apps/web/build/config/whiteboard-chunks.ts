/** Whiteboard vendor module paths in node_modules. */
const VENDOR_RE = /\/node_modules\/(katex|perfect-freehand|pdf-lib)/;

/** Rich-text and math rendering loaded with whiteboard surfaces. */
const SURFACE_TEXT_PACKAGES = ["katex/"];

const inPackage = (id: string, packages: readonly string[]) =>
  packages.some((name) => id.includes(`/node_modules/${name}`));

export function isWhiteboardVendor(id: string): boolean {
  return VENDOR_RE.test(id);
}

/** The named chunk a whiteboard dependency belongs in, if any. */
export function classifyWhiteboardChunk(id: string): string | undefined {
  if (!id.includes("node_modules")) return undefined;
  if (inPackage(id, ["pdf-lib/", "@pdf-lib/"])) return "vendor-surface-document";
  if (inPackage(id, SURFACE_TEXT_PACKAGES)) return "vendor-surface-text";
  return undefined;
}
