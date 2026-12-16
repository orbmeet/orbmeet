import * as stylex from "@stylexjs/stylex";
import { danger } from "../tokens/colors.stylex";
import { space } from "../tokens/space.stylex";
import { leading, text } from "../tokens/typography.stylex";
import { Button } from "./button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  dialogLayout,
} from "./dialog";

const styles = stylex.create({
  error: {
    marginTop: space.s3,
    marginBottom: 0,
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: danger.d700,
  },
});

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: "danger" | "primary";
  loading?: boolean;
  error?: string | null;
  onConfirm: () => void;
}

/** Standard confirmation modal for irreversible or high-impact actions. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  variant = "danger",
  loading = false,
  error,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogBody sx={dialogLayout.padded}>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
          {error && <p role="alert" {...stylex.props(styles.error)}>{error}</p>}
          <div {...stylex.props(dialogLayout.actions)}>
            <DialogClose render={<Button variant="secondary" disabled={loading} />}>
              {cancelLabel}
            </DialogClose>
            <Button type="button" variant={variant} loading={loading} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
