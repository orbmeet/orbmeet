import type { ReactNode } from "react";
import { QueryErrorNotice } from "./query-error-notice";
import { Spinner } from "./spinner";

export interface QueryViewProps {
  /** Whether usable data is already present (even if a background refetch fails). */
  hasData: boolean;
  isPending: boolean;
  isError: boolean;
  errorMessage: string;
  onRetry: () => void;
  /** Rendered while `isPending` and no data is available yet. */
  loading?: ReactNode;
  /** Rendered only when the query succeeded and `hasData` is false. */
  empty: ReactNode;
  children: ReactNode;
}

/**
 * Exhaustive 4-state async view contract.
 *
 * Enforces truthfulness between loading, failure, empty, and loaded states:
 * - Loaded data stays visible even when a background refetch fails.
 * - Initial load failures render `QueryErrorNotice` with retry, never an empty state.
 * - Empty states appear only after a successful response with no items.
 */
export function QueryView({
  hasData,
  isPending,
  isError,
  errorMessage,
  onRetry,
  loading,
  empty,
  children,
}: QueryViewProps) {
  if (hasData) return <>{children}</>;
  if (isPending) return <>{loading ?? <Spinner size="sm" />}</>;
  if (isError) return <QueryErrorNotice message={errorMessage} onRetry={onRetry} />;
  return <>{empty}</>;
}
