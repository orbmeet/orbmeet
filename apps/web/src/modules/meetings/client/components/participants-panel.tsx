import * as React from "react";
import { Captions, Hand, Mic, MicOff, MoreHorizontal, PencilOff, X, DoorOpen, Lock, LockOpen, MessageSquareLock, ShieldCheck, UserMinus, UserPlus } from "lucide-react";
import { useParticipants, useSpeakingParticipants } from "@/modules/meetings/client/livekit-react";
import { RoomEvent } from "livekit-client";
import { enter, progress } from "@orbmeet/ui/styles/animations";
import { focus, layout, motion, pressable, row, stack } from "@orbmeet/ui/styles/atoms";
import { accent, danger, ink, neutral, success, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import { Avatar, Button, MenuContent, MenuItem, MenuRoot, MenuTrigger, Switch } from "@orbmeet/ui/react";

import { sidePanel } from "@/modules/meetings/client/meeting-styles";
import { PARTICIPANT_ATTRIBUTE, parseRaisedHand } from "@/modules/meetings/contract/live-state";
import type { ParticipantConnection } from "@/modules/meetings/client/use-livekit-connections";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import type { DockSecurityControls } from "./dock-controls";
import { canChangeModerator, canMessagePrivately, canRemoveParticipant, useRemovalConfirmation } from "./participant-actions";

/** What can change who has a hand up, or who is here to have one. */
const HAND_EVENTS = [
  RoomEvent.ParticipantAttributesChanged,
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
];

interface ParticipantsPanelProps {
  participants: ParticipantConnection[];
  currentIdentity?: string;
  onClose: () => void;
  canManageModerators?: boolean;
  moderatorUpdatePending?: ReadonlySet<string>;
  onSetModerator?: (participantIdentity: string, moderator: boolean) => void;
  /** The viewer moderates: they may remove attendees, and a host moderators too. */
  canRemoveParticipants?: boolean;
  removalPending?: ReadonlySet<string>;
  onRemoveParticipant?: (participantIdentity: string) => void;
  /** Opens a private thread with someone in the Timeline. */
  onMessagePrivately?: (participant: { id: string; name: string }) => void;
  /** Takes back an attendee's board edit access. */
  onRevokeBoardEdit?: (participantKey: string) => void;
  /** Copies the meeting's link: who else should be here. */
  onInvite?: () => void;
  /** Who may walk in. The switch is there for whoever may change it. */
  security?: DockSecurityControls;
  /**
   * Whether what people say is sent to Deepgram. A host or co-host has the
   * switch; everyone else sees the state and can ask them to stop it.
   */
  transcription?: PanelTranscriptionControls;
  hideHeader?: boolean;
  sx?: StyleXStyles;
}

const styles = stylex.create({
  title: { margin: 0, fontSize: text.sm, fontWeight: weight.semibold, color: neutral.n800 },
  /** The count line under the title: who is here, in one glance. */
  subtitle: { margin: 0, fontSize: text.xs, color: ink.muted },

  /** A row that is not you rests on the tinted body; your own row is a card. */
  rowIdle: {
    backgroundColor: {
      default: "transparent",
      [env.hoverable]: { default: "transparent", ":hover": neutral.n50 },
    },
  },
  rowYou: {
    backgroundColor: surface.raised,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    boxShadow: `0 1px 2px color-mix(in oklab, ${ink.strong} 5%, transparent)`,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s3,
    borderRadius: radii.control,
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
  },
  /** Name and role badges, between the portrait and the mic tile. */
  rowBody: { minWidth: 0, flexGrow: 1 },

  portrait: { position: "relative" },
  /**
   * Speaking is a live state, so the dot keeps breathing under reduced motion —
   * frozen at full opacity it is indistinguishable from "recording".
   */
  speakingDot: {
    position: "absolute",
    right: -2,
    bottom: -2,
    display: "flex",
    height: 14,
    width: 14,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    backgroundColor: accent.a500,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: surface.raised,
  },
  speakingDotCore: {
    height: 4,
    width: 4,
    borderRadius: radii.pill,
    backgroundColor: ink.onDark,
  },

  name: { fontSize: text.sm, fontWeight: weight.medium, color: neutral.n700 },
  /** Amber is the host's crown: authority, not an action. */


  youBadge: {
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a100,
    backgroundColor: accent.a50,
    paddingInline: space.s1_5,
    paddingBlock: space.s0_5,
    fontSize: text.xs2,
    fontWeight: weight.medium,
    color: accent.a700,
  },
  guestLine: {
    marginTop: space.s0_5,
    display: "flex",
    alignItems: "center",
    gap: space.s1,
    fontSize: text.xs,
    color: ink.muted,
  },

  /** The way to what can be done to someone. */
  moreAction: {
    display: "flex",
    flexShrink: 0,
    height: { default: 32, [env.touch]: 44 },
    width: { default: 32, [env.touch]: 44 },
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": neutral.n800 } },
    cursor: "pointer",
  },

  micState: {
    display: "flex",
    height: 24,
    width: 24,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
  },
  /** A raised hand: the amber the tile's badge wears. */
  hand: {
    display: "flex",
    flexShrink: 0,
    height: 24,
    width: 24,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: warning.w200,
    backgroundColor: warning.w50,
    color: warning.w800,
  },
  micOn: {
    backgroundColor: success.s50,
    borderColor: success.s100,
    color: success.s600,
  },
  micOff: {
    backgroundColor: danger.d50,
    borderColor: danger.d100,
    color: danger.d500,
  },

  invite: { paddingInline: space.s3, paddingTop: space.s3 },
  inviteButton: { width: "100%" },
  /** The room's door, at the foot of the list of who came through it. */
  lock: {
    display: "flex",
    flexShrink: 0,
    alignItems: "center",
    gap: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    padding: space.s3,
    color: neutral.n600,
  },
  lockText: { minWidth: 0, flexGrow: 1 },
  roomControls: { display: "flex", flexDirection: "column", gap: space.s3, marginTop: space.s4 },
  /** The transcription card stacks its "how far" choice under its own row. */
  transcription: { flexDirection: "column", alignItems: "stretch" },
  transcriptionRow: { display: "flex", alignItems: "center", gap: space.s3 },
  choice: { display: "flex", flexDirection: "column", gap: space.s2, paddingInlineStart: 30 },
  choiceButtons: { display: "flex", flexWrap: "wrap", gap: space.s2 },
  inlineAction: {
    padding: 0,
    fontSize: "inherit",
    fontWeight: weight.semibold,
    color: accent.a600,
    textDecorationLine: "underline",
    textUnderlineOffset: 2,
    cursor: "pointer",
    backgroundColor: "transparent",
  },
  lockTitle: { margin: 0, fontSize: text.sm, fontWeight: weight.semibold, color: neutral.n800 },
  lockNote: { margin: 0, fontSize: text.xs, color: ink.muted },
});

interface PanelTranscriptionControls {
  on: boolean;
  pending: boolean;
  /** Host or co-host: the switch is theirs. */
  canChange: boolean;
  onChange: (on: boolean) => void;
  /** Waiting on a host to answer this participant's ask. */
  asked: boolean;
  onAsk: () => void;
  onTakeBack: () => void;
  /**
   * The Space's default for its meetings, when the viewer is one of its
   * admins. Flipping the switch to the other side of that default asks whether
   * the change is for this meeting alone or for the Space's future meetings too.
   */
  future?: {
    on: boolean;
    pending: boolean;
    set: (on: boolean) => Promise<void>;
  };
}

export function ParticipantsPanel({
  participants,
  currentIdentity,
  onClose,
  canManageModerators = false,
  moderatorUpdatePending,
  onSetModerator,
  canRemoveParticipants = false,
  removalPending,
  onRemoveParticipant,
  onMessagePrivately,
  onRevokeBoardEdit,
  onInvite,
  security,
  transcription,
  hideHeader,
  sx,
}: ParticipantsPanelProps) {
  const removal = useRemovalConfirmation(onRemoveParticipant);
  const lockLabelId = React.useId();
  const management = {
    currentIdentity,
    canManageModerators,
    onSetModerator,
    canRemoveParticipants,
    onRemoveParticipant,
    onMessagePrivately,
  };
  // Read here, where it is shown: active speakers change many times a second,
  // and carrying them on the meeting's participant list would re-render the
  // whole meeting with every change.
  const speakers = useSpeakingParticipants();
  const speakingIds = React.useMemo(() => new Set(speakers.map((speaker) => speaker.identity)), [speakers]);
  // Raised hands, read from the same participant attribute the tiles read, so
  // the list a host manages the queue from shows who is waiting.
  const connections = useParticipants({ updateOnlyOn: HAND_EVENTS });
  const raisedAt = new Map<string, number>();
  for (const connection of connections) {
    const hand = parseRaisedHand(connection.attributes[PARTICIPANT_ATTRIBUTE.hand]);
    if (hand) raisedAt.set(connection.identity, hand.raisedAt);
  }

  const sortedParticipants = [...participants].sort((a, b) => {
    // Host first
    if (a.role === "host" && b.role !== "host") return -1;
    if (a.role !== "host" && b.role === "host") return 1;

    // Then current user
    if (a.identity === currentIdentity) return -1;
    if (b.identity === currentIdentity) return 1;

    // Then raised hands, in the order they went up
    const aHand = raisedAt.get(a.identity);
    const bHand = raisedAt.get(b.identity);
    if (aHand !== undefined || bHand !== undefined) {
      if (aHand === undefined) return 1;
      if (bHand === undefined) return -1;
      if (aHand !== bHand) return aHand - bHand;
    }

    // Then alphabetically
    return a.userName.localeCompare(b.userName);
  });

  const hostCount = participants.filter(p => p.role === "host").length;
  const guestCount = participants.filter(p => p.isGuest).length;

  return (
    // The shell, header and close button are `sidePanel.*`: this is one of the
    // room's four side panels and now wears the one definition they share.
    <div {...stylex.props(sidePanel.shell, enter.panel, sx)}>
      {/* Header */}
      {!hideHeader && (
        <div {...stylex.props(sidePanel.header)}>
          <div>
            <h2 {...stylex.props(styles.title)}>
              Participants
            </h2>
            <p {...stylex.props(styles.subtitle)}>
              {participants.length} {participants.length === 1 ? "person" : "people"}
              {hostCount > 0 && ` • ${hostCount} host${hostCount > 1 ? "s" : ""}`}
              {guestCount > 0 && ` • ${guestCount} guest${guestCount > 1 ? "s" : ""}`}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close participants panel"
            {...stylex.props(pressable.base, motion.tint, focus.ring, sidePanel.close)}
          >
            <X size={16} />
          </button>
        </div>
      )}

      {onInvite && (
        <div {...stylex.props(styles.invite)}>
          <Button variant="secondary" size="sm" onClick={onInvite} sx={styles.inviteButton}>
            <UserPlus size={16} aria-hidden="true" />
            Invite · copy the link
          </Button>
        </div>
      )}

      {/* Participants List */}
      <div {...stylex.props(sidePanel.body, sidePanel.bodyTinted)}>
        <div {...stylex.props(stack.x1)}>
          {sortedParticipants.map((p) => {
            const isYou = p.identity === currentIdentity;
            const isHost = p.role === "host";
            const isModerator = p.role === "moderator";
            const isMicOn = p.isMicrophoneEnabled ?? true;
            const roleUpdatePending = moderatorUpdatePending?.has(p.identity) ?? false;
            const canRemove = canRemoveParticipant(p, management);
            const canMessage = canMessagePrivately(p, management);
            const canModerate = canChangeModerator(p, management);
            const canRevokeEdit = Boolean(onRevokeBoardEdit && !isYou && p.role === "attendee" && p.canEditBoard);

            return (
              <div
                key={p.identity}
                {...stylex.props(
                  styles.row,
                  motion.tint,
                  isYou ? styles.rowYou : styles.rowIdle,
                )}
              >
                {/* Avatar with status indicator */}
                <div {...stylex.props(styles.portrait)}>
                  <Avatar name={p.userName || p.identity || "User"} size="md" />

                  {/* Speaking indicator */}
                  {speakingIds.has(p.identity) && (
                    <div {...stylex.props(styles.speakingDot)}>
                      <div {...stylex.props(styles.speakingDotCore, progress.pulse)} />
                    </div>
                  )}
                </div>

                {/* Name & Role */}
                <div {...stylex.props(styles.rowBody)}>
                  <div {...stylex.props(row.x2)}>
                    <span {...stylex.props(styles.name, layout.truncate)}>
                      {p.userName || p.identity || "Unknown"}
                    </span>

                    {/* You badge */}
                    {isYou && (
                      <span {...stylex.props(styles.youBadge)}>
                        You
                      </span>
                    )}
                  </div>

                  {/* Role, in words, under the name */}
                  {isHost ? (
                    <div {...stylex.props(styles.guestLine)}>Host</div>
                  ) : isModerator ? (
                    <div {...stylex.props(styles.guestLine)}>Moderator</div>
                  ) : p.isGuest && !isYou ? (
                    <div {...stylex.props(styles.guestLine)}>
                      <DoorOpen size={12} />
                      <span>{p.canEditBoard ? "Guest · Can edit board" : "Guest"}</span>
                    </div>
                  ) : p.canEditBoard ? (
                    <div {...stylex.props(styles.guestLine)}>Can edit board</div>
                  ) : null}
                </div>

                {raisedAt.has(p.identity) && (
                  <span role="img" aria-label="Hand raised" title="Hand raised" {...stylex.props(styles.hand)}>
                    <Hand size={13} aria-hidden="true" />
                  </span>
                )}

                {/* Mic status */}
                <div
                  role="img"
                  aria-label={isMicOn ? "Microphone on" : "Microphone off"}
                  {...stylex.props(styles.micState, isMicOn ? styles.micOn : styles.micOff)}
                >
                  {isMicOn ? (
                    <Mic size={12} />
                  ) : (
                    <MicOff size={12} />
                  )}
                </div>

                {/* What can be done to someone, folded away so their name has the row. */}
                {canMessage || canModerate || canRevokeEdit || canRemove ? (
                  <MenuRoot>
                    <MenuTrigger
                      aria-label={`More actions for ${p.userName || "participant"}`}
                      title="More actions"
                      {...stylex.props(pressable.base, motion.tint, focus.ring, styles.moreAction)}
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </MenuTrigger>
                    <MenuContent sideOffset={4}>
                      {canMessage ? (
                        <MenuItem onClick={() => onMessagePrivately?.({ id: p.identity, name: p.userName || "Participant" })}>
                          <MessageSquareLock size={14} aria-hidden="true" />
                          Message privately
                        </MenuItem>
                      ) : null}
                      {canRevokeEdit ? (
                        <MenuItem onClick={() => onRevokeBoardEdit?.(p.participantKey)}>
                          <PencilOff size={14} aria-hidden="true" />
                          Revoke board edit
                        </MenuItem>
                      ) : null}
                      {canModerate ? (
                        <MenuItem disabled={roleUpdatePending} onClick={() => onSetModerator?.(p.identity, !isModerator)}>
                          <ShieldCheck size={14} aria-hidden="true" />
                          {roleUpdatePending ? "Updating…" : isModerator ? "Remove moderator" : "Make moderator"}
                        </MenuItem>
                      ) : null}
                      {canRemove ? (
                        <MenuItem disabled={removalPending?.has(p.identity) ?? false} onClick={() => removal.requestRemoval(p)}>
                          <UserMinus size={14} aria-hidden="true" />
                          Remove from meeting
                        </MenuItem>
                      ) : null}
                    </MenuContent>
                  </MenuRoot>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* The room's switches follow the people in the same scroll. Pinned
            under the list, they took a tablet's whole panel and left the list
            itself a few pixels tall. */}
        {(transcription || security?.onToggle) && (
          <div {...stylex.props(styles.roomControls)}>
            {transcription && <TranscriptionCard transcription={transcription} />}
            {security?.onToggle && (
              <div {...stylex.props(styles.lock)}>
                {security.secured ? <Lock size={18} aria-hidden="true" /> : <LockOpen size={18} aria-hidden="true" />}
                <div {...stylex.props(styles.lockText)}>
                  <p id={lockLabelId} {...stylex.props(styles.lockTitle)}>Lock the meeting</p>
                  <p {...stylex.props(styles.lockNote)}>
                    {security.secured ? "New people wait for you to let them in." : "Open: anyone with the link can join."}
                  </p>
                </div>
                <Switch
                  checked={security.secured}
                  pending={security.pending}
                  onCheckedChange={security.onToggle}
                  aria-labelledby={lockLabelId}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* No footer note about moderation.
       *
       * This told every non-host "A moderator can mute you at any time" and
       * "If muted by a host, you can't unmute yourself". Neither is true:
       * nothing in the product can mute another participant — the only actions
       * on a participant are the moderator toggle and removal above, and a repository-wide
       * search for a force-mute path (mutePublishedTrack, mutedByHost) finds
       * none. It was describing a security model the room does not have, to
       * exactly the people who would rely on it.
       *
       * If host moderation ships, this is the copy to restore — and only then.
       */}

      {removal.dialog}
    </div>
  );
}

function TranscriptionCard({ transcription }: { transcription: PanelTranscriptionControls }) {
  const labelId = React.useId();
  const { on, future } = transcription;
  /** The side the switch was flipped to, while asking how far the change reaches. */
  const [choosing, setChoosing] = React.useState<boolean | null>(null);
  const note = on
    ? "What people say is sent to Deepgram for captions, the transcript and the summary."
    : "Nothing anyone says is sent to Deepgram: no captions, transcript or summary.";

  const flip = (next: boolean) => {
    if (future && future.on !== next) {
      setChoosing(next);
      return;
    }
    transcription.onChange(next);
  };
  const apply = (alsoFuture: boolean) => {
    if (choosing === null) return;
    transcription.onChange(choosing);
    if (alsoFuture) void future?.set(choosing);
    setChoosing(null);
  };

  return (
    <div {...stylex.props(styles.lock, styles.transcription)}>
      <div {...stylex.props(styles.transcriptionRow)}>
        <Captions size={18} aria-hidden="true" />
        <div {...stylex.props(styles.lockText)}>
          <p id={labelId} {...stylex.props(styles.lockTitle)}>
            {transcription.canChange ? "Transcribe this meeting" : on ? "Transcription is on" : "Transcription is off"}
          </p>
          <p {...stylex.props(styles.lockNote)}>
            {transcription.asked ? "You asked a host to turn it off." : note}
          </p>
          {transcription.canChange && future && choosing === null && future.on !== on && (
            <p {...stylex.props(styles.lockNote)}>
              This Space&rsquo;s meetings still begin with it {future.on ? "on" : "off"}.{" "}
              <button
                type="button"
                disabled={future.pending}
                onClick={() => void future.set(on)}
                {...stylex.props(pressable.base, focus.ring, styles.inlineAction)}
              >
                Make that {on ? "on" : "off"} too
              </button>
            </p>
          )}
        </div>
        {transcription.canChange ? (
          <Switch
            checked={choosing ?? on}
            // Held while the "how far" choice below is open, so it is answered first.
            pending={transcription.pending || (future?.pending ?? false) || choosing !== null}
            onCheckedChange={flip}
            aria-labelledby={labelId}
          />
        ) : on ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={transcription.asked ? transcription.onTakeBack : transcription.onAsk}
            aria-describedby={labelId}
          >
            {transcription.asked ? "Take back" : "Ask to stop"}
          </Button>
        ) : null}
      </div>
      {choosing !== null && (
        <div role="group" aria-label={`Turn transcription ${choosing ? "on" : "off"} for`} {...stylex.props(styles.choice)}>
          <p {...stylex.props(styles.lockNote)}>Turn it {choosing ? "on" : "off"} for:</p>
          <div {...stylex.props(styles.choiceButtons)}>
            <Button size="sm" variant="secondary" onClick={() => apply(false)}>
              This meeting
            </Button>
            <Button size="sm" variant="secondary" onClick={() => apply(true)}>
              This and future meetings
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setChoosing(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
