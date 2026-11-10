# Open questions

Questions that change what gets built and need a decision from the owner. Answer them here (with date) and move durable answers into an ADR.

1. **Open source or closed?** Plan assumes an open-source core (daemon, hooks, MCP) and a paid hosted relay. Decide before the M3 public alpha. Affects license choice and whether the repo goes public.
2. **Name.** Concurext was chosen and cleared on package registries, GitHub, domains and web search (2026-11-09). Still owed: a direct USPTO (and EUIPO if selling in Europe) search before spending money on branding. Claim the npm name, GitHub org and a domain when ready (see `research/naming.md`).
3. **Optional LLM summarizer for intents.** Off by default in v1. Is it worth an API key prompt in onboarding, or keep it fully LLM-free?
4. **Enforce mode default for protected modules.** Teams may want "never let two agents touch `billing/` at once" as a hard rule. Keep it opt-in per path?
5. **Cross-machine canary.** Requires moving code between machines, which conflicts with "metadata only". Leave out, or offer an explicit opt-in where the relay never sees plaintext?
6. **Pricing.** Per seat, per active agent, or flat per team? Decide in M4.
7. **Where does the relay run?** (raised 2026-11-10) The first relay slice works, but someone has to host it somewhere every teammate can reach. Options: one teammate runs it on their machine on a shared network, a small always-on host you control, or a hosted instance that Concurext operates. This decides whether TLS, persistence and a container image come next.
8. **Is an SSH key on GitHub an acceptable sign-in requirement?** (raised 2026-11-10) ADR 0007 replaced the invite model with GitHub identity proven by SSH signature. It needs no OAuth app and no trusted server, but everyone must have an SSH key on their GitHub account. If that is too much to ask of teammates, the alternative is a registered GitHub OAuth app (device flow) plus something that vouches for the result.
