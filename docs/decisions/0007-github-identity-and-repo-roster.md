# ADR 0007: GitHub identity by SSH signature, member list in the repo, encryption per member

Status: accepted by the builder at the owner's request (2026-11-10). Supersedes ADR 0006. Refines design section 12.

## Context

ADR 0006 got two machines talking with a shared team key passed around as an invite string. The owner asked for GitHub sign-in, for a repo to attach to its team automatically, and for members to be easy to add and remove. The team-key model could do none of that: the invite was the only credential, and removing someone meant starting a new team.

The usual answer is "Sign in with GitHub" through an OAuth app. That needs an app registration, and it needs some server to hold the result and vouch for people, which makes that server (the relay) a party everyone has to trust. It would also put a GitHub token with repo access in play just to answer "is this person who they say".

## Decision

- **Identity: an SSH signature, checked against GitHub's public key listing.** GitHub publishes every user's SSH public keys at `https://github.com/<user>.keys`. `concurext login` has the machine's own keys (an Ed25519 signing key and an X25519 encryption key) signed by an SSH key that is on the user's GitHub account, using `ssh-keygen -Y sign`. That signed statement is the machine's certificate. Anyone can verify it against GitHub directly. No OAuth app, no token, and no server vouching for anyone.
- **Member list: GitHub usernames in `concurext.toml`, committed to the repo.** The `[team]` table holds the relay address, a random team id, and the members. Whoever can change the default branch decides who is on the team, which is the same set of people who already decide what the code is.
- **Only the default branch counts.** The daemon reads the file from the newer of the local default branch and its `origin` counterpart, never from the working tree. Checking out someone's branch cannot change who your machine shares with.
- **Auto-attach.** A machine joins a repo's team when a session runs there, the user is signed in, and the committed list includes them. There is nothing to paste.
- **Encryption per member, no shared key.** Each snapshot is encrypted with a fresh key. That key is wrapped separately (X25519, HKDF, AES-256-GCM) for each member machine whose certificate is currently verified. Adding a member means wrapping for one more machine. Removing one means no longer wrapping for them: no rotation step, and it takes effect with the next snapshot.
- **A machine is trusted only when all of these hold:** its envelope signature is valid, its certificate names a user on the reader's copy of the member list, the certificate's SSH signature is valid, and GitHub currently lists that SSH key for that user. Certificates are re-checked every 5 minutes, key listings are cached for 10.
- **The relay still learns nothing.** The channel id is an HMAC of the repo fingerprint under the team id, and certificates travel encrypted under a key derived from the team id. Both need the committed file. The relay sees opaque ids, sequence numbers and sizes.
- **Peers are shown by verified GitHub login**, for example `claude-code:7f3a91c2@alice`, never by a name the other machine chose.
- **`concurext team init|add|remove|sync|list`** edit the `[team]` table. `init` and `sync` can fill the list from the repo's GitHub collaborators through the `gh` CLI when it is available.

## Reasons

- It meets all three requests with no service to register, run or trust.
- Using GitHub's key listing as a public directory is an established pattern (`ssh-import-id gh:<user>`, encrypting to `github.com/<user>.keys` with age).
- Membership in git gives review, history and rollback of who was added and when, for free.
- Per-member wrapping makes removal real instead of advisory, and makes "who can read this" something each sender decides from its own verified view.

## Consequences and known gaps

- **Everyone needs an SSH key on their GitHub account.** People who only use HTTPS with a token must add one (`gh ssh-key add`). Hardware-backed `sk-` keys are not supported yet. A gist-based or OAuth proof could be added later as another certificate type.
- **GitHub only.** The key listing is GitHub's. Other hosts with the same kind of listing (GitLab has one) would need the directory URL made configurable per host. `CONCUREXT_KEY_DIRECTORY_URL` exists for GitHub Enterprise and tests.
- **Membership follows what each machine has fetched.** The daemon never runs `git fetch`. A removal takes effect on a machine once that machine has the commit on its default branch (and within about a minute after that). Until a member pulls, they keep wrapping for someone others have removed.
- **Removal is not retroactive.** A removed member keeps whatever they already received. They get nothing new.
- **Anyone with read access to the repo knows the team id.** They can connect to the relay, see that envelopes exist, and read the encrypted certificates (so they can learn which GitHub users are members, which the committed file tells them anyway). They cannot read state and are not treated as members.
- **An SSH key compromised on GitHub is a compromised member** until it is removed from the account and the cache expires.
- **If GitHub is unreachable**, cached key listings keep working. With no cache, unknown machines are not trusted, so nobody new is admitted until it is back.
- **The relay access token is no longer in an invite.** Clients read it from `CONCUREXT_RELAY_TOKEN`. Putting it in the committed file would make it a secret in the repo.
- Unchanged from ADR 0006: plain `ws://` needs TLS in front outside a trusted network, the relay keeps state in memory only, there is no metadata-only privacy mode, and two local clones of one origin share a channel.
