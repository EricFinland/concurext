# ADR 0006: First relay slice uses a per-repo team key, not GitHub sign-in

Status: superseded by ADR 0007 (2026-11-10, same day). The invite and team-key model described here was replaced before anyone used it. Kept for the reasoning. Originally: accepted by the builder, awaiting owner review. Refines the "initial call" in design section 12. Does not change ADR 0004 (central relay, no peer-to-peer) or ADR 0005 (peer notices are data).

## Context

The relay was pulled forward from M4 because the owner's real use case is two people on two machines. Design section 12 sketched a trust model (per-member signing keys, a relay-side directory bound to GitHub identity, a team key sealed to each member, GitHub OAuth with a repo membership check) and said to refine it when M4 starts. Building all of that first would have meant an OAuth app, a hosted directory and key-sealing before two daemons could exchange one message.

## Decision

For the first slice:

- **A team is one repo plus one 32-byte team key.** `concurext team create` makes the key and prints an invite string that contains it. `concurext team join <invite>` stores it. Holding the key is membership.
- **A team never syncs any other repo.** The invite carries a fingerprint of the repo's origin URL, and a daemon only publishes a repo whose origin matches.
- **End-to-end encryption.** Every snapshot is encrypted with AES-256-GCM under a key derived from the team key. The relay stores and forwards ciphertext.
- **The relay cannot tell which repo a channel is for.** The channel id is an HMAC of the origin fingerprint under the team key.
- **Self-certifying member ids.** Each machine has an Ed25519 key pair. Its member id is a hash of the public key, and every envelope is signed. A member id cannot be claimed without the private key, so one member cannot overwrite or impersonate another, and the relay can check this without holding any key.
- **Replay protection.** Envelopes carry a per-member sequence number. The relay and receivers ignore anything older than what they have.
- **Optional relay access token**, set by whoever runs the relay, carried in the invite.
- **State, not events, crosses the wire.** Each daemon publishes a snapshot of its local sessions for the repo (session metadata, intent, leases, contract deltas, edited file and symbol ids). The relay keeps the latest snapshot per member, which is all a late joiner needs. No file contents, diffs or absolute paths.
- **GitHub OAuth, the member directory, and sealing the team key per member are deferred** to the hosted product.

## Reasons

- It gets the real use case (two friends, two machines) working with one command each and no accounts.
- The properties that matter most hold already: the relay operator cannot read anything, and members cannot forge each other.
- Snapshots are idempotent. Reconnects, late joins and dropped messages need no replay log or ordering logic.
- Everything deferred can be layered on without changing the envelope format: a directory only adds a check on which member ids are accepted.

## Consequences and known gaps

- **The invite is a secret.** Anyone who gets it can read and publish team activity. It should be shared over a trusted channel.
- **No per-member revocation.** Removing someone means creating a new team (new key) and re-inviting the rest. `team leave` only stops the local machine from publishing.
- **A member is whoever they say they are.** Display names are chosen by each member. Ids are stable and unforgeable, names are not verified. A malicious member can still publish misleading state under their own id. ADR 0005 limits the damage: it reaches peers only as sanitized fields, never as instructions.
- **Plain `ws://` exposes the relay access token and traffic metadata on the network.** Payloads stay encrypted either way. Put the relay behind TLS (`wss://`) for anything beyond a trusted network.
- **The relay keeps state in memory only.** A restart loses it until daemons publish again (they do so on reconnect).
- **`privacy: strict` mode** (ids and hashes only, no contract text) is not built.
- **Two local clones of the same origin on one machine** map to one channel, and mirrored state attaches to only one of them.
- **Canary across machines** stays out of scope, as in the design.
