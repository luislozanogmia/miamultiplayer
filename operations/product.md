# Mia Multiplayer — Product

## What it is

A desktop OS layer (Electron) that gives users an AI agent (Mia) with chat,
automations, browser control, Google Workspace integration, and bot creation.
Open-source core at github.com/luislozanogmia/miamultiplayer.

## Three ways of working — approved direction

Mia is one app with three ways of working. They differ in how much the AI
drives, like a car: you drive, assisted driving, the car drives. All three
show the same chats, bots, files and browser. Only what is drawn on screen
and how Mia talks change. Nothing is kept in a place only one of them knows.

| | App | Flow Tandem | Flow |
| --- | --- | --- | --- |
| Who drives | The person | The person, with Mia beside them | Mia |
| On screen | The normal app | The normal app, plus a small Flow Tandem card at the bottom of the sidebar | The stage only |
| Talking to Mia | Typing in her chat | Voice, hands-free, from anywhere in the app | Voice or the bar |
| How Mia answers | Text in her chat | She talks it through, like a call. One line in the card, the full text in her chat | One or two spoken lines, the rest laid out on the stage |
| Who speaks first | The person | Mia speaks up when something needs the person ("LinkedIn is done. Do you want us to send it?") | Mia shows it on the stage |
| Bots at work | The person opens each bot's chat | The same as the app. The person sees them in the sidebar and chats | Tiles on the stage |
| Who briefs the bots | The person | Either one ("you manage Disk Manager, I'll take LinkedIn") | Mia |
| A bot needs approval | The app's prompt | The app's prompt. A spoken yes answers that same prompt | A card on the stage |
| Cards from Mia and bots | No | No | Yes |
| Canvas and views | No | Only when asked, saved as a file | Yes, by default |
| Browser | The app's browser and tabs | The app's browser and tabs | Flow's own view of the same browser |
| Mia moving the app | No | Yes: Mia herself opens a chat, a bot or a web page, and is told when the app could not open it | Yes: Mia puts the chat of any bot, another chat or a web page on the stage. A bot with no chat yet gets one |
| Making a new bot | Mia drafts it in her chat, the person accepts the card | The same card, opened in Mia's chat in the app | The same draft, shown as a card on the stage |

### Why Flow Tandem

The person and Mia work at the same time, like two people at one desk. The
person can step in at any moment, take a bot over, or hand one to Mia. The
app is already on screen, so the person has every visual cue they need: which
bot is working, which one is done, which one needs them. Mia does not repeat
any of that on screen. Her job is to talk: say what finished, ask what to do
next, and act in the app on a spoken answer. She waits until the person stops
talking, and when several bots finish together she says it once.

### Why Flow

The person looks and decides. They are reading pages, comparing options and
choosing on the spot, and a voice talking over that gets in the way. So in
Flow Mia says one or two lines and puts the rest on the stage as views, cards
and pages.

Later, Flow can carry more sound for people who cannot rely on the screen.
That is an accessibility direction and is not being built now.

### Rules for building them

- One source. Messages, sends, live updates, approvals, the browser, bots and
  models come from the app's own code and data in all three. Drawing them
  differently is expected.
- One shared core for voice, Mia's turn, hand-offs to bots and stop. Flow is
  that core plus the stage. Flow Tandem is that core plus the card.
- One model choice. The model picked in one way of working is the model in
  the others.

## Browser multiplayer — approved direction and first MVP

The Mia app browser is the shared working surface: websites are the canvas. Later, Chrome extension participants and multiple humans may join; other native applications come later. First deliver one human collaborating with their personal Mia agent and multiple bots inside Mia's browser. Mia owns the overall goal, context, delegation, dependency tracking and synthesis; each bot owns one explicit tab and a bounded task. Named tab groups preserve related sites and working state. Bots work in parallel across tabs without stealing the human's view or typing focus. Activity, ownership, approvals, Stop and results remain visible. Adapt Mia Browser Use interactions to Mia's pinned Hermes runtime; smaller models handle suitable bounded tasks and validated scripts provide deterministic replay. Archived Canvas remains a demo reference, not the product architecture.

Implementation and acceptance are tracked in [browser-multiplayer-mvp.md](browser-multiplayer-mvp.md). This section records approved scope, not completed behavior.

## Linux browser sign-in — 0.2.17 review candidate

Installed Linux builds use the packaged desktop identity for Google browser
handoff. While a Google attempt is pending, users can copy its short-lived
sign-in link, retry Google, use email, or cancel. A missing or stalled browser
opener produces a visible recovery message. A new attempt invalidates the old
link; cancellation and expiry clear it. macOS and Windows retain their current
browser handoff. This candidate is not a published release.

## Bot creation in Mia chat — review candidate

Ask Mia to build a bot. If the request is vague, Mia uses a recent, explicit
description of what it should do or asks for one before drafting. Review or
edit the card, then choose **Accept**. A new
message dismisses an unsubmitted draft; only Accept starts creation.
After submission, **Check creation** recovers the same request if the response
is interrupted; **Open bot chat** retries opening an already-created bot's chat.
Creation cannot be cancelled once submitted. Drafts are local to the current
page and are not a durable draft history.

The visible catalog name is **Bot Marketplace**. This change does not relax
instruction-file approvals or establish per-bot filesystem isolation; that
permissions work remains separate.

## Claude subscription models — 0.2.17 review candidate

Sonnet 5.5 remains available. Haiku 5.5 joins the Claude model choices; the
`haiku` alias and saved Haiku 4.5 choices select it. Opus 5.5 replaces
Opus 5 and 4.8 in the picker; their saved choices migrate to 5.5.
The signed-in Claude account's live discovery still determines access.
Mia advertises a bounded 250K context budget for Haiku 5.5's long-context
route, consistent with the other offered Claude models. Live account inference remains a
candidate acceptance gate.

## Inference routing

### Current (Beta)

- **Mia Router** = OpenRouter as the backend. We provision a per-user OpenRouter
  API key via Lambda, restrict the model picker to DeepSeek V4.1 Flash only,
  and brand it as "Mia Router." OpenRouter load-balances across upstream
  providers (Relace, Wafer, etc.).

### Next

- **Direct to DeepSeek.** Drop OpenRouter and route directly to DeepSeek's API
  (`api.deepseek.com`). We handle the routing ourselves. Reasons:
  - Cut out the middleman markup — DeepSeek direct pricing is cheaper.
  - Full control over routing, rate limits, and failover.
  - No dependency on OpenRouter's availability or provider selection.
  - Can negotiate volume pricing directly with DeepSeek.
- Still brand as "Mia Router" in the UI — users don't need to know the backend changed.
- Requires: DeepSeek API key management in Lambda, update Hermes provider from
  `openrouter` to `deepseek`, update model allowlist to DeepSeek's native model IDs.

## Model strategy

- Beta: DeepSeek V4.1 Flash only (cheapest reasoning model, ~$0.15/M in, $0.60/M out).
- Future: add model tiers (free tier = Flash, paid tier = unlocks Claude/GPT).

## Todo — approved, not started

- **Model family picker: provider list on back.** DONE 2026-09-19. The
  back screen lists all five setup providers; connected rows selectable,
  unconnected rows get a Connect pill into the real setup flow. Caveat:
  Claude and Gemini have no CLI-subscription harness today (only
  openai-codex and xai-oauth exist), so their Connect goes through the
  generic API-key card, captioned honestly. Decision (2026-09-19): this
  stays API-key-only — neither Anthropic nor Google permits third-party
  apps like Mia to ride their consumer CLI subscriptions.

## Roadmap — P1 (approved, not started)

- **Hold-to-talk dictation (whisper.cpp, MIT).** Muse-style "hold a key and
  talk" voice input. Engine: whisper.cpp via `nodejs-whisper` (both MIT, as
  are OpenAI's Whisper weights — clean license chain, attribution via a
  NOTICE file only). UX built in-house in Electron (`globalShortcut` +
  hold/release), cross-platform; OpenSuperWhisper (MIT, Swift/macOS-only)
  is UX inspiration, not a dependency. Status (2026-10-26): composer mic button is live; every build ships the pinned `whisper-cli` and the model downloads once at runtime (`backend/speech.js`); the hold-to-talk global shortcut is still open.

- **Post-alpha: delegate agent-runtime primitives to Hermes.** This is P1
  architectural cleanup after the alpha, not an alpha launch blocker. Mia
  continues to own context engineering, prompt engineering and the multiplayer
  product layer; it should stop maintaining parallel implementations of
  primitives that Hermes now provides. When a required primitive is missing or
  incomplete, prefer fixing or proposing it upstream in Hermes so the wider
  ecosystem benefits instead of creating a permanent Mia-only harness.

  **Delegate to Hermes:**
  - One persistent, resumable Hermes session for each bot-and-conversation
    pairing, including native transcript persistence and recovery across Mia or
    Hermes restarts.
  - Context-window accounting, automatic compaction/compression, summaries,
    compression lineage and context-overflow recovery. Remove Mia's local
    message windows and full-transcript replay during ordinary turns.
  - The reasoning and tool-execution loop, including tool-call state,
    continuation, runtime retries and completion detection. Mia must not grow a
    second agent loop around Hermes.
  - Agent memory, session search and Hermes-native background review where the
    product policy enables them. Do not build a separate Mia memory primitive.
  - Native progress, reasoning, tool and terminal events; interruption; usage
    reporting; and terminal success/failure state. Mia should translate these
    events for its UI rather than infer equivalent state independently.
  - Model/provider selection and per-session runtime configuration, including
    correct behavior when a user changes the selected model.
  - Cron execution, scheduling state and run lifecycle. Mia owns automation
    setup and delivery UX, but does not implement a competing scheduler.
  - Artifact generation and Hermes artifact descriptors. Mia retains the
    security boundary for validating, storing, previewing and authorizing
    access to those artifacts.
  - Hermes-native error and recovery contracts. Mia may convert them into safe,
    useful product messages but should not recreate the underlying recovery
    machinery.
  - Replace Mia's estimated token/output controls with native Hermes limits and
    usage signals when available. Keep only deliberate outer safety boundaries,
    such as a final wall-clock watchdog and the user's Stop control.

  **Keep in Mia:**
  - Bot purpose, identity, persona, task framing and other prompt engineering.
  - Context engineering: deciding which people, bots, room events, permissions,
    connected resources and current product state are relevant to a turn.
  - The canonical multiplayer product record: users, bots, rooms, memberships,
    messages, threads, mentions, routing, presence and shared-browser actors.
  - A thin session adapter mapping a Mia bot-and-conversation pair to its Hermes
    session plus the last synchronized Mia event sequence. Because a bot may
    miss intervening events in a multiplayer room, send only unseen events in
    order before the current instruction; do not replay the whole room.
  - Authentication, authorization, connector ownership, credential isolation,
    tool/profile policy, attachment and artifact validation, and all other
    product security boundaries.
  - Automation authoring, permissions, status and result delivery; durable and
    idempotent dispatch; Stop/restart controls; and presentation of Hermes
    events and results in the Mia UI.

  **No-loss migration gates:**
  - Introduce the persistent-session path behind a reversible switch. Seed an
    existing Mia conversation once, then persist both the Hermes session ID and
    the last synchronized Mia event sequence.
  - If Hermes state is missing or cannot resume, create a replacement session
    from Mia's canonical history and advance the synchronization cursor only
    after Hermes accepts the seed or delta.
  - Prove long-conversation compaction retains the latest instruction and bot
    identity without Mia-managed truncation or ordinary-turn transcript replay.
  - Prove cold start, backend restart, Hermes restart, compression continuation
    and model changes resume the same logical conversation without lost or
    duplicated messages.
  - Prove multiplayer catch-up sends every unseen human/bot event exactly once,
    in sequence, while preserving mention and thread routing semantics.
  - Prove Stop interrupts the matching Hermes session and that stale work cannot
    write a reply after a conversation restart, deletion or user revocation.
  - Prove browser and connected-app tools retain their permission boundaries;
    generated artifacts retain ownership, integrity and preview protections;
    and no credentials enter prompts or transcripts.
  - Prove interactive bot work and scheduled automations retain model choice,
    progress, failure reporting, artifacts and exactly-once result delivery.
  - Keep the current replay path as a temporary recovery fallback until these
    gates pass in integrated tests and dogfooding. Remove it—along with obsolete
    context windows, prompt reconstruction and duplicate runtime controls—only
    after parity is demonstrated.

## Roadmap — P2 (approved, after P1)

- **Sidebar tool pins: icons and logic pass.** Revisit the pinned-tool
  glyphs (e.g. a "your bots" reading for the bot pin instead of the
  create-a-bot robot) and the open/close logic of the tools they trigger,
  so every pin reads clearly and toggles predictably.

## Roadmap — P3 (future, not scheduled)

- **Mia runs the whole app: copilot and driver.** Mia can do anything a human
  can do in Mia, except specific approvals we decide she cannot handle. That
  means she manages the app "in the backend": bots, tab groups and tabs,
  automations, and settings. Two modes:
  - *Mia as copilot* — today's right panel. The person drives; Mia helps.
  - *Mia as driver* — an immersive mode. The person talks or writes to Mia,
    and Mia operates the whole app: she creates and directs bots, runs and
    changes automations, and works across every tab and group at once.

  Building blocks, agreed 2026-10-22:
  - *Multi-bot automations.* A browser work plan that went well becomes a
    scheduled automation through a "Make this an automation" suggestion after
    the run (or by asking Mia in chat). Example: every weekday at 8am the
    Research bot reads the news, the Finance bot checks the sheet, and Mia
    writes one summary. Mia orchestrates these for now; "horizontal" bots that
    own an end-to-end process come later.
  - *Mia handles "needs you" first.* When a bot gets stuck, Mia fixes what she
    can (stale page, retry, a detail she already knows). Only real decisions
    and approvals reach the person, with her explanation attached.
  - *Mia is the companion when no group is selected.* A selected group's bot
    manages that group; with no group selected, Mia manages all tabs and all
    bots and hands multi-step tasks to bots. If the same kind of one-off
    request comes up three times, she suggests a bot and automation for it.
    This likely needs a stronger model for Mia (e.g. DeepSeek Pro on the Mia
    Router or equivalent).
  - *Mia sees and manages every bot's automations from chat* ("what's running,
    what failed this week, pause Finance's job"). Every change still goes
    through the person.
  - *Mia is the second brain.* When one bot works out a reliable way to do
    something, Mia keeps it and hands it to whichever bot needs it next. Bots
    still never talk to each other directly.

- **Deprecate and remove Agent Bench.** Agent Bench is a legacy MiaOS surface,
  not part of Mia Multiplayer's product direction. Remove its route, modal,
  department controls and `guessDepartmentsFor` heuristics after confirming
  that bot creation, editing, testing and deletion all have supported homes in
  the chat-native bot flows. Do not invest in preserving Bench-only behavior.
- **MiaOS-era leftovers sweep.** The compact bot editor's DEPARTMENTS picker
  became a read-only WORKPLACES label on 2026-09-20. Audit the skills editor
  and remaining supported surfaces for other MiaOS-only concepts, then remove
  or rename them where they do not belong in Multiplayer.
- **Descriptive, editable conversation titles.** Generate a useful title from
  each conversation's content, let the user rename it, and show that title in
  History so multiple conversations with the same bot remain distinguishable.
- **Website and app bookmarks.** Extend bookmarks beyond conversations so
  users can save and return to websites and apps from Mia.
- **Agent omnipresence.** Many small watcher bots check one thing each (an
  inbox, a payment, a page, a build) and do nothing but notice. When something
  changes they notify one main agent, which decides what it means and what to
  do, and passes to Mia only what needs the person. The main agent settles
  routine cases from the person's earlier decisions; the rest reach the person
  as a decision card with three short options plus "write your own". Watchers
  stay cheap and step-by-step, with reasoning only in the main agent. They are
  checked on a steady loop (every few minutes by day, longer at night) and
  their instructions improve from what the main agent finds and from the
  person's feedback.
  Where this goes: the agent becomes an extension of the person, with that
  person's memory, decisions and access, and it forks copies of itself for
  parallel work. The levels above it are the company's people, whose agents
  work together through the Hub. Users still think in SaaS terms today, so the
  surface stays familiar for now: named bots by job, one chat with Mia, and a
  needs-you inbox. The pieces underneath (a bot registry with status, a
  decision log, Mia's check-in loop, the three-option decision card in Flow)
  are useful today and are the base for this later.

The remaining P3 items are sourced from a Sept 2026 competitive scan of Meta's
Muse agent and Alexandr Wang's public product commentary.

- **Approval gating for autonomous bots.** Extend the existing
  `agent_permissions` model with an "ask first" tier between denied and
  auto-approved: approvals scoped one-time, per-session, per-task, or
  time-bounded, evaluated at action time for connector and browser-mode
  actions (Muse's "Sentinel" pattern). Hermes auto-approve already covers the
  static grant half; this adds the runtime half.
- **Self-healing harness.** Instead of plain in-app bug reporting: when Mia
  detects a bug (error, failed automation, crash), it asks the user "want me
  to fix this?" On yes, a dedicated fixer account — running a stronger model
  on high reasoning — takes the bug report and fixes it with its own harness,
  then verifies. Turns every user into a contributor without leaving the app.
- **Fine-grained, time-boxed automations.** Beyond the current
  interval/daily/weekly/monthly cadences: narrow ad-hoc watches like "monitor
  X tomorrow between 2-4pm and act when it changes."
- **Credential isolation broker.** Connector secrets stored via Electron
  `safeStorage` (Keychain / DPAPI / libsecret — native on all three
  platforms, not implemented today). Bots reference credentials by name only;
  the backend injects values in-process at call time. Product-izes the repo's
  existing no-secrets contract.
