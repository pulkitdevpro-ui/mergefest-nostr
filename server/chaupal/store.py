"""Everything the relay saves, in one SQLite file: events and members.

Several relay processes can share the file. The `feed` table is how they hear about each
other's new events: every event that should go out to subscribers gets a row there, in the
same transaction that saves it, and each process reads the rows it hasn't seen yet (see
relay.py). Hiding or unhiding a post, profile or calendar event adds a row too, so every
process can tell its feeds.
"""

import json
import re
import secrets
import sqlite3
import time

from .calendar import CALENDAR_KINDS
from .filters import matches
from .handles import lookalike

REPORT_KIND = 1984
PROFILE_KIND = 0
REPORT_TYPES = {"nudity", "malware", "profanity", "illegal", "spam", "impersonation", "other"}

ROLES = ("student", "club", "bhawan", "department")
# NIP-05 allows a-z, 0-9, "-", "_" and "." before the @.
HANDLE = re.compile(r"^[a-z0-9._-]{3,30}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    pubkey TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    raw TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_created_at ON events (created_at);
CREATE INDEX IF NOT EXISTS events_pubkey ON events (pubkey);
CREATE INDEX IF NOT EXISTS events_kind ON events (kind);

CREATE TABLE IF NOT EXISTS hidden_posts (id TEXT PRIMARY KEY);

-- Profiles and calendar events can be replaced, so hiding one hides its author's slot: every
-- version, including ones published after the hide, until an admin restores it.
CREATE TABLE IF NOT EXISTS hidden_slots (
    pubkey TEXT NOT NULL,
    kind INTEGER NOT NULL,
    d TEXT NOT NULL,
    PRIMARY KEY (pubkey, kind, d)
);

CREATE TABLE IF NOT EXISTS members (
    pubkey TEXT PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    joined_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reserved_handles (
    handle TEXT PRIMARY KEY NOT NULL
);

-- Each row is either a new event to send to subscribers, or a new visibility version after
-- something was hidden or unhidden. Rows are deleted after a few minutes.
CREATE TABLE IF NOT EXISTS feed (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    added_at REAL NOT NULL,
    event TEXT,
    visibility TEXT
);

-- Small values every process shares: the visibility version, and the last feed row deleted.
CREATE TABLE IF NOT EXISTS relay_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

# How long to wait for another process that is writing, before giving up.
BUSY_SECONDS = 5
# How long feed rows are kept. A process that hasn't read them by then has fallen behind.
FEED_KEEP_SECONDS = 5 * 60
# Switching a new database to WAL needs it to itself for a moment, and the busy timeout doesn't
# cover that. When several processes start together, they take turns.
WAL_TRIES = 50
WAL_RETRY_SECONDS = 0.1


def check_handle(handle: str) -> None:
    if not HANDLE.fullmatch(handle):
        raise ValueError("handle must be 3 to 30 characters: a-z, 0-9, '.', '_' or '-'")


def _replacement_key(event: dict) -> str | None:
    kind = event["kind"]
    if kind in (0, 3) or 10000 <= kind < 20000:
        return ""
    if 30000 <= kind < 40000:
        for tag in event["tags"]:
            if tag and tag[0] == "d":
                return tag[1] if len(tag) > 1 else ""
        return ""
    return None


class Store:
    def __init__(self, path: str):
        # Each process runs the relay in one thread, so one connection is enough. Other
        # processes may be writing too, so wait for them instead of failing.
        self.db = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        try:
            self._use_wal()
            self.db.executescript(SCHEMA)
            self._index_replacements()
            with self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO relay_state VALUES ('visibility', ?)",
                    (secrets.token_hex(16),),
                )
        except Exception:
            self.db.close()
            raise

    def _use_wal(self) -> None:
        """WAL lets processes read while another one writes."""
        for attempt in range(WAL_TRIES):
            try:
                self.db.execute("PRAGMA journal_mode=WAL")
                return
            except sqlite3.OperationalError as error:
                if "locked" not in str(error) or attempt == WAL_TRIES - 1:
                    raise
                time.sleep(WAL_RETRY_SECONDS)

    def _index_replacements(self) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA user_version").fetchone()[0] >= 1:
                return
            self.db.execute("ALTER TABLE events ADD COLUMN replacement_key TEXT")
            self.db.execute(
                "CREATE UNIQUE INDEX events_replacement ON events (pubkey, kind, replacement_key)"
                " WHERE replacement_key IS NOT NULL"
            )
            self.db.execute("DELETE FROM events WHERE kind BETWEEN 20000 AND 29999")
            rows = self.db.execute(
                "SELECT raw FROM events WHERE kind IN (0, 3) OR kind BETWEEN 10000 AND 39999"
                " ORDER BY created_at DESC, id ASC"
            ).fetchall()
            for row in rows:
                event = json.loads(row["raw"])
                cursor = self.db.execute(
                    "UPDATE OR IGNORE events SET replacement_key = ? WHERE id = ?",
                    (_replacement_key(event), event["id"]),
                )
                if not cursor.rowcount:
                    self.db.execute("DELETE FROM events WHERE id = ?", (event["id"],))
            self.db.execute("PRAGMA user_version = 1")

    def close(self) -> None:
        self.db.close()

    # ------------------------------------------------------------------ events

    def add_event(self, event: dict) -> bool:
        """Return whether this is a new event accepted by the store.

        New events also go in the feed, so every process sends them to its subscribers.
        Ephemeral events (20000 to 29999) only go in the feed, and reports never do.
        """
        with self.db:
            # Take the write lock now, so the feed's order is the order events were saved in.
            self.db.execute("BEGIN IMMEDIATE")
            if 20000 <= event["kind"] < 30000:
                self._add_to_feed(event=event)
                return True
            cursor = self.db.execute(
                """
                INSERT OR IGNORE INTO events (id, pubkey, created_at, kind, raw, replacement_key)
                VALUES (:id, :pubkey, :created_at, :kind, :raw, :key)
                ON CONFLICT(pubkey, kind, replacement_key) WHERE replacement_key IS NOT NULL
                DO UPDATE SET id = excluded.id, created_at = excluded.created_at, raw = excluded.raw
                WHERE excluded.created_at > events.created_at
                   OR (excluded.created_at = events.created_at AND excluded.id < events.id)
                """,
                {
                    **event,
                    "raw": json.dumps(event, ensure_ascii=False),
                    "key": _replacement_key(event),
                },
            )
            if cursor.rowcount == 1 and event["kind"] != REPORT_KIND:
                self._add_to_feed(event=event)
        return cursor.rowcount == 1

    # -------------------------------------------------------------------- feed

    def _add_to_feed(self, event: dict | None = None, visibility: str | None = None) -> None:
        self.db.execute(
            "INSERT INTO feed (added_at, event, visibility) VALUES (?, ?, ?)",
            (time.time(), event and json.dumps(event, ensure_ascii=False), visibility),
        )

    def latest_seq(self) -> int:
        """The newest row in the feed, or 0."""
        row = self.db.execute("SELECT seq FROM sqlite_sequence WHERE name = 'feed'").fetchone()
        return row[0] if row else 0

    def feed_since(self, seq: int, limit: int = 1000) -> list[tuple[int, dict | None, str | None]]:
        """Feed rows after `seq`, oldest first: (seq, event, None) or (seq, None, visibility)."""
        rows = self.db.execute(
            "SELECT seq, event, visibility FROM feed WHERE seq > ? ORDER BY seq LIMIT ?",
            (seq, limit),
        )
        return [
            (row["seq"], row["event"] and json.loads(row["event"]), row["visibility"])
            for row in rows
        ]

    def prune_feed(self, keep_seconds: float = FEED_KEEP_SECONDS) -> None:
        """Delete old feed rows, and remember the last one deleted."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT max(seq) FROM feed WHERE added_at < ?", (time.time() - keep_seconds,)
            ).fetchone()
            if row[0] is None:
                return
            self.db.execute("DELETE FROM feed WHERE seq <= ?", (row[0],))
            self.db.execute(
                "INSERT INTO relay_state VALUES ('pruned', ?)"
                " ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                " WHERE CAST(excluded.value AS INTEGER) > CAST(relay_state.value AS INTEGER)",
                (str(row[0]),),
            )

    def pruned_upto(self) -> int:
        """Feed rows up to this one were deleted. A process that hadn't read them missed them."""
        row = self.db.execute("SELECT value FROM relay_state WHERE key = 'pruned'").fetchone()
        return int(row[0]) if row else 0

    def snapshot(self, filters: list[dict], max_limit: int) -> tuple[int, str, list[dict]]:
        """Saved events matching the filters, and the feed's newest row and the visibility
        version at that same moment. Events in the feed after that row aren't in the results,
        so a new subscription sends each event once: saved, or live from the feed."""
        # One read transaction sees the database as it was when it started, whatever other
        # processes write meanwhile.
        self.db.execute("BEGIN")
        try:
            seq = self.latest_seq()
            version = self.visibility_version()
            events = self.query(filters, max_limit)
        finally:
            self.db.commit()
        return seq, version, events

    def has_event(self, event_id: str) -> bool:
        row = self.db.execute("SELECT 1 FROM events WHERE id = ?", (event_id,)).fetchone()
        return row is not None

    def query(self, filters: list[dict], max_limit: int) -> list[dict]:
        """Events matching any of the filters, newest first."""
        found: dict[str, dict] = {}
        for filter_ in filters:
            for event in self._query_one(filter_, max_limit):
                found[event["id"]] = event
        return sorted(found.values(), key=lambda e: e["created_at"], reverse=True)

    def _query_one(self, filter_: dict, max_limit: int) -> list[dict]:
        # SQL narrows things down by id, author, kind and time. Tag filters ("#t" and so on)
        # are checked in Python afterwards by matches().
        where = [
            "kind != ?",
            "id NOT IN (SELECT id FROM hidden_posts)",
            # replacement_key is NULL for posts, so this only ever matches replaceable events.
            "NOT EXISTS (SELECT 1 FROM hidden_slots h WHERE h.pubkey = events.pubkey"
            " AND h.kind = events.kind AND h.d = events.replacement_key)",
        ]
        params = [REPORT_KIND]
        for field, column in (("ids", "id"), ("authors", "pubkey"), ("kinds", "kind")):
            if field in filter_:
                if not filter_[field]:
                    return []
                where.append(f"{column} IN ({', '.join('?' for _ in filter_[field])})")
                params.extend(filter_[field])
        if "since" in filter_:
            where.append("created_at >= ?")
            params.append(filter_["since"])
        if "until" in filter_:
            where.append("created_at <= ?")
            params.append(filter_["until"])

        sql = "SELECT raw FROM events WHERE " + " AND ".join(where)
        sql += " ORDER BY created_at DESC"

        limit = min(filter_.get("limit", max_limit), max_limit)
        results = []
        for row in self.db.execute(sql, params):
            if len(results) >= limit:
                break
            event = json.loads(row["raw"])
            if matches(filter_, event):
                results.append(event)
        return results

    # --------------------------------------------------------------- moderation

    def is_hidden(self, post_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM hidden_posts WHERE id = ?", (post_id,)).fetchone()
            is not None
        )

    def is_slot_hidden(self, pubkey: str, kind: int, d: str) -> bool:
        return (
            self.db.execute(
                "SELECT 1 FROM hidden_slots WHERE pubkey = ? AND kind = ? AND d = ?",
                (pubkey, kind, d),
            ).fetchone()
            is not None
        )

    def hides(self, event: dict) -> bool:
        """Whether an admin has hidden this event: a post by its id, anything else by its slot."""
        if event["kind"] == 1:
            return self.is_hidden(event["id"])
        key = _replacement_key(event)
        return key is not None and self.is_slot_hidden(event["pubkey"], event["kind"], key)

    def visibility_version(self) -> str:
        """Changes whenever something is hidden or unhidden, so the web app knows to reload."""
        return self.db.execute("SELECT value FROM relay_state WHERE key = 'visibility'").fetchone()[
            0
        ]

    def _new_visibility_version(self) -> None:
        version = secrets.token_hex(16)
        self.db.execute("UPDATE relay_state SET value = ? WHERE key = 'visibility'", (version,))
        self._add_to_feed(visibility=version)

    def set_hidden(self, post_id: str, hidden: bool) -> bool:
        """Return False for unknown IDs and events that aren't posts.

        Otherwise the visibility version changes, and the feed tells every process."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if not self.db.execute(
                "SELECT 1 FROM events WHERE id = ? AND kind = 1", (post_id,)
            ).fetchone():
                return False
            if hidden:
                self.db.execute("INSERT OR IGNORE INTO hidden_posts VALUES (?)", (post_id,))
            else:
                self.db.execute("DELETE FROM hidden_posts WHERE id = ?", (post_id,))
            self._new_visibility_version()
        return True

    def set_slot_hidden(self, pubkey: str, kind: int, d: str, hidden: bool) -> bool:
        """Hide or restore a profile (kind 0, d "") or calendar event, every version of it.

        Return False unless it is one of those kinds and the author has published it."""
        if kind != PROFILE_KIND and kind not in CALENDAR_KINDS:
            return False
        if kind == PROFILE_KIND and d:
            return False
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if not self.db.execute(
                "SELECT 1 FROM events WHERE pubkey = ? AND kind = ? AND replacement_key = ?",
                (pubkey, kind, d),
            ).fetchone():
                return False
            if hidden:
                self.db.execute(
                    "INSERT OR IGNORE INTO hidden_slots VALUES (?, ?, ?)", (pubkey, kind, d)
                )
            else:
                self.db.execute(
                    "DELETE FROM hidden_slots WHERE pubkey = ? AND kind = ? AND d = ?",
                    (pubkey, kind, d),
                )
            self._new_visibility_version()
        return True

    def _report_target(self, tags: list[list[str]]) -> tuple | None:
        """What a report is about: ("post", id), or (kind, pubkey, d) for a profile or event.

        A report names the author in a "p" tag. It names a post or event with an "e" tag, and
        a calendar event can also be named by its "a" tag, which still works after the author
        replaces it. A report with only a "p" tag is about the author's profile (NIP-56)."""
        author = next((tag[1] for tag in tags if tag[0] == "p"), None)
        if not author:
            return None
        for tag in tags:
            if tag[0] != "a":
                continue
            kind, _, rest = tag[1].partition(":")
            pubkey, _, d = rest.partition(":")
            if kind.isdigit() and int(kind) in CALENDAR_KINDS and pubkey == author:
                return int(kind), pubkey, d
        event_id = next((tag[1] for tag in tags if tag[0] == "e"), None)
        if event_id is None:
            return PROFILE_KIND, author, ""
        row = self.db.execute(
            "SELECT kind, replacement_key FROM events WHERE id = ? AND pubkey = ?",
            (event_id, author),
        ).fetchone()
        if not row:
            return None
        if row["kind"] == 1:
            return "post", event_id
        if row["kind"] == PROFILE_KIND or row["kind"] in CALENDAR_KINDS:
            return row["kind"], author, row["replacement_key"]
        return None

    def reported(self) -> list[dict]:
        """Reported posts, profiles and calendar events, newest report first.

        Each one shows its latest version, even when hidden. Count a reporter once even
        across different reasons."""
        found = {}
        reporters = {}
        reasons = {}
        rows = self.db.execute(
            "SELECT raw FROM events WHERE kind = ? ORDER BY created_at DESC, id",
            (REPORT_KIND,),
        )
        for row in rows:
            report = json.loads(row["raw"])
            tags = [tag for tag in report["tags"] if len(tag) >= 2]
            reason = next(
                (
                    tag[2]
                    for tag in tags
                    if tag[0] in ("e", "a", "p") and len(tag) >= 3 and tag[2] in REPORT_TYPES
                ),
                None,
            )
            if not reason:
                continue
            target = self._report_target(tags)
            if target is None:
                continue
            if target not in found:
                if target[0] == "post":
                    event = self.db.execute(
                        "SELECT raw FROM events WHERE id = ?", (target[1],)
                    ).fetchone()
                else:
                    event = self.db.execute(
                        "SELECT raw FROM events WHERE kind = ? AND pubkey = ?"
                        " AND replacement_key = ?",
                        target,
                    ).fetchone()
                if not event:
                    continue
                found[target] = json.loads(event["raw"])
            reporters.setdefault(target, set()).add(report["pubkey"])
            reasons.setdefault(target, set()).add(reason)

        def describe(target: tuple) -> dict:
            if target[0] == "post":
                return {"type": "post", "hidden": self.is_hidden(target[1])}
            return {
                "type": "profile" if target[0] == PROFILE_KIND else "event",
                "hidden": self.is_slot_hidden(target[1], target[0], target[2]),
            }

        return [
            {
                **describe(target),
                "event": found[target],
                "reporter_count": len(keys),
                "reasons": sorted(reasons[target]),
            }
            for target, keys in reporters.items()
        ]

    # ----------------------------------------------------------------- members

    def add_member(
        self, pubkey: str, handle: str, role: str = "student", *, check_protected: bool = False
    ) -> None:
        """Raises ValueError if the handle or role is wrong, or the handle or key is taken."""
        check_handle(handle)
        if role not in ROLES:
            raise ValueError(f"role must be one of: {', '.join(ROLES)}")
        with self.db:
            # Take the write lock before reading names so a concurrent add or reserve
            # command cannot change the result between the check and the insert.
            self.db.execute("BEGIN IMMEDIATE")
            if self.member_by_handle(handle):
                raise ValueError("that handle is taken")
            if self.member(pubkey):
                raise ValueError("that key is already a member")
            if check_protected:
                self._check_protected_handle(handle)
            self.db.execute(
                "INSERT INTO members (pubkey, handle, role, joined_at) VALUES (?, ?, ?, ?)",
                (pubkey, handle, role, int(time.time())),
            )

    def _check_protected_handle(self, handle: str) -> None:
        rows = self.db.execute(
            "SELECT handle FROM reserved_handles UNION "
            "SELECT handle FROM members WHERE role IN ('club', 'bhawan', 'department')"
        )
        if any(lookalike(handle, row["handle"]) for row in rows):
            raise ValueError("that handle is reserved or looks too similar to a protected handle")

    def remove_member(self, handle: str) -> None:
        check_handle(handle)
        with self.db:
            cursor = self.db.execute("DELETE FROM members WHERE handle = ?", (handle,))
            if cursor.rowcount == 0:
                raise ValueError("no member has that handle")

    def reserve_handle(self, handle: str) -> None:
        check_handle(handle)
        with self.db:
            self.db.execute(
                "INSERT INTO reserved_handles (handle) VALUES (?) ON CONFLICT (handle) DO NOTHING",
                (handle,),
            )

    def reserved_handles(self) -> list[str]:
        rows = self.db.execute("SELECT handle FROM reserved_handles ORDER BY handle")
        return [row["handle"] for row in rows]

    def member(self, pubkey: str) -> dict | None:
        row = self.db.execute("SELECT * FROM members WHERE pubkey = ?", (pubkey,)).fetchone()
        return dict(row) if row else None

    def member_by_handle(self, handle: str) -> dict | None:
        row = self.db.execute("SELECT * FROM members WHERE handle = ?", (handle,)).fetchone()
        return dict(row) if row else None

    def members(self) -> list[dict]:
        rows = self.db.execute("SELECT * FROM members ORDER BY handle")
        return [dict(row) for row in rows]
