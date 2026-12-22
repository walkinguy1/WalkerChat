# Phase 6: crypto hardening and group key lifecycle

## Status

**Phase 6 is not complete.** Two items remain open and are stated here so the phase is not
read as finished:

1. **Multi-device group senders are broken by design** (see "Open design proposal").
   Fixing it changes how chains are named on the wire, so it is proposed here for review
   rather than implemented.
2. **No independent cryptographic audit has been done.** For any highly sensitive use
   this is a **release blocker**. Nothing in this phase changes that.

Everything else in the Phase 6 brief is implemented and tested, with the limits listed
below. Phase 7 has not been started.

## Threat model and claims

The backend is not trusted with message plaintext or attachment keys, but it can observe
metadata and can deny, delay, drop or reorder traffic. It also serves the key directory
and the group roster, so it can *lie* about both.

- Encrypted envelopes do not by themselves prove who a recipient really is. Safety-number
  verification and change warnings are the defence, and only for users who use them.
- Removing someone from a group is not cryptographic revocation until the remaining
  members have rotated to fresh sender keys *and* the removed member cannot decrypt what
  follows. It never erases what they already learned.
- Device revocation and account takeover are distinct from Google sign-out. There is no
  device revocation feature, and the server cannot tell a reinstall from a takeover.
- This document and `SECURITY.md` do not describe the system as "Signal-equivalent",
  "unbreakable", "military-grade" or "fully secure", and nothing should be reworded to.

## Findings

Found by reading the code against `docs/CRYPTO.md`, then confirmed by a failing test or a
mutation check.

| # | Finding | Severity | Resolution |
|---|---|---|---|
| 1 | A group member could install a sender chain *labelled as another member's* and then forge that member's messages: the distribution's claimed owner was never compared with the pairwise session that carried it. | High | Fixed. Owner must equal the authenticated session peer, the group must match, and the sender must be a current member. |
| 2 | `rotate()` existed but nothing called it, and no epoch existed, so removing a member never changed a key. | High | Fixed with membership epochs and automatic rotation. |
| 3 | A sender-key distribution for any chat that was not on screen was dropped by an active-chat guard, so keys for background groups never arrived. | Medium | Fixed. |
| 4 | The member roster was fetched once per session, so membership changes never reached other clients. | Medium | Roster is re-read from the server on membership events and on unknown senders. |
| 5 | Distribution decoding accepted any iteration, so a hostile member could send a value that wraps in the uint32 wire field. | Low | Strict decoding: integers in range, exact key lengths. |
| 6 | The existing "stops a removed member" test closed the removed member's store before asserting, so it would pass even if rotation did nothing. | Test gap | Replaced by an adversarial test that keeps the removed member's store open. |
| 7 | The key relay (`sender_key`) had no rate limit. | Medium | Added; see "Wire and compatibility". |
| 8 | A failed decrypt produced an empty message bubble. | UX / integrity | Failed messages now say why and are never empty or shown as text. |
| 9 | Refreshing the roster changed object identities that `decryptEnvelope` depended on, which would have re-decrypted history and turned readable messages into failures. This was introduced by my own earlier steps in this phase and caught before release. | High (regression) | Fixed by depending on primitives. |
| 10 | A duplicate WebSocket delivery of one message decrypted a second time, failed, and **overwrote the readable copy**. | Medium | A failed read can no longer replace a readable message. |
| 11 | The client fell back to the shared `*` envelope for direct messages and would read per-device entries in groups. | Medium | Envelope selection is strict by chat type. |
| 12 | The attachment size in its descriptor was never checked after decryption. | Low | Mismatch is refused. |
| 13 | Two of my own new tests passed with their safeguard deleted. | Test gap | Rewritten until the mutation was caught. |
| 14 | Two devices of one user in one group collide on a single sender chain. | High | **Open.** See the design proposal. |
| 15 | `docs/CRYPTO.md` said the vault key comes from the account password; it is a separate local passphrase. | Doc | Corrected. |

## Protocol decisions

**Membership epoch.** A non-secret integer on each group, advanced atomically (a single
`UPDATE ... RETURNING`) in the same transaction as every member add or remove. It lets the
server refuse traffic keyed for a membership that no longer exists without ever touching
key material. A new group starts at 0.

**Epoch-scoped chains.** A chain lives under `scope(group, epoch)`: the bare group id for
epoch 0 and `<group>@<epoch>` after. The scope is the existing distribution id and so is
already part of every ciphertext's authenticated data, which binds each message to its
epoch with no change to the message format. A new epoch gets a freshly generated chain:
random chain key and a new signing key, derived from nothing in the old chain.

**Server-driven announcement, client-driven rotation.** The server publishes
`membership_changed` to the remaining members. Each client re-reads the group, starts its
chain for the new epoch and sends it to every current member device over the existing
pairwise sessions. If the event is missed, the first send in the new epoch starts the
chain, and the server refuses any group traffic for another epoch until the client
catches up.

**Resync by request.** Distributions are relayed, not stored. A member who missed one asks
the sender (`sender_key_request`, no key material, current epoch only); the sender answers
over the pairwise sessions if the requester is a current member. All of it is bounded:

| Bound | Value |
|---|---|
| Requests per (group, sender, epoch) | 1 immediately, then after 5 s, 15 s and 45 s, then "key unavailable" |
| Stalled state lifetime | 10 minutes, then a later message may ask again |
| Tracked entries | 256 (oldest dropped) |
| Answers to one requester, per group and epoch | once per 10 s (256 tracked) |
| Messages waiting on a key | 200 (oldest dropped) |
| Relay, per user per minute | 240 distributions, 60 requests (default window) |

Nothing blocks sending or the UI while any of this is pending. The server rejection of a
stale epoch is surfaced as an explicit recoverable message and an automatic refresh.

**Fail closed.** No chain for that sender and epoch raises `MissingSenderKey`, which never
falls back to another epoch's key and is reported as "waiting for this member's new key",
"key unavailable", or "could not be decrypted", never as text.

**Not decided here:** whether a peer identity change should *block* sending until the
user re-verifies. Today it sends to the new identity and raises the warning.

## Wire and compatibility

Everything is additive, and an old client talking to a new server is refused for group
traffic rather than misread.

| Change | Compatible? |
|---|---|
| `chats.membership_epoch` (default 0), `messages.group_epoch` (nullable): migration `0004` | Additive. Existing groups are epoch 0 and keep the original key format. Existing messages have no epoch and are read as epoch 0. |
| `group_epoch` on group messages and `sender_key` events | Required for groups and sender keys. **Clients that predate it cannot send to groups or distribute keys**, so deploy the backend and frontend together. Direct messages are unaffected. |
| Group messages: exactly one `*` envelope; direct: no `*`, no epoch | Stricter than before. Anything the current client sends already complies. |
| New client-to-server event `sender_key_request`; new server-to-client `membership_changed` | New types. `membership_changed` is deliberately not accepted from clients. |
| `error` events may carry `code` (`stale_group_epoch`) | Additive. |
| Epoch-0 AEAD associated data | Unchanged (`<group>:<sender>`), so epoch-0 ciphertext is byte-compatible. |
| Added dev dependency `aiosqlite` | Tests only. |

Rollback: the migration downgrade drops both columns, which removes the server's epoch
checks. It does not undo key changes already made: a group that has moved to epoch 1 or
later holds epoch-scoped chains that code from before this phase cannot read, so new
messages in such groups would become unreadable after a code rollback. Roll back code and
data together, and expect that only groups still at epoch 0 are unaffected.

## Adversarial test evidence

Each property below has at least one test that fails when the guard is removed. Mutation
checks were run for every row marked "mutation": the guard was deliberately broken and the
named tests failed.

| Property | Evidence | Mutation |
|---|---|---|
| A member cannot install a chain under another member's name | `groups.test.ts`: "rejects a member who claims to be someone else" | caught |
| Distribution for another group or epoch, or from a non-member, is refused | `groups.test.ts`: "a distribution is bound to the authenticated sender", "refuses a distribution made for a different epoch" | caught |
| Malformed or out-of-range distributions are refused | `groups.test.ts`: "distribution decoding is strict" | n/a |
| A removed member holding every old key cannot read the next epoch | `groups.test.ts`: "cannot read a later epoch with the earlier epoch key it already holds" | caught (scope mutation fails 5) |
| Messages cannot be relabelled to another epoch | `groups.test.ts`: "refuses to relabel a message..." | caught |
| A new epoch's chain shares nothing with the old one | `groups.test.ts`: "does not derive the new chain from anything the old one held" | n/a |
| Missed distribution is reported as a missing key, then readable once it arrives | `groups.test.ts` | n/a |
| A repeated distribution does not rewind a chain | `groups.test.ts`: "ignores a repeated distribution..." | caught |
| A chain someone merely received is never re-sent as ours | `groups.test.ts` (two tests) | caught after rewriting a test that had survived |
| Server: epoch advances on add and remove, not on a no-op, once per change | `test_phase6_group_epoch.py` | caught (no bump fails 5) |
| Server: stale, future, missing, mixed or per-device group envelopes are refused | same | caught (no check fails 2) |
| Server: resend after a membership change is acknowledged, not duplicated or rejected | same | n/a |
| Server: removed members cannot post, distribute or request, and cannot be sent keys | same | n/a |
| Server: key requests require the current epoch, current members, not self | same | n/a |
| Server: key relay limits allow a full rotation but not unbounded traffic | same | n/a |
| Key publication rejects non-32-byte keys, bad signatures, oversize batches | `test_phase6_keys.py` | n/a |
| A one-time prekey is handed out exactly once; an empty pool still yields a bundle | same | caught (claim without delete) |
| A changed identity is flagged, timestamped and drops old prekeys | same | caught |
| Strangers and blocked contacts cannot claim bundles; devices cannot be touched by other users | same | caught (both) |
| An envelope cannot be read by another device, another account, or under another sender device's name | `session.test.ts` | n/a |
| A changed peer identity is reported once, gets a fresh session, and changes the safety number symmetrically | `session.test.ts` | caught |
| Each installation is independent; the vault has no export | `session.test.ts` | n/a |
| A failed duplicate read never replaces a readable message | `chat.test.ts` | caught |
| Direct chats never read the shared envelope; groups never read per-device ones | `chat.test.ts` | caught |
| Tampered, truncated, extended, emptied, re-nonced, swapped or mis-sized attachments are refused | `media.test.ts` | caught (size) |
| Request/answer policy is bounded and expires | `rekey.test.ts` | n/a |
| Failed messages always explain themselves | `messageBubbleFailures.test.tsx` | n/a |

## Validation record

| Check | Result |
|---|---|
| Frontend `npm test` | Passed: 16 files, 267 tests (199 before this phase). |
| Frontend `npm run build` | Passed. |
| Frontend `npm run lint` and `tsc -b` | Passed, no warnings. |
| Backend `python -m pytest` | Passed: 121 tests (58 before this phase), run with the virtualenv's `python -m pytest`. |
| `python -m compileall -q app alembic tests` | Passed. |
| Backend import (`import app.main`) | Passed from a temporary directory. |
| `scripts/check_migration_matches_models.py` | Passed: 11 tables, 63 columns (61 before). |
| `alembic upgrade head --sql` | Passed: offline SQL adds `chats.membership_epoch INTEGER DEFAULT '0' NOT NULL` and `messages.group_epoch INTEGER`. |
| Live PostgreSQL, Redis, Supabase, object storage, production browsers, deployment | **Not run.** |
| Concurrent prekey claiming (`SKIP LOCKED`) | **Not tested**: SQLite ignores it. Only sequential exactly-once is proven. |
| `App.tsx` event handling (`membership_changed`, requests, answers, stale-epoch recovery) | **Type-checked and linted only.** No end-to-end or browser test covers it. |
| Backend database tests | Run on in-memory SQLite, not PostgreSQL. |

## Known limitations

- **Multi-device group senders** collide (finding 14, proposal below).
- **No acknowledgements.** A sender cannot tell whether every device received its
  distribution. The only recovery is the receiver's request.
- **A resync gives the sender's current position**, so messages sent earlier in that epoch
  stay unreadable to the requester.
- **The roster and key directory are server-supplied.** A malicious server can add a
  member or a device. Safety numbers authenticate pairwise identity, not the roster.
- **Own old-epoch chains are not erased** on rotation, because late messages from them
  must stay readable.
- **Received plaintext is not cached locally**, only messages this device sent. A
  consumed ratchet or chain cannot read a message again, so received history does not
  survive a reload reliably. Pre-existing, unchanged.
- **Identity change does not block sending**; it warns.
- **A group member can spend another member's one-time prekeys**, up to the claim rate
  limit, and sharing a group allows claims across a block. Both are pinned by tests.
- **No device revocation**, and no way to tell a reinstall from an account takeover.
- **Metadata** is unprotected, including each membership change.
- **Relay limits** use the default one-minute window and are coarse.

## Open design proposal: device-qualified sender chains

This is a proposal for review. It is **not implemented**, because it changes how a chain is
named and the brief says not to improvise an unreviewed wire protocol.

**Problem.** A sender chain is stored under `(scope, userId)`. Recipients key received
chains by that pair. When one person has two devices in a group, each device creates its
own chain for that user and distributes it, and a recipient keeps only the one that
arrived last. Messages from the other device then fail to authenticate, and the failure
looks like a tampered message.

**Narrowest design.** Name a chain by the *device that owns it*, not the user:

1. Chain owner id for epoch >= 1 is `<userId>#<deviceRowId>`. It is used as the `senderId`
   in the distribution, as the owner in the stored chain key, and in the associated data
   (`<scope>:<ownerId>`), which binds each message to the device that signed it.
2. A recipient accepts a distribution only if its owner equals the authenticated pairwise
   peer exactly: the same check as today, now over a user *and* device pair. The existing
   binding check already has the information it needs.
3. Group messages already carry a server-stamped `sender_device_row_id` (events and
   history; `messages.sender_device_id` exists). The recipient picks the chain from it. If
   the server mislabels the device, authentication fails and the message is refused; it
   cannot cause a wrong read.
4. A sender already distributes to every device of every member except itself, including
   its own other devices, so a user's second device receives the first device's chain
   with no new send logic. Requests and answers are already per user and would also need
   to name the device.
5. **Epoch 0 stays as it is**, with the limitation documented. Any membership change moves
   a group to epoch 1 and onward, so existing groups migrate the next time membership
   changes. Optionally, the first send from a second device could trigger an epoch bump
   to force the migration.

**Open decisions for the reviewer.**

- Whether `#`-joined ids are acceptable or the chain store should hold a structured
  (user, device) key. A structured key is cleaner but needs a store migration.
- Whether messages with no `sender_device_row_id` at epoch >= 1 must be refused outright.
  The proposal says yes.
- Whether epoch 0 should be force-migrated rather than left as a documented limitation.
- Whether an old client must be refused after the change. It would not understand
  device-qualified chains, so a version gate is probably needed.

**Tests this needs before it is called done:** two devices of one user both sending in
one group, read by a third member; a distribution naming the right user but the wrong
device; a message labelled with another device of the same user; and removal of a single
device versus removal of the whole member.

## Files changed

Backend: `app/models/chat.py`, `alembic/versions/0004_group_membership_epoch.py`,
`app/schemas/chat.py`, `app/services/chat.py`, `app/services/chat_admin.py`,
`app/api/chats.py`, `app/api/ws.py`, `app/core/rate_limiter.py`,
`tests/test_phase6_group_epoch.py`, `tests/test_phase6_keys.py`,
`requirements-dev.txt`.

Frontend: `src/lib/crypto/groups.ts`, `src/lib/crypto/store.ts`,
`src/lib/crypto/rekey.ts`, `src/lib/chat.ts`, `src/lib/media.ts`, `src/types/chat.ts`,
`src/App.tsx`, `src/components/MessageBubble.tsx`, and tests in
`src/lib/crypto/__tests__/`, `src/lib/__tests__/` and `src/components/__tests__/`.

Docs: `SECURITY.md` (new), `docs/CRYPTO.md`, this file, and
`docs/implementation/IMPLEMENTATION_STATUS.md`.
