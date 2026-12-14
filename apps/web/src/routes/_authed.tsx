import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { resolveSessionGate } from "@/modules/identity/client/auth-gate";
import { AuthedErrorComponent } from "@/app/shell/authed-error";

const AuthedLayout = import.meta.env.SSR ? () => null : lazyRouteComponent(() => import("@/app/shell/authed-layout"), "AuthedLayout");

export const Route = createFileRoute("/_authed")({
  ssr: "data-only",
  beforeLoad: async ({ context, location }) => {
    return resolveSessionGate(context, location);
  },
  component: AuthedLayout,
  codeSplitGroupings: [["notFoundComponent"]],
  errorComponent: AuthedErrorComponent,
});
