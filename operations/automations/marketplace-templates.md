# Marketplace automation templates

Company marketplace bots can carry reusable automations and their referenced
scripts, alongside instructions and skills. A copy installs in the recipient's
Mia. It uses that person's chosen model and their own connected accounts.
This is template distribution, not a hosted execution service or an app-specific
LinkedIn integration. Existing cron and script-step execution remain unchanged.

## Publish and install

Publishing a local bot bundles its automation templates and only the regular
files named by `run: scripts/example.py` steps. The company definition versions
`automations` and `automationFiles: [{path, body}]` together. The Hub must support
these fields before clients publish them; deploy the companion Hub change first.
Older definitions without these fields continue to install as before.

Every imported automation starts disabled. Publisher model/provider choices,
permissions, cookies, delivery targets, script pins, checkpoints and run history
are excluded. Templates may contain ordinary instructions; authors must review
instructions and script source before sharing. Scripts must use the recipient's
own connections instead of embedding account values.

The recipient reviews the bot and connects the needed apps/browser session in
their Mia, then enables its schedule through the existing Automations screen.
Existing connected-app approval gates apply; installing is not approval to run.
SHA-256 pins are computed from installed script files, never accepted from a
publisher. A script changed after pinning is refused by the script-step runtime.

## Update behavior

A company update replaces managed templates and pauses them when their portable
package changes. It preserves personal model choices, local history and unrelated
personal automations. Replaying an identical package preserves owner enablement.
Removing a managed template removes its schedule through the existing scheduler
reconciler. Removed template fields are cleared, not inherited.

Script files install with the bot package and roll back on filesystem or SQLite
failure. Existing files are overwritten only when their contents still match the
last installed hash. Local edits, unowned files and symlink paths block the
update. Retired script files are retained without active template references;
updates never remove personal files. Review a local conflict before retrying.

## Portable contract

At most 10 templates, with unique IDs up to 80 characters, and at most 20 steps
of 500 characters each. Portable fields are `id`, `name`, `prompt`, `goal`,
`output`, `frequency`, `intervalMinutes`, `time`, `day`, `weekdaysOnly`,
`utcOffsetMinutes`, `timezone`, and `steps`. Transport forces `enabled: false`.

Script paths must be below `scripts/`, with safe relative segments, at most five
segments and 200 characters, ending in `.sh`, `.py`, `.js` or `.mjs`. No arguments,
traversal, hidden segments, reserved device names or case-colliding paths. Only
referenced scripts are allowed: up to 50 files, 256 KiB each, 1 MiB total.

The bot API receives this transient import field (not retained in SQLite):

```json
{
  "automationPackage": {
    "automations": [{
      "id": "daily-check",
      "name": "Daily check",
      "frequency": "daily",
      "time": "09:00",
      "steps": ["run: scripts/check.py"]
    }],
    "automationFiles": [{"path": "scripts/check.py", "body": "print('checked')\n"}]
  }
}
```

Updates require the current `expectedInstructionsRevision`, even when only the
package changes. Stable managed IDs prevent duplicates across version updates.
Template ownership metadata is server-owned at the HTTP boundary.

## Verification boundary

Source tests cover transport, paused installation, actual local HTTP and SQLite
persistence, script pinning, update/removal, local conflicts and rollback. A PR
is not deployment evidence. Signed-in company marketplace installation, provider
setup and scheduled execution must be accepted on the deployed version before
claiming this runs for a team member. No credentials or browser sessions are
provisioned by this feature.
