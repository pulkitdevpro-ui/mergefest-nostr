import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { newSecretKey } from "../src/lib/keys";
import { Feed } from "../src/components/Feed";
import { FakeRelay } from "./fakeRelay";

const NOW = 1765000000;
const REACTION_KIND = 7;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function post(content: string, createdAt: number): Event {
  return {
    id: content,
    pubkey: "a".repeat(64),
    created_at: createdAt,
    kind: 1,
    tags: [],
    content,
    sig: "",
  };
}

const feed = (relay: FakeRelay) => <Feed relay={relay as unknown as Relay} handles={new Map()} />;

function connectedRelay() {
  const relay = new FakeRelay();
  relay.connected = true;
  return relay;
}

/** Send these posts as the relay would, then EOSE unless told not to. */
function send(relay: FakeRelay, posts: Event[], { eose = true } = {}) {
  const subscription = [...relay.subscriptions]
    .reverse()
    .find((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(1)))!;
  act(() => {
    posts.forEach((p) => subscription.onevent(p));
    if (eose) subscription.oneose();
  });
}

const shownPosts = () =>
  [...document.querySelectorAll(".post-content")].map((element) => element.textContent);
const sinceAskedFor = (relay: FakeRelay) => relay.subscriptions[0].filters.map((f) => f.since);

describe("Loading older posts", () => {
  const postSubs = (r: FakeRelay) =>
    r.subscriptions.filter((s) => s.filters.some((f) => f.kinds?.includes(1)));
  const posts = Array.from({ length: 200 }, (_, i) => post(`Post ${i}`, NOW - i));
  const oldest = posts[199].created_at;

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  });

  it("restarts a timed out initial load without marking partial history as complete", () => {
    vi.useFakeTimers();
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts.slice(0, 5), { eose: false });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    const [first, retry] = postSubs(relay);
    expect(first.closed).toBe(true);
    expect(retry.filters).toEqual(first.filters);
    act(() => first.oneose());
    expect(screen.getByText("Loading posts…")).toBeInTheDocument();
    send(relay, posts);
    expect(shownPosts()).toHaveLength(200);
    expect(screen.getByText("Load older posts")).toBeEnabled();
  });

  it("retries the same page after a timeout and ignores a late EOSE", () => {
    vi.useFakeTimers();
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts);
    fireEvent.click(screen.getByText("Load older posts"));
    const page = postSubs(relay)[1];
    send(relay, [post("Partial", oldest - 5)], { eose: false });
    act(() => {
      vi.advanceTimersByTime(60_000);
      page.oneose();
    });
    expect(page.closed).toBe(true);
    expect(screen.queryByText("Partial")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Retry loading older posts"));
    expect(postSubs(relay)[2].filters).toEqual(page.filters);
    send(relay, [post("Last", oldest - 1)]);
    expect(shownPosts().at(-1)).toBe("Last");
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("keeps paging when the relay caps each filter at 100", async () => {
    const relay = connectedRelay();
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 100 } }));
    render(feed(relay));
    send(relay, posts.slice(0, 100));
    fireEvent.click(await screen.findByText("Load older posts"));
    expect(postSubs(relay)[1].filters[1].limit).toBe(100);
    send(relay, posts.slice(100));
    fireEvent.click(screen.getByText("Load older posts"));
    expect(postSubs(relay)[2].filters[0].until).toBe(oldest);
    send(relay, [post("Last", oldest - 1)]);
    expect(shownPosts()).toHaveLength(201);
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("checks for older posts until an empty page when relay information is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unavailable")));
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts.slice(0, 3));
    fireEvent.click(await screen.findByText("Load older posts"));
    send(relay, [posts[2], posts[3]]);
    fireEvent.click(screen.getByText("Load older posts"));
    send(relay, [posts[3]]);
    expect(shownPosts()).toHaveLength(4);
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("continues past an extra event on both the initial and older pages", () => {
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, [post("New", NOW + 1), ...posts]);
    fireEvent.click(screen.getByText("Load older posts"));
    const older = Array.from({ length: 201 }, (_, i) => post(`Older ${i}`, oldest - i - 1));
    send(relay, older);
    fireEvent.click(screen.getByText("Load older posts"));
    expect(postSubs(relay)[2].filters[0].until).toBe(oldest - 201);
    send(relay, [older[200]]);
    expect(shownPosts()).toHaveLength(402);
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("pages past invalid events and keeps the newest calendar edit across pages", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
    const relay = connectedRelay();
    render(feed(relay));
    const event = (title: string, time: number, start = "2026-05-01"): Event => ({
      ...post(title, time),
      kind: 31922,
      tags: [
        ["d", "quiz"],
        ["title", title],
        ["start", start],
      ],
    });
    send(relay, [event("Broken", NOW, ""), event("Invalid", NOW - 1, "bad")]);
    fireEvent.click(await screen.findByText("Load older posts"));
    send(relay, [event("Rescheduled", NOW - 2), event("Cancelled draft", NOW - 3, "bad")]);
    fireEvent.click(screen.getByText("Load older posts"));
    expect(postSubs(relay)[2].filters[0].until).toBe(NOW - 3);
    send(relay, [event("Original", NOW - 4)]);
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Rescheduled" })).toBeInTheDocument();
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("doesn't count profiles towards a full page", () => {
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, [...posts.slice(0, 199), { ...post("{}", NOW), kind: 0 }]);
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("loads all ties and continues past them without skipping or repeating a post", () => {
    window.history.replaceState(null, "", "/?tag=quiz");
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts);
    const button = screen.getByText("Load older posts");
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(postSubs(relay)[1].filters).toEqual([
      { kinds: [1, 31922, 31923], "#t": ["quiz"], since: oldest, until: oldest },
      { kinds: [1, 31922, 31923], "#t": ["quiz"], until: oldest - 1, limit: 200 },
    ]);
    const ties = Array.from({ length: 201 }, (_, i) => post(`Tie ${i}`, oldest));
    const older = posts.map((p) => post(`Older ${p.content}`, p.created_at - 200));
    send(relay, [posts[199], ...ties, ...older]);
    expect(postSubs(relay)[1].closed).toBe(true);
    expect(relay.subscriptions[0].closed).toBe(false);

    fireEvent.click(button);
    expect(postSubs(relay)[2].filters[0].until).toBe(oldest - 200);
    const last = post("Last", oldest - 201);
    send(relay, [older[199], last]);
    expect(shownPosts()).toEqual([...posts, ...ties, ...older, last].map((p) => p.content));
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("loads near the bottom only once and stops when only the boundary post comes back", () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    let intersect: () => void;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = observe;
        disconnect = disconnect;
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          intersect = () => callback([{ isIntersecting: true }]);
        }
      },
    );
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts);
    expect(observe).toHaveBeenCalledWith(screen.getByText("Load older posts"));
    act(() => {
      intersect();
      intersect();
    });
    expect(postSubs(relay)).toHaveLength(2);
    expect(disconnect).toHaveBeenCalled();
    send(relay, [posts[199]]);
    expect(shownPosts()).toHaveLength(200);
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("retries an interrupted page without losing live posts or advancing the cursor", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, posts);
    fireEvent.click(screen.getByText("Load older posts"));
    send(first, [post("partial", oldest - 20)], { eose: false });
    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    expect(postSubs(first)[1].closed).toBe(true);
    expect(postSubs(second)[1].filters).toEqual(postSubs(first)[1].filters);
    act(() => {
      postSubs(first)[1].oneose();
      second.subscriptions[0].onevent(post("Live", NOW + 1));
    });
    send(second, [post("Old", oldest - 1)]);
    expect(shownPosts()).toEqual(["Live", ...posts.map((p) => p.content), "Old"]);
  });
});

describe("Feed after a reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  });

  it("asks only for what it missed, and shows no post twice", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    expect(sinceAskedFor(first)).toEqual([undefined, undefined]);
    const quiz = post("quiz", NOW - 100);
    const movie = post("movie", NOW - 200);
    send(first, [quiz, movie]);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    expect(first.subscriptions[0].closed).toBe(true);
    expect(sinceAskedFor(second)).toEqual([NOW - 160, NOW - 160]);
    // The old posts stay while it catches up.
    expect(shownPosts()).toEqual(["quiz", "movie"]);

    // "lost keys" was made in the same second as the last post we had.
    send(second, [post("cricket", NOW - 50), post("lost keys", NOW - 100), quiz]);
    expect(shownPosts()).toHaveLength(4);
    expect(new Set(shownPosts())).toEqual(new Set(["cricket", "quiz", "lost keys", "movie"]));
  });

  it("keeps the tag when catching up on a hashtag page", () => {
    window.history.replaceState(null, "", "/?tag=quiz");
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    expect(first.subscriptions[0].filters).toEqual([
      { kinds: [1, 31922, 31923], "#t": ["quiz"], limit: 200 },
      { kinds: [0] },
    ]);
    send(first, [post("round one", NOW - 100)]);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    // Profiles have no hashtags, so only the posts are filtered by tag.
    expect(second.subscriptions[0].filters).toEqual([
      { kinds: [1, 31922, 31923], "#t": ["quiz"], since: NOW - 160 },
      { kinds: [0], since: NOW - 160 },
    ]);
    send(second, [post("round two", NOW - 50), post("round one", NOW - 100)]);
    expect(shownPosts()).toEqual(["round two", "round one"]);
  });

  it("counts posts that arrived live", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("quiz", NOW - 500)]);
    send(first, [post("live", NOW - 10)], { eose: false });

    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([NOW - 70, NOW - 70]);
  });

  it("isn't fooled by a post dated in the future", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("from the future", NOW + 900)]);

    vi.setSystemTime((NOW + 600) * 1000);
    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([NOW - 60, NOW - 60]);
  });

  it("loads everything again if the connection dropped before EOSE", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("newest", NOW - 10)], { eose: false });
    first.drop();
    // nostr-tools gives up waiting for EOSE, on a connection that's already gone.
    act(() => first.subscriptions[0].oneose());

    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([undefined, undefined]);
    send(second, [post("newest", NOW - 10), post("older", NOW - 1000)]);
    expect(shownPosts()).toEqual(["newest", "older"]);
  });

  it("asks from the same time again if it dropped while catching up", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("quiz", NOW - 500)]);
    const second = connectedRelay();
    rerender(feed(second));
    send(second, [post("newest", NOW - 10)], { eose: false });
    second.drop();

    const third = connectedRelay();
    rerender(feed(third));
    expect(sinceAskedFor(third)).toEqual([NOW - 560, NOW - 560]);
  });

  it("doesn't go back to the loading message", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    expect(screen.getByText("Loading posts…")).toBeInTheDocument();
    send(first, [post("quiz", NOW)]);
    rerender(feed(connectedRelay()));
    expect(screen.queryByText("Loading posts…")).not.toBeInTheDocument();
  });
});

it("publishes tagged replies, groups live echoes once and keeps separate drafts", async () => {
  const relay = connectedRelay();
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      secretKey={newSecretKey()}
      connected
    />,
  );
  const root = { ...post("Topic", NOW), id: "1".repeat(64) };
  send(relay, [root]);
  fireEvent.click(screen.getByText("Reply"));
  const box = screen.getByLabelText("New reply");
  expect(screen.getByText("Send reply")).toBeDisabled();
  fireEvent.change(box, { target: { value: "Hello #quiz" } });
  const publish = vi.spyOn(relay, "publish").mockRejectedValueOnce(new Error("Refused"));
  fireEvent.click(screen.getByText("Send reply"));
  await screen.findByText("Refused");
  expect(box).toHaveValue("Hello #quiz");
  await act(async () => {
    fireEvent.click(screen.getByText("Send reply"));
  });
  expect(publish).toHaveBeenCalledTimes(2);
  const reply = relay.published[0];
  expect(reply.tags).toContainEqual(["t", "quiz"]);
  expect(reply.tags).toContainEqual(["e", root.id, "", "root", root.pubkey]);
  send(relay, [reply, reply], { eose: false });
  fireEvent.click(screen.getByText("Hide 1 reply"));
  expect(screen.getByText("Hello", { exact: false })).not.toBeVisible();
  fireEvent.click(screen.getByText("Show 1 reply"));
  const buttons = screen.getAllByText("Reply");
  fireEvent.click(buttons[0]);
  fireEvent.change(screen.getByLabelText("New reply"), { target: { value: "Draft" } });
  fireEvent.click(buttons[1]);
  fireEvent.click(screen.getAllByText("Cancel")[1]);
  expect(screen.getByLabelText("New reply")).toHaveValue("Draft");
});

it("keeps the reply composer and draft when a missing parent arrives", async () => {
  const relay = connectedRelay();
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      secretKey={newSecretKey()}
      connected
    />,
  );
  const parent = { ...post("Topic", NOW), id: "1".repeat(64) };
  const child = {
    ...post("Question", NOW + 1),
    id: "2".repeat(64),
    tags: [["e", parent.id, "", "root"]],
  };
  send(relay, [child]);
  fireEvent.click(screen.getByText("Reply"));
  const box = screen.getByLabelText("New reply");
  box.focus();
  fireEvent.change(box, { target: { value: "My answer" } });

  send(relay, [parent], { eose: false });
  expect(shownPosts()).toEqual(["Topic", "Question"]);
  expect(screen.getByLabelText("New reply")).toHaveFocus();
  expect(screen.getByLabelText("New reply")).toHaveValue("My answer");
  await act(async () => {
    fireEvent.click(screen.getByText("Send reply"));
  });
  expect(relay.published[0].tags).toContainEqual(["e", child.id, "", "reply", child.pubkey]);
});

it("keeps calendar cards separate and reporting available on threaded notes", () => {
  const relay = connectedRelay();
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      secretKey={newSecretKey()}
      connected
    />,
  );
  const root = { ...post("Topic", NOW), id: "1".repeat(64) };
  const calendar = {
    ...post("Details", NOW + 1),
    kind: 31922,
    tags: [
      ["d", "fest"],
      ["title", "Campus fest"],
      ["start", "2026-12-20"],
    ],
  };
  const reply = { ...post("Answer", NOW + 2), tags: [["e", root.id, "", "root"]] };
  send(relay, [reply, calendar, root]);
  // Two notes and the calendar card can each be reported; only notes take replies.
  expect(screen.getAllByText("Report")).toHaveLength(3);
  expect(screen.getAllByText("Reply")).toHaveLength(2);
  fireEvent.click(screen.getByText("Hide 1 reply"));
  expect(screen.getByText("Answer")).not.toBeVisible();
  expect(screen.getByText("Campus fest")).toBeVisible();
});

describe("Feed likes subscriptions", () => {
  it("subscribes only for new posts without reopening existing subscriptions", () => {
    const first = connectedRelay();
    render(feed(first));
    expect(first.subscriptions).toHaveLength(1);

    send(first, [post("quiz", NOW - 100), post("movie", NOW - 200)]);
    expect(first.subscriptions).toHaveLength(2);
    expect(first.subscriptions[1].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["quiz", "movie"], limit: 500 },
    ]);
    expect(first.subscriptions[1].closed).toBe(false);

    send(first, [post("live", NOW - 10)], { eose: false });
    expect(first.subscriptions).toHaveLength(3);
    expect(first.subscriptions[1].closed).toBe(false);
    expect(first.subscriptions[2].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["live"], limit: 500 },
    ]);
  });

  it("steps until back by 1s when a full page shares the same timestamp", () => {
    const first = connectedRelay();
    render(feed(first));

    send(first, [post("popular", NOW - 500), post("other", NOW - 600)]);
    const initialLikeSub = first.subscriptions[1];

    const page1: Event[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p1-${i}`,
      pubkey: i.toString(16).padStart(64, "0"),
      created_at: NOW - 100,
      kind: REACTION_KIND,
      tags: [["e", "popular"]],
      content: "+",
      sig: "",
    }));
    act(() => {
      page1.forEach((ev) => initialLikeSub.onevent(ev));
      initialLikeSub.oneose();
    });

    expect(first.subscriptions[2].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["popular", "other"], until: NOW - 100, limit: 500 },
    ]);

    const page2Sub = first.subscriptions[2];
    const page2: Event[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p2-${i}`,
      pubkey: (500 + i).toString(16).padStart(64, "0"),
      created_at: NOW - 100,
      kind: REACTION_KIND,
      tags: [["e", "popular"]],
      content: "+",
      sig: "",
    }));
    act(() => {
      page2.forEach((ev) => page2Sub.onevent(ev));
      page2Sub.oneose();
    });

    expect(page2Sub.closed).toBe(true);
    expect(first.subscriptions[3].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["popular", "other"], until: NOW - 101, limit: 500 },
    ]);

    const page3Sub = first.subscriptions[3];
    const otherLikes: Event[] = [0, 1, 2].map((i) => ({
      id: `other-${i}`,
      pubkey: (1000 + i).toString(16).padStart(64, "0"),
      created_at: NOW - 101,
      kind: REACTION_KIND,
      tags: [["e", "other"]],
      content: "+",
      sig: "",
    }));
    act(() => {
      otherLikes.forEach((ev) => page3Sub.onevent(ev));
      page3Sub.oneose();
    });

    expect(screen.getByRole("button", { name: "Like (1000)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Like (3)" })).toBeInTheDocument();
  });
});
