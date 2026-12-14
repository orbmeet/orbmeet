import { createServerFn } from "@tanstack/react-start";
import { serverInput } from "@/lib/validation";
import { preAuthRateLimitedRequestMiddleware } from "@/app/bootstrap/middleware";
import * as v from "valibot";
import { idSchema } from "@orbmeet/public-api-contract/fields";
import { updateCaptionLanguageForRequest } from "./caption-language.server";

const updateCaptionLanguageSchema = v.object({
  meetingId: idSchema,
  connectionId: idSchema,
  language: v.pipe(v.string(), v.nonEmpty(), v.maxLength(35)),
});

export const updateCaptionLanguage = createServerFn({ method: "POST" })
  .validator(serverInput(updateCaptionLanguageSchema))
  .middleware([preAuthRateLimitedRequestMiddleware("meeting:caption-lang-preauth")])
  .handler(async ({ data, context }) => {
    return updateCaptionLanguageForRequest(data, context);
  });
