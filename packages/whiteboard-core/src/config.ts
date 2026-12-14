/**
 * Canonical values shared by every Whiteboard client, sync server, and PDF
 * worker so layout, size limits, and validation stay in strict lockstep.
 *
 * Pages default to a fixed 16:9 aspect (1200x675) so blank boards fit whole
 * across horizontal iPads, 16:9 Chromebooks/laptops, and vertical tablets/phones
 * at consistent ink scale, while imported PDFs preserve their own per-page aspect
 * normalized to the same 1200px logical width.
 */
export const WHITEBOARD_CONFIG = {
  PAGE_WIDTH: 1200,
  PAGE_HEIGHT: 675,
  PAGE_SPACING: 40,
  CAMERA_PADDING: 40,
  MAX_PAGES: 100,
  MAX_PAGE_DIMENSION: 10_000,
  MIN_PAGE_DIMENSION: 100,
  MAX_PAGE_NAME_LENGTH: 255,

  ZOOM_STEPS: [0.5, 0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.5, 1.75, 2, 3, 4],
  MIN_ZOOM: 0.25,
  MAX_ZOOM: 8,

  MAX_ELEMENTS_TOTAL: 25_000,
  MAX_ELEMENTS_PER_PAGE: 5_000,
  MAX_STROKE_POINTS: 10_000,
  MAX_SHAPE_POINTS: 64,
  MAX_TABLE_ROWS: 30,
  MAX_TABLE_COLS: 30,
  MAX_TABLE_CELL_LENGTH: 500,
  MAX_BATCH_OPS: 500,

  MAX_ROOM_WRITE_BYTES: 20 * 1024 * 1024,
  MAX_SNAPSHOT_BYTES: 25 * 1024 * 1024,
  MAX_CLIENT_FRAME_BYTES: 1 * 1024 * 1024,
  /**
   * Single-element serialized JSON budget, kept safely below `MAX_CLIENT_FRAME_BYTES`
   * minus wire envelope overhead so every valid element can always be restored by Undo.
   */
  MAX_ELEMENT_BYTES: 768 * 1024,
  MAX_EPHEMERAL_FRAME_BYTES: 16 * 1024,
  MAX_BOOKMARK_TITLE_LENGTH: 512,
  MAX_BOOKMARK_DESCRIPTION_LENGTH: 2048,

  CLIENT_INGRESS_OPS_PER_SECOND: 120,
  CLIENT_INGRESS_EPHEMERAL_PER_SECOND: 180,
  CLIENT_INGRESS_BYTES_PER_SECOND: 8 * 1024 * 1024,
} as const;
