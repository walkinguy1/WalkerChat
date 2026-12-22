"""
Phase 6: group membership epochs.

These run against a real (in-memory SQLite) database rather than mocks, because the
properties under test -- an atomic bump, an idempotent resend, a roster and an epoch that
move together -- are properties of the queries, not of the call sequence.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api import chats as chats_api
from app.models import Base, Chat, ChatMember, ChatType, Message, User
from app.models.contact import Contact
from app.api import ws as ws_api
from app.core.rate_limiter import WebSocketRateLimiter
from app.schemas.chat import (
    ChatMessageEvent,
    ErrorEvent,
    MembershipChangedEvent,
    SenderKeyEvent,
    SenderKeyRequestEvent,
    realtime_event_adapter,
)
from app.services import chat as chat_service
from app.services.chat import (
    StaleGroupEpoch,
    persist_chat_message,
    validate_sender_key_event,
)
from app.services.chat_admin import add_chat_member, remove_chat_member

GROUP_KEY = "*"


@pytest.fixture
async def db():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    async with maker() as session:
        yield session
    await engine.dispose()


async def _user(session: AsyncSession, name: str) -> User:
    user = User(id=uuid4(), username=name, username_normalized=name)
    session.add(user)
    await session.flush()
    return user


async def _befriend(session: AsyncSession, left: User, right: User) -> None:
    low, high = sorted((left.id, right.id), key=str)
    session.add(Contact(user_low_id=low, user_high_id=high))
    await session.flush()


async def _group(session: AsyncSession, *members: str):
    """A group owned by the first name; every other name is a member and the owner's contact."""
    users = [await _user(session, name) for name in members]
    owner = users[0]
    chat = Chat(id=uuid4(), type=ChatType.GROUP, name="g", created_by=owner.id)
    session.add(chat)
    await session.flush()
    for user in users:
        session.add(
            ChatMember(chat_id=chat.id, user_id=user.id, role="OWNER" if user is owner else "MEMBER")
        )
        if user is not owner:
            await _befriend(session, owner, user)
    await session.commit()
    return chat, users


def _message(chat: Chat, sender: User, *, epoch: int | None, envelopes=None, client_id=None):
    return ChatMessageEvent(
        type="chat_message",
        chat_id=chat.id,
        client_message_id=client_id or uuid4(),
        sender_id=sender.id,
        envelopes=envelopes if envelopes is not None else {GROUP_KEY: "Y2lwaGVy"},
        group_epoch=epoch,
    )


def _sender_key(chat: Chat, sender: User, target: User, epoch: int) -> SenderKeyEvent:
    return SenderKeyEvent(
        type="sender_key",
        chat_id=chat.id,
        sender_id=sender.id,
        target_id=target.id,
        group_epoch=epoch,
        ciphertext="Y2lwaGVy",
    )


async def _epoch(session: AsyncSession, chat: Chat) -> int:
    chat_id = chat.id  # read before expiring: an expired attribute would reload synchronously
    session.expire_all()
    return await chat_service.current_membership_epoch(session, chat_id)


# --- epoch transitions ------------------------------------------------------------------


async def test_new_group_starts_at_epoch_zero(db) -> None:
    chat, _ = await _group(db, "alice", "bob")
    assert await _epoch(db, chat) == 0


async def test_adding_a_member_advances_the_epoch(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")
    carol = await _user(db, "carol")
    await _befriend(db, alice, carol)
    await db.commit()

    assert await add_chat_member(db, chat=chat, user_id=carol.id) is True
    assert await _epoch(db, chat) == 1


async def test_removing_a_member_advances_the_epoch(db) -> None:
    chat, (_alice, bob) = await _group(db, "alice", "bob")

    await remove_chat_member(db, chat=chat, user_id=bob.id)

    assert await _epoch(db, chat) == 1


async def test_adding_an_existing_member_does_not_advance_the_epoch(db) -> None:
    chat, (_alice, bob) = await _group(db, "alice", "bob")

    assert await add_chat_member(db, chat=chat, user_id=bob.id) is False
    assert await _epoch(db, chat) == 0


async def test_each_membership_change_gets_its_own_epoch(db) -> None:
    chat, (alice, bob, carol) = await _group(db, "alice", "bob", "carol")
    dave = await _user(db, "dave")
    await _befriend(db, alice, dave)
    await db.commit()

    await remove_chat_member(db, chat=chat, user_id=bob.id)
    await remove_chat_member(db, chat=chat, user_id=carol.id)
    await add_chat_member(db, chat=chat, user_id=dave.id)

    assert await _epoch(db, chat) == 3


# --- group messages ---------------------------------------------------------------------


async def test_group_message_at_current_epoch_is_stored_with_it(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")

    stored = await persist_chat_message(db, _message(chat, alice, epoch=0))

    assert stored.group_epoch == 0


async def test_group_message_from_a_stale_epoch_is_refused(db) -> None:
    chat, (alice, bob) = await _group(db, "alice", "bob")
    await remove_chat_member(db, chat=chat, user_id=bob.id)

    with pytest.raises(StaleGroupEpoch):
        await persist_chat_message(db, _message(chat, alice, epoch=0))

    assert (await db.scalars(select(Message))).all() == []


async def test_group_message_from_a_future_epoch_is_refused(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")

    with pytest.raises(StaleGroupEpoch):
        await persist_chat_message(db, _message(chat, alice, epoch=5))


async def test_group_message_without_an_epoch_is_refused(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")

    with pytest.raises(PermissionError, match="epoch"):
        await persist_chat_message(db, _message(chat, alice, epoch=None))


async def test_group_message_with_per_device_envelopes_is_refused(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")
    envelopes = {str(uuid4()): "Y2lwaGVy"}

    with pytest.raises(PermissionError, match="shared envelope"):
        await persist_chat_message(db, _message(chat, alice, epoch=0, envelopes=envelopes))


async def test_group_message_mixing_shared_and_device_envelopes_is_refused(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")
    envelopes = {GROUP_KEY: "Y2lwaGVy", str(uuid4()): "Y2lwaGVy"}

    with pytest.raises(PermissionError, match="shared envelope"):
        await persist_chat_message(db, _message(chat, alice, epoch=0, envelopes=envelopes))


async def test_direct_message_cannot_claim_the_group_envelope(db) -> None:
    alice, bob = await _user(db, "alice"), await _user(db, "bob")
    chat = Chat(id=uuid4(), type=ChatType.DIRECT)
    db.add(chat)
    await db.flush()
    db.add_all([ChatMember(chat_id=chat.id, user_id=alice.id), ChatMember(chat_id=chat.id, user_id=bob.id)])
    await db.commit()

    with pytest.raises(PermissionError, match="direct message"):
        await persist_chat_message(db, _message(chat, alice, epoch=None))


async def test_removed_member_cannot_post_at_the_new_epoch(db) -> None:
    chat, (_alice, bob) = await _group(db, "alice", "bob")
    await remove_chat_member(db, chat=chat, user_id=bob.id)

    # Even if they learned the new epoch somehow, membership itself is checked first.
    with pytest.raises(PermissionError, match="not a member"):
        await persist_chat_message(db, _message(chat, bob, epoch=1))


async def test_resend_after_a_membership_change_is_acknowledged_not_rejected(db) -> None:
    chat, (alice, bob) = await _group(db, "alice", "bob")
    client_id = uuid4()
    original = await persist_chat_message(db, _message(chat, alice, epoch=0, client_id=client_id))

    await remove_chat_member(db, chat=chat, user_id=bob.id)
    again = await persist_chat_message(db, _message(chat, alice, epoch=0, client_id=client_id))

    assert again.id == original.id
    assert again.group_epoch == 0
    assert len((await db.scalars(select(Message))).all()) == 1


# --- sender key relay -------------------------------------------------------------------


async def test_sender_key_at_current_epoch_is_allowed(db) -> None:
    chat, (alice, bob) = await _group(db, "alice", "bob")
    await validate_sender_key_event(db, _sender_key(chat, alice, bob, 0))


async def test_sender_key_for_an_old_epoch_is_refused(db) -> None:
    chat, (alice, bob, carol) = await _group(db, "alice", "bob", "carol")
    await remove_chat_member(db, chat=chat, user_id=carol.id)

    with pytest.raises(StaleGroupEpoch):
        await validate_sender_key_event(db, _sender_key(chat, alice, bob, 0))
    await validate_sender_key_event(db, _sender_key(chat, alice, bob, 1))


async def test_sender_key_cannot_be_sent_to_a_removed_member(db) -> None:
    chat, (alice, _bob, carol) = await _group(db, "alice", "bob", "carol")
    await remove_chat_member(db, chat=chat, user_id=carol.id)

    with pytest.raises(PermissionError, match="not a member"):
        await validate_sender_key_event(db, _sender_key(chat, alice, carol, 1))


async def test_removed_member_cannot_distribute_a_sender_key(db) -> None:
    chat, (_alice, bob, carol) = await _group(db, "alice", "bob", "carol")
    await remove_chat_member(db, chat=chat, user_id=carol.id)

    with pytest.raises(PermissionError, match="not a member"):
        await validate_sender_key_event(db, _sender_key(chat, carol, bob, 1))


async def test_sender_keys_are_refused_in_direct_chats(db) -> None:
    alice, bob = await _user(db, "alice"), await _user(db, "bob")
    chat = Chat(id=uuid4(), type=ChatType.DIRECT)
    db.add(chat)
    await db.flush()
    db.add_all([ChatMember(chat_id=chat.id, user_id=alice.id), ChatMember(chat_id=chat.id, user_id=bob.id)])
    await db.commit()

    with pytest.raises(PermissionError, match="group chats"):
        await validate_sender_key_event(db, _sender_key(chat, alice, bob, 0))


# --- wire schema ------------------------------------------------------------------------


def test_sender_key_event_requires_an_epoch() -> None:
    with pytest.raises(ValidationError):
        SenderKeyEvent(
            type="sender_key",
            chat_id=uuid4(),
            sender_id=uuid4(),
            target_id=uuid4(),
            ciphertext="Y2lwaGVy",
        )


@pytest.mark.parametrize("bad", [-1, 2**31])
def test_epochs_outside_the_stored_range_are_refused(bad: int) -> None:
    with pytest.raises(ValidationError):
        ChatMessageEvent(
            type="chat_message",
            chat_id=uuid4(),
            client_message_id=uuid4(),
            sender_id=uuid4(),
            envelopes={GROUP_KEY: "x"},
            group_epoch=bad,
        )


def test_a_client_cannot_inject_a_membership_changed_event() -> None:
    payload = MembershipChangedEvent(chat_id=uuid4(), membership_epoch=9).model_dump(mode="json")
    with pytest.raises(ValidationError):
        realtime_event_adapter.validate_python(payload)


# --- API boundary -----------------------------------------------------------------------


async def test_removal_announces_the_new_epoch_to_remaining_members_only(db, monkeypatch) -> None:
    chat, (alice, bob, carol) = await _group(db, "alice", "bob", "carol")
    publish = AsyncMock()
    monkeypatch.setattr(chats_api.manager, "publish", publish)
    monkeypatch.setattr(chats_api, "_contact_rate_limit", AsyncMock())

    result = await chats_api.remove_member(
        chat.id,
        carol.id,
        SimpleNamespace(client=SimpleNamespace(host="test")),
        alice,
        db,
    )

    assert result["membership_epoch"] == 1
    assert result["sender_key_rotation_required"] is True
    event, recipients = publish.await_args.args
    assert event["type"] == "membership_changed"
    assert event["membership_epoch"] == 1
    assert recipients == {str(alice.id), str(bob.id)}
    assert str(carol.id) not in recipients


# --- sender key requests (resync) -------------------------------------------------------


def _request(chat: Chat, asker: User, target: User, epoch: int) -> SenderKeyRequestEvent:
    return SenderKeyRequestEvent(
        type="sender_key_request",
        chat_id=chat.id,
        sender_id=asker.id,
        target_id=target.id,
        group_epoch=epoch,
    )


async def test_key_request_at_current_epoch_is_allowed(db) -> None:
    chat, (alice, bob) = await _group(db, "alice", "bob")
    await validate_sender_key_event(db, _request(chat, bob, alice, 0))


async def test_key_request_for_a_stale_epoch_is_refused(db) -> None:
    chat, (alice, bob, carol) = await _group(db, "alice", "bob", "carol")
    await remove_chat_member(db, chat=chat, user_id=carol.id)

    with pytest.raises(StaleGroupEpoch):
        await validate_sender_key_event(db, _request(chat, bob, alice, 0))


async def test_removed_member_cannot_request_keys(db) -> None:
    chat, (alice, _bob, carol) = await _group(db, "alice", "bob", "carol")
    await remove_chat_member(db, chat=chat, user_id=carol.id)

    with pytest.raises(PermissionError, match="not a member"):
        await validate_sender_key_event(db, _request(chat, carol, alice, 1))


async def test_nobody_can_request_a_key_from_a_removed_member(db) -> None:
    chat, (alice, _bob, carol) = await _group(db, "alice", "bob", "carol")
    await remove_chat_member(db, chat=chat, user_id=carol.id)

    with pytest.raises(PermissionError, match="not a member"):
        await validate_sender_key_event(db, _request(chat, alice, carol, 1))


async def test_key_events_cannot_be_addressed_to_yourself(db) -> None:
    chat, (alice, _bob) = await _group(db, "alice", "bob")

    with pytest.raises(PermissionError, match="yourself"):
        await validate_sender_key_event(db, _request(chat, alice, alice, 0))
    with pytest.raises(PermissionError, match="yourself"):
        await validate_sender_key_event(db, _sender_key(chat, alice, alice, 0))


def test_key_request_is_part_of_the_realtime_schema_and_requires_an_epoch() -> None:
    payload = {
        "type": "sender_key_request",
        "chat_id": str(uuid4()),
        "sender_id": str(uuid4()),
        "target_id": str(uuid4()),
        "group_epoch": 3,
    }
    assert realtime_event_adapter.validate_python(payload).group_epoch == 3

    del payload["group_epoch"]
    with pytest.raises(ValidationError):
        realtime_event_adapter.validate_python(payload)


def test_key_request_has_no_room_for_key_material() -> None:
    payload = {
        "type": "sender_key_request",
        "chat_id": str(uuid4()),
        "sender_id": str(uuid4()),
        "target_id": str(uuid4()),
        "group_epoch": 0,
        "ciphertext": "Y2lwaGVy",
    }
    with pytest.raises(ValidationError):
        realtime_event_adapter.validate_python(payload)


def test_stale_epoch_errors_carry_a_machine_readable_code() -> None:
    stale = ws_api._error_for(StaleGroupEpoch("moved on"))
    other = ws_api._error_for(PermissionError("nope"))

    assert stale["code"] == "stale_group_epoch"
    assert other["code"] is None
    assert ErrorEvent(detail="x").code is None


async def test_key_relay_allows_a_whole_rotation_but_not_unbounded_traffic() -> None:
    limiter = WebSocketRateLimiter(None)

    # One rotation in a sizeable group: well past the shared 10-per-minute default.
    for _ in range(100):
        assert await limiter.can_send_key_event("alice") is True

    for _ in range(140):
        await limiter.can_send_key_event("alice")
    assert await limiter.can_send_key_event("alice") is False
    # One user's traffic does not consume another's budget.
    assert await limiter.can_send_key_event("bob") is True


async def test_key_requests_are_bounded() -> None:
    limiter = WebSocketRateLimiter(None)

    results = [await limiter.can_send_key_request("alice") for _ in range(61)]

    assert results[:60] == [True] * 60
    assert results[60] is False
