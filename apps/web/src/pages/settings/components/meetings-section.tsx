import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Settings2 } from "lucide-react";
import * as stylex from "@stylexjs/stylex";

import { queryKeys } from "@/lib/query-keys";
import { setMeetingJoinNotifications } from "@/modules/identity/server/account.functions";
import { myThreadsQueryOptions } from "@/modules/meetings/client/meetings.queries";
import { useCopyToClipboard } from "@/lib/hooks/use-copy-to-clipboard";
import { RoomLinkSettings } from "@/modules/meetings/client/components/links/room-link-settings";
import { CreatePersonalMeetingLinkDialog } from "@/modules/meetings/client/dashboard/create-personal-meeting-link-dialog";
import { Button, Switch } from "@orbmeet/ui/react";
import { ink } from "@orbmeet/ui/tokens/colors.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts } from "@orbmeet/ui/tokens/typography.stylex";
import { settings } from "../settings-styles";
import { SettingsSection } from "./settings-section";

const styles = stylex.create({
  code: { fontFamily: fonts.mono, color: ink.strong },
  // Two buttons beside the text squeeze it to a word a line on a phone, so the
  // text keeps a readable width and the buttons drop under it when they must.
  row: { flexWrap: "wrap" },
  body: { flexGrow: 1, flexShrink: 1, flexBasis: "14rem", minWidth: 0 },
  actions: { display: "flex", flexWrap: "wrap", gap: space.s2, flexShrink: 0 },
});

/**
 * Your room: the one link people can always use to reach you, and whether to
 * email you when someone joins a meeting you host before you arrive.
 */
export function MeetingsSection({ notifyOnMeetingJoin }: { notifyOnMeetingJoin: boolean }) {
  const queryClient = useQueryClient();
  const { data } = useQuery(myThreadsQueryOptions());
  const room = data?.threads.find((thread) => thread.kind === "personal");
  const { copied, copy } = useCopyToClipboard();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const notifyLabelId = useId();
  const notifyNoteId = useId();

  const notifyMutation = useMutation({
    mutationFn: (enabled: boolean) => setMeetingJoinNotifications({ data: { enabled } }),
    onMutate: async (enabled) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.session() });
      const previousSession = queryClient.getQueryData(queryKeys.session());
      queryClient.setQueryData(queryKeys.session(), (old) => {
        if (!old || typeof old !== "object") return old;
        const session = old as Record<string, unknown>;
        if (!session.user || typeof session.user !== "object") return old;
        return {
          ...session,
          user: { ...(session.user as Record<string, unknown>), notifyOnMeetingJoin: enabled },
        };
      });
      return { previousSession };
    },
    onError: (_error, _enabled, context) => {
      if (context?.previousSession !== undefined) {
        queryClient.setQueryData(queryKeys.session(), context.previousSession);
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.session() }),
  });

  return (
    <SettingsSection title="Meetings">
      <div {...stylex.props(settings.list)}>
        <div {...stylex.props(settings.listRow, settings.listRowFirst, styles.row)}>
          <div {...stylex.props(styles.body)}>
            <p {...stylex.props(settings.itemName)}>Your meeting link</p>
            <p {...stylex.props(settings.itemMeta, settings.itemMetaSpaced)}>
              {room ? (
                <>
                  <span {...stylex.props(styles.code)}>{room.code}</span>
                  {" · "}
                  {room.joinPolicy === "approval_required"
                    ? "Anyone with it can knock, and you let them in."
                    : room.joinPolicy === "closed"
                      ? "It isn’t letting anyone in right now."
                      : "Anyone with it can walk straight in."}
                </>
              ) : (
                "One link people can always use to reach you."
              )}
            </p>
          </div>
          {room ? (
            <div {...stylex.props(styles.actions)}>
              <Button variant="secondary" size="sm" onClick={() => void copy(`${window.location.origin}/${room.code}`)}>
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied ? "Copied" : "Copy link"}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setSettingsOpen(true)}>
                <Settings2 size={14} aria-hidden="true" /> Link settings
              </Button>
            </div>
          ) : data ? (
            <Button variant="secondary" size="sm" onClick={() => setCreating(true)}>
              Make a meeting link
            </Button>
          ) : null}
        </div>
        <div {...stylex.props(settings.listRow)}>
          <div {...stylex.props(styles.body)}>
            <p id={notifyLabelId} {...stylex.props(settings.itemName)}>Email me when someone joins</p>
            <p id={notifyNoteId} {...stylex.props(settings.itemMeta, settings.itemMetaSpaced)}>
              Get an email when a guest or participant joins a meeting you host before you arrive — on your meeting link or in Spaces you host.
            </p>
          </div>
          <Switch
            checked={notifyOnMeetingJoin}
            pending={notifyMutation.isPending}
            onCheckedChange={(next) => notifyMutation.mutate(next)}
            aria-labelledby={notifyLabelId}
            aria-describedby={notifyNoteId}
          />
        </div>
      </div>
      {notifyMutation.isError ? (
        <p role="alert" {...stylex.props(settings.error)}>
          That change didn’t save to your account. Try again.
        </p>
      ) : null}
      {room ? <RoomLinkSettings thread={room} open={settingsOpen} onOpenChange={setSettingsOpen} /> : null}
      <CreatePersonalMeetingLinkDialog open={creating} onOpenChange={setCreating} />
    </SettingsSection>
  );
}
