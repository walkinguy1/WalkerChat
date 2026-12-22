"""
Phase 6: key publication and prekey claiming.

The server is a key directory, not a trust anchor (see the module docstring in
app/api/keys.py), so these tests are about what it must still get right: refusing
material that is structurally impossible, never handing out a one-time prekey twice,
making an identity change visible, and not letting someone claim bundles for people they
have no relationship with.

Runs on in-memory SQLite. That cannot exercise concurrent claiming (SQLite ignores
`FOR UPDATE SKIP LOCKED`), so the atomicity here is sequential: each prekey is handed out
exactly once and in order. The concurrent case needs PostgreSQL.
"""

import base64
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api import keys as keys_api
from app.core import rate_limit
from app.models import Base, Chat, ChatMember, ChatType, User
from app.models.contact import Contact, ContactBlock
from app.models.device import Device
from app.models.prekey import OneTimePreKey


def b64(size: int, fill: int = 1) -> str:
    return base64.b64encode(bytes([fill]) * size).decode()


KEY = b64(32)
SIG = b64(64)


@pytest.fixture
async def db():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    async with maker() as session:
        yield session
    await engine.dispose()


@pytest.fixture(autouse=True)
def no_claim_rate_limit(monkeypatch):
    """Rate limiting has its own tests below; elsewhere it would only be in the way."""
    monkeypatch.setattr(keys_api, "enforce_key_claim_rate_limit", _allow_claim)


async def _allow_claim(*_args, **_kwargs) -> None:
    return None


async def _user(session: AsyncSession, name: str) -> User:
    user = User(id=uuid4(), username=name, username_normalized=name)
    session.add(user)
    await session.flush()
    return user


def _request() -> SimpleNamespace:
    return SimpleNamespace(client=SimpleNamespace(host="test"), url=SimpleNamespace(path="/x"))


def _publish_body(
    device_id: str = "device-aaaa",
    identity: str = KEY,
    prekeys: int = 0,
    key_prefix: str = "opk",
    start: int = 0,
) -> keys_api.PublishKeysRequest:
    return keys_api.PublishKeysRequest(
        device_id=device_id,
        identity_key=identity,
        signed_prekey=keys_api.SignedPreKeyPayload(key_id="spk-1", public_key=KEY, signature=SIG),
        one_time_prekeys=[
            keys_api.OneTimePreKeyPayload(
                key_id=f"{key_prefix}-{index}", public_key=b64(32, (index % 250) + 2)
            )
            for index in range(start, start + prekeys)
        ],
    )


async def _publish(session, user, **kwargs):
    return await keys_api.publish_keys(_publish_body(**kwargs), user, session)


async def _count_prekeys(session: AsyncSession) -> int:
    return int(await session.scalar(select(func.count()).select_from(OneTimePreKey)) or 0)


async def _befriend(session: AsyncSession, left: User, right: User) -> None:
    low, high = sorted((left.id, right.id), key=str)
    session.add(Contact(user_low_id=low, user_high_id=high))
    await session.commit()


# --- structural validation --------------------------------------------------------------


@pytest.mark.parametrize(
    "bad",
    [
        "pending-client-upload",  # the sentinel that once ended up in a key column
        "!!!not base64!!!",
        b64(31),
        b64(33),
        b64(0),
        "",
    ],
)
def test_public_keys_must_be_exactly_32_bytes_of_base64(bad: str) -> None:
    with pytest.raises(ValidationError):
        keys_api.PublishKeysRequest(
            device_id="device-aaaa",
            identity_key=bad,
            signed_prekey=keys_api.SignedPreKeyPayload(key_id="s", public_key=KEY, signature=SIG),
        )
    with pytest.raises(ValidationError):
        keys_api.SignedPreKeyPayload(key_id="s", public_key=bad, signature=SIG)
    with pytest.raises(ValidationError):
        keys_api.OneTimePreKeyPayload(key_id="o", public_key=bad)


@pytest.mark.parametrize("bad", ["x", b64(63), b64(65), b64(32), "not base64!"])
def test_signed_prekey_signatures_must_be_64_bytes(bad: str) -> None:
    with pytest.raises(ValidationError):
        keys_api.SignedPreKeyPayload(key_id="s", public_key=KEY, signature=bad)
    with pytest.raises(ValidationError):
        keys_api.RotateSignedPreKeyRequest(
            device_id="device-aaaa", key_id="s", public_key=KEY, signature=bad
        )


def test_publication_limits_are_enforced() -> None:
    with pytest.raises(ValidationError):
        _publish_body(prekeys=101)
    with pytest.raises(ValidationError):
        keys_api.PublishKeysRequest(
            device_id="short",
            identity_key=KEY,
            signed_prekey=keys_api.SignedPreKeyPayload(key_id="s", public_key=KEY, signature=SIG),
        )
    with pytest.raises(ValidationError):
        keys_api.UploadOPKsRequest(device_id="device-aaaa", prekeys=[])


# --- publication ------------------------------------------------------------------------


async def test_publishing_registers_a_device_with_its_prekeys(db) -> None:
    alice = await _user(db, "alice")

    result = await _publish(db, alice, prekeys=5)

    assert result.identity_changed is False
    assert result.one_time_prekeys_stored == 5
    assert await _count_prekeys(db) == 5


async def test_republishing_the_same_identity_is_not_a_change_and_keeps_prekeys(db) -> None:
    alice = await _user(db, "alice")
    await _publish(db, alice, prekeys=5)

    again = await _publish(db, alice, prekeys=0)

    assert again.identity_changed is False
    assert await _count_prekeys(db) == 5


async def test_duplicate_prekey_ids_are_ignored_not_doubled(db) -> None:
    alice = await _user(db, "alice")
    await _publish(db, alice, prekeys=5)

    again = await _publish(db, alice, prekeys=5)

    assert again.one_time_prekeys_stored == 0
    assert await _count_prekeys(db) == 5


async def test_the_prekey_pool_has_a_ceiling(db, monkeypatch) -> None:
    monkeypatch.setattr(keys_api.settings, "one_time_prekey_max_stored", 7)
    alice = await _user(db, "alice")

    await _publish(db, alice, prekeys=5)
    more = await _publish(db, alice, prekeys=5, start=5)

    assert more.one_time_prekeys_stored == 2
    assert await _count_prekeys(db) == 7


async def test_a_changed_identity_is_reported_timestamped_and_drops_old_prekeys(db) -> None:
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    await _befriend(db, alice, bob)
    first = await _publish(db, alice, prekeys=5)
    before = await db.get(Device, first.device_row_id)
    original_changed_at = before.identity_key_changed_at

    reinstall = await _publish(db, alice, identity=b64(32, 9), prekeys=0)

    assert reinstall.identity_changed is True
    # Prekeys made for the old identity are useless: their private halves are gone.
    assert await _count_prekeys(db) == 0
    await db.refresh(before)
    assert before.identity_key_pub == b64(32, 9)
    assert before.identity_key_changed_at >= original_changed_at

    # And it is visible to peers in the very next bundle, not hidden.
    bundle = await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)
    assert bundle.devices[0].identity_key == b64(32, 9)
    assert bundle.devices[0].identity_key_changed_at is not None


async def test_each_installation_is_its_own_device_with_its_own_prekeys(db) -> None:
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    await _befriend(db, alice, bob)
    one = await _publish(db, alice, device_id="device-0001", identity=b64(32, 3), prekeys=2, key_prefix="a")
    two = await _publish(db, alice, device_id="device-0002", identity=b64(32, 4), prekeys=2, key_prefix="b")

    assert one.device_row_id != two.device_row_id

    bundle = await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)
    by_device = {entry.device_id: entry for entry in bundle.devices}
    assert set(by_device) == {"device-0001", "device-0002"}
    assert by_device["device-0001"].identity_key != by_device["device-0002"].identity_key
    # A prekey published by one installation is never handed out for the other.
    assert by_device["device-0001"].one_time_prekey_id.startswith("a-")
    assert by_device["device-0002"].one_time_prekey_id.startswith("b-")


async def test_a_signed_prekey_can_only_be_rotated_on_your_own_device(db) -> None:
    alice = await _user(db, "alice")
    mallory = await _user(db, "mallory")
    await _publish(db, alice)

    rotation = keys_api.RotateSignedPreKeyRequest(
        device_id="device-aaaa", key_id="spk-evil", public_key=b64(32, 7), signature=SIG
    )
    with pytest.raises(HTTPException) as refused:
        await keys_api.rotate_signed_prekey(rotation, mallory, db)

    assert refused.value.status_code == 404
    device = await db.scalar(select(Device).where(Device.user_id == alice.id))
    assert device.signed_prekey_id == "spk-1"


async def test_prekeys_cannot_be_uploaded_to_someone_elses_device(db) -> None:
    alice = await _user(db, "alice")
    mallory = await _user(db, "mallory")
    await _publish(db, alice)

    body = keys_api.UploadOPKsRequest(
        device_id="device-aaaa",
        prekeys=[keys_api.OneTimePreKeyPayload(key_id="evil", public_key=KEY)],
    )
    with pytest.raises(HTTPException) as refused:
        await keys_api.upload_opks(body, mallory, db)

    assert refused.value.status_code == 404
    assert await _count_prekeys(db) == 0


async def test_the_pool_reports_when_it_needs_topping_up(db, monkeypatch) -> None:
    monkeypatch.setattr(keys_api.settings, "one_time_prekey_low_water", 3)
    alice = await _user(db, "alice")
    await _publish(db, alice, prekeys=3)

    full = await keys_api.count_opks("device-aaaa", alice, db)
    assert (full.remaining, full.should_replenish) == (3, False)

    await _befriend(db, alice, await _user(db, "bob"))
    bob = await db.scalar(select(User).where(User.username == "bob"))
    await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)

    low = await keys_api.count_opks("device-aaaa", alice, db)
    assert (low.remaining, low.should_replenish) == (2, True)


# --- claiming ---------------------------------------------------------------------------


async def test_every_one_time_prekey_is_handed_out_exactly_once(db) -> None:
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    await _befriend(db, alice, bob)
    await _publish(db, alice, prekeys=3)

    claimed = []
    for _ in range(3):
        bundle = await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)
        claimed.append(bundle.devices[0].one_time_prekey_id)

    assert sorted(claimed) == ["opk-0", "opk-1", "opk-2"]
    assert len(set(claimed)) == 3
    assert await _count_prekeys(db) == 0


async def test_an_exhausted_pool_still_yields_a_bundle_without_a_prekey(db) -> None:
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    await _befriend(db, alice, bob)
    await _publish(db, alice, prekeys=1)
    await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)

    bundle = await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)

    entry = bundle.devices[0]
    assert entry.one_time_prekey is None and entry.one_time_prekey_id is None
    # The handshake can still proceed from the signed prekey, which the client verifies.
    assert entry.signed_prekey == KEY and entry.signed_prekey_signature == SIG


async def test_a_stranger_cannot_claim_a_bundle(db) -> None:
    alice = await _user(db, "alice")
    stranger = await _user(db, "stranger")
    await _publish(db, alice, prekeys=2)

    with pytest.raises(HTTPException) as refused:
        await keys_api.claim_prekey_bundles(alice.id, _request(), stranger, db)

    assert refused.value.status_code == 404
    assert await _count_prekeys(db) == 2  # nothing was consumed


async def test_a_blocked_contact_cannot_claim_a_bundle(db) -> None:
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    await _befriend(db, alice, bob)
    db.add(ContactBlock(blocker_id=alice.id, blocked_id=bob.id))
    await db.commit()
    await _publish(db, alice, prekeys=2)

    with pytest.raises(HTTPException) as refused:
        await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)

    assert refused.value.status_code == 404
    assert await _count_prekeys(db) == 2


async def test_group_members_can_claim_each_other_even_across_a_block(db) -> None:
    """
    Current behaviour, pinned so a change is deliberate: sharing a group keeps two people
    able to encrypt to each other, because group key distribution needs their bundles.
    """
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    chat = Chat(id=uuid4(), type=ChatType.GROUP, name="g", created_by=alice.id)
    db.add(chat)
    await db.flush()
    db.add_all(
        [ChatMember(chat_id=chat.id, user_id=alice.id), ChatMember(chat_id=chat.id, user_id=bob.id)]
    )
    db.add(ContactBlock(blocker_id=alice.id, blocked_id=bob.id))
    await db.commit()
    await _publish(db, alice, prekeys=1)

    bundle = await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)

    assert bundle.devices[0].one_time_prekey_id == "opk-0"


async def test_claiming_from_a_user_with_no_devices_is_a_conflict(db) -> None:
    alice = await _user(db, "alice")
    bob = await _user(db, "bob")
    await _befriend(db, alice, bob)

    with pytest.raises(HTTPException) as refused:
        await keys_api.claim_prekey_bundles(alice.id, _request(), bob, db)

    assert refused.value.status_code == 409


async def test_device_lists_follow_the_same_discovery_rule(db) -> None:
    alice = await _user(db, "alice")
    stranger = await _user(db, "stranger")
    await _publish(db, alice)

    with pytest.raises(HTTPException) as refused:
        await keys_api.list_devices(alice.id, stranger, db)
    assert refused.value.status_code == 404

    own = await keys_api.list_devices(alice.id, alice, db)
    assert [entry.device_id for entry in own] == ["device-aaaa"]


# --- claim rate limit -------------------------------------------------------------------


async def test_claims_are_rate_limited_per_requester(monkeypatch) -> None:
    counters: dict[str, int] = {}

    async def fake_increment(key: str, _ttl: int) -> int:
        counters[key] = counters.get(key, 0) + 1
        return counters[key]

    monkeypatch.setattr(rate_limit, "increment_with_ttl", fake_increment)
    monkeypatch.setattr(rate_limit.settings, "key_claim_rate_limit_attempts", 3)

    for _ in range(3):
        await rate_limit.enforce_key_claim_rate_limit(_request(), "alice")
    with pytest.raises(HTTPException) as limited:
        await rate_limit.enforce_key_claim_rate_limit(_request(), "alice")

    assert limited.value.status_code == 429
    # One requester draining their allowance does not lock out another.
    await rate_limit.enforce_key_claim_rate_limit(_request(), "bob")
