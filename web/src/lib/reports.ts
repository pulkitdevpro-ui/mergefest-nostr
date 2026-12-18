import { finalizeEvent, nip98, type Event } from "nostr-tools";
import { isCalendarKind } from "./events";

export const reasons = {
  spam: "Spam",
  impersonation: "Impersonation",
  profanity: "Abuse",
  other: "Other",
};

/** What a report is about: a post, a calendar event card, or its author's profile. */
export type ReportTarget = "post" | "event" | "profile";

function dTag(event: Event) {
  return event.tags.find((tag) => tag[0] === "d")?.[1] ?? "";
}

/**
 * Sign a NIP-56 report. A report about a profile has only a "p" tag. A calendar event also
 * gets an "a" tag naming its slot, so the report still counts after the author edits it.
 */
export function signReport(
  event: Event,
  reason: keyof typeof reasons,
  key: Uint8Array,
  about: "event" | "profile" = "event",
) {
  const author = ["p", event.pubkey];
  let tags: string[][];
  if (about === "profile") {
    author.push(reason);
    tags = [author];
  } else {
    const target = ["e", event.id];
    // NIP-56 categorizes impersonation as a report about the author.
    (reason === "impersonation" ? author : target).push(reason);
    tags = isCalendarKind(event.kind)
      ? [target, ["a", `${event.kind}:${event.pubkey}:${dTag(event)}`], author]
      : [target, author];
  }
  return finalizeEvent(
    { kind: 1984, created_at: Math.floor(Date.now() / 1000), content: "", tags },
    key,
  );
}

export type Summary = {
  type: ReportTarget;
  /** The post, or the latest version of the profile or calendar event. */
  event: Event;
  reporter_count: number;
  reasons: string[];
  hidden: boolean;
};

/** The admin API path that hides or restores what a summary is about. */
export function visibilityPath(item: Summary, action: "hide" | "unhide") {
  const { event } = item;
  if (item.type === "post") return `posts/${event.id}/${action}`;
  if (item.type === "profile") return `profiles/${event.pubkey}/${action}`;
  return `events/${event.kind}/${event.pubkey}/${action}?d=${encodeURIComponent(dTag(event))}`;
}

export async function adminRequest(key: Uint8Array, path: string, method = "GET") {
  const url = new URL("/api/admin/" + path, window.location.origin).href;
  const authorization = await nip98.getToken(
    url,
    method,
    (event) => finalizeEvent(event, key),
    true,
  );
  return fetch(url, { method, headers: { Authorization: authorization } });
}
