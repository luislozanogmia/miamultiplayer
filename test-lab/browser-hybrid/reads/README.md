# Mia incremental read adapter

Private Electron host package for the Multiplayer lab. The two browser scripts in vendor are unchanged from [Mia Browser Use #6](https://github.com/luislozanogmia/mia-browser-use/tree/4932471e8a43734a22e89349eabfabb7e02de6cf/extension), with the upstream MIT license. The host owns actor resolution, workspace and tab checks, script execution deadlines and the existing full read. Use one adapter per browser instance. No additional listener, extension installation or model dependency is needed.

## SDK integration contract

Use the existing browser protocol. The lab adds the optional capability below. The host supplies verified caller identity. The SDK never chooses an actor by passing a page-controlled ID.

1. Check status for `read_changes_v1`. Keep full reads as the default. Without that capability, report unsupported incremental reads and offer an explicit full read.
2. Send `read` with an explicit numeric tab ID, a stable selector and a limit. For example, send `{"mode":"changes","tab_id":1,"selector":"#updates","max_chars":100000}` on a lab page.
3. Preserve the returned `baseline_id` and `version` per session, tab, selector and limit. Send both on the next request. On reset, replace the cached view with additions. On changes, apply removals, additions and edits by ID, then positions in order. A removal means the record left the observed region. On no_changes retain the prior view. After an error keep the last good cursor.
4. The first incremental response includes metadata and may cost more than a full read. The savings apply to serialized responses on repeated polls. DOM extraction still runs in Chromium. This does not reduce pixel traffic or establish a token billing rate.

Run `npm pack --ignore-scripts` in this directory to prepare a private archive. The parent lab runs from that archive. The adapter is host code, not an SDK for direct use in an untrusted web page. Distributing this capability requires a separately reviewed desktop host change, client support in each SDK and installed builds for each target platform. No SDK, public package or installer is published by this lab.
