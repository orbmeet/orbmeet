import * as v from "valibot";
import { MAX_MATH_LATEX_LENGTH } from "./math/asciimath.ts";

/**
 * Contract for MathInk — handwriting recognition for both math equations and
 * general messy handwriting cleanup into rich text + LaTeX.
 */

export const MATHINK_RECOGNIZE_PATH = "/api/mathink/v1/recognize";
export const MATHINK_MAX_STROKES = 512;
export const MATHINK_MAX_RAW_POINTS = 20_000;
export const MATHINK_MAX_COORDINATE = 1_000_000;

const coordinateSchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(-MATHINK_MAX_COORDINATE),
  v.maxValue(MATHINK_MAX_COORDINATE),
);
const pointSchema = v.strictTuple([coordinateSchema, coordinateSchema]);
const strokeSchema = v.pipe(v.array(pointSchema), v.nonEmpty(), v.maxLength(MATHINK_MAX_RAW_POINTS));

export const mathInkRequestSchema = v.strictObject({
  strokes: v.pipe(
    v.array(strokeSchema),
    v.nonEmpty(),
    v.maxLength(MATHINK_MAX_STROKES),
    v.check(
      (strokes) => strokes.reduce((total, stroke) => total + stroke.length, 0) <= MATHINK_MAX_RAW_POINTS,
      `Math ink input may contain at most ${MATHINK_MAX_RAW_POINTS} points`,
    ),
  ),
});

export const mathInkRecognitionResponseSchema = v.object({
  latex: v.pipe(v.string(), v.nonEmpty(), v.maxLength(MAX_MATH_LATEX_LENGTH)),
  /** Optional plain/mixed text output when recognizing general handwriting. */
  text: v.optional(v.pipe(v.string(), v.maxLength(MAX_MATH_LATEX_LENGTH))),
  model_step: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  latency_ms: v.pipe(v.number(), v.finite(), v.minValue(0)),
});

export type MathInkRequest = v.InferOutput<typeof mathInkRequestSchema>;
export type MathInkRecognitionResponse = v.InferOutput<typeof mathInkRecognitionResponseSchema>;
