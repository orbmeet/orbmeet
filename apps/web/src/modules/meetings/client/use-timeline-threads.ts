import * as React from "react";
import type { TimelineThreadsProps } from "@/modules/meetings/client/components/timeline-threads";
import type { AssistantEntry } from "@orbmeet/whiteboard-core/assistant";
import {
  newestInThread,
  privateThreads,
  ORB_THREAD,
  ROOM_THREAD,
  threadKey,
  unreadByThread,
  type PrivateThread,
  type TimelineChatInput,
  type TimelineThread,
} from "@/modules/meetings/client/timeline-model";

const NO_ENTRIES: readonly AssistantEntry[] = [];

interface Person {
  id: string;
  name: string;
}

/**
 * The Timeline's threads for one viewer: which one is open, the private ones
 * — including one just started that has no message yet — their own with Orb,
 * and what in each has not been read.
 *
 * A thread counts as read up to its newest message while it is on screen in
 * an open Timeline. Where each thread was read up to is the conversation's,
 * so it lasts as long as the messages do.
 */
export function useTimelineThreads({
  messages,
  orb,
  self,
  participants,
  timelineOpen,
  readUpTo,
  markRead,
}: {
  messages: readonly TimelineChatInput[];
  /** Orb's entries this viewer can see; undefined where Orb has no part in the room. */
  orb: readonly AssistantEntry[] | undefined;
  self: string;
  participants: readonly Person[];
  timelineOpen: boolean;
  readUpTo: Readonly<Record<string, number>>;
  markRead: (threadKey: string, upTo: number) => void;
}) {
  const [active, setActive] = React.useState<TimelineThread>(ROOM_THREAD);
  const [started, setStarted] = React.useState<readonly PrivateThread[]>([]);

  const orbEntries = orb ?? NO_ENTRIES;
  const threads = React.useMemo(() => {
    const nameOf = (userId: string) => participants.find((person) => person.id === userId)?.name;
    const fromMessages = privateThreads(messages, self, orbEntries, nameOf);
    const known = new Set(fromMessages.map((thread) => thread.withId));
    return [...fromMessages, ...started.filter((thread) => !known.has(thread.withId))];
  }, [self, messages, orbEntries, participants, started]);

  const unread = React.useMemo(
    () => unreadByThread(messages, self, readUpTo, orbEntries),
    [self, messages, orbEntries, readUpTo],
  );
  const totalUnread = React.useMemo(() => {
    let total = 0;
    for (const count of unread.values()) total += count;
    return total;
  }, [unread]);

  // What is on screen is read.
  const activeKey = threadKey(active);
  React.useEffect(() => {
    if (!timelineOpen) return;
    markRead(activeKey, newestInThread(messages, orbEntries, active, self));
  }, [active, activeKey, self, markRead, messages, orbEntries, timelineOpen]);

  const presentIds = React.useMemo(() => new Set(participants.map((person) => person.id)), [participants]);
  const others = React.useMemo(
    () => participants.filter((person) => person.id !== self),
    [self, participants],
  );

  const openPrivate = React.useCallback(
    (person: Person) => {
      if (person.id === self) return;
      setStarted((current) =>
        current.some((thread) => thread.withId === person.id)
          ? current
          : [...current, { withId: person.id, withName: person.name, startedAt: Date.now() }],
      );
      setActive({ kind: "private", withId: person.id });
    },
    [self],
  );
  const selectThread = React.useCallback(
    (next: TimelineThread) => {
      if (next.kind === "private") {
        // Pin an opened private thread (including an incoming DM) into `started`
        // so its tab and partner name survive eviction from the bounded chat window.
        const existing = threads.find((candidate) => candidate.withId === next.withId);
        const person = participants.find((candidate) => candidate.id === next.withId);
        const withName = existing?.withName ?? person?.name;
        if (withName) {
          setStarted((current) =>
            current.some((thread) => thread.withId === next.withId)
              ? current
              : [...current, { withId: next.withId, withName, startedAt: Date.now() }],
          );
        }
      }
      setActive(next);
    },
    [participants, threads],
  );
  const showRoom = React.useCallback(() => setActive(ROOM_THREAD), []);
  const showOrb = React.useCallback(() => setActive(ORB_THREAD), []);

  const props: TimelineThreadsProps = {
    active,
    threads: threads.map((thread) => ({
      withId: thread.withId,
      withName: thread.withName,
      unread: unread.get(threadKey({ kind: "private", withId: thread.withId })) ?? 0,
      present: presentIds.has(thread.withId),
    })),
    roomUnread: unread.get(threadKey(ROOM_THREAD)) ?? 0,
    orb: orb === undefined ? undefined : { unread: unread.get(threadKey(ORB_THREAD)) ?? 0 },
    people: others,
    onSelect: selectThread,
    onStart: openPrivate,
  };

  return { props, totalUnread, openPrivate, showRoom, showOrb };
}
