# Optional platform maintenance admission

This is an opt-in runtime foundation, not a machine shutdown or update service.
Ordinary desktop installations have no enabled maintenance barrier.

When `MIAOS_PLATFORM_ACTIVITY_SOCKET` and an absolute
`MIAOS_PLATFORM_MAINTENANCE_FILE` are supplied, the private activity socket also
accepts `POST /drain` and `POST /release`. Both accept only
`{"id":"<32 lowercase hexadecimal characters>"}`. Nothing is web-proxied.
The existing socket ownership and private-directory checks still apply.

Before drain, the host supervisor must persist a version-1 fence containing the
same id outside all restarted processes. It must own that directory and provide
read-only access to the runtime. The runtime never writes or removes the fence.
Drain arms admission synchronously before a fresh workload observation and only
succeeds when the observation is idle, all workload counts are zero, and no
accepted request lease remains. Busy or unknown observations refuse drain.
A valid fence on process startup keeps admission blocked after restart. Invalid
or unreadable startup fences also block admission. Release requires the exact
owner id and prior removal of the host fence; it has no automatic expiry.

Accepted gateway work holds a lease through connection setup and RPC completion.
Browser mutations hold one through a matching bridge response. HTTP responses
hold one until `finish`; closing the transport is not confirmed cancellation.
Issued gateway/browser operations that time out or lose their transport retain
an activity hold because remote work may still be running. Such holds prevent
maintenance but do not reject further ordinary work. Trusted startup safety
preparation still runs while admission is blocked; failure continues to prevent
gateway creation after release.

## Required integration before deployment

This draft does not implement the root supervisor, durable fence ownership and
mounts, complete ingress and job admission fencing, or update/stop orchestration.
It does not cover arbitrary application jobs, desktop input, terminal work or
all operating-system processes. Existing host guards must remain in force.

A supervisor must cover every runtime, reject unsupported runtimes, preserve
active work, and provide explicit recovery/reconciliation of abandoned request
holds before clearing them. Restarting an app solely to erase an unknown hold is
not reconciliation. Existing runtimes need a coordinated quiescent bootstrap;
a quiet snapshot alone does not permit an in-place update.

The focused tests exercise real private Unix HTTP, HTTP disconnect behavior,
actual gateway/controller/browser consumers, fenced startup and RPC timeout
protection. They are local source evidence, not packaged-app or live VM lifecycle
acceptance. Keep this change in draft until the complete integration, recovery UI
and actual sleep/wake acceptance pass.
