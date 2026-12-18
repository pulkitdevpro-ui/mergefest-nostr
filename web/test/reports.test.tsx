import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, Relay, verifyEvent } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { Feed } from "../src/components/Feed";
import { Report } from "../src/components/Report";
import { Admin } from "../src/components/Admin";
import { newSecretKey } from "../src/lib/keys";
import { signReport, type Summary } from "../src/lib/reports";

afterEach(() => vi.unstubAllGlobals());

const post = finalizeEvent(
  { kind: 1, content: "Example", tags: [], created_at: 1 },
  newSecretKey(),
);

it.each(["spam", "impersonation", "profanity", "other"] as const)("signs a %s report", (reason) => {
  const report = signReport(post, reason, newSecretKey());
  expect(report.kind).toBe(1984);
  expect(verifyEvent(JSON.parse(JSON.stringify(report)))).toBe(true);
  expect(report.tags).toEqual(
    reason === "impersonation"
      ? [
          ["e", post.id],
          ["p", post.pubkey, reason],
        ]
      : [
          ["e", post.id, reason],
          ["p", post.pubkey],
        ],
  );
});

it("lets a reporter retry after rejection and maps Abuse to profanity", async () => {
  const relay = new Relay("ws://localhost:8000");
  const publish = vi
    .spyOn(relay, "publish")
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue("");
  render(<Report relay={relay} event={post} secretKey={newSecretKey()} />);
  fireEvent.click(screen.getByText("Report"));
  fireEvent.change(screen.getByLabelText("Report reason"), { target: { value: "profanity" } });
  fireEvent.click(screen.getByText("Send report"));
  await screen.findByRole("alert");
  expect(publish.mock.calls[0][0].tags[0][2]).toBe("profanity");
  fireEvent.click(screen.getByText("Send report"));
  await screen.findByText("Report sent to admins");
});

function connectedRelay() {
  const relay = new Relay("ws://localhost:8000");
  vi.spyOn(relay, "connected", "get").mockReturnValue(true);
  const subscribe = vi
    .spyOn(relay, "subscribe")
    .mockImplementation((filters, params) => relay.prepareSubscription(filters, params));
  return { relay, subscribe };
}

it.each(["live", "after reconnect"])("refreshes posts when visibility changes %s", (when) => {
  const first = connectedRelay();
  const handles = new Map<string, string>();
  const { rerender } = render(<Feed relay={first.relay} handles={handles} />);
  const sub = first.subscribe.mock.results[0].value;
  expect(sub.id).toBe("chaupal-feed:1");
  act(() => {
    sub.oncustom(["VISIBILITY", sub.id, "initial"]);
    first.subscribe.mock.calls[0][1].onevent?.(post);
    first.subscribe.mock.calls[0][1].oneose?.();
  });
  expect(screen.getByText("Example")).toBeInTheDocument();

  const current = when === "live" ? first : connectedRelay();
  rerender(<Feed relay={current.relay} handles={handles} />);
  const active = current.subscribe.mock.results[0].value;
  act(() => active.oncustom(["VISIBILITY", active.id, "changed"]));
  expect(active.closed).toBe(true);
  expect(screen.queryByText("Example")).toBeNull();
  expect(current.subscribe).toHaveBeenCalledTimes(3);
  expect(current.subscribe.mock.calls[2][0][0]).toEqual({ kinds: [1, 31922, 31923], limit: 200 });
});

it("loads the admin queue and signs the hide request for the selected post", async () => {
  const summary = {
    type: "post",
    event: post,
    reporter_count: 2,
    reasons: ["spam"],
    hidden: false,
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json([{ ...summary, hidden: true }]));
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} secretKey={newSecretKey()}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  await screen.findByText("2 reporters");
  fireEvent.click(screen.getByText("Hide"));
  await waitFor(() => expect(screen.getByText("Unhide")).toBeEnabled());
  const [url, options] = request.mock.calls[2];
  expect(url).toBe(window.location.origin + "/api/admin/posts/" + post.id + "/hide");
  const event = JSON.parse(atob(options.headers.Authorization.split(" ")[1]));
  expect(verifyEvent(event)).toBe(true);
  expect(event.tags).toEqual(
    expect.arrayContaining([
      ["u", url],
      ["method", "POST"],
    ]),
  );
});

const author = newSecretKey();
const profile = finalizeEvent(
  { kind: 0, content: JSON.stringify({ name: "Abusive name" }), tags: [], created_at: 1 },
  author,
);
const calendarEvent = finalizeEvent(
  {
    kind: 31922,
    content: "",
    tags: [
      ["d", "quiz night/2"],
      ["title", "Offensive title"],
      ["start", "2027-01-15"],
    ],
    created_at: 1,
  },
  author,
);

it("signs a report about a profile with only the author's p tag", () => {
  const report = signReport(post, "profanity", newSecretKey(), "profile");
  expect(report.tags).toEqual([["p", post.pubkey, "profanity"]]);
});

it("names a calendar event's slot so the report survives an edit", () => {
  const report = signReport(calendarEvent, "spam", newSecretKey());
  expect(report.tags).toEqual([
    ["e", calendarEvent.id, "spam"],
    ["a", `31922:${calendarEvent.pubkey}:quiz night/2`],
    ["p", calendarEvent.pubkey],
  ]);
});

it("lets a member report the author's profile from a post", async () => {
  const relay = new Relay("ws://localhost:8000");
  const publish = vi.spyOn(relay, "publish").mockResolvedValue("");
  render(<Report relay={relay} event={post} secretKey={newSecretKey()} canReportProfile />);
  fireEvent.click(screen.getByText("Report"));
  expect(screen.getByRole("option", { name: "This post" })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("What to report"), { target: { value: "profile" } });
  fireEvent.click(screen.getByText("Send report"));
  await screen.findByText("Report sent to admins");
  expect(publish.mock.calls[0][0].tags).toEqual([["p", post.pubkey, "spam"]]);
});

it("only offers to report a profile when there is one", () => {
  render(<Report relay={new Relay("ws://localhost:8000")} event={post} secretKey={author} />);
  fireEvent.click(screen.getByText("Report"));
  expect(screen.queryByLabelText("What to report")).toBeNull();
});

it.each([
  ["profile", profile, "Abusive name", `profiles/${profile.pubkey}/hide`],
  [
    "event",
    calendarEvent,
    "Offensive title",
    `events/31922/${calendarEvent.pubkey}/hide?d=quiz%20night%2F2`,
  ],
] as const)("shows a reported %s and hides its slot", async (type, event, text, path) => {
  const summary: Summary = {
    type,
    event,
    reporter_count: 1,
    reasons: ["profanity"],
    hidden: false,
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json([{ ...summary, hidden: true }]));
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} secretKey={newSecretKey()}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.getByText("Abuse")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Hide"));
  await waitFor(() => expect(screen.getByText("Unhide")).toBeEnabled());
  expect(screen.getByText("Hidden")).toBeInTheDocument();
  const [url, options] = request.mock.calls[2];
  expect(url).toBe(window.location.origin + "/api/admin/" + path);
  const auth = JSON.parse(atob(options.headers.Authorization.split(" ")[1]));
  expect(auth.tags).toEqual(expect.arrayContaining([["u", url]]));
});

it("lets members report event cards, and shows only the handle once a profile is hidden", () => {
  const { relay, subscribe } = connectedRelay();
  const handles = new Map([[profile.pubkey, "quizclub"]]);
  render(<Feed relay={relay} handles={handles} secretKey={newSecretKey()} />);
  const feed = subscribe.mock.calls[0][1];
  act(() => {
    feed.onevent?.(profile);
    feed.onevent?.(calendarEvent);
    feed.oneose?.();
  });
  expect(screen.getByText("Abusive name")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Report"));
  expect(screen.getByRole("option", { name: "This event" })).toBeInTheDocument();

  // After a hide, the relay no longer sends the profile, so the card falls back to the handle.
  const sub = subscribe.mock.results[0].value;
  act(() => {
    sub.oncustom(["VISIBILITY", sub.id, "initial"]);
    sub.oncustom(["VISIBILITY", sub.id, "hidden"]);
  });
  const reloaded = subscribe.mock.calls.at(-1)![1];
  act(() => {
    reloaded.onevent?.(calendarEvent);
    reloaded.oneose?.();
  });
  expect(screen.queryByText("Abusive name")).toBeNull();
  expect(screen.getAllByText("quizclub").length).toBeGreaterThan(0);
});
