import { useEffect, useReducer, useRef, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import { fetchRelayInformation } from "nostr-tools/nip11";
import {
  CALENDAR_KINDS,
  isCalendarKind,
  parseCalendarEvent,
  upsertFeedItem,
  type CalendarEvent,
} from "../lib/events";
import type { Handles } from "../lib/handles";
import { groupThreads } from "../lib/threads";
import { publicKeyOf, shortKey } from "../lib/keys";
import { buildLikeEvent, countLikes, parseProfile, type Profile } from "../lib/posts";
import { Composer } from "./Composer";
import { EventCard } from "./EventCard";
import { Report } from "./Report";
import { Post } from "./Post";

const POST_KIND = 1;
const PROFILE_KIND = 0;
const REACTION_KIND = 7;
const RELAY_PAGE_LIMIT = 500;
const HIDDEN_LIKES_KEY = "chaupal:hidden-likes";

function readHiddenLikes(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_LIKES_KEY);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}

type Props = {
  relay: Relay;
  handles: Handles;
  currentPubkey?: string | null;
  canCreateEvents?: boolean;
  onEditEvent?: (event: CalendarEvent) => void;
  secretKey?: Uint8Array | null;
  connected?: boolean;
};

const PAGE_SIZE = 200;
const FEED_KINDS = [1, ...CALENDAR_KINDS];

// Ask again for this much of what we already have. It covers posts made in the same second as
// the last one we saw, and phones whose clocks are a little slow. Getting a post twice is
// fine, because upsertFeedItem skips the ones it has.
const OVERLAP_SECONDS = 60;

// nostr-tools calls oneose by itself if the relay takes too long to send EOSE. Its usual 4.4 s
// is too soon on bad Wi-Fi: we'd think we had everything when we didn't. This is longer than
// the ping in useRelay takes to notice a dead connection.
const EOSE_TIMEOUT_MS = 60_000;

function addFeedItem(items: Event[], event: Event) {
  if (isCalendarKind(event.kind) && !parseCalendarEvent(event)) return items;
  return upsertFeedItem(items, event);
}

function subscribeToPosts(
  relay: Relay,
  filters: Filter[],
  handlers: {
    onevent: (event: Event) => void;
    oneose: () => void;
    ontimeout: () => void;
    onclose?: () => void;
    onvisibility?: (version: string) => void;
  },
) {
  let active = true;
  // Expire the request before nostr-tools synthesizes EOSE for a partial page.
  const timeout = setTimeout(() => {
    active = false;
    if (relay.connected) handlers.ontimeout();
  }, EOSE_TIMEOUT_MS);
  const subscription = relay.subscribe(filters, {
    label: handlers.onvisibility ? "chaupal-feed" : undefined,
    eoseTimeout: EOSE_TIMEOUT_MS + 1000,
    onevent(event) {
      if (active) handlers.onevent(event);
    },
    oneose() {
      if (!active || !relay.connected) return;
      clearTimeout(timeout);
      handlers.oneose();
    },
    onclose() {
      clearTimeout(timeout);
      if (active && relay.connected) handlers.onclose?.();
      active = false;
    },
  });
  if (handlers.onvisibility) {
    subscription.oncustom = ([kind, , version]) => {
      if (active && kind === "VISIBILITY" && version) handlers.onvisibility?.(version);
    };
  }
  return () => {
    active = false;
    clearTimeout(timeout);
    subscription.close();
  };
}

function currentTag() {
  return new URLSearchParams(window.location.search).get("tag")?.trim().toLowerCase() ?? "";
}

export function Feed(props: Props) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const [tag, setTag] = useState(currentTag);
  const [pageSize, setPageSize] = useState<number | null>(PAGE_SIZE);

  useEffect(() => {
    let active = true;
    fetchRelayInformation(props.relay.url)
      .then(({ limitation }) => {
        if (!active) return;
        const limit = limitation?.max_limit;
        setPageSize(
          limit && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, PAGE_SIZE) : null,
        );
      })
      .catch(() => {
        if (active) setPageSize(null);
      });
    return () => {
      active = false;
    };
  }, [props.relay]);

  useEffect(() => {
    const update = () => setTag(currentTag());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);

  function navigate(event: MouseEvent) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    const link = event.target;
    if (!(link instanceof HTMLAnchorElement) || !link.classList.contains("hashtag")) return;
    event.preventDefault();
    if (link.href === window.location.href) return;
    window.history.pushState(null, "", link.href);
    setTag(currentTag());
  }

  return (
    <div onClick={navigate}>
      {tag && (
        <div className="tag-header">
          <h2>#{tag}</h2>
          <a className="hashtag" href={window.location.pathname}>
            All posts
          </a>
        </div>
      )}
      <PostList
        key={revision + ":" + tag}
        {...props}
        tag={tag}
        pageSize={pageSize}
        refresh={refresh}
      />
    </div>
  );
}

/** Matching posts and campus events, newest first, with new ones appearing as they arrive. */
function PostList({
  relay,
  handles,
  currentPubkey,
  canCreateEvents,
  onEditEvent,
  secretKey,
  connected,
  tag,
  pageSize,
  refresh,
}: Props & { tag: string; pageSize: number | null; refresh: () => void }) {
  const [items, setItems] = useState<Event[]>([]);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [likesById, setLikesById] = useState<Record<string, Event>>({});
  const [hiddenLikes, setHiddenLikes] = useState<Set<string>>(readHiddenLikes);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [cursor, setCursor] = useState<{ oldest: number; count: number } | null>(null);
  // Without a published limit, only an empty page proves we've reached the end.
  const until = cursor && cursor.count >= (pageSize ?? 1) ? cursor.oldest : null;
  const [paging, setPaging] = useState<"idle" | "loading" | "error">("idle");
  const loadButton = useRef<HTMLButtonElement>(null);

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : null;

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched. Feed gives each tag its own PostList,
  // so changing tag starts again from 0.
  const syncedTo = useRef(0);
  const visibility = useRef<string | null>(null);

  // Track which post IDs already have an active reaction subscription on this relay so
  // arriving posts only subscribe for new IDs without reopening existing subscriptions.
  const subscribedLikeIds = useRef<Set<string>>(new Set());
  const likeSubs = useRef<Array<{ close: () => void }>>([]);
  const likesClosed = useRef(false);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let caughtUp = false;
    let newest = syncedTo.current;
    let oldest = Infinity;
    let count = 0;

    // Kind 1 is a post, kinds 31922/31923 are NIP-52 calendar events, and kind 0 is a profile.
    // Profiles are asked for separately so lots of posts can't push them out of the limit.
    const filter: Filter = { kinds: FEED_KINDS, limit: PAGE_SIZE };
    const profileFilter: Filter = { kinds: [PROFILE_KIND] };
    if (tag) filter["#t"] = [tag];
    if (syncedTo.current > 0) {
      // Catching up has no limit of 200, so we get as many missed posts as the relay allows.
      const since = Math.max(0, syncedTo.current - OVERLAP_SECONDS);
      filter.since = since;
      profileFilter.since = since;
      delete filter.limit;
    }

    return subscribeToPosts(relay, [filter, profileFilter], {
      ontimeout() {
        setAttempt((n) => n + 1);
      },
      // An unchanged version keeps the normal incremental catch-up on reconnect.
      onvisibility(version) {
        if (visibility.current !== null && visibility.current !== version) refresh();
        visibility.current = version;
      },
      onevent(event) {
        // The relay accepts posts dated up to 15 minutes ahead. Using such a date as it is
        // would skip everything posted between now and then, so never go past the present.
        const now = Math.floor(Date.now() / 1000);
        newest = Math.max(newest, Math.min(event.created_at, now));
        if (caughtUp) syncedTo.current = newest;

        if (event.kind === PROFILE_KIND) {
          const profile = parseProfile(event);
          if (!profile) return;
          setProfiles((current) => {
            const old = current[event.pubkey];
            if (old && old.createdAt >= profile.createdAt) return current;
            return { ...current, [event.pubkey]: profile };
          });
        } else {
          if (!caughtUp) {
            count++;
            oldest = Math.min(oldest, event.created_at);
          }
          setItems((current) => addFeedItem(current, event));
        }
      },
      oneose() {
        // EOSE means all the saved posts have been sent. They come newest first, so if we
        // moved syncedTo before this and the connection dropped, we'd never ask for the
        // older ones.
        caughtUp = true;
        if (filter.since === undefined) setCursor({ oldest, count });
        syncedTo.current = newest;
        setLoading(false);
      },
    });
  }, [relay, tag, attempt, refresh]);

  useEffect(() => {
    const button = loadButton.current;
    if (!button || paging !== "idle" || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setPaging("loading");
      },
      { rootMargin: "0px 0px 300px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [until, paging]);

  useEffect(() => {
    if (until === null || paging !== "loading" || !relay.connected) return;

    // Fetch the entire boundary second separately so ties cannot fill the older page.
    const filter: Filter = { kinds: FEED_KINDS, until };
    if (tag) filter["#t"] = [tag];
    const filters: Filter[] = [{ ...filter, since: until }];
    if (until > 0) filters.push({ ...filter, until: until - 1, limit: pageSize ?? PAGE_SIZE });

    const page: Event[] = [];
    const retry = () => setPaging("error");
    return subscribeToPosts(relay, filters, {
      ontimeout: retry,
      onclose: retry,
      onevent(event) {
        page.push(event);
      },
      oneose() {
        const older = page.filter((event) => event.created_at < until);
        setItems((current) => page.reduce(addFeedItem, current));
        setCursor({ oldest: Math.min(...older.map((p) => p.created_at)), count: older.length });
        setPaging("idle");
      },
    });
  }, [relay, tag, until, paging, pageSize]);

  useEffect(() => {
    likesClosed.current = false;
    subscribedLikeIds.current = new Set();
    likeSubs.current = [];
    return () => {
      likesClosed.current = true;
      for (const sub of likeSubs.current) sub.close();
      likeSubs.current = [];
      subscribedLikeIds.current = new Set();
    };
  }, [relay]);

  useEffect(() => {
    const newIds = items
      .filter((item) => item.kind === POST_KIND)
      .map((p) => p.id)
      .filter((id) => !subscribedLikeIds.current.has(id));
    if (newIds.length === 0) return;
    for (const id of newIds) subscribedLikeIds.current.add(id);

    function subscribeLikesBatch(ids: string[], until?: number) {
      if (likesClosed.current) return;
      const batch: Event[] = [];
      const filter: Filter =
        until === undefined
          ? { kinds: [REACTION_KIND], "#e": ids, limit: RELAY_PAGE_LIMIT }
          : { kinds: [REACTION_KIND], "#e": ids, until, limit: RELAY_PAGE_LIMIT };

      const sub = relay.subscribe([filter], {
        eoseTimeout: EOSE_TIMEOUT_MS,
        onevent(event) {
          if (event.kind !== REACTION_KIND) return;
          batch.push(event);
          setLikesById((current) =>
            current[event.id] ? current : { ...current, [event.id]: event },
          );
        },
        oneose() {
          if (likesClosed.current || batch.length < RELAY_PAGE_LIMIT) return;
          const oldest = batch.reduce((min, e) => Math.min(min, e.created_at), Infinity);
          if (until !== undefined) sub.close();
          if (!Number.isFinite(oldest)) return;
          const nextUntil = until !== undefined && oldest >= until ? oldest - 1 : oldest;
          subscribeLikesBatch(ids, nextUntil);
        },
      });
      likeSubs.current.push(sub);
    }

    subscribeLikesBatch(newIds);
  }, [relay, items]);

  function setHidden(key: string, hide: boolean) {
    setHiddenLikes((prev) => {
      const next = new Set(prev);
      if (hide) next.add(key);
      else next.delete(key);
      localStorage.setItem(HIDDEN_LIKES_KEY, JSON.stringify([...next]));
      return next;
    });
  }

  function toggleThread(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function toggleLike(post: Event) {
    if (!secretKey || !viewerPubkey) return;
    const { likedByMe } = countLikes(Object.values(likesById), post.id, viewerPubkey);
    const key = `${viewerPubkey}:${post.id}`;

    if (likedByMe) {
      setHidden(key, !hiddenLikes.has(key));
      return;
    }

    const likeEvent = buildLikeEvent(post, secretKey);
    await relay.publish(likeEvent);
    setLikesById((current) =>
      current[likeEvent.id] ? current : { ...current, [likeEvent.id]: likeEvent },
    );
  }

  if (loading) return <p className="muted">Loading posts…</p>;
  if (items.length === 0 && until === null)
    return <p className="muted">No posts yet. Say hello!</p>;

  const allLikes = Object.values(likesById);
  // Only notes participate in threads. Keep calendar cards in their original feed positions.
  const groups = groupThreads(items.filter((item) => item.kind === 1));
  const threads = new Map(groups.map((rows) => [rows[0].event.id, rows]));

  return (
    <section className="feed" aria-label="Posts">
      {/* Keep posts as keyed siblings so a late parent can move a post without remounting its composer. */}
      {items.flatMap((event) => {
        const calendarEvent = parseCalendarEvent(event);
        if (calendarEvent) {
          const canEdit = Boolean(canCreateEvents && currentPubkey === event.pubkey);
          return (
            <EventCard
              key={`${event.pubkey}:${event.kind}:${calendarEvent.dTag}`}
              event={calendarEvent}
              profile={profiles[event.pubkey]}
              handle={handles.get(event.pubkey)}
              canEdit={canEdit}
              onEdit={onEditEvent}
            >
              {secretKey && (
                <Report
                  event={event}
                  relay={relay}
                  secretKey={secretKey}
                  canReportProfile={Boolean(profiles[event.pubkey])}
                />
              )}
            </EventCard>
          );
        }
        const rows = threads.get(event.id);
        if (!rows) return [];
        const rootId = rows[0].event.id;
        const expanded = !collapsed.has(rootId);
        const count = rows.length - 1;
        return rows.map(({ event, depth, parent, missing }) => {
          const author =
            parent &&
            (profiles[parent.pubkey]?.name ||
              handles.get(parent.pubkey) ||
              shortKey(parent.pubkey));
          const raw = countLikes(allLikes, event.id, viewerPubkey);
          const hidden = Boolean(viewerPubkey && hiddenLikes.has(`${viewerPubkey}:${event.id}`));
          const likedByMe = raw.likedByMe && !hidden;
          const likeCount = hidden && raw.likedByMe ? Math.max(0, raw.count - 1) : raw.count;
          return (
            <div
              key={`${event.id}:${viewerPubkey ?? ""}`}
              hidden={depth > 0 && !expanded}
              className={depth ? "thread-reply" : undefined}
              style={{ marginInlineStart: Math.min(depth, 3) * 12 }}
            >
              <Post
                event={event}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                likeCount={likeCount}
                likedByMe={likedByMe}
                canLike={Boolean(secretKey)}
                onLike={toggleLike}
                context={
                  missing
                    ? "In reply to a post outside this feed"
                    : author
                      ? "↳ Replying to " + author
                      : undefined
                }
              >
                <div className="reply-actions">
                  {secretKey && (
                    <Reply
                      relay={relay}
                      connected={connected ?? relay.connected}
                      secretKey={secretKey}
                      event={event}
                      expand={() => {
                        if (!expanded) toggleThread(rootId);
                      }}
                    />
                  )}
                  {depth === 0 && count > 0 && (
                    <button
                      type="button"
                      className="link"
                      aria-expanded={expanded}
                      onClick={() => toggleThread(rootId)}
                    >
                      {expanded ? "Hide" : "Show"} {count} {count === 1 ? "reply" : "replies"}
                    </button>
                  )}
                </div>
                {secretKey && (
                  <Report
                    event={event}
                    relay={relay}
                    secretKey={secretKey}
                    canReportProfile={Boolean(profiles[event.pubkey])}
                  />
                )}
              </Post>
            </div>
          );
        });
      })}
      {until !== null && (
        <button
          ref={loadButton}
          className="load-older"
          type="button"
          disabled={paging === "loading" || !relay.connected}
          onClick={() => setPaging("loading")}
        >
          {paging === "loading"
            ? "Loading older posts…"
            : paging === "error"
              ? "Retry loading older posts"
              : "Load older posts"}
        </button>
      )}
    </section>
  );
}

function Reply({
  event,
  expand,
  ...props
}: React.ComponentProps<typeof Composer> & { event: Event; expand: () => void }) {
  const [open, setOpen] = useState(false);
  if (open) return <Composer {...props} reply={{ parent: event, close: () => setOpen(false) }} />;
  return (
    <button
      type="button"
      className="link"
      onClick={() => {
        expand();
        setOpen(true);
      }}
    >
      Reply
    </button>
  );
}
