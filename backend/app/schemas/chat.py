from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


# Epochs are stored in a signed 32-bit column.
MAX_EPOCH = 2**31 - 1


class ChatMessageEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["chat_message"]
    chat_id: UUID
    client_message_id: UUID
    message_id: UUID | None = None
    sender_id: UUID
    # The client's own installation id, as it published it. Untrusted input.
    sender_device_id: str | None = None
    # Server-resolved device row for the sender. Receivers key their ratchet session on
    # this, so it must come from the server rather than from the sender's claim.
    sender_device_row_id: str | None = None
    # Optional and unused for routing: delivery follows chat membership. Kept so a
    # client can still name a recipient in a direct chat without the server trusting it.
    target_id: UUID | None = None
    # One ciphertext per recipient device, keyed by device row id. A pairwise ratchet
    # encrypts to one device's chain, so a two-device recipient needs two ciphertexts.
    # Group messages use the single "*" key: Sender Keys produce one ciphertext for all.
    envelopes: dict[str, str] = Field(default_factory=dict, max_length=64)
    # Required for group chats, absent for direct ones. Checked against the chat's current
    # membership epoch before anything is stored.
    group_epoch: int | None = Field(default=None, ge=0, le=MAX_EPOCH)
    is_media: bool = False
    sent_at: datetime | None = None


class WebRTCSignalEvent(BaseModel):
    """Call signaling relayed over the chat socket.

    The server never inspects `payload` beyond forwarding it; SDP and ICE
    candidates are opaque here. `chat_id` exists so membership can be verified
    before a signal reaches anybody.
    """

    model_config = ConfigDict(extra="forbid")

    type: Literal[
        "webrtc_offer",
        "webrtc_answer",
        "webrtc_ice",
        "webrtc_hangup",
        "webrtc_reject",
    ]
    chat_id: UUID
    call_id: UUID
    sender_id: UUID
    target_id: UUID
    media: Literal["audio", "video"] = "video"
    payload: dict[str, Any] = Field(default_factory=dict)
    sent_at: datetime | None = None


class TypingEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["typing"]
    chat_id: UUID
    sender_id: UUID
    # Same as chat messages: routing follows chat membership, not this field.
    target_id: UUID | None = None
    is_typing: bool
    sent_at: datetime | None = None


class SenderKeyEvent(BaseModel):
    """
    A sender key distribution, relayed to exactly one member.

    The payload is encrypted with the pairwise Double Ratchet session between sender and
    target, so the server relays bytes it cannot read. It is deliberately *not* stored:
    it is key setup, not conversation, and keeping copies of key material around serves
    no one.
    """

    model_config = ConfigDict(extra="forbid")

    type: Literal["sender_key"]
    chat_id: UUID
    sender_id: UUID
    sender_device_id: str | None = None
    # Server-resolved, as for chat messages: the recipient keys its session on it.
    sender_device_row_id: str | None = None
    target_id: UUID
    # The membership epoch this key belongs to. A distribution for any other epoch is
    # refused: it was made for a membership that is no longer the group's.
    group_epoch: int = Field(ge=0, le=MAX_EPOCH)
    ciphertext: str = Field(min_length=1)
    sent_at: datetime | None = None


class SenderKeyRequestEvent(BaseModel):
    """
    "I am missing your sender key for this group epoch; please send it again."

    Carries no key material, so it travels in the clear like a typing indicator. The
    server only checks that both ends are current members of a group and that the epoch
    is the group's present one. What happens next is the target's decision: it answers
    over its pairwise session, to the requester's devices, or it does not answer.
    """

    model_config = ConfigDict(extra="forbid")

    type: Literal["sender_key_request"]
    chat_id: UUID
    # The member asking. Checked against the socket user like every other event.
    sender_id: UUID
    sender_device_id: str | None = None
    sender_device_row_id: str | None = None
    # The member being asked to send their key again.
    target_id: UUID
    group_epoch: int = Field(ge=0, le=MAX_EPOCH)
    sent_at: datetime | None = None


class MembershipChangedEvent(BaseModel):
    """
    Server to client only, so deliberately absent from `RealtimeEvent`: a client must
    not be able to send one.

    Tells the remaining members that the group moved to a new epoch and they need to
    rotate their sender keys.
    """

    model_config = ConfigDict(extra="forbid")

    type: Literal["membership_changed"] = "membership_changed"
    chat_id: UUID
    membership_epoch: int


class PresenceEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["presence"]
    chat_id: UUID
    user_id: UUID
    target_id: UUID
    state: Literal["online", "offline"]
    sent_at: datetime | None = None


class ErrorEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["error"] = "error"
    detail: str
    # Machine-readable, so a client does not have to match on the wording of `detail`.
    # Currently: "stale_group_epoch".
    code: str | None = None


RealtimeEvent = Annotated[
    ChatMessageEvent | WebRTCSignalEvent | TypingEvent | SenderKeyEvent | SenderKeyRequestEvent,
    Field(discriminator="type"),
]
realtime_event_adapter = TypeAdapter(RealtimeEvent)


class ChatMessageRecord(BaseModel):
    message_id: UUID
    chat_id: UUID
    sender_id: UUID
    sender_device_row_id: str | None = None
    # The one envelope addressed to the requesting device.
    ciphertext: str
    group_epoch: int | None = None
    status: str
    is_media: bool
    sent_at: datetime
    # Echoed back so the client can reconcile its optimistic copy across a reload,
    # not just within the lifetime of one page.
    client_message_id: UUID


class ChatHistoryResponse(BaseModel):
    items: list[ChatMessageRecord]


class DemoUserProfile(BaseModel):
    id: UUID
    username: str
    display_name: str
    initials: str
    presence_state: Literal["online", "offline"] = "offline"


class DemoChatMember(BaseModel):
    user_id: UUID
    username: str
    display_name: str
    initials: str
    role: str = "MEMBER"
    presence_state: Literal["online", "offline"] = "offline"


class DemoChatSummary(BaseModel):
    id: UUID
    name: str
    type: str
    # Rooms and direct threads are listed apart in the sidebar, so the client
    # needs the distinction without having to count members itself.
    kind: Literal["room", "direct"] = "direct"
    member_count: int = 0
    membership_epoch: int = 0
    summary: str
    members: list[DemoChatMember]


class BootstrapResponse(BaseModel):
    users: list[DemoUserProfile]
    chats: list[DemoChatSummary]
