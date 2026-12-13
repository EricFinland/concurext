# Security

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** (a GitHub security advisory). Do not open a public issue for anything exploitable.

Include what an attacker controls, what they gain, and steps or a test that shows it. You will get a reply as soon as the report has been read, and credit in the advisory if you want it.

## Scope

Concurext puts text from one agent's session into another agent's context, and on teams it moves data between machines. Reports in these areas are especially welcome:

- **The injection boundary.** Any peer-originated string (intent, symbol names, contract text, file paths, branch names) that can escape its field in a notice, start a line of its own, or read as an instruction to the receiving agent. See [ADR 0005](docs/decisions/0005-peer-notices-are-data.md) and `src/notices/`.
- **The hook shim.** Anything that makes the shim block, slow, crash visibly, or exit with a non-zero code inside an agent.
- **The local daemon.** It listens on 127.0.0.1 with a bearer token stored in `~/.concurext/daemon.json`. Ways for another local user or a web page to reach it count.
- **Team trust.** Joining a team without being on the member list of its default branch, impersonating a GitHub user, reading a snapshot not wrapped for you, replaying or altering envelopes, or a removed member reading anything new. See [ADR 0007](docs/decisions/0007-github-identity-and-repo-roster.md).
- **Relay trust.** The relay is assumed to be run by someone you do not fully trust. Anything a relay operator can learn beyond what [docs/self-hosting-relay.md](docs/self-hosting-relay.md) lists, or any way for a relay to forge or modify state, is in scope.

Out of scope: denial of service against a relay you can already reach without a token, and anything that needs an attacker who already controls your user account.

## Supported versions

Only the latest commit on the default branch is supported while Concurext is pre-1.0.
