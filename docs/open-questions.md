# Open questions

Questions that change what gets built and need a decision from the owner. Answer them here (with date) and move durable answers into an ADR.

1. **Open source or closed?** Plan assumes an open-source core (daemon, hooks, MCP) and a paid hosted relay. Decide before the M3 public alpha. Affects license choice and whether the repo goes public.
2. **Name.** Concurext was chosen and cleared on package registries, GitHub, domains and web search (2026-11-09). Still owed: a direct USPTO (and EUIPO if selling in Europe) search before spending money on branding. Claim the npm name, GitHub org and a domain when ready (see `research/naming.md`).
3. **Optional LLM summarizer for intents.** Off by default in v1. Is it worth an API key prompt in onboarding, or keep it fully LLM-free?
4. **Enforce mode default for protected modules.** Teams may want "never let two agents touch `billing/` at once" as a hard rule. Keep it opt-in per path?
5. **Cross-machine canary.** Requires moving code between machines, which conflicts with "metadata only". Leave out, or offer an explicit opt-in where the relay never sees plaintext?
6. **Pricing.** Per seat, per active agent, or flat per team? Decide in M4.
