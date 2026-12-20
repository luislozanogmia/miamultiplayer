# Bounded app delegation executor pilot

Target: personal Mia backend, opt-in separate machine broker Unix socket. No deployment, live Google access or grants.

Frozen acceptance before implementation: generic operation dispatch through trusted worker transport only; two owners isolated; app-chosen identity ignored/rejected; current grant and provider revision rechecked before effect; only bounded Google thread-read/draft adapters (no send/agent fallback); durable effect intent prevents blind uncertain write retry; worker startup inactive without explicit socket/member identity; no credential inheritance to model children. Tests exercise success, revoke/revision/duplicate/ambiguous paths and connector allowlists. Live broker/provider acceptance remains unverified.

Implementation evidence: the private worker advertises a boot-generation nonce; broker authorization must match that nonce and the actual verified Google mailbox. Every new provider boundary revalidates broker context, owner-bound account revision, and remaining time. Process/HTTP provider timeouts can only tighten the existing 30-second ceiling. A timed-out write remains uncertain and requires manual reconciliation; stopping a request cannot prove a provider did not create a draft. Journal state is owner-private and contains hashed request bindings, not raw draft inputs. No send or agent execution is registered.

Local Node 22.21.1 verification:

| Gate | Result |
| --- | --- |
| Bounded executor negative paths, duplicate and uncertain writes | 20 passed |
| Existing Multiplayer backend (including Google connector and Board activity) | 1,006 passed; 8 skipped |
| Required quick suites | 241 passed; 4 skipped |
| Mia Lab registration | 375 files registered exactly once |
| Changed JavaScript syntax and whitespace | Passed |
| Live Google provider / deployment / real consent | Unverified; not authorized for this PR lane |

Locked dependencies were installed only into this isolated worktree; package locks are unchanged. A worker restart changes its generation and requires renewed consent. The generic capability catalog and dispatch are extensible, but this first executor intentionally registers only approved thread reads and draft creation. Arbitrary agents, terminal commands, mail sending and credential export are unavailable.

Final deadline regression: owner-bound connector authentication/profile verification consumes the optional delegated timeout; elapsed monotonic time is deducted immediately before provider launch. A delayed status check cannot start a draft after expiry. Final focused executor: 20 passed; owning backend: 1,006 passed, 8 skipped.
