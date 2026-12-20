# Optional Linux maintenance admission

A platform supervisor can stop accepting work before a maintenance operation.
An ordinary desktop installation without the activity socket keeps its normal
behavior. Mia never requests a machine stop.

## Supervisor contract

Set `MIAOS_PLATFORM_ACTIVITY_SOCKET` to a private socket in a directory owned
by the runtime user with mode 0700. Its only endpoint is `GET /activity`.
Neither that user nor the host can send drain or release commands over HTTP.

The socket path and permissions only provide local access control. Another
process with the same UID can replace the pathname. For **every** report the
host must check the connected socket's Linux `SO_PEERCRED` against the expected
backend process before reading a response. Match that process to the unique
backend TCP listener in the expected namespace, trusted executable and
supervisor launch lineage. Recheck the identity across the observation to
exclude PID reuse or a restart. The SDK front requires its own equivalent
identity check. Treat an unsupported check, a mismatch or a transition as
unknown, keep the VM awake and never proceed based on a pathname alone.

Set `MIAOS_PLATFORM_MAINTENANCE_FILE` to
`/etc/mia-platform/control/maintenance.json`. The supervisor must mount the
whole control directory read-only into the runtime so atomic file replacements
stay visible. The directories from root to the mount must belong to root and
deny group and other writes. The supervisor writes regular root-owned files
without links, with mode 0644 and at most 4 KiB. The host must keep runtime
processes unprivileged and unable to remount this directory.

1. Check for a fresh idle report from every expected runtime, a clear host
   and idle ingress. Admission must report supported, open, certain and a
   null ID. A missing or untrusted mount gives HTTP 503 and unknown activity.
2. Persist a version-1 fence with a unique 32-character lowercase hexadecimal
   `id`. Probe every runtime again. Mia arms the barrier before observing
   workload in the same event-loop turn. An accepted operation that is still
   busy prevents drain. The supervisor must see fresh idle reports, zero
   counters, blocked admission and its own ID everywhere before proceeding.
   Recheck host, policy, identity and ingress. A missing or ambiguous result
   cannot authorize maintenance.
3. For cancellation or verified recovery, remove only the owned fence under
   the host's transaction lock. Probe again and require confirmed open
   admission for every runtime. A fence survives runtime restart. A malformed
   or replaced control file cannot time out into permission to proceed.

## Work and recovery

Gateway calls, browser mutations, HTTP handlers and delegated jobs acquire
leases. A lost transport can leave the actual work running. A disconnected
response or ambiguous RPC timeout therefore keeps the machine awake.
Ordinary prerequisites require open admission. On fenced startup, only the
controller's one-shot `prepareScheduledRunsAtStartup()` can bypass this check.
It accepts no callback or options and calls only `cron-sync.prepareScheduledRuns`
to install guards and plugins and pause unapproved jobs. It cannot create a
gateway or dispatch a new turn. The controller counts the operation as pending
until it settles. If preparation fails with active jobs or an unknown registry,
the gateway stays blocked.

For an abandoned lease, suspend automatic maintenance on that machine,
identify the operation using the host journal and runtime records, and
verify with the owner that no provider action, process, job or connection
is still executing. If the outcome remains unknown keep the hold. Only
after confirming quiescence and reconciling side effects may the operator
perform a controlled runtime restart. Recheck the journal, admission,
workload and ingress before restarting the full idle interval. Never
restart to erase an uninvestigated hold.

## Acceptance

The Lab suites `checks-machines-idle` and `sdk-maintenance-roundtrip` cover
private Unix HTTP, malformed controls, restart, disconnection, delegation,
and the SDK collector. The mount tests use fixtures. They do not establish
installed mount integrity or an actual sleep and wake cycle. The host must
also cover application jobs, OS activity, terminals, dependency consumers
and all other work outside Mia before enabling automatic sleep.
