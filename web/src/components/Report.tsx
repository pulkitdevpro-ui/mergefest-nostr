import { useState } from "react";
import type { Event, Relay } from "nostr-tools";
import { reasons, signReport } from "../lib/reports";

type Props = {
  /** A post or calendar event. */
  event: Event;
  relay: Relay;
  secretKey: Uint8Array;
  /** Offer to report the author's name and picture instead. */
  canReportProfile?: boolean;
};

export function Report({ event, relay, secretKey, canReportProfile = false }: Props) {
  const [state, setState] = useState<"closed" | "open" | "sending" | "sent" | "failed">("closed");
  const [reason, setReason] = useState<keyof typeof reasons>("spam");
  const [about, setAbout] = useState<"event" | "profile">("event");

  async function send() {
    setState("sending");
    try {
      await relay.publish(signReport(event, reason, secretKey, about));
      setState("sent");
    } catch {
      setState("failed");
    }
  }

  if (state === "sent") return <small role="status">Report sent to admins</small>;
  if (state === "closed")
    return (
      <button className="link report" onClick={() => setState("open")}>
        Report
      </button>
    );
  return (
    <div className="report-actions">
      {canReportProfile && (
        <select
          aria-label="What to report"
          disabled={state === "sending"}
          value={about}
          onChange={(e) => setAbout(e.target.value as "event" | "profile")}
        >
          <option value="event">{event.kind === 1 ? "This post" : "This event"}</option>
          <option value="profile">Their name or picture</option>
        </select>
      )}
      <select
        aria-label="Report reason"
        disabled={state === "sending"}
        value={reason}
        onChange={(e) => setReason(e.target.value as keyof typeof reasons)}
      >
        {Object.entries(reasons).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <button disabled={state === "sending"} onClick={send}>
        {state === "sending" ? "Sending…" : "Send report"}
      </button>
      <button className="link" disabled={state === "sending"} onClick={() => setState("closed")}>
        Cancel
      </button>
      {state === "failed" && (
        <span role="alert" className="error">
          Couldn’t send report. Try again.
        </span>
      )}
    </div>
  );
}
