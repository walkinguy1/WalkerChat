# Security policy

WalkerChat is a student-built end-to-end encrypted chat application. This document says
what its encryption is meant to do, what it does not do, and how to report a problem.

## Independent audit status

**WalkerChat has not been independently audited.** The protocol is assembled from
published designs (X3DH, the Double Ratchet, XEdDSA, Sender Keys) using audited
primitive libraries, but the assembly, the group key lifecycle and the application code
around them were written here and have only been reviewed by their authors and by
automated tests.

Until an independent cryptographic review has been done, do not rely on WalkerChat where
a failure could put someone at risk, such as journalism, activism under hostile
governments, medical or legal confidentiality, or abuse situations. An independent audit
is a **release blocker for any highly sensitive use**.

## Reporting a vulnerability

Please report suspected vulnerabilities privately, not in a public issue.

- Use GitHub's **"Report a vulnerability"** button on the repository's **Security** tab
  (private vulnerability reporting), if it is enabled for the repository.
- Otherwise contact the maintainer directly using the contact details on their GitHub
  profile, and ask for a private channel before sending details.

<!-- MAINTAINER TODO: confirm private vulnerability reporting is enabled on the repository
     and, if you want an email address here, add one. Nothing in this file may promise a
     contact channel that does not exist. -->

A useful report says what you did, what you expected, what happened instead, and which
commit you tested. Please give a reasonable time to respond before disclosing publicly.
This is a small project maintained by students: replies are best effort, and there is no
bug bounty.

Good-faith research on your own accounts and your own deployment is welcome. Please do
not access other people's data, disrupt a shared deployment, or test against accounts you
do not control.

## What the encryption is intended to provide

These are the properties the code and tests establish. Each is described precisely in
[`docs/CRYPTO.md`](docs/CRYPTO.md), with the evidence in
[`docs/implementation/phase-06-crypto-hardening.md`](docs/implementation/phase-06-crypto-hardening.md).

- **Message bodies and attachments are encrypted on the device** before they are sent.
  The server stores and relays ciphertext. Attachment keys travel inside the encrypted
  message, not to the server.
- **Direct messages** use X3DH and the Double Ratchet, with a separate session for every
  pair of devices. A tampered, replayed, misaddressed or unauthenticated ciphertext is
  rejected, never shown as text.
- **Group messages** use Sender Keys. Every message is signed by its sender, so one
  member cannot forge another's.
- **Group membership changes start a new key epoch.** After a member is removed, the
  remaining members' devices rotate to fresh sender keys, and the removed member's old
  key material does not decrypt messages sent in the new epoch. This is tested
  adversarially.
- **Sender keys are only ever sent over the existing end-to-end encrypted pairwise
  sessions.** The server relays them without storing them, and never sees a group
  sender's private keys.
- **Identity changes are made visible.** A peer's identity key is remembered; if it
  changes, the app is told and trust is reset. Safety numbers are identical on both
  sides and change when any device key changes.
- **Each installation is its own device** with its own identity, prekeys and ratchet
  state. There is no vault export, backup or clone feature.
- **The browser vault is protected by a local passphrase** that is never sent to the
  server.

## What it does not provide

- **Metadata is visible to the server and to anyone who can observe it:** who talks to
  whom, in which group, when, how large the messages are, how often, and which
  membership changes happen. Ratchet headers are not encrypted. Reactions are messages,
  so reaction activity is visible too.
- **A malicious server can deny, delay, drop or reorder traffic.** It cannot read message
  bodies, but it also acts as the key directory and the group roster. A server that lies
  about either can attempt to enrol a device or a member it controls. The defence is the
  safety number: compare it with your contact over another channel, and treat a
  change warning seriously. If you never compare safety numbers, you are trusting the
  server for identity.
- **Removing someone from a group does not erase what they already know.** They keep any
  messages and keys they already received. Rotation protects what is sent *after* the
  change, and only if the remaining members' devices receive the new keys. A removed
  member who colludes with a remaining member can still be told the new keys.
- **Groups have no post-compromise security.** If a member's device is compromised, the
  attacker can read that member's sender chain until the next membership change rotates
  it.
- **An endpoint that is compromised is not protected.** Malware, a malicious browser
  extension, or someone with your unlocked browser can read decrypted messages, which are
  also held in memory and indexed locally for search.
- **Multi-device group sending has a known defect.** If one person uses two devices in
  the same group, their devices' sender keys collide and messages from one device may
  fail to decrypt for others. This is tracked as an open design issue.
- **Forward history is not recoverable on a new device.** A new device cannot read
  messages sent before it existed.

## Account recovery implications

Your messages are protected by keys that live only in the browser profile that created
them, sealed with a **local vault passphrase** that WalkerChat never sends anywhere and
cannot reset.

- **Forgetting the vault passphrase means the local keys and history in that browser
  cannot be recovered.** There is no recovery service.
- **Signing in with Google proves who you are to the server. It does not carry your keys.**
  Signing in on a new browser creates a new device with a new identity. Your contacts will
  see a safety-number change, and the new device cannot read earlier messages.
- **Signing out does not revoke a device.** Logging out of Google or WalkerChat is
  different from removing a device's keys. Anyone who gets control of your account can
  register a new device. The server cannot tell a genuine reinstall from an attacker with
  your credentials, so it records the change and shows it to your contacts instead.
  Watch for safety-number change warnings.
- **Clearing browser data destroys the keys** and the local log of messages you sent.
  There is no cloud backup, by design, because a copied vault would create two live
  copies of one ratchet.

## Supported versions

Only the current `main` branch is supported. There are no maintained release branches.
