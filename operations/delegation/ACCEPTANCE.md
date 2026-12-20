# Bounded app delegation executor pilot

The personal Mia backend starts this worker only when a private broker socket,
member credential and local owner are configured. Shared team instances cannot
start the worker. The worker removes its transport configuration from the
environment before model children are created. The Board keeps its existing
member identity.

## Acceptance criteria

- The broker binds the app, team, member, runtime, grant, revision and exact
  operation. An app cannot choose an identity, read a second owner's result or
  expand the approved mailbox, thread or recipients.
- Only a bounded Google thread read or draft creation can run. Draft creation
  requests just the thread ID and Message-ID metadata needed for the reply.
  Sending, arbitrary commands, agent fallback and credential export are unavailable.
- A disconnected or changed Google account, stale grant or expired budget must
  prevent the next provider action. A worker restart requires fresh consent.
- After recording draft intent, any failure to confirm durable success requires
  reconciliation. Retrying the same job must never create a second draft.
- Diagnostics must identify the failing worker stage without including mail,
  account data, credentials or exception text. Messages are limited to one per
  stage per minute.

## Request and effect checks

Each positive broker check must include the original context and authorization
and a matching `requestDigest`. Both sides hash the complete UTF-8 JSON request
with SHA-256 and compare lowercase hex. They sort object keys recursively using
JavaScript's default order and preserve array order. The request's
`connectionId` must equal the context's `grantId`. No extra context fields
are allowed. Checks cover initial admission, duplicate receipt lookup,
preparation, provider access and result release.

The Google connector rechecks the mailbox and revision after authentication
and verifies the local binding again after the final broker check. Time spent
waiting for those checks counts against the delegated deadline. A provider
timeout can only shorten the existing 30-second ceiling.

## Local retention and recovery

The private SQLite journal retains the job ID, binding hash and execution state
for the life of the profile to prevent replay. Successful drafts also retain
the provider draft ID and message ID. The executor reconstructs the thread ID
from a freshly revalidated request. An unresolved intent stays in place for
manual reconciliation. Compare the approved thread and intended draft with Gmail before starting a new intent. Do not clear a journal entry to retry. Unresolved intents remain until profile retirement.

The executor returns approved reads in memory to the broker. It stores no
mail bodies, headers, recipients, subject, snippet or thread IDs in the local
journal. A second claim for a read returns `idempotency_conflict` without
fetching mail again. The broker controls access to the original result and its
own retention period. On first open the worker migrates earlier journal rows
in a transaction with SQLite secure deletion enabled. The migration strips
mail content while preserving existing bindings, valid draft receipts and
outstanding intents. It cannot erase separate backups or snapshots.

## Local verification

The review pass used Node 22.22.3 and isolated Mia Lab state. Provider calls and
consent decisions used synthetic fixtures. Seven new regressions reproduced on
the original executor, and a separate connector test reproduced a profile
switch during authentication.

| Check | Result |
| --- | --- |
| `checks-delegation-executor` | 33 passed |
| `checks-multiplayer-backend` including Google and Board | 1,006 passed, 8 optional runtime checks skipped |
| Strict quick suites in a disposable copy | 244 passed, 1 optional Google Workspace fixture skipped |
| SDK broker to personal worker through a real Unix socket | Passed with simulated Gmail, including cross-owner denial, exact approval, duplicate write, receipt loss and revocation |
| Live Google, signed-in consent, installed package and deployment | Unverified |

Run `npm run lab -- run checks-delegation-executor` for the focused regressions.
The socket integration also requires the matching SDK broker checkout.
