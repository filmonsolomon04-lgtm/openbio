# OpenBio touched files

## Upstream files modified (88)

| File | Why |
| --- | --- |
| `packages/app/index.html` | Loads the local Source Serif 4 assets, uses the paper-white initial canvas, and keeps the OpenBio title. |
| `packages/app/src/index.css` | Imports the dedicated OpenBio theme stylesheet once, after upstream styles. |
| `packages/app/src/i18n/en.ts` | Added `openbio.*` copy keys (including the Phase 1 workflow hub, model badge, WP2 Plan mode label/placeholder/New plan/tag, and WP3 handoff button/prefix/summary keys), folder-picker copy, and changed remaining user-facing English **OpenCode** labels to **OpenBio**. |
| `packages/app/src/i18n/desktop-native.ts` | Desktop menu, recovery, and WSL user-facing labels now say **OpenBio**. |
| `packages/app/src/i18n/*.ts` (61 locale files) | Added the `openbio.*` keys, including the M5 Phase 1 workflow, model-badge, WP2 Plan mode keys, and WP3 handoff keys, to every non-English locale so the i18n parity `test:unit` check passes. |
| `packages/app/src/components/windows-app-menu.tsx` | Windows app-menu heading uses the OpenBio brand string. |
| `packages/app/src/desktop-menu.ts` | Removed the Help menu containing external docs, Discord, GitHub feedback, and bug-report links. |
| `packages/app/src/desktop-menu.test.ts` | Updated the export-logs expectation to one entry now that the Help menu is removed, fixing the desktop-menu `test:unit` check. |
| `packages/app/src/components/directory-picker.tsx` | Routes server directory selection to the new OpenBio two-pane folder browser instead of the legacy path-search modal. |
| `packages/app/src/components/prompt-input-v2.tsx` | Mounts the three-mode Agent/Plan/Chat toggle above the v2 prompt input, exposes the active mode for theme styling, provides mode-specific placeholders, applies queued OpenBio handoff prefills with focus but no auto-submit, renders the active Virtual Team consult chip above the prompt box, registers consult activation/focus handling, prepares Plan consult prompts for `director` routing, and replaces the raw model name with a warm brass `OpenBio` pill badge while keeping model routing. |
| `packages/app/src/components/prompt-input/submit.ts` | Adds an optional submission preparation hook so OpenBio Plan consults can prepend the Virtual Team routing preamble and route the request to `director` without changing the normal Plan/Agent/Chat submission paths. |
| `packages/app/src/components/titlebar.tsx` | Removes the centered base-tab Home button and header wordmark; adds the expand-rail control shown only while the rail is collapsed; mounts the OpenBio `Team` top-bar toggle with mini avatar stack and the collapsible right-side Virtual Team drawer. |
| `packages/app/src/components/settings-v2/general.tsx` | Removed the new-layout transition toggle/notice; kept the file-tree/search/status display controls. |
| `packages/app/src/context/layout.tsx` | Deterministic vivid avatar palette helpers for projects without an explicit icon color. |
| `packages/app/src/context/tabs.tsx` | Adds `replaceSessionTab` so Agent/Chat switching replaces the current session tab instead of adding a second tab. |
| `packages/app/src/pages/home.tsx` | Replaces the centered Home/base tab with a `/` landing redirect into the active project's workspace, plus a clean Open-project empty state. |
| `packages/app/src/pages/home/home-sessions-view.tsx` | Marks the sticky Home session header and group headers so they reuse the fixed hero gradient instead of painting flat opaque strips over it, and adds the monospace recent-session timestamp. |
| `packages/app/src/pages/layout-new.tsx` | Hosts the full-height `OpenBioRail` beside the white right pane and persists the rail open/collapsed state. |
| `packages/app/src/pages/layout.tsx` | Adds the two-tone OpenBio wordmark to the top of the expanded left sidebar panel. |
| `packages/app/src/pages/layout/sidebar-items.tsx` | Sidebar project avatars receive the project seed for vivid fallback colors. |
| `packages/app/src/app.tsx` | Adds the new-layout `/history` route rendering `OpenBioHistoryView` while keeping existing home, draft, and session routes intact. |
| `packages/app/src/pages/home/home-sessions-controller.tsx` | Adds an optional `allProjects` mode so the full-width History view reuses the existing indexed session store across every project instead of being limited to the selected project. |
| `packages/app/src/pages/new-session/new-session-view.tsx` | Keeps the full-bleed program header band with project monogram and serif title, whisper-border prompt card, and project selector; replaces the removed 6-function workflow hub and Recent Sessions panel with the `VirtualTeamHome` centerpiece. |
| `packages/app/src/pages/new-session/new-session-workspace-controller.ts` | Keeps the landing program header rendering for non-git workspaces, so folders without a repository still show the header title and workflow band. |
| `packages/app/src/pages/session/timeline/message-timeline.tsx` | Shows the small brass `chat` tag on messages in the Chat session and the `plan · read-only` tag on messages in the Plan session; adds WP3 `Send to Agent →` on Plan assistant messages and `Review in Plan →` on Agent assistant messages while keeping Chat free of handoff actions; VT1.3 parses and hides raw Virtual Team consult preambles in user bubbles behind clean recipient badges, renders Elena/Virtual Team assistant headers and delegated specialist task cards, and resolves handoff direction from plan-family agent identity. |
| `packages/app/src/utils/server-compat.ts` | The v1 `api.session.create` path forwards the requested agent, so a new chat session is created for the `chat` agent instead of an agentless session. |
| `packages/ui/src/v2/components/project-avatar-v2.tsx` | Derives a vivid deterministic avatar variant from the project fallback name when no icon color is set. |
| `packages/app/e2e/regression/project-picker-recent-search.spec.ts` | Updated the recent-project search regression coverage for the new Recent place in the two-pane picker. |

## New files inside `packages/app`

| File | Why |
| --- | --- |
| `packages/app/src/openbio-theme.css` | Zahai Labs palette and editorial tokens, Source Serif 4 headings, system-sans tabular timestamps, deep-gradient left rail beside a crisp `#ffffff` workspace, full-bleed gradient header band, whisper-border prompt card, Plan slate-teal mode pill/border/tag, WP3 handoff action and Pull Agent summary styling, 6-function workflow cards, brass Chat and navy Agent contrast, opaque menu/dialog/picker surfaces, Virtual Team top-bar toggle, collapsible right drawer, local avatar framing, active consult chip, consult recipient badges, Elena/Virtual Team assistant header strips, collapsible specialist consultation cards, and CSS hiding for dev/debug/community/settings clutter. |
| `packages/app/src/components/openbio-project-picker.tsx` | Desktop-style two-pane project browser: Places sidebar, Recent/Projects/Home/Desktop/Documents/Downloads, breadcrumbs, Up, search, hidden-folder toggle, single-click selection, double-click navigation, keyboard handling, and Select. |
| `packages/app/src/components/openbio-rail.tsx` | Full-height dark-gradient left rail: Sun & Mountain brand mark with the two-tone wordmark, collapse control, `+ New session`, active `History` navigation item, `Open project` (two-pane picker), Projects list with vivid project badges near the top, and Settings pinned at the bottom; removes the static Recents list. |
| `packages/app/src/components/openbio-project-picker.css` | Layout and interaction styling for the two-pane project browser. |
| `packages/app/e2e/openbio/project-picker.spec.ts` | Playwright coverage for the Places sidebar, hidden dot-folders, search, double-click navigation, Up, Select/open, vivid avatar variants, the full-height rail with no static Recents, the project landing header, History navigation with readable `tabular-nums` rows, and location-aware project metadata for the opened folder so the rail row is deterministic. |
| `packages/app/e2e/openbio/non-git-header.spec.ts` | Playwright coverage that a non-git workspace still renders the landing header title and workflow band. |
| `packages/app/public/assets/source-serif-4-400.ttf` | Locally bundled Source Serif 4 regular weight; avoids external font requests in the isolated build. |
| `packages/app/public/assets/source-serif-4-600.ttf` | Locally bundled Source Serif 4 semibold weight. |
| `packages/app/src/openbio/pair.ts` | Per-project three-mode Agent/Plan/Chat session trio persisted at `openbio.pair.<projectID>`, backward-compatible per-session pair links at `openbio.pairlinks.<projectID>`, stale-session verification, plan-locked session creation, reuse, New chat/New plan behavior, draft-local mode so `/new-session` stays a fresh empty conversation, queued prompt prefills for Plan/Agent handoff transitions, Virtual Team consult scope/agent alignment (`director` only in Plan while a consult is active), and VT1.3 plan-family classification with fresh-pair isolation: unlinked new Agent sessions reset the active pair to `{ agent }` with no inherited `chat`/`plan`, `director`/specialist sessions resolve as Plan and adopt/sanitize only the Plan slot without overwriting Agent pairing, and stale links are repaired. A new session starts its own trio and never inherits older Agent, Plan, or Chat partners. |
| `packages/app/src/openbio/virtual-team.ts` | VT1.2/VT1.3 typed 11-role Virtual Team registry (`director`, 7 core specialists, 2 review bench specialists, `ectd-publisher` utility) with exact agent IDs, group/lookup helpers, `isVirtualTeamAgent`/`isPlanFamilyAgent`, consult normalization, active consult/chip/recipient labels, collaborative-first director and explicit-specialist routing preambles, `parseVirtualTeamConsultMessage` preamble stripping, and optional local `photoSrc` override metadata. |
| `packages/app/src/openbio/virtual-team-avatar.tsx` | Locally rendered inline SVG portraits for the 10 human personas plus the eCTD Publisher document/grid utility icon; only renders a custom local `photoSrc` image after it loads cleanly, otherwise falls back inline with zero external requests. |
| `packages/app/src/openbio/virtual-team-state.ts` | Per-project persisted Virtual Team consult state (`null`, `director`, or `specialists` IDs), shared multi-select selection synced between the Home centerpiece and right-side drawer, drawer open/close state, consult activator registration, and pending prompt focus signaling shared between the titlebar drawer, Home centerpiece, and prompt composer. |
| `packages/app/src/openbio/virtual-team-drawer.tsx` | Top-bar `Team` toggle with overlapping mini avatar stack and active indicator; collapsible right-side Virtual Team drawer with Project Lead featured card + Brief Elena, Core Team 7 cards, Review Bench 2 cards, Publishing Utility row, shared multi-select checkboxes, sticky `Consult Selected (N)` / Clear footer, Escape close, and the active consult chip with clear action. |
| `packages/app/src/openbio/virtual-team-home.tsx` | VT1.5 New Session `Your Virtual Team` centerpiece replacing generic workflows and Recent Sessions: Elena featured lead banner with `Brief Elena`, compact 3×3 specialist grid with local portraits, focus text, review-bench tags, shared multi-select checkboxes, and `N selected` / `Consult Selected (N)` / Clear action bar routing through Plan mode. |
| `packages/app/src/openbio/session-history-view.tsx` | VT1.5 full-width light History screen with live `Search sessions…`, `All projects` / `Current project` scope pills, Today / Yesterday / Older groups, project monogram badges, full untruncated titles, project names, tabular timestamps, clear-search empty state, and cross-project session opening. |
| `packages/app/src/openbio/history-utils.ts` | Pure History helpers: local-calendar `Today` / `Yesterday` / `Older` grouping with newest-first sorting and empty-group omission, case-insensitive title/project-name search, and All projects vs Current project scope filtering. |
| `packages/app/src/openbio/history-utils.test.ts` | Unit coverage for date grouping/order, empty-group omission, live title/project-name search, and current-vs-all project scope filtering. |
| `packages/app/src/openbio/virtual-team.test.ts` | Unit coverage for the 11-role roster, IDs matching `openbio/opencode.jsonc`, group counts, lookup/normalization, consult/chip/recipient labels, Virtual Team and Plan-family agent classification, consult preamble parsing, collaborative director vs explicit-specialist preambles, fresh-pair isolation alongside director Plan-slot adoption, and local-only portrait overrides. |
| `packages/app/src/openbio/virtual-team-stream.tsx` | VT1.3/VT1.4 stream attribution components: Elena/Virtual Team assistant header strip with portrait and `AI Agent · read-only` pill, consult recipient badge for cleaned user bubbles, delegated specialist task detection, status mapping (`Consulting…` / `Review complete` / `Interrupted` / `Failed`), and collapsible specialist findings cards. |
| `packages/app/e2e/openbio/virtual-team-drawer.spec.ts` | Playwright coverage for opening/closing the right-side Virtual Team drawer with all 11 local SVG portraits and zero external requests, 1-on-1 Bob consult switching Agent→Plan and routing through `director`, 3-specialist multi-select consult through `director`, clearing back to standard `plan`, and Chat staying isolated on `chat`. |
| `packages/app/e2e/openbio/virtual-team-stream.spec.ts` | Playwright coverage that a `director` session stays on Plan and is never stored as the Agent pair, raw consult preambles are hidden behind recipient badges, director and delegated Bob task render attributed portrait/read-only cards, `Send to Agent →` hands off a cleaned Elena summary to Agent, and Chat stays isolated. |
| `packages/app/e2e/openbio/virtual-team-home-history.spec.ts` | VT1.5 Playwright coverage for the New Session Virtual Team centerpiece (no workflows/recent box, no rail Recents, shared multi-select with drawer, Bob 1-on-1 and 3-specialist consults in Plan), full-width History grouping/search/scope/cross-project row opening, active project rail highlight, and Team drawer inside an active session. |
| `packages/app/src/openbio/handoff.test.ts` | VT1.4 unit coverage for the 24,000-character Send to Agent cap preserving long strategy memos, boundary truncation with the trailing length note, and compact Review in Plan summaries. |
| `packages/app/src/openbio/handoff.ts` | WP3 reusable handoff helper: queues/applies prompt prefills across session/tab transitions without sending, extracts clean assistant text while ignoring tool/reasoning blobs, caps oversized text with an ellipsis, collects unique modified file paths from Agent diffs, formats Plan→Agent execution prompts and Agent→Plan compact review summaries, and resolves handoff mode from plan-family Virtual Team agents. |
| `packages/app/src/components/openbio-mode-toggle.tsx` | Three-position Agent/Plan/Chat segmented switch plus New plan in Plan mode, the existing New chat action in Chat mode, and WP3 `Pull Agent summary` in Plan mode when the paired Agent session has an assistant message (guarded against Plan-family Virtual Team sessions); hidden while a fresh new-session draft is active. |
| `packages/app/src/components/openbio-wordmark.tsx` | Two-tone `Open` / `Bio` wordmark plus the reusable Sun & Mountain Ridge `OpenBioMark` used beside the left-rail brand. |
| `packages/app/e2e/openbio/agent-chat-toggle.spec.ts` | Playwright coverage for the Agent/Plan/Chat toggle/placeholder/border/tags, theme colors, Plan read-only session creation and New plan reset, all three histories separate across reload, draft-local Plan mode, new-session Agent/Plan/Chat trio isolation, WP3 `Review in Plan →`, `Pull Agent summary`, and `Send to Agent →` prefills without auto-send (including diff file lists and exclusion of raw tool/reasoning output), Chat handoff/action isolation, full-height dark rail and removed base tab, full-bleed program header with removed watermark and hidden raw path/git footer, the `OpenBio` model badge, the Virtual Team centerpiece replacing workflow cards and Recent Sessions, History nav with no static Recents, hidden agent dropdown, same-tab switching, per-session routing, histories, reload, stale sessions, New chat, empty new sessions, the wordmark, hidden developer chrome, and the new-session chat isolation regression. |
| `packages/app/e2e/openbio/real/m5-defect1.ts` | No-mock M5 Defect 1 end-to-end flow against the real server/UI: seeds an old pair with a marker, runs New session plus an Agent message and the Chat toggle, requires the new chat id to differ and the marker to be absent, then deletes the sessions it created. |

## OpenBio task files

| File | Why |
| --- | --- |
| `openbio/TOUCHED.md` | This file. |
| `openbio/openbio-icon.svg` | Rounded-square `#09151c` OpenBio badge with the Zahai Labs brass sun/rays and white mountain-ridge mark; referenced by `openbio/openbio.desktop`. |
| `openbio/NOTES.md` | Session notes. |
| `openbio/ISSUES.md` | Logged and closed branding, tab/stale-session, per-session pairing, project-picker, avatar, and contrast issues. |
| `openbio/checks/check_m2.sh` | Runs `bun run typecheck` in `packages/app` and the Playwright spec on an unauthenticated dev port, printing PASS/FAIL rows; pins `PLAYWRIGHT_BROWSERS_PATH` to `~/.cache/ms-playwright` so the browser is found inside OpenBio's isolated `XDG_CACHE_HOME`. |
| `openbio/checks/check_m3.sh` | Store-isolation and desktop-store checks, now deleting the temporary `m3-store-isolation` probe session after verification so automated runs do not clutter History. |
| `openbio/checks/check_m4_defects.sh` | Proves new sessions start with an isolated (0 prior messages) API message list and that Playwright resolves its browser cache under an isolated `XDG_CACHE_HOME`. |
| `openbio/checks/check_m4_polish.sh` | Runs typecheck plus the new project-picker/avatar/contrast Playwright coverage. |
| `openbio/checks/check_m5_part_a.sh` | M5 Part A rows: the `opendossier` MCP entry exists and is disabled, chat cannot see or call `opendossier_compile` while build can, Defect 1 runs end to end through the real UI, and Defect 2 runs under the server's isolated cache. |
| `openbio/checks/check_all.sh` | Runs the M2, M3, M4 defect, M4 polish, M5 Part A, and WP1 plan agent checks and prints the overall PASS/FAIL. |
| `openbio/checks/check_wp1_plan_agent.sh` | Runs an isolated pinned v1.19.6 server with `OPENCODE_CONFIG=openbio/opencode.jsonc` and proves the `plan` agent is primary, allowed `read`/`glob`/`grep`/`list`, denied `edit`/`write`/`bash`/`opendossier_compile`, and `chat` still denies everything. |
| `openbio/checks/check_vt_stage1_1.sh` | VT1.1 check: validates all 11 Virtual Team agents, live `/agent`, strict read-only permissions, Chat/MCP isolation, and live read-only behavior with temporary-session cleanup. |
| `openbio/checks/check_vt_stage1.sh` | Consolidated Stage 1 check: VT1.1 check, live `director` → `sophie-reg` delegation with no file changes and full session cleanup, typecheck/typecheck:e2e/test:unit, Playwright Virtual Team specs, and rebuilt dist avatar/CDN scan. |
| `openbio/opencode.jsonc` | Adds a disabled local `opendossier` MCP entry, denies `opendossier_*` (plus all tools) to the `chat` agent for M5 Part A, adds the read-only `plan` primary agent with allow rules for `read`/`glob`/`grep`/`list` after the deny rules, and defines the 11 read-only Virtual Team agents (`director` mode `all` with per-specialist `task` allowlist and collaborative-first prompt; 10 specialists mode `subagent`). |

## Hidden or removed developer noise

- Titlebar `DEV`/`BETA` channel badges and the development diagnostics bar.
- The redundant Build/Chat/Plan agent dropdown inside the prompt box; Agent | Chat above the prompt is the only mode switch.
- The calm new-session OpenBio watermark is roughly half-size and low-contrast while the header wordmark stays crisp.
- The "Introducing Tabs" onboarding toast.
- Sidebar and home Help buttons that open upstream feedback.
- Desktop Help menu docs, Discord, GitHub feedback, and bug-report links.
- Settings Servers tab, new-layout transition toggle/notice, release-notes row, custom-agents row, per-font rows, and the external theme-docs link.

## Not changed

- `~/.config/opencode/` and repositories outside `~/Projects/openbio` were not edited.
- Internal API routes, package names, provider names (for example OpenCode Zen), and config keys were left unchanged.
- The shared Playwright mock server and upstream `package.json` were left unchanged.

## Config schema note (pinned v1.19.6)
- `openbio/opencode.jsonc` uses V1 `agent` + `permission: {"*": "deny"}` (not V2 `agents`/`permissions`), plus `"autoupdate": false`. Convert on any future upgrade to V2.
