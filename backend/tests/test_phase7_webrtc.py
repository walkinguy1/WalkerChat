"""
Phase 7: who may signal whom.

The signals are pushed through the real WebSocket endpoint against an in-memory
database, so a pass means a forged event is never published.
"""

import json
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import WebSocketDisconnect
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import ws as ws_api
from app.models import Base, Chat, ChatMember, ChatType, User
from app.models.contact import ContactBlock

SIGNALS = ["webrtc_offer", "webrtc_answer", "webrtc_ice", "webrtc_hangup", "webrtc_reject"]


@pytest.fixture
async def world(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    async with async_sessionmaker(engine, expire_on_commit=False)() as session:
        ids = {name: uuid4() for name in ("alice", "bob", "mallory")}
        session.add_all(User(id=i, username=n, username_normalized=n) for n, i in ids.items())

        chats = {
            "direct": (ChatType.DIRECT, ("alice", "bob")),
            "other": (ChatType.DIRECT, ("bob", "mallory")),
            "group": (ChatType.GROUP, ("alice", "bob", "mallory")),
        }
        for key, (kind, members) in chats.items():
            ids[key] = uuid4()
            session.add(Chat(id=ids[key], type=kind, created_by=ids[members[0]]))
            session.add_all(ChatMember(chat_id=ids[key], user_id=ids[m]) for m in members)
        await session.commit()

        @asynccontextmanager
        async def same_session():
            yield session

        manager = MagicMock()
        manager.connect = AsyncMock(return_value=False)
        manager.disconnect = MagicMock(return_value=False)
        manager.publish = AsyncMock()
        manager.send_to_socket = AsyncMock()
        monkeypatch.setattr(ws_api, "manager", manager)
        monkeypatch.setattr(ws_api, "SessionLocal", same_session)
        monkeypatch.setattr(ws_api, "rate_limiter", MagicMock())

        yield session, ids, manager
    await engine.dispose()


async def _signal(ids, *, socket_user="alice", sender="alice", target="bob", chat="direct", kind="webrtc_offer"):
    event = {
        "type": kind,
        "chat_id": str(ids.get(chat, chat)),
        "call_id": str(uuid4()),
        "sender_id": str(ids[sender]),
        "target_id": str(ids[target]),
        "media": "audio",
        "payload": {},
    }
    socket = MagicMock()
    socket.receive_text = AsyncMock(side_effect=[json.dumps(event), WebSocketDisconnect()])
    await ws_api.websocket_endpoint(socket, ids[socket_user])


@pytest.mark.parametrize("kind", SIGNALS)
async def test_direct_chat_signal_reaches_only_the_target(world, kind):
    _, ids, manager = world
    await _signal(ids, kind=kind)
    manager.publish.assert_awaited_once()
    assert manager.publish.await_args.args[1] == {str(ids["bob"])}


@pytest.mark.parametrize("kind", SIGNALS)
@pytest.mark.parametrize(
    "forged",
    [
        {"sender": "bob", "target": "alice"},  # someone else's sender_id
        {"target": "mallory"},  # target outside the chat
        {"chat": "other"},  # a chat the sender is not in
        {"chat": "other", "target": "mallory"},
        {"chat": str(uuid4())},  # a chat that does not exist
        {"chat": "group"},  # calls are one-to-one only
        {"target": "alice"},  # self
    ],
    ids=["sender", "target", "foreign-chat", "foreign-chat-and-target", "no-chat", "group", "self"],
)
async def test_forged_signal_is_refused(world, forged, kind):
    _, ids, manager = world
    await _signal(ids, kind=kind, **forged)
    manager.publish.assert_not_awaited()
    manager.send_to_socket.assert_awaited_once()


@pytest.mark.parametrize("blocker, blocked", [("alice", "bob"), ("bob", "alice")])
async def test_block_in_either_direction_stops_calls(world, blocker, blocked):
    session, ids, manager = world
    session.add(ContactBlock(blocker_id=ids[blocker], blocked_id=ids[blocked]))
    await session.commit()
    await _signal(ids)
    manager.publish.assert_not_awaited()
