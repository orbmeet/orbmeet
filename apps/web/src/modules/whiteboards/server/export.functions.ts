import { createServerFn } from "@tanstack/react-start";
import { serverInput } from "@/lib/validation";
import * as v from "valibot";
import { idSchema } from "@orbmeet/public-api-contract/fields";
import { authMiddleware } from "@/app/bootstrap/middleware";
import {
  exportMeetingWhiteboardPdfImpl,
  getMeetingWhiteboardHistoryImpl,
  getWhiteboardSnapshotImpl,
  saveMeetingWhiteboardCopyImpl,
} from "./export.server";

const historyRequestSchema = v.object({
  meetingId: idSchema,
  whiteboardId: v.optional(idSchema),
});

const saveMeetingCopySchema = v.object({
  meetingId: idSchema,
  whiteboardId: idSchema,
});

export const saveMeetingWhiteboardCopy = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(serverInput(saveMeetingCopySchema))
  .handler(async ({ data, context }) => {
    return saveMeetingWhiteboardCopyImpl({ data, context });
  });

export const getWhiteboardSnapshot = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(serverInput(historyRequestSchema))
  .handler(async ({ data, context }) => {
    return getWhiteboardSnapshotImpl({ data, context });
  });

export const getMeetingWhiteboardHistory = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(serverInput(historyRequestSchema))
  .handler(async ({ data, context }) => {
    return getMeetingWhiteboardHistoryImpl({ data, context });
  });

const exportMeetingPdfSchema = v.object({
  meetingId: idSchema,
});

export const exportMeetingWhiteboardPdf = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(serverInput(exportMeetingPdfSchema))
  .handler(async ({ data, context }) => {
    return exportMeetingWhiteboardPdfImpl({ data, context });
  });

export type HistoryRequestInput = v.InferOutput<typeof historyRequestSchema>;
export type ExportMeetingPdfInput = v.InferOutput<typeof exportMeetingPdfSchema>;
export type SaveMeetingCopyInput = v.InferOutput<typeof saveMeetingCopySchema>;
