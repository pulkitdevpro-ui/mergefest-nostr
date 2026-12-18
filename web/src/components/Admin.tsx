import { useEffect, useState, type ReactNode } from "react";
import type { Handles } from "../lib/handles";
import { parseCalendarEvent } from "../lib/events";
import { shortKey } from "../lib/keys";
import { parseProfile } from "../lib/posts";
import { adminRequest, reasons, visibilityPath, type Summary } from "../lib/reports";
import { EventCard } from "./EventCard";
import { Post } from "./Post";

const labels = { post: "post", profile: "profile", event: "event" };

/** Show the reported post, profile or calendar event, with the admin's actions under it. */
function Reported({
  item,
  handles,
  children,
}: {
  item: Summary;
  handles: Handles;
  children: ReactNode;
}) {
  const { event } = item;
  const handle = handles.get(event.pubkey);
  const calendarEvent = item.type === "event" ? parseCalendarEvent(event) : null;
  if (calendarEvent)
    return (
      <EventCard event={calendarEvent} handle={handle}>
        {children}
      </EventCard>
    );
  if (item.type !== "profile")
    return (
      <Post event={event} handle={handle}>
        {children}
      </Post>
    );
  const profile = parseProfile(event);
  return (
    <article className="post" aria-label="Reported profile">
      <div className="post-body">
        <header className="post-header">
          <strong className="post-name">{profile?.name || "(no name)"}</strong>
          <span className="post-handle">{handle ? "@" + handle : shortKey(event.pubkey)}</span>
        </header>
        {profile?.about && <p className="post-content">{profile.about}</p>}
        {profile?.picture && <p className="muted">Picture: {profile.picture}</p>}
        <footer className="post-actions">{children}</footer>
      </div>
    </article>
  );
}

type Props = { secretKey: Uint8Array; handles: Handles; children: ReactNode };

export function Admin({ secretKey, handles, children }: Props) {
  const [allowed, setAllowed] = useState(false);
  const [open, setOpen] = useState(false);
  const [reports, setReports] = useState<Summary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    adminRequest(secretKey, "reports")
      .then((response) => {
        if (active) setAllowed(response.ok);
      })
      .catch(() => {
        /* Feed stays available if the moderation API is offline. */
      });
    return () => {
      active = false;
    };
  }, [secretKey]);

  async function update(item?: Summary) {
    setBusy(true);
    setError("");
    try {
      if (item) {
        const action = item.hidden ? "unhide" : "hide";
        const response = await adminRequest(secretKey, visibilityPath(item, action), "POST");
        if (!response.ok)
          throw new Error("Couldn’t " + action + " this " + labels[item.type] + ".");
      }
      const response = await adminRequest(secretKey, "reports");
      if (!response.ok) throw new Error("Couldn’t load reports.");
      setReports(await response.json());
    } catch (err) {
      setReports([]);
      setError(err instanceof Error ? err.message : "Check your connection and refresh.");
    } finally {
      setBusy(false);
    }
  }

  // Keep the feed and composer mounted while the admin check finishes.
  if (!open)
    return (
      <>
        {allowed && (
          <button
            className="link"
            onClick={() => {
              setOpen(true);
              void update();
            }}
          >
            Review reports
          </button>
        )}
        {children}
      </>
    );
  return (
    <section aria-label="Moderation">
      <div className="tag-header">
        <h2>Reports</h2>
        <button className="link" disabled={busy} onClick={() => update()}>
          Refresh
        </button>
        <button className="link" onClick={() => setOpen(false)}>
          Back to feed
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {busy && <p role="status">Updating…</p>}
      {!error && !busy && !reports.length && <p className="muted">Nothing has been reported.</p>}
      <div className="feed">
        {reports.map((item) => (
          <Reported key={item.type + ":" + item.event.id} item={item} handles={handles}>
            <div className="report-actions">
              <strong>
                {item.reporter_count} {item.reporter_count === 1 ? "reporter" : "reporters"}
              </strong>
              <span>
                {item.reasons
                  .map((reason) => reasons[reason as keyof typeof reasons] ?? reason)
                  .join(", ")}
              </span>
              <span className="muted">{item.hidden ? "Hidden" : "Visible"}</span>
              <button disabled={busy} onClick={() => update(item)}>
                {item.hidden ? "Unhide" : "Hide"}
              </button>
            </div>
          </Reported>
        ))}
      </div>
    </section>
  );
}
