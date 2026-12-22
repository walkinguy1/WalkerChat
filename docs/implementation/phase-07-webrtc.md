# Phase 7 — one-to-one calls

## Scope and behavior

The browser creates an RTCPeerConnection for audio or video. The existing chat
WebSocket carries offers, answers, ICE candidates, rejection and hang-up events.
Media travels directly between peers or through a configured TURN relay.
The backend ICE endpoint supplies the configured server list.

The call hook ignores duplicate offers and candidates for other call IDs, queues
early candidates for the current ringing call, and releases tracks and the peer
connection on termination. A cancelled media request stops its tracks if it
resolves later. A disconnected peer gets 15 seconds to recover before the call
ends. Closing the signaling socket ends the call. Audio calls request no camera.
The overlay warns when no TURN relay is configured or configuration loading fails.
Status and generic errors are shown without SDP or candidate contents.

## Authorization

The server relays a signal only when the sender matches the socket user, sender
and target are two different members of a direct chat, and neither has blocked
the other. Group chats cannot signal; the client hides calling there.

## Defects found in review and fixed

- Signals used the chat open on screen, so switching chats during a call, or
  receiving one from another chat, could send SDP and ICE to the wrong person.
- Group members could ring each other despite a block, and the group call button
  rang whichever other member was listed first.
- Answer, ICE, reject and hang-up were matched by call ID only, not by peer and chat.
- A second answer ended a live call; a late reject from another tab did too.
- A failed connection did not tell the peer.
- An unanswered call waited forever. It now ends after 45 seconds.

## Known limits

- A user's open tabs all ring. Answering in one does not stop the others, which
  stop ringing after 45 seconds. Rejecting in one before another answers ends the call.
- Signals are not rate limited and payload size is not capped.
- A call placed before an older client is reloaded may be refused if it is in a group.

## Configuration

Set the following backend variables. Compose forwards them to the backend.

| Variable | Meaning |
|---|---|
| `WEBRTC_STUN_URLS` | JSON array of STUN URLs |
| `WEBRTC_TURN_URL` | Optional TURN or TURNS URL |
| `WEBRTC_TURN_USERNAME` | TURN username |
| `WEBRTC_TURN_CREDENTIAL` | TURN credential |

Use deployment secrets for TURN credentials. The authenticated ICE endpoint
returns the configured relay credentials to calling browsers. For public use,
prefer short-lived credentials supplied by a trusted TURN service. STUN alone
cannot connect every network. A TURN operator can observe connection metadata
and bandwidth. Public browser deployments require HTTPS and a secure context
for camera and microphone access.

## Manual test matrix

All cases below require real clients and are **not yet performed**.

| Setup | Exercise | Expected observation |
|---|---|---|
| Localhost, two clients | Voice and video, accept, mute, camera toggle, hang up | Voice never requests camera; tracks stop after hang-up |
| LAN, HTTPS secure context | Reject, busy call, refresh either client | Caller sees decline or disconnect; devices are released |
| Separate networks, STUN only | Voice and video | Connection may fail; warning is visible |
| Separate networks, TURN configured | Voice and video | Call can use relay when direct connection is unavailable |
| Either setup | Deny microphone or camera permission; remove device | Generic actionable error, no active tracks |
| Either setup | Disconnect and reconnect signaling; leave during permission prompt | Call ends and late media is released |

## Verification limits

Automated tests use mocked media devices and peer connections, and an in-memory
SQLite database with a fake socket manager. Real camera, microphone, network
traversal, relay credentials and browser playback remain unverified.

| Check | Result |
|---|---|
| Backend `python -m pytest` | Passed, 163 tests (42 new in `test_phase7_webrtc.py`) |
| Frontend `npm test` | Passed, 17 files and 278 tests |
| Frontend `npm run build`, `npm run lint` | Passed |
| `docker compose --env-file .env.example config --quiet` | Passed earlier in Phase 7; not rerun |
