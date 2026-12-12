import type { AssistantAudienceRequest, AssistantEntry, AssistantRun } from "@orbmeet/whiteboard-core/assistant";

/**
 * Orb, the board's assistant, as the meeting sees it.
 *
 * Orb lives on the board — it reads the page someone is looking at and draws
 * through their browser — so it is here only while the board is. It answers
 * to the same people who could see the question: everyone in the room, two
 * people in a private thread, or one person in their own thread with Orb.
 * Each answer sits in its thread in the order things happened.
 */
export interface MeetingAssistant {
  /** False when the server has no model to answer with. */
  available: boolean;
  /** Connected and able to take a question. */
  live: boolean;
  /** Orb may draw for this viewer: they can write on the board. Anyone else gets words. */
  canDraw: boolean;
  /** The room's conversation and this viewer's private ones. */
  entries: readonly AssistantEntry[];
  /** Every run this viewer can see; at most one per conversation. */
  runs: readonly AssistantRun[];
  /** Resolves to an error to show, or null once the question is taken. */
  prompt(text: string, options?: { audience?: AssistantAudienceRequest; said?: string }): Promise<string | null>;
  cancel(runId: string): void;
  mayCancel(run: AssistantRun): boolean;
  /** Brings what Orb drew into view on this viewer's board. */
  showShapes(pageId: string, ids: readonly string[]): void;
  /** Takes back what Orb drew; an error to show, or null. */
  removeShapes(ids: readonly string[]): string | null;
}

export const ORB_NAME = "Orb";

const MENTION = /^@orb(?![\p{L}\p{N}_])[\s,:;-]*/iu;

/**
 * The question in a message addressed to Orb — "@Orb is this right?" — or
 * null when the message is not addressed to Orb. A bare "@Orb" is an empty
 * question.
 */
export function orbQuestion(message: string): string | null {
  const trimmed = message.trimStart();
  const match = MENTION.exec(trimmed);
  return match ? trimmed.slice(match[0].length).trim() : null;
}

/** Whether what is being typed could still become "@Orb", so the mention can be offered. */
export function isOrbMentionPrefix(input: string): boolean {
  const typed = input.trimStart().toLowerCase();
  return typed.length > 0 && typed.length <= 4 && "@orb".startsWith(typed);
}

/** The composer's text once the mention is chosen: "@Orb " and nothing typed is lost. */
export function withOrbMention(input: string): string {
  const question = orbQuestion(input);
  if (question !== null) return `@${ORB_NAME} ${question}`;
  return isOrbMentionPrefix(input) ? `@${ORB_NAME} ` : `@${ORB_NAME} ${input.trimStart()}`;
}

/** What "catch me up" asks, in the asker's own thread with Orb. */
export const CATCH_UP_QUESTION = "Catch me up on the last 10 minutes.";

/** How far back "what was said lately" reaches when Orb is asked. */
const ORB_SAID_WINDOW_MS = 10 * 60_000;
const ORB_SAID_MAX_LENGTH = 20_000;

interface SaidSegment {
  userName: string;
  text: string;
  isFinal: boolean;
  startedAt: number;
}

interface RoomChatMessage {
  userName: string;
  text: string;
  sentAt: number;
  /** Set on a private message, which stays out of what Orb is told. */
  to?: unknown;
}

/**
 * What was said and written to the room in the last ten minutes, in the order
 * it happened: the call's captions as `Name: words`, the room's chat and what
 * was asked of Orb there as `Name (in the chat): text`, and Orb's answers as
 * `Orb (in the chat): text`. Asked "what did I miss?", Orb answered from the
 * captions alone and left out what happened in the chat, such as someone
 * asking it to draw. Private messages and private threads are never included.
 */
export function recentConversation(
  sources: {
    said: readonly SaidSegment[];
    chat: readonly RoomChatMessage[];
    orb?: readonly AssistantEntry[];
  },
  now: number,
  windowMs = ORB_SAID_WINDOW_MS,
): string {
  const events: { at: number; name: string; text: string; chat: boolean }[] = [];
  const recent = (at: number) => now - at <= windowMs;
  for (const segment of sources.said) {
    const text = segment.text.trim();
    if (segment.isFinal && text && recent(segment.startedAt)) {
      events.push({ at: segment.startedAt, name: segment.userName, text, chat: false });
    }
  }
  for (const message of sources.chat) {
    const text = message.text.trim();
    if (!message.to && text && recent(message.sentAt)) {
      events.push({ at: message.sentAt, name: message.userName, text, chat: true });
    }
  }
  for (const entry of sources.orb ?? []) {
    // The room's conversation only: a private thread is nobody else's business.
    if (entry.audience?.kind === "private" || !recent(entry.at)) continue;
    if (entry.kind === "prompt" && entry.text.trim()) {
      events.push({ at: entry.at, name: entry.author, text: `@${ORB_NAME} ${entry.text.trim()}`, chat: true });
    } else if (entry.kind === "reply" && entry.done && !entry.relayed && entry.text.trim()) {
      // Peer-relayed replies are unverified client data packets, so keep them
      // out of the model context sent for other participants' requests.
      events.push({ at: entry.at, name: ORB_NAME, text: entry.text.trim(), chat: true });
    }
  }
  events.sort((a, b) => a.at - b.at);
  const lines: { name: string; chat: boolean; words: string[] }[] = [];
  for (const event of events) {
    const last = lines.at(-1);
    if (last && last.name === event.name && last.chat === event.chat) last.words.push(event.text);
    else lines.push({ name: event.name, chat: event.chat, words: [event.text] });
  }
  const text = lines
    .map((line) => (line.chat ? `${line.name} (in the chat): ${line.words.join(" / ")}` : `${line.name}: ${line.words.join(" ")}`))
    .join("\n");
  return text.length > ORB_SAID_MAX_LENGTH ? text.slice(text.length - ORB_SAID_MAX_LENGTH) : text;
}

/** Strips common Markdown punctuation for plain-text contexts like room quotes. */
function stripOrbMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "• ")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/[ \t]*\n+[ \t]*/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  const budget = maxChars - 1;
  const slice = text.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  // Cut at a word boundary when it keeps most of the text; fall back for a
  // single unbroken token (such as a long URL or identifier).
  const cut = lastSpace >= Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s,.;:!?-]+$/, "")}…`;
}

/** An answer of Orb's, put to the room by someone who saw it in private. */
export function sharedOrbAnswer(text: string, maxLength: number): string {
  const prefix = `${ORB_NAME} said: “`;
  const room = Math.max(1, maxLength - prefix.length - 1);
  const cleaned = stripOrbMarkdown(text);
  const body = truncateAtWordBoundary(cleaned, room);
  return `${prefix}${body}”`;
}
