import { atom, transact, type Atom } from "@tldraw/state";
import { getDefaultUserPresence, type TLStore, type TLUser } from "tldraw";

/**
 * How long a cursor lingers after someone stops working.
 */
export const PRESENCE_LINGER_MS = 1_500;

export interface PresenceActivity {
  /** True while this client should be broadcasting a cursor. */
  readonly active: Atom<boolean, unknown>;
  /** When this client last went quiet, or null if it never was active. */
  readonly quietSince: Atom<number | null, unknown>;
  /** Pointer went down: the user is working. */
  begin(): void;
  /** Pointer came up: start the linger, then go quiet. */
  end(): void;
  dispose(): void;
}

export function createPresenceActivity(): PresenceActivity {
  const active = atom<boolean>("whiteboard-presence-active", false);
  const quietSince = atom<number | null>("whiteboard-presence-quiet-since", null);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return {
    active,
    quietSince,
    begin() {
      clear();
      active.set(true);
    },
    end() {
      clear();
      timer = setTimeout(() => {
        timer = undefined;
        transact(() => {
          quietSince.set(Date.now());
          active.set(false);
        });
      }, PRESENCE_LINGER_MS);
    },
    dispose() {
      clear();
      if (active.get()) quietSince.set(Date.now());
      active.set(false);
    },
  };
}

export function presenceWhileActive(
  activity: PresenceActivity,
  store: TLStore,
  user: TLUser,
) {
  const presence = getDefaultUserPresence(store, user);
  if (!presence) return presence;
  if (activity.active.get()) return presence;
  return {
    ...presence,
    cursor: null,
    camera: null,
    screenBounds: null,
    selectedShapeIds: [],
    brush: null,
    scribbles: [],
    followingUserId: null,
    chatMessage: "",
    lastActivityTimestamp: activity.quietSince.get(),
  };
}
