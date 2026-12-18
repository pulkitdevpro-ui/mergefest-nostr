import { useState } from "react";
import {
  buildSingleEventIcs,
  calendarFeedUrl,
  formatEventSchedule,
  type CalendarEvent,
} from "../lib/events";
import { splitHashtags } from "../lib/hashtags";
import { shortKey } from "../lib/keys";
import { formatTime, type Profile } from "../lib/posts";

type Props = {
  event: CalendarEvent;
  profile?: Profile;
  handle?: string;
  canEdit?: boolean;
  onEdit?: (event: CalendarEvent) => void;
  /** Extra actions, like reporting it or an admin's hide button. */
  children?: React.ReactNode;
};

export function EventCard({ event, profile, handle, canEdit, onEdit, children }: Props) {
  const [copied, setCopied] = useState(false);
  const name = profile?.name || handle || shortKey(event.pubkey);
  const { dateLabel, timeLabel } = formatEventSchedule(event);
  const feedUrl = handle ? calendarFeedUrl(handle) : null;

  function downloadSingleEvent() {
    const ics = buildSingleEventIcs(event);
    const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${event.dTag || "event"}.ics`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function copyFeedUrl() {
    if (!feedUrl) return;
    try {
      await navigator.clipboard.writeText(feedUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      window.prompt("Copy this calendar feed URL to subscribe:", feedUrl);
    }
  }

  return (
    <article className="post">
      <div className="avatar" aria-hidden="true">
        {name.charAt(0).toUpperCase()}
      </div>
      <div className="post-body">
        <header className="post-header">
          <strong className="post-name">{name}</strong>
          {handle ? (
            <span className="post-handle">
              @{handle}
              <span className="tick" title="Verified member of this relay" aria-label="verified">
                ✓
              </span>
            </span>
          ) : (
            <span className="post-handle">{shortKey(event.pubkey)}</span>
          )}
          <time className="post-time" dateTime={new Date(event.createdAt * 1000).toISOString()}>
            {formatTime(event.createdAt)}
          </time>
        </header>

        <div className="event-card">
          <div className="event-badge">
            {event.kind === 31922 ? "Whole-day event" : "Campus event"}
          </div>
          <h3 className="event-title">{event.title}</h3>
          <dl className="event-meta">
            <div>
              <dt>Date</dt>
              <dd>{dateLabel}</dd>
            </div>
            <div>
              <dt>Time</dt>
              <dd>{timeLabel}</dd>
            </div>
            {event.location && (
              <div>
                <dt>Place</dt>
                <dd>{event.location}</dd>
              </div>
            )}
          </dl>

          {event.description && (
            <p className="post-content">
              {splitHashtags(event.description).map(({ text, tag }, index) =>
                tag ? (
                  <a key={index} className="hashtag" href={"?tag=" + encodeURIComponent(tag)}>
                    {text}
                  </a>
                ) : (
                  text
                ),
              )}
            </p>
          )}

          <div className="event-actions">
            <button type="button" className="event-btn" onClick={downloadSingleEvent}>
              Add to calendar
            </button>
            {feedUrl && (
              <>
                <button
                  type="button"
                  className="event-btn secondary"
                  onClick={copyFeedUrl}
                  title={feedUrl}
                >
                  {copied ? "Feed link copied" : "Subscribe"}
                </button>
                <a className="event-feed-link" href={feedUrl}>
                  .ics feed
                </a>
              </>
            )}
            {canEdit && onEdit && (
              <button type="button" className="link" onClick={() => onEdit(event)}>
                Edit
              </button>
            )}
          </div>
          {children}
        </div>
      </div>
    </article>
  );
}
