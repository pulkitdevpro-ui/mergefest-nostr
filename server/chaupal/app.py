"""The web server: the relay's WebSocket plus a few HTTP endpoints.

Run it with:

    uvicorn chaupal.app:create_app --factory --reload
"""

import json

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, Response

from . import __version__
from .auth import pubkey_from_header
from .calendar import CALENDAR_KINDS, build_ics
from .config import Settings
from .relay import Relay
from .store import PROFILE_KIND, Store


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    store = Store(settings.db_path)
    relay = Relay(store, settings)

    app = FastAPI(title="Chaupal", version=__version__)
    app.state.settings = settings
    app.state.store = store
    app.state.relay = relay

    # Nostr apps on other sites need to read nostr.json and the relay info (NIP-05, NIP-11).
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET"])

    @app.websocket("/")
    async def websocket(websocket: WebSocket):
        await relay.serve(websocket)

    @app.get("/")
    async def home(request: Request):
        # Nostr clients ask for the relay information document with this header (NIP-11).
        if "application/nostr+json" in request.headers.get("accept", ""):
            return JSONResponse(relay_info(settings), media_type="application/nostr+json")
        return PlainTextResponse(
            f"{settings.name} is a Nostr relay. Connect to it with a Nostr app over WebSocket.\n"
        )

    @app.get("/.well-known/nostr.json")
    async def nostr_json(name: str | None = None):
        # Maps handles to keys, so "quizclub@this-server" can be checked (NIP-05).
        if name is None:
            members = store.members()
        else:
            member = store.member_by_handle(name.lower())
            members = [member] if member else []
        return {"names": {m["handle"]: m["pubkey"] for m in members}}

    @app.get("/api/members")
    async def members_list():
        return {
            "members": [
                {"pubkey": m["pubkey"], "handle": m["handle"], "role": m["role"]}
                for m in store.members()
            ]
        }

    @app.get("/calendar/{handle}.ics")
    async def calendar_feed(handle: str):
        member = store.member_by_handle(handle.strip().lower())
        if not member:
            return PlainTextResponse("Member not found.\n", status_code=404)

        display_name = member["handle"]
        profiles = store.query([{"authors": [member["pubkey"]], "kinds": [0], "limit": 1}], 1)
        if profiles:
            try:
                profile_data = json.loads(profiles[0]["content"])
                if isinstance(profile_data, dict) and isinstance(profile_data.get("name"), str):
                    display_name = profile_data["name"].strip() or display_name
            except ValueError:
                pass

        events = store.query(
            [{"authors": [member["pubkey"]], "kinds": list(CALENDAR_KINDS)}],
            settings.max_limit,
        )
        ics = build_ics(events, calendar_name=f"{display_name} ({settings.name})")
        return Response(
            content=ics,
            media_type="text/calendar; charset=utf-8",
            headers={"Content-Disposition": f'inline; filename="{member["handle"]}.ics"'},
        )

    @app.post("/api/join")
    async def join(request: Request):
        if not settings.open_join:
            return JSONResponse({"error": "joining is turned off on this server"}, 403)

        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "POST"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)

        try:
            body = await request.json()
        except (ValueError, RecursionError):
            body = None
        handle = body.get("handle") if isinstance(body, dict) else None
        if not isinstance(handle, str):
            return JSONResponse({"error": 'send a JSON body like {"handle": "meera"}'}, 400)

        try:
            store.add_member(pubkey, handle.strip().lower(), check_protected=True)
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 409)
        return JSONResponse(store.member(pubkey), 201)

    async def require_admin(request: Request):
        pubkey, _ = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), request.method, exact_url=True
        )
        if not pubkey or pubkey not in settings.admins:
            raise HTTPException(403, "admin access required")

    admin = APIRouter(prefix="/api/admin", dependencies=[Depends(require_admin)])

    @admin.get("/reports")
    async def reports():
        return JSONResponse(store.reported(), headers={"Cache-Control": "no-store"})

    async def change_visibility(post_id: str, hidden: bool):
        if not store.set_hidden(post_id, hidden):
            raise HTTPException(404, "post not found")
        relay.wake()  # every process's feed reader sends the new version
        return {"id": post_id, "hidden": hidden}

    @admin.post("/posts/{post_id}/hide")
    async def hide(post_id: str):
        return await change_visibility(post_id, True)

    @admin.post("/posts/{post_id}/unhide")
    async def unhide(post_id: str):
        return await change_visibility(post_id, False)

    # Profiles and calendar events are hidden by slot, so new versions stay hidden too.
    async def change_slot(pubkey: str, kind: int, d: str, hidden: bool):
        if not store.set_slot_hidden(pubkey, kind, d, hidden):
            raise HTTPException(404, "not found")
        relay.wake()
        return {"pubkey": pubkey, "kind": kind, "d": d, "hidden": hidden}

    @admin.post("/profiles/{pubkey}/hide")
    async def hide_profile(pubkey: str):
        return await change_slot(pubkey, PROFILE_KIND, "", True)

    @admin.post("/profiles/{pubkey}/unhide")
    async def unhide_profile(pubkey: str):
        return await change_slot(pubkey, PROFILE_KIND, "", False)

    # The "d" tag can hold any text, so it goes in the query string, which the admin signs.
    @admin.post("/events/{kind}/{pubkey}/hide")
    async def hide_event(kind: int, pubkey: str, d: str = ""):
        return await change_slot(pubkey, kind, d, True)

    @admin.post("/events/{kind}/{pubkey}/unhide")
    async def unhide_event(kind: int, pubkey: str, d: str = ""):
        return await change_slot(pubkey, kind, d, False)

    app.include_router(admin)
    return app


def relay_info(settings: Settings) -> dict:
    return {
        "name": settings.name,
        "description": settings.description,
        "software": "https://github.com/IMGIITRoorkee/mergefest-nostr",
        "version": __version__,
        "supported_nips": [1, 5, 11, 52, 98],
        "limitation": {
            "max_message_length": settings.max_message_bytes,
            "max_limit": settings.max_limit,
            "restricted_writes": True,
        },
    }
