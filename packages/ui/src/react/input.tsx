import { Field } from "@base-ui/react/field";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import type { InputHTMLAttributes, ReactNode, Ref } from "react";

import { motion } from "../styles/atoms";
import { neutral } from "../tokens/colors.stylex";
import { space } from "../tokens/space.stylex";
import { fieldStyles, type AccessibleName } from "./field-styles";

const styles = stylex.create({
  wrap: { position: "relative" },
  adornment: {
    pointerEvents: "none",
    position: "absolute",
    top: "50%",
    transform: "translateY(-50%)",
    display: "flex",
    alignItems: "center",
    color: neutral.n500,
  },
  adornmentLeft: { left: space.s3 },
  adornmentRight: { right: space.s3 },
  control: { display: "flex", height: 40 },
  padLeft: { paddingLeft: space.s10 },
  padRight: { paddingRight: space.s10 },
});

type InputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "aria-label" | "aria-labelledby" | "className" | "style"
> &
  AccessibleName & {
    error?: string;
    leftIcon?: ReactNode;
    rightIcon?: ReactNode;
    sx?: StyleXStyles;
    ref?: Ref<HTMLInputElement>;
  };

export function Input({ ref, sx, label, error, leftIcon, rightIcon, name, id, ...props }: InputProps) {
  return (
    <Field.Root invalid={!!error} name={name} {...stylex.props(fieldStyles.root)}>
      {label && <Field.Label {...stylex.props(fieldStyles.label)}>{label}</Field.Label>}
      <div {...stylex.props(styles.wrap)}>
        {leftIcon && (
          <div {...stylex.props(styles.adornment, styles.adornmentLeft)}>{leftIcon}</div>
        )}
        <Field.Control
          ref={ref}
          id={id}
          {...props}
          {...stylex.props(
            fieldStyles.control,
            styles.control,
            motion.tint,
            error ? fieldStyles.invalid : fieldStyles.ok,
            leftIcon ? styles.padLeft : null,
            rightIcon ? styles.padRight : null,
            sx,
          )}
        />
        {rightIcon && (
          <div {...stylex.props(styles.adornment, styles.adornmentRight)}>{rightIcon}</div>
        )}
      </div>
      {error && (
        <Field.Error match {...stylex.props(fieldStyles.error)}>
          {error}
        </Field.Error>
      )}
    </Field.Root>
  );
}
