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

Automated tests use mocked media devices and peer connections. Real camera,
microphone, network traversal, relay credentials and browser playback remain
unverified. The requested backend authorization review and forged-signaling
tests remain outstanding for the project maintainer.

| Check | Result |
|---|---|
| Frontend `npm test -- --run` | Passed, 17 files and 272 tests |
| Frontend `npm run build` | Passed |
| Frontend `npm run lint` | Passed |
| `docker compose --env-file .env.example config --quiet` | Passed |
| Backend suite and authorization tests | Not run in this phase |
