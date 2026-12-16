import { getPlanLimits, type SubscriptionTier } from "@/modules/billing/contract/plan-limits";

export function reusableLinkCreationInput(plan: SubscriptionTier, code: string, title?: string) {
  const limits = getPlanLimits(plan);
  const trimmedTitle = title?.trim();
  return {
    ...(trimmedTitle ? { title: trimmedTitle } : {}),
    allowGuests: true,
    joinPolicy: "open" as const,
    linkType: "reusable" as const,
    ...(limits.customPersonalMeetingCode ? { customCode: code } : {}),
  };
}
