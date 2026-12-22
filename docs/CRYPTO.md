# WalkerChat cryptographic protocol

This document describes what WalkerChat's E2EE actually does, including where it
deliberately departs from the published Signal specifications. It is meant to be
auditable: if the code and this document disagree, that is a bug in one of them.

Implementation lives in `frontend/src/lib/crypto/`. Tests are in
`frontend/src/lib/crypto/__tests__/`; run them with `npm run test` from `frontend/`.

**This protocol has not been independently audited.** It uses audited primitive
libraries, but the way they are assembled, and the group key lifecycle in particular,
have only been reviewed by the authors. Do not read any statement here as "secure"; read
it as "this is what the code does and the listed tests check". See
[`SECURITY.md`](../SECURITY.md) for the threat model and limits, and
[`docs/implementation/phase-06-crypto-hardening.md`](implementation/phase-06-crypto-hardening.md)
for the evidence behind each property.

## Primitives

| Role | Algorithm | Source |
|---|---|---|
| Diffie-Hellman | X25519 | `@noble/curves` |
| Signatures | XEdDSA over Curve25519 | implemented here, on `@noble/curves` |
| Hash | SHA-256 (SHA-512 for XEdDSA and fingerprints) | `@noble/hashes` |
| KDF | HKDF-SHA256 | `@noble/hashes` |
| Chain KDF | HMAC-SHA256 | `@noble/hashes` |
| AEAD | AES-256-GCM | WebCrypto (`crypto.subtle`) |

`@noble` was chosen over WebCrypto for the protocol layer because WebCrypto has no
X25519 in every target browser and cannot do XEdDSA at all, and because a pure-JS
implementation runs identically under Node, which is what makes the ratchet unit
testable. AES-GCM stays on WebCrypto, where it is native and constant-time.

## XEdDSA

X3DH requires the signed prekey to be signed by the **identity key**, which is an
X25519 key used for Diffie-Hellman. XEdDSA (Signal, *The XEdDSA and VXEdDSA Signature
Schemes*, section 2) lets one Montgomery key do both jobs rather than shipping a
separate Ed25519 identity key.

Two implementation notes that are easy to get wrong:

- The X25519 secret is **clamped** before use, and the clamped value is reduced mod the
  group order `q`. Clamping sets bit 254, so the raw scalar is around 2^254 and exceeds
  `q` (~2^252). Since the base point has order `q`, `kB == (k mod q)B`, so the reduction
  is exact rather than an approximation.
- `calculate_key_pair` clears the sign bit of the derived Ed25519 public key and negates
  the scalar when it was set, so the scalar still matches the published key.

An XEdDSA signature is a valid *standard* Ed25519 signature under the converted public
key. The test suite exploits this to cross-check our signer against `@noble`'s
independent Ed25519 verifier, rather than only against our own verifier.

## X3DH

Per *The X3DH Key Agreement Protocol*, Curve25519 variant.

```
DH1 = DH(IK_A, SPK_B)
DH2 = DH(EK_A, IK_B)
DH3 = DH(EK_A, SPK_B)
DH4 = DH(EK_A, OPK_B)        -- omitted when no one-time prekey is available
SK  = HKDF-SHA256(
        ikm  = F || DH1 || DH2 || DH3 [|| DH4],
        salt = 32 zero bytes,
        info = "WalkerChatX3DHCurve25519",
        len  = 32)
AD  = Encode(IK_A) || Encode(IK_B)
```

`F` is 32 bytes of `0xFF`. `AD` is bound into every subsequent message as AEAD
associated data.

The initiator verifies the signed prekey signature **before performing any DH**. A
bundle that fails verification aborts the handshake. There is no fallback path: an
unsigned or badly signed bundle is precisely what a malicious server would serve.

## Double Ratchet

Per *The Double Ratchet Algorithm*.

```
KDF_RK(rk, dh_out) = HKDF-SHA256(ikm = dh_out, salt = rk,
                                 info = "WalkerChatRatchet", len = 64)
                     -> (rk', ck')

KDF_CK(ck)         = mk  = HMAC-SHA256(ck, 0x01)
                     ck' = HMAC-SHA256(ck, 0x02)

message keys       = HKDF-SHA256(ikm = mk, salt = 32 zero bytes,
                                 info = "WalkerChatMessageKeys", len = 44)
                     -> (aes_key[32], iv[12])
```

Limits: `MAX_SKIP = 1000` message keys per chain, `MAX_SKIPPED_KEYS = 2000` retained
globally with oldest-first eviction. Both are required — a sender controls `n` and can
otherwise claim `n = 2^32 - 1` and exhaust memory.

### Deviations from the specification

**AES-256-GCM instead of AES-256-CBC + HMAC-SHA256.** The specification permits any
AEAD; it recommends CBC+HMAC. GCM is native in WebCrypto, removes a hand-rolled
encrypt-then-MAC construction (a classic source of ordering mistakes), and is
authenticated by construction.

The usual objection to GCM is catastrophic failure under nonce reuse. That cannot occur
here: the IV is **derived from the message key** rather than chosen randomly, and each
message key is used for exactly one message. A repeated nonce would require a repeated
message key, which would already be a total break of the chain KDF.

**Plain headers, not the header-encryption variant.** Ratchet headers travel in the
clear. This leaks the ratchet public key and message counters to the server. That is a
real metadata leak and is documented rather than silently omitted; the judgement is that
it buys little when the server already sees `sender_id`, `chat_id`, and timestamps on
every row, and costs a second set of rotating header keys.

## Message format

Length-prefixed and canonical, because these bytes are used as AEAD associated data —
if the same bytes could be parsed two ways, the binding would not bind.

```
header        := dh[32] || pn[uint32 BE] || n[uint32 BE]              (40 bytes)

normal        := 0x02 || header || ciphertext
prekey        := 0x01 || IK_A[32] || EK_A[32]
                      || len(spk_id)[uint16] || spk_id
                      || opk_present[u8] [|| len(opk_id)[uint16] || opk_id]
                      || header || ciphertext

AEAD AD       := AD_x3dh (64 bytes) || header (40 bytes)
```

A prekey message repeats the X3DH fields on every send until the peer replies. Until
that reply arrives the initiator has no evidence the handshake was ever received.

## Key distribution

The server is a key *directory*, not a trust anchor. It cannot be relied on to be honest
about the material it serves, which is why the client verifies the signed prekey
signature itself and surfaces identity changes through safety numbers.

For that reason the server deliberately does **not** verify XEdDSA signatures. Doing so
would catch buggy clients but protect nothing against a malicious server, and the client
must verify regardless. What the server does instead is refuse structurally impossible
material and make identity changes visible.

| Endpoint | Purpose |
|---|---|
| `POST /api/keys/publish` | Publish identity key, signed prekey and an initial OPK batch |
| `POST /api/keys/signed-prekey` | Rotate the signed prekey |
| `POST /api/keys/opks` | Top up the one-time prekey pool |
| `GET /api/keys/opks/count` | Remaining OPKs for one device, with a replenish hint |
| `GET /api/keys/{user_id}/devices` | Every device an account has |
| `POST /api/keys/{user_id}/bundle` | Claim a bundle per device (consumes one OPK each) |

Four changes from the previous design, each fixing a specific defect:

- **Claiming is a POST, not a GET.** It consumes a one-time prekey, so as a GET any
  prefetch, retry or crawler silently burned prekeys.
- **The claim is atomic**: a single `DELETE ... RETURNING` over a `FOR UPDATE SKIP
  LOCKED` subquery. The previous select-then-update was a race in which two concurrent
  initiators could be handed the *same* one-time prekey, destroying the forward secrecy
  it exists to provide. Claimed prekeys are deleted rather than flagged, so consumed
  rows cannot accumulate forever.
- **Claims are rate limited per requester.** Each call permanently removes one of the
  target's prekeys, so an unlimited rate lets any authenticated user drain another
  user's pool and force every later handshake onto the weaker no-OPK path.
- **Key material is validated as base64 of exactly the right length** (32 bytes for
  keys, 64 for signatures). The old check accepted any non-blank string of 16 to 4096
  characters, which is how the literal sentinel `"pending-client-upload"` came to live
  in a `NOT NULL` public-key column. Accounts now start with genuinely null keys and
  publish them after registration.

Two further rules, both from Phase 6 and both pinned by tests:

- **Discovery is limited.** A bundle or device list can only be requested for yourself,
  an accepted contact who has not blocked you, or someone you share a chat with. A
  stranger or a blocked contact gets `404`, and nothing is consumed. Sharing a *group* is
  enough even across a block, because group key distribution needs the bundle; a test
  pins that so a change is deliberate. A group member can therefore spend another
  member's one-time prekeys, up to the per-requester claim rate limit.
- **An identity change is accepted but never hidden.** Publishing a different identity
  key for an existing device is treated as a reinstall: the server cannot tell it from an
  attacker holding the account credentials. It records the time, deletes the old
  one-time prekeys (their private halves are gone), and reports the new key in every
  bundle from then on. Clients turn that into a change warning and reset trust.

The claim is tested sequentially: each one-time prekey is handed out exactly once and
in order, and an empty pool still returns a usable bundle. The *concurrent* case relies
on `FOR UPDATE SKIP LOCKED`, which only PostgreSQL honours, and has not been tested.

Running out of one-time prekeys is expected and does not block a handshake: X3DH simply
omits the `DH4` term. Clients replenish against `GET /api/keys/opks/count` well before
the pool empties.

## Key storage

Implemented in `frontend/src/lib/crypto/store.ts`, backed by IndexedDB.

A master key is derived from a **separate local vault passphrase** (at least 16
characters, chosen by the user, never derived from Google or account credentials and
never sent to any server) with **PBKDF2-SHA256, 600,000 iterations** (OWASP's current
floor) over a per-vault random 16-byte salt. The salt and iteration count are stored in
the clear; a sealed known plaintext acts as a verifier so a wrong passphrase fails
immediately with a clear error rather than surfacing later as an opaque decryption
failure inside the ratchet. The database is scoped to the account id, and each browser
profile creates its own device id and keys. See
[`phase-03-vault.md`](implementation/phase-03-vault.md) for the layout, versioning and
legacy migration. A forgotten passphrase cannot be recovered.

Everything sensitive is sealed under that master key with AES-256-GCM and a random IV:

| Store | Sealed | In the clear |
|---|---|---|
| `identity` | private identity key | public key |
| `signedPreKeys` | private prekey | public key, signature, id, createdAt |
| `oneTimePreKeys` | private prekey | public key, id |
| `sessions` | full ratchet state | peer id |
| `senderKeys` | chain key, skipped keys, own signing private key | distribution scope, sender id, iteration, signing public key |
| `outgoing` | plaintext of messages this device sent | client message id, chat id |
| `peers` | — | peer identity key, trust flag, timestamps |

Ratchet state is sealed as well as the identity key, not instead of it: it holds the
root key and chain keys, which read the current conversation just as effectively.

Three properties worth calling out:

- **Sessions are keyed by `(peerId, peerIdentityKey)`**, not by peer alone. Keying by
  peer alone means a re-registered peer keeps a stale session that produces ciphertext
  nobody can read.
- **Rotated signed prekeys are retained** (pruned to the newest N), because a message
  sent against the previous prekey may still be in flight.
- **A changed peer identity key resets that peer's trust flag.** The earlier
  verification was of a different key and cannot carry over.

One implementation constraint, since it is easy to reintroduce: an IndexedDB transaction
commits as soon as the microtask queue drains without new requests, so awaiting a
WebCrypto promise inside one silently closes it. Every method seals or opens *before*
opening its transaction.

## Safety numbers

60 decimal digits, following Signal's numeric fingerprint construction: 5200 iterations
of SHA-512 over `version || identity_key || identifier`, truncated to six groups of five
digits per participant. Both halves are ordered by value, so both people see the same
string and can read it to each other.

The identifier binds the fingerprint to an account, so the same key under a different
username does not produce a matching safety number.

## Groups: Sender Keys

A pairwise ratchet per recipient would mean encrypting each group message once per
member. Sender Keys instead give every member their own hash chain per group: a message
is encrypted once and delivered to everyone.

```
chain step   mk  = HMAC-SHA256(ck, 0x01)
             ck' = HMAC-SHA256(ck, 0x02)
message keys     = HKDF-SHA256(ikm = mk, salt = 32 zero bytes,
                               info = "WalkerChatSenderKeyMessageKeys", len = 44)
                   -> (aes_key[32], iv[12])
wire format      = iteration[uint32 BE] || ciphertext || XEdDSA signature[64]
AEAD AD          = "<scope>:<senderId>" || iteration
scope(group, e)  = group                 when e = 0   (the original format)
                   group "@" e           when e >= 1
```

Properties of the chain itself:

- **Every message is signed.** Every member holds every other member's chain key, so
  without a per-sender signing key any member could forge messages in another member's
  name. The signing private key never leaves its owner.
- **Groups have no post-compromise security.** A leaked chain key stays useful until
  that member's chain is replaced. Forward secrecy is retained (the chain only moves
  forward), and replacement is what bounds the damage.
- **A distribution carries the chain's *current* key,** so someone added later, or
  answered later, cannot read what came before.

### Membership epochs

Each group has a **membership epoch**, a counter kept by the server. It starts at 0 and
increases by one, in the same database transaction, every time a member is added or
removed. It is not secret and says nothing about key material.

Sender chains are scoped to an epoch. The scope is also the authenticated data, so a
message cannot be relabelled as belonging to another epoch and a chain from one epoch
cannot decrypt another's messages. Epoch 0 uses the bare group id, so groups that
existed before epochs decrypt exactly as before, and a stored message with no epoch is
read as epoch 0.

**What the server enforces.** It never needs key material to do so:

- a group message must carry exactly one shared envelope (`*`) and the group's *current*
  epoch, or it is refused; a direct message may not use `*` or carry an epoch;
- a `sender_key` event must be for a group, between two current members, for the current
  epoch, and not addressed to its own sender;
- a `sender_key_request` event is held to the same rules;
- a resend of a message already stored is acknowledged as it was, before the epoch is
  considered, so a retry is neither an error nor a second ciphertext;
- key events are rate limited per user (by default 240 distributions and 60 requests per
  minute, with the one-minute window set by `auth_rate_limit_window_seconds`).

**What each client does.** The cryptographic behaviour below is covered by tests in
`frontend/src/lib/crypto/__tests__/`. The event handling that triggers it (reacting to
`membership_changed`, sending requests and answers, recovering from `stale_group_epoch`)
lives in `frontend/src/App.tsx` and is checked by the type checker and linter only, not
by an end-to-end test.

1. On `membership_changed`, the client re-reads the group from the server, creates a
   **fresh** chain for the new epoch (new random chain key and signing key, nothing
   derived from the old chain) and sends it to each current member device over that
   device's pairwise session. If the event is missed, the first send in the new epoch does
   the same.
2. The server refuses group traffic keyed for any other epoch, and a refusal
   (`stale_group_epoch`) makes the client refresh the group, so a client with a stale
   view cannot keep sending under an old key.
3. A receiver accepts a distribution only if all of these hold: the distribution's scope
   is the group and epoch the relay event named; its claimed owner is **the user whose
   pairwise session decrypted it** (otherwise a member could install a chain for
   someone else and then forge that person's messages); that user is currently a member
   per a freshly fetched roster; and its fields are well formed (32-byte keys, a uint32
   iteration). A repeat of a chain it already holds is ignored rather than rewinding it.
4. Decrypting with no chain for that sender and epoch raises `MissingSenderKey`. It never
   tries another epoch's key and is never shown as text; the message shows why it cannot
   be read.

### Missed distributions and resync

Distributions are relayed, not stored, so a member who was offline misses them. The
recovery is to ask:

- On a message it cannot read for want of a key, the client sends a
  `sender_key_request` (no key material) to the sender, **only for the group's current
  epoch**. A message from an earlier epoch is reported as unavailable, not requested.
- The sender answers only if the requester is a current member per a fresh roster, only
  for the current epoch, and no more than once per ten seconds per requester. The answer
  is an ordinary distribution over the requester's pairwise sessions, containing the
  chain's current position. It never re-sends a chain the sender merely *received*.
- Requests are bounded: one immediately, then after 5, 15 and 45 seconds, then the state
  becomes "key unavailable". The state expires after ten minutes so a later message may
  try again, and every table involved is capped. Nothing here blocks sending or the UI.

A message sent before the requester's key arrives stays unreadable to them: the chain
only moves forward.

### What removal achieves

Tested: a removed member who keeps every key they ever received, and a store that is
still open, cannot decrypt messages sent in the epoch after their removal, neither with
their old chain nor by relabelling the epoch. The server also refuses their key
distributions and key requests, and refuses to send them any.

Not achieved, and not claimed:

- Anything the removed member already received stays readable to them.
- The new epoch only helps once the remaining members' devices have rotated. Until a
  member's new chain reaches you, you cannot read their new messages.
- Group membership comes from the server. A server that adds a member, or a removed member
  who colludes with a current one, can obtain the new keys. Safety numbers protect
  pairwise identity; they do not authenticate the roster.
- Rotation protects *future* messages only. It gives no post-compromise security for a
  member whose device is already compromised.
- Own old-epoch chains are kept (late messages from them must still be readable) and are
  not erased on rotation.

### Known defect: multi-device senders

A chain is stored under `(scope, userId)`, not `(scope, device)`. Two devices of one user
in the same group each create a chain for that user, and a recipient keeps only the one
that arrived last. Messages from the other device then fail to authenticate. The tests
check that distributions reach every device, not that two sending devices coexist. This
needs a wire-visible change and is described as an open design proposal in the Phase 6
report rather than patched here.

Distribution is the subtle part: a sender key is itself secret, so it travels to each
recipient *device* over the pairwise Double Ratchet session with that device. Groups
therefore depend on 1:1 sessions and inherit their authentication.

## Multi-device

Key material belongs to a **device**, not an account. It previously lived in a single set
of columns on `users`, which meant signing in on a second browser overwrote the first
device's identity key and silently broke every session it had.

- Each installation generates a stable local device id on first unlock, plus its own
  identity key, signed prekey and one-time prekeys.
- `POST /api/keys/{user_id}/bundle` claims one prekey from **every** device the user has.
- A message is encrypted once per recipient device and stored as one row per device in
  `message_envelopes`. History is resolved per device: which ciphertext you get back
  depends on which installation is asking.
- The sender also encrypts to their **own** other devices, so a conversation is readable
  everywhere they are signed in. Their own device is excluded, because a sender cannot
  decrypt what they encrypted to a peer.
- Safety numbers fold in *all* of an account's device keys, sorted. Adding a device
  therefore changes the safety number, which is the intended behaviour: a new device is a
  new key that can read the conversation, and the other party should be told rather than
  quietly enrolled.

Envelope selection is strict, because the map comes from the relay. A direct message is
read only from the entry addressed to *this* device (the group `*` entry is ignored), a
group message only from `*`, and no entry means the message is not addressed to this
device. An envelope made for one device cannot be opened by another device of the same
account, by someone else's device, or under a different sending device's name; each of
these is tested.

There is deliberately no way to export, back up or clone a vault. Two live copies of one
ratchet would break both, so a new device is always a new identity. A tripwire test fails
if such a method is added.

Because a sender cannot decrypt their own ciphertext, sent plaintext is kept in a local
sealed log (`outgoing`). Without it your own messages would be unreadable to you after a
reload -- not a bug that can be fixed with better key management, but an inherent
consequence of encrypting to the recipient's chain.

## What this does not protect

- **Metadata.** The server sees who talks to whom, when, message sizes, and — because
  reactions are sent as messages — a per-reaction event count.
- **Endpoint compromise.** Decrypted plaintext is indexed client-side for search and
  rendered to blob URLs for images. Anything with code execution in the page sees it.
- **Group metadata.** Membership, group size, who sends how often, and now each
  membership change (the epoch) are all visible.
- **A group member.** Sender Keys give every member the ability to read everything sent
  to the group, and no post-compromise security within it.
- **The roster and the key directory.** Both come from the server. Safety numbers let two
  people check each other's identity; nothing authenticates who the server says is in a
  group.
- **A removed member's history.** See "What removal achieves" above.
- **Received-message history after a reload.** Received plaintext is not cached locally
  (only messages this device sent are), so a ratchet or chain that has already consumed a
  message cannot read it again.
- **Availability.** The server can drop, delay or reorder traffic, and refuse group
  traffic by reporting a wrong epoch.
