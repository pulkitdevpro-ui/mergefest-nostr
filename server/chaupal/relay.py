"""The relay: what happens to each message a client sends over the WebSocket (NIP-01).

Client to relay:
    ["EVENT", <event>]                 publish this event
    ["REQ", <sub id>, <filter>, ...]   send me matching events, then keep sending new ones
    ["CLOSE", <sub id>]                stop that subscription

Relay to client:
    ["EVENT", <sub id>, <event>]       an event for one of your subscriptions
    ["EOSE", <sub id>]                 those were all the saved events; new ones follow
    ["OK", <event id>, <true|false>, <message>]   whether your EVENT was accepted
    ["CLOSED", <sub id>, <message>]    the relay ended your subscription
    ["NOTICE", <message>]              something a person should read

Several processes

The relay can run as several processes on one database (`uvicorn --workers 4`), and a
client sees the same thing whichever one it's connected to. New events don't go straight
out to subscribers. They go in the database's `feed` table (see store.py), and each process
has a task, read_feed(), that sends new feed rows to its own clients. A process hears about
its own events at once, and about other processes' events within FEED_POLL_SECONDS.

A REQ reads the saved events and the newest feed row at the same moment (Store.snapshot), so
each event reaches a subscription once: as a saved event if it was in the feed by then, and
as a live one after that.
"""

import asyncio
import json
import logging
import math
import time
from collections.abc import Callable
from contextlib import suppress

from fastapi import WebSocket

from .calendar import CALENDAR_KINDS
from .config import Settings
from .events import check_event, is_text
from .filters import check_filter, matches_any
from .store import Store

# Only the web feed opts into this extension. Other Nostr subscriptions are unchanged.
FEED_PREFIX = "chaupal-feed:"

# A client is dropped if sending it one message takes longer than this. It's also how often that is
# checked, so it can take up to twice as long.
STUCK_SECONDS = 30
# How long a client that is being dropped gets to take the NOTICE, and then the close.
GOODBYE_SECONDS = 1
# How often each process looks for new feed rows from the others, and deletes old ones.
FEED_POLL_SECONDS = 0.05
FEED_PRUNE_SECONDS = 10

log = logging.getLogger(__name__)


def to_json(value: object) -> str:
    text = json.dumps(value, ensure_ascii=False)
    if not is_text(text):
        # Something echoed back half of an emoji. As \\u escapes it's still valid JSON,
        # and it can be sent, so the client gets its answer instead of a closed socket.
        text = json.dumps(value)
    return text


class Client:
    """One connection, and the queue of messages waiting to be sent to it.

    Only write() sends, so messages go out in the order they were queued. They come in two sorts:

    - Answers to the client's own messages: OK, NOTICE, CLOSED, EOSE and saved events. These are
      never a reason to drop it. When `max_queue` of them are waiting, the relay stops working on
      this client's requests until there is room again (see `room`).
    - Live events, which come whenever somebody posts. They can't wait for room, because that
      would hold up everyone else, so a client with more than `max_queue` waiting is dropped.
      Those that arrive while it is loading saved events don't count.
    """

    def __init__(self, websocket: WebSocket, max_queue: int):
        self.websocket = websocket
        self.max_queue = max_queue
        # Subscription id -> the filters it asked for.
        self.subscriptions: dict[str, list[dict]] = {}
        # Subscription id -> the newest feed row its saved events already include.
        self.since: dict[str, int] = {}
        self.loop = asyncio.get_running_loop()

        # Each message, and what to call once it is sent.
        self.queue: asyncio.Queue[tuple[str, Callable[[], None] | None]] = asyncio.Queue()
        self.answers_waiting = 0
        self.live_waiting = 0
        # Set while there is room for another answer.
        self.room = asyncio.Event()
        self.room.set()

        # REQs whose EOSE hasn't been sent yet.
        self.loads = 0
        # The subscription whose saved events are being queued, and its live events, which have
        # to come after the EOSE.
        self.loading_sub: str | None = None
        self.held: list[str] = []

        # When the message being sent now was started, or None between messages.
        self.sending_since: float | None = None
        self.writer: asyncio.Task | None = None
        self.drop_reason: str | None = None

    def answer(self, *message) -> None:
        """Queue an answer. Wait for `room` first if one request can have many."""
        self._queue_answer(to_json(list(message)), self._answer_sent)

    def start_load(self, sub_id: str) -> None:
        self.loads += 1
        self.loading_sub = sub_id

    def finish_load(self, sub_id: str) -> None:
        """Queue the EOSE, and then the live events that were held back for it."""
        self._queue_answer(to_json(["EOSE", sub_id]), self._eose_sent)
        for text in self.held:
            self.queue.put_nowait((text, None))
        self.held = []
        self.loading_sub = None

    def live(self, sub_id: str, text: str) -> bool:
        """Queue a live event. Returns False if too many are waiting already."""
        if sub_id == self.loading_sub:
            self.held.append(text)
        elif self.loads:
            self.queue.put_nowait((text, None))
        elif self.live_waiting >= self.max_queue:
            return False
        else:
            self.live_waiting += 1
            self.queue.put_nowait((text, self._live_sent))
        return True

    async def write(self) -> None:
        """Send what is in the queue, one message at a time, until the client has gone."""
        while True:
            text, when_sent = await self.queue.get()
            self.sending_since = time.monotonic()
            try:
                await self.websocket.send_text(text)
            except Exception:
                # The client has gone. serve() tidies up.
                return
            self.sending_since = None
            if when_sent:
                when_sent()

    def is_stuck(self) -> bool:
        return (
            self.sending_since is not None
            and time.monotonic() - self.sending_since >= STUCK_SECONDS
        )

    def _queue_answer(self, text: str, when_sent: Callable[[], None]) -> None:
        self.queue.put_nowait((text, when_sent))
        self.answers_waiting += 1
        if self.answers_waiting >= self.max_queue:
            self.room.clear()

    def _answer_sent(self) -> None:
        self.answers_waiting -= 1
        if self.answers_waiting < self.max_queue:
            self.room.set()

    def _eose_sent(self) -> None:
        self._answer_sent()
        self.loads -= 1

    def _live_sent(self) -> None:
        self.live_waiting -= 1


class Relay:
    def __init__(self, store: Store, settings: Settings):
        self.store = store
        self.settings = settings
        self.clients: set[Client] = set()
        # Held while an EVENT is handled, so that a burst of them is taken one at a time.
        self.posting = asyncio.Lock()
        # One feed reader per event loop, and the event that wakes it early. A server has one
        # loop per process; tests can have more.
        self.readers: dict[asyncio.AbstractEventLoop, asyncio.Task] = {}
        self.wakers: dict[asyncio.AbstractEventLoop, asyncio.Event] = {}

    async def serve(self, websocket: WebSocket) -> None:
        """Look after one connection until it ends. Its two tasks never outlive this call."""
        await websocket.accept()
        client = Client(websocket, self.settings.max_queue)
        reader = asyncio.create_task(self.read(client))
        client.writer = asyncio.create_task(client.write())
        tasks = (reader, client.writer)
        self.clients.add(client)
        if client.loop not in self.readers:
            self.wakers[client.loop] = asyncio.Event()
            self.readers[client.loop] = asyncio.create_task(self.read_feed(client.loop))
        try:
            # The reader ends when the client disconnects, the writer when it can't be sent to
            # any more or drop() stopped it.
            while not any(task.done() for task in tasks):
                await asyncio.wait(
                    tasks, timeout=STUCK_SECONDS, return_when=asyncio.FIRST_COMPLETED
                )
                if client.is_stuck():
                    self.drop(client, "error: you stopped reading, so you were disconnected")
        finally:
            self.clients.discard(client)
            for task in tasks:
                task.cancel()
            await asyncio.wait(tasks)
            if not any(other.loop is client.loop for other in self.clients):
                # Nobody left to send to. The next client starts a new reader.
                # Two clients can get here together, so only the first stops it.
                feed_reader = self.readers.pop(client.loop, None)
                self.wakers.pop(client.loop, None)
                if feed_reader:
                    feed_reader.cancel()
                    await asyncio.wait([feed_reader])

        if client.drop_reason:
            await self.say_goodbye(client)
        if not reader.cancelled():
            reader.result()  # Raises what went wrong in read(), if anything did.

    async def read(self, client: Client) -> None:
        """Handle the client's messages, one at a time, until it disconnects."""
        while True:
            message = await client.websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            # A client that doesn't read its answers doesn't get to ask for more.
            await client.room.wait()
            if message.get("text") is None:
                client.answer("NOTICE", "error: send text messages, not binary")
                continue
            try:
                await self.handle(client, message["text"])
            except Exception:
                # A message no check caught. Log it for us, keep the connection and its
                # other subscriptions open, and don't tell the client what went wrong.
                log.exception("unexpected error handling a relay message")
                client.answer("NOTICE", "error: could not handle that message")

    def drop(self, client: Client, reason: str) -> None:
        """Stop sending to a client. This never waits: serve() notices, and says goodbye."""
        self.clients.discard(client)
        client.drop_reason = reason
        client.writer.cancel()

    async def say_goodbye(self, client: Client) -> None:
        """Tell a dropped client why, and close. Its socket may be stuck, so don't wait long."""
        notice = to_json(["NOTICE", client.drop_reason])
        # If either fails, the client is too slow or already gone, and there's nothing more to do.
        with suppress(Exception):
            await asyncio.wait_for(client.websocket.send_text(notice), GOODBYE_SECONDS)
        with suppress(Exception):
            # 1013 means "try again later".
            await asyncio.wait_for(client.websocket.close(1013), GOODBYE_SECONDS)

    async def handle(self, client: Client, text: str) -> None:
        # "surrogatepass" so text that isn't valid UTF-8 is still measured instead of failing.
        if len(text.encode("utf-8", "surrogatepass")) > self.settings.max_message_bytes:
            client.answer("NOTICE", "error: message is too big")
            return
        try:
            message = json.loads(text)
        except ValueError:
            client.answer("NOTICE", "error: message is not JSON")
            return
        except RecursionError:
            # Thousands of nested brackets go deeper than Python will follow.
            client.answer("NOTICE", "error: message is nested too deeply")
            return
        if not isinstance(message, list) or not message or not isinstance(message[0], str):
            client.answer("NOTICE", 'error: message must be a JSON array like ["REQ", ...]')
            return

        kind = message[0]
        if kind == "EVENT" and len(message) == 2:
            async with self.posting:
                self.on_event(client, message[1])
                # Let the writers send it before the next one is taken. Without this, a burst
                # fills every queue before any writer has a turn, and healthy clients are dropped.
                await asyncio.sleep(0)
        elif kind == "REQ" and len(message) >= 3:
            await self.on_req(client, message[1], message[2:])
        elif kind == "CLOSE" and len(message) == 2:
            if not isinstance(message[1], str):
                client.answer("NOTICE", "error: subscription id must be a string")
                return
            client.subscriptions.pop(message[1], None)
        else:
            # Only echo the type back if it's short; it's whatever the client sent.
            name = kind if len(kind) <= 16 else kind[:16] + "…"
            client.answer("NOTICE", f"error: can't handle this {name} message")

    def on_event(self, client: Client, event: object) -> None:
        event_id = event.get("id", "") if isinstance(event, dict) else ""
        if not is_text(event_id) or len(event_id) > 64:
            event_id = ""

        problem = check_event(event, self.settings.max_future_seconds)
        if problem:
            client.answer("OK", event_id, False, f"invalid: {problem}")
            return
        # Anyone can read, but only members can post.
        member = self.store.member(event["pubkey"])
        if not member:
            client.answer("OK", event_id, False, "restricted: only members can post here")
            return
        if event["kind"] in CALENDAR_KINDS and member["role"] not in (
            "club",
            "bhawan",
            "department",
        ):
            client.answer(
                "OK",
                event_id,
                False,
                "restricted: only clubs, bhawans, and departments can post calendar events",
            )
            return
        if not self.store.add_event(event):
            if self.store.has_event(event_id):
                client.answer("OK", event_id, True, "duplicate: already have this event")
            else:
                client.answer("OK", event_id, False, "invalid: event has been superseded")
            return

        # The OK is queued before the feed reader can queue the event, so it comes first.
        # add_event() put the event in the feed, unless it's a report: those are never sent.
        client.answer("OK", event_id, True, "")
        self.wake()

    async def on_req(self, client: Client, sub_id: object, filters: list) -> None:
        if not is_text(sub_id) or not 1 <= len(sub_id) <= 64:
            client.answer("NOTICE", "error: subscription id must be 1 to 64 characters")
            return
        for filter_ in filters:
            problem = check_filter(filter_)
            if problem:
                # A REQ replaces any open subscription with the same id, so a broken one
                # ends the old one too. Otherwise it would keep sending events after the
                # client was told CLOSED.
                client.subscriptions.pop(sub_id, None)
                client.since.pop(sub_id, None)
                client.answer("CLOSED", sub_id, f"invalid: {problem}")
                return

        # A REQ with an id that's already open replaces the old one. Feed rows up to `since`
        # are in the saved events, so the reader only sends this subscription newer ones.
        # Nothing may await between the snapshot and subscribing, or the reader could pass
        # rows this subscription should get.
        since, version, events = self.store.snapshot(filters, self.settings.max_limit)
        client.subscriptions[sub_id] = filters
        client.since[sub_id] = since
        client.start_load(sub_id)
        if sub_id.startswith(FEED_PREFIX):
            # A reconnect may have missed a hide or unhide while offline.
            client.answer("VISIBILITY", sub_id, version)
        for event in events:
            await client.room.wait()
            # A moderator may have hidden a result while this waited for room.
            if not self.store.hides(event):
                client.answer("EVENT", sub_id, event)
        await client.room.wait()
        client.finish_load(sub_id)

    def wake(self) -> None:
        """Tell this process's feed reader there's something new, instead of waiting for it."""
        waker = self.wakers.get(asyncio.get_running_loop())
        if waker:
            waker.set()

    async def read_feed(self, loop: asyncio.AbstractEventLoop) -> None:
        """Send new feed rows to this loop's clients, in order, until they've all gone."""
        seen = self.store.latest_seq()
        pruned_at = time.monotonic()
        waker = self.wakers[loop]
        while True:
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(waker.wait(), FEED_POLL_SECONDS)
            waker.clear()
            try:
                if self.store.pruned_upto() > seen:
                    # Rows this process hadn't sent yet are gone. Its clients would miss those
                    # events, so they reconnect and load them as saved events instead.
                    log.warning("fell behind the feed; disconnecting this process's clients")
                    for client in [c for c in self.clients if c.loop is loop]:
                        self.drop(client, "error: the relay fell behind, reconnect to catch up")
                    seen = self.store.latest_seq()
                    continue
                for seq, event, visibility in self.store.feed_since(seen):
                    seen = seq
                    if event is not None:
                        self.broadcast(event, seq, loop)
                    else:
                        self.visibility_changed(visibility, seq, loop)
                    # Let the writers send it before the next one, so a burst doesn't fill
                    # every queue at once and drop healthy clients.
                    await asyncio.sleep(0)
                if time.monotonic() - pruned_at > FEED_PRUNE_SECONDS:
                    pruned_at = time.monotonic()
                    self.store.prune_feed()
            except Exception:
                # Most likely the database was busy for too long. Try again next time,
                # from the same place, so nothing is skipped.
                log.exception("couldn't read the feed")

    @property
    def visibility_version(self) -> str:
        return self.store.visibility_version()

    def visibility_changed(
        self, version: str | None = None, seq: float = math.inf, loop=None
    ) -> None:
        """Invalidate cached feeds without sending post IDs or report details.

        read_feed() calls this for each new version in the feed, with its row. Called with no
        arguments, it sends the current version to every feed on this loop.
        """
        version = version or self.visibility_version
        loop = loop or asyncio.get_running_loop()
        for client in self.clients:
            if client.loop is not loop:
                continue
            for sub_id in client.subscriptions:
                if sub_id.startswith(FEED_PREFIX) and seq > client.since[sub_id]:
                    message = ("VISIBILITY", sub_id, version)
                    if sub_id == client.loading_sub:
                        # The post that was hidden may be held back, and this has to follow it.
                        client.held.append(to_json(message))
                    else:
                        client.answer(*message)

    def broadcast(self, event: dict, seq: float = math.inf, loop=None) -> None:
        """Queue a new event for every open subscription on this loop that it matches, and
        that doesn't have it already as a saved event. read_feed() passes the event's feed
        row; without one, the event counts as newer than every subscription.

        This isn't async on purpose: it can't wait for any client, so none can hold up the rest.
        """
        # A new version of a hidden profile or calendar event stays hidden too.
        if self.store.hides(event):
            return
        event_json = to_json(event)
        loop = loop or asyncio.get_running_loop()
        for client in list(self.clients):
            if client.loop is not loop:
                continue
            for sub_id, filters in client.subscriptions.items():
                if seq > client.since[sub_id] and matches_any(filters, event):
                    if not client.live(sub_id, f'["EVENT", {to_json(sub_id)}, {event_json}]'):
                        self.drop(client, "error: you read too slowly, so you were disconnected")
                        break
