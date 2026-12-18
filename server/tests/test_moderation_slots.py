"""Reporting and hiding profiles and calendar events, which authors can replace (#100).

A hide covers the author's slot, (pubkey, kind, d), so a new version stays hidden too.
"""

import base64
import json
import time

import pytest

from chaupal.events import public_key, sign_event

PROFILE = json.dumps({"name": "Abusive name", "picture": "https://example.com/bad.png"})


def send(ws, *message):
    ws.send_text(json.dumps(list(message)))


def receive(ws):
    return json.loads(ws.receive_text())


@pytest.fixture
def admin(client, settings, new_key):
    """Sends signed admin requests (NIP-98) and returns the response."""
    secret = new_key()
    settings.admins = {public_key(secret)}

    def request(method, path):
        url = "http://testserver" + path
        event = sign_event(secret, 27235, "", [["u", url], ["method", method]])
        token = "Nostr " + base64.b64encode(json.dumps(event).encode()).decode()
        return client.request(method, path, headers={"Authorization": token})

    return request


@pytest.fixture
def club_key(store, new_key):
    secret = new_key()
    store.add_member(public_key(secret), "quizclub", "club")
    return secret


def calendar_event(secret, title, created_at=None, d="quiz-night"):
    tags = [["d", d], ["title", title], ["start", "2027-01-15"]]
    return sign_event(secret, 31922, "", tags, created_at)


def publish(ws, event):
    send(ws, "EVENT", event)
    assert receive(ws) == ["OK", event["id"], True, ""]


def fetch(ws, *filters):
    send(ws, "REQ", "check", *filters)
    events = []
    while (message := receive(ws))[0] == "EVENT":
        events.append(message[2])
    assert message == ["EOSE", "check"]
    return events


def test_member_reports_a_profile_and_admin_sees_it(client, admin, member_key, new_key, store):
    reporter = new_key()
    store.add_member(public_key(reporter), "reporter")
    profile = sign_event(member_key, 0, PROFILE)
    author = profile["pubkey"]
    # NIP-56: a report about a profile has only a "p" tag.
    report = sign_event(reporter, 1984, "", [["p", author, "profanity"]])
    with client.websocket_connect("/") as ws:
        publish(ws, profile)
        publish(ws, report)

    assert admin("GET", "/api/admin/reports").json() == [
        {
            "type": "profile",
            "event": profile,
            "hidden": False,
            "reporter_count": 1,
            "reasons": ["profanity"],
        }
    ]


def test_member_reports_an_event_card_and_admin_sees_it(client, admin, club_key, member_key):
    event = calendar_event(club_key, "Offensive title")
    coordinate = f"31922:{event['pubkey']}:quiz-night"
    with client.websocket_connect("/") as ws:
        publish(ws, event)
        # One report names the version, another the slot, as other Nostr apps might.
        for tags in (
            [["e", event["id"], "spam"], ["a", coordinate], ["p", event["pubkey"]]],
            [["e", event["id"], "other"], ["p", event["pubkey"]]],
        ):
            publish(ws, sign_event(member_key, 1984, "", tags))

    [summary] = admin("GET", "/api/admin/reports").json()
    assert summary == {
        "type": "event",
        "event": event,
        "hidden": False,
        "reporter_count": 1,
        "reasons": ["other", "spam"],
    }


def test_reports_that_dont_match_their_author_are_ignored(admin, store, club_key, new_key):
    event = calendar_event(club_key, "Quiz")
    store.add_event(event)
    stranger = public_key(new_key())
    for tags in (
        [["a", f"31922:{event['pubkey']}:quiz-night", "spam"], ["p", stranger]],
        [["e", event["id"], "spam"], ["p", stranger]],
        # Reported author has no profile, so there's nothing to show or hide.
        [["p", stranger, "spam"]],
        # No reason.
        [["p", event["pubkey"]]],
    ):
        store.add_event(sign_event(new_key(), 1984, "", tags))
    assert admin("GET", "/api/admin/reports").json() == []


def test_hidden_profile_disappears_but_posts_stay(client, admin, member_key):
    profile = sign_event(member_key, 0, PROFILE)
    post = sign_event(member_key, 1, "hello")
    author = profile["pubkey"]
    with client.websocket_connect("/") as ws:
        publish(ws, profile)
        publish(ws, post)
        assert admin("POST", f"/api/admin/profiles/{author}/hide").json() == {
            "pubkey": author,
            "kind": 0,
            "d": "",
            "hidden": True,
        }
        assert fetch(ws, {"authors": [author]}) == [post]
        assert fetch(ws, {"kinds": [0]}) == []
        assert fetch(ws, {"ids": [profile["id"]]}) == []

        # The author publishes a new version: it's saved, but stays hidden.
        newer = sign_event(
            member_key, 0, json.dumps({"name": "Another bad name"}), [], profile["created_at"] + 1
        )
        publish(ws, newer)
        assert fetch(ws, {"kinds": [0]}) == []
        assert fetch(ws, {"ids": [newer["id"]]}) == []

        # Restoring brings back the latest version.
        assert admin("POST", f"/api/admin/profiles/{author}/unhide").status_code == 200
        assert fetch(ws, {"kinds": [0]}) == [newer]


def test_new_version_of_hidden_event_isnt_sent_live(client, admin, club_key):
    event = calendar_event(club_key, "Offensive title", created_at=int(time.time()) - 10)
    pubkey = event["pubkey"]
    with client.websocket_connect("/") as watcher, client.websocket_connect("/") as poster:
        publish(poster, event)
        hide = f"/api/admin/events/31922/{pubkey}/hide?d=quiz-night"
        assert admin("POST", hide).json()["hidden"] is True
        assert fetch(watcher, {"kinds": [31922]}) == []

        send(watcher, "REQ", "live", {"kinds": [31922, 1]})
        assert receive(watcher) == ["EOSE", "live"]
        newer = calendar_event(club_key, "Still offensive", created_at=int(time.time()) - 5)
        publish(poster, newer)
        post = sign_event(club_key, 1, "posts still work")
        publish(poster, post)
        # The post arrives; the new version of the hidden event never did.
        assert receive(watcher) == ["EVENT", "live", post]

        unhide = f"/api/admin/events/31922/{pubkey}/unhide?d=quiz-night"
        assert admin("POST", unhide).json()["hidden"] is False
        assert fetch(watcher, {"kinds": [31922]}) == [newer]


def test_hiding_an_event_removes_it_from_the_ics_feed(client, admin, store, club_key):
    keep = calendar_event(club_key, "Tech talk", d="tech-talk")
    bad = calendar_event(club_key, "Offensive title")
    store.add_event(keep)
    store.add_event(bad)
    assert "SUMMARY:Offensive title" in client.get("/calendar/quizclub.ics").text

    path = f"/api/admin/events/31922/{bad['pubkey']}/hide?d=quiz-night"
    assert admin("POST", path).status_code == 200
    ics = client.get("/calendar/quizclub.ics").text
    assert "Offensive title" not in ics
    assert "SUMMARY:Tech talk" in ics

    store.add_event(
        calendar_event(club_key, "New offensive title", created_at=bad["created_at"] + 1)
    )
    assert "offensive" not in client.get("/calendar/quizclub.ics").text.lower()

    assert admin("POST", path.replace("/hide", "/unhide")).status_code == 200
    assert "SUMMARY:New offensive title" in client.get("/calendar/quizclub.ics").text


def test_hidden_profile_name_leaves_the_ics_feed(client, admin, store, club_key):
    store.add_event(sign_event(club_key, 0, json.dumps({"name": "Abusive name"})))
    assert "Abusive name" in client.get("/calendar/quizclub.ics").text
    pubkey = public_key(club_key)
    assert admin("POST", f"/api/admin/profiles/{pubkey}/hide").status_code == 200
    ics = client.get("/calendar/quizclub.ics").text
    assert "Abusive name" not in ics
    assert "X-WR-CALNAME:quizclub (Chaupal)" in ics


def test_hiding_sends_a_new_visibility_version(client, admin, member_key):
    profile = sign_event(member_key, 0, PROFILE)
    with client.websocket_connect("/") as ws:
        publish(ws, profile)
        send(ws, "REQ", "chaupal-feed:1", {"kinds": [1], "limit": 0})
        version = receive(ws)[2]
        assert receive(ws) == ["EOSE", "chaupal-feed:1"]
        assert admin("POST", f"/api/admin/profiles/{profile['pubkey']}/hide").status_code == 200
        kind, _, updated = receive(ws)
        assert kind == "VISIBILITY" and updated != version


def test_unknown_or_wrong_slots_are_not_found(admin, store, member_key, club_key):
    post = sign_event(member_key, 1, "a post")
    store.add_event(post)
    event = calendar_event(club_key, "Quiz")
    store.add_event(event)
    member, club = public_key(member_key), event["pubkey"]
    for path in (
        f"/api/admin/profiles/{member}/hide",  # no profile published
        f"/api/admin/events/31922/{club}/hide?d=other",
        f"/api/admin/events/31923/{club}/hide?d=quiz-night",
        f"/api/admin/events/1/{member}/hide",
        f"/api/admin/events/0/{club}/hide",
    ):
        assert admin("POST", path).status_code == 404, path
    # Posts are still hidden by id.
    assert admin("POST", f"/api/admin/posts/{post['id']}/hide").status_code == 200
    assert store.query([{"kinds": [1]}], 10) == []


def test_admin_routes_for_slots_need_an_admin(client, member_key):
    for path in ("/api/admin/profiles/x/hide", "/api/admin/events/31922/x/unhide?d=y"):
        assert client.post(path).status_code == 403
