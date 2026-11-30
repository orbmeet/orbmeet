import { Field } from "@base-ui/react/field";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import type { ReactNode, Ref, TextareaHTMLAttributes } from "react";

import { motion } from "../styles/atoms";
import { neutral } from "../tokens/colors.stylex";
import { space } from "../tokens/space.stylex";
import { leading, text } from "../tokens/typography.stylex";
import { fieldStyles, type AccessibleName } from "./field-styles";

const styles = stylex.create({
  // Rows, not a fixed height, size a textarea; the text sets its own lines.
  control: { display: "block", height: "auto", resize: "none" },
  description: {
    marginTop: space.s1,
    display: "block",
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: neutral.n500,
  },
});

export type TextareaProps = Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "aria-label" | "aria-labelledby" | "className" | "style"
> &
  AccessibleName & {
    /** Marks the field invalid and replaces `description` with this message. */
    error?: string;
    /** Help under the field, announced with it through `aria-describedby`. */
    description?: ReactNode;
    sx?: StyleXStyles;
    ref?: Ref<HTMLTextAreaElement>;
  };

/** A multi-line `Input`: the same label, focus ring, and invalid and disabled states. */
export function Textarea({ ref, sx, label, error, description, name, ...props }: TextareaProps) {
  return (
    <Field.Root invalid={!!error} name={name} {...stylex.props(fieldStyles.root)}>
      {label && <Field.Label {...stylex.props(fieldStyles.label)}>{label}</Field.Label>}
      {/*
        Field.Control renders an <input> unless told otherwise. Rendering the
        textarea through it keeps the label's `for`, `aria-invalid`, and
        `aria-describedby` wired up by Field like any other control.
      */}
      <Field.Control
        render={
          <textarea
            ref={ref}
            {...props}
            {...stylex.props(
              fieldStyles.control,
              styles.control,
              motion.tint,
              error ? fieldStyles.invalid : fieldStyles.ok,
              sx,
            )}
          />
        }
      />
      {error ? (
        <Field.Error match {...stylex.props(fieldStyles.error)}>
          {error}
        </Field.Error>
      ) : description ? (
        <Field.Description {...stylex.props(styles.description)}>{description}</Field.Description>
      ) : null}
    </Field.Root>
  );
}
