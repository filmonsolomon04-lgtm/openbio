# OpenBio Virtual Drug Development Team — Build Specification

- **Status:** Approved product direction (staged build)
- **Date:** 2026-12-20
- **Repo:** `~/Projects/openbio` (branch `openbio-main`)
- **Pinned stack:** `opencode` `v1.19.6` (V1 config schema), SolidJS `packages/app`, Bun `1.4.5`, Node `v22.23.2`
- **Builds on:** OpenBio v0 + 3-mode `Agent | Plan | Chat` + `Plan ↔ Agent` handoff (`commit 289a61e120`)

---

## 1. Vision

Turn OpenBio from a single-agent workspace into a **virtual drug development team** for SME biotechs. Instead of managing prompts or technical agent settings, the user works with a familiar cross-functional team of named AI specialists led by a **Project Director**:

- **Day-to-day workflow:** Talk to (or message) the **Project Director**, who breaks down requests, consults the right specialists (Regulatory, Biostats, Medical, CMC, Nonclinical/Medical Writing), compiles their findings, and turns approved actions into concrete workspace tasks.
- **Meeting workflow (later stages):** Hold voice—and eventually live video—team calls with the specialists (or drop in recordings of real human Zoom calls), automatically transcribing discussions into structured meeting minutes and actionable prompts.
- **Async channels (later stages):** Reach the team via dedicated Slack channels and email addresses, safely triaged into OpenBio for human approval.

---

## 2. Core Design Principles & Guardrails

1. **Human-in-the-loop & regulatory credibility:**
   Every specialist is clearly labeled as an AI advisor (*"AI Specialist · Draft for Human Review"*). Specialists cite workspace sources and never pretend to be licensed human signatories.
2. **Safety by permission design:**
   - **Specialists & Project Director** operate **read-only** by default (can inspect workspace files, drafts, sources, and skills; cannot edit files, run shell commands, or invoke compilers).
   - **Agent (`build`)** remains the controlled execution engine that edits files only after the user approves via **`Send to Agent →`** (or direct Agent mode).
   - **Chat** stays **100% isolated** (`*`: `deny`) with zero workspace or team access.
   - **External channels (Stage 3 Slack/Email)** land strictly in Plan/triage mode—never triggering silent file mutations.
3. **Built on OpenBio, not around it:**
   Reuse `opencode` `v1.19.6` native subagents, existing `Agent | Plan | Chat` sessions, `Plan ↔ Agent` handoff, and project-local `skills/` (e.g., `~/Projects/dmd-testosterone-pind/skills/`). Keep `openbio/TOUCHED.md` small.
4. **Local-first & confidential:**
   Proprietary IND/CSR/CMC discussions stay local on the user's machine (or on a private self-hosted GPU in Stage 5). No sending confidential biotech audio/video to third-party avatar clouds.
5. **Incremental value:**
   Each stage ships a complete, useful feature verified by an automated PASS/FAIL check script before moving to the next stage.

---

## 3. Starter Virtual Team Roster

The team roster is defined in a single structured registry so names, portraits, voices, and domain skills can be customized later without rewriting UI code.

**Verified on pinned `opencode` `v1.19.6`:**
- `permission.task` accepts a per-subagent pattern map (e.g., `{ "*": "deny", "sophie-reg": "allow", ... }`), not only a flat allow/deny string.
- `mode: "all"` can act as both a primary agent and a subagent, so `director` can be briefed directly as the front door and also invoked from other modes. The 10 specialists use `mode: "subagent"`.

### Daily Front Door (1)

| Role | Agent ID | Default Persona | Primary Focus | Default Access |
| --- | --- | --- | --- | --- |
| **Project Director** | `director` | **Elena** *(Regulatory Program Lead)* | Single daily point of contact; triages requests, delegates discipline-specific reviews to the specialist subagents, enforces workspace `GUARDRAILS.md`, resolves cross-functional trade-offs, and compiles prioritized action plans for handoff to `build` | Read-only (`mode: "all"`) + delegate to the 10 read-only specialist IDs only |

### Core Drug Development Team (7)

| Role | Agent ID | Default Persona | Primary Focus | Default Access |
| --- | --- | --- | --- | --- |
| **Regulatory Affairs** | `sophie-reg` | **Sophie** | FDA/EMA pathways, 505(b)(2), PIND/IND/NDA strategy, briefing books, agency meeting prep, regulatory compliance | Read-only subagent |
| **Clinical & Medical Reviewer** | `jenny-md` | **Jenny, MD** | Clinical strategy, protocols, endpoints, clinical safety/pharmacovigilance, IB, CSR clinical narrative, benefit-risk | Read-only subagent |
| **Biostatistician** | `bob-biostats` | **Bob** | Study design, sample size, estimands, endpoints, SAP, TFLs, RWE, BIMO inspection readiness | Read-only subagent |
| **CMC & Biopharmaceutics Lead** | `marcus-cmc` | **Marcus** | Module 3 quality, drug substance/product, formulation, specifications, stability, analytical methods, biopharmaceutics, OPQ readiness | Read-only subagent |
| **Clinical Pharmacology Lead** | `hannah-clinpharm` | **Hannah** | PK/PD, exposure-response, dosing rationale, pediatric/special population bridging, clinical pharmacology (OCP lens) | Read-only subagent |
| **Nonclinical / Pharm-Tox Lead** | `anders-nonclinical` | **Anders** | Toxicology, pharmacology, nonclinical bridging, Module 4 summaries, safety margins | Read-only subagent |
| **Medical Writer** | `claire-writer` | **Claire** | Scientific narrative, clarity, structure, cross-section alignment across protocols, briefing books, IBs, and CSRs | Read-only subagent |

### On-Demand Review Bench (2)

| Role | Agent ID | Default Persona | Primary Focus | Default Access |
| --- | --- | --- | --- | --- |
| **QA / QC Verifier** | `nadia-qa` | **Nadia** | Strict verification of numbers, citations, tables, cross-references, internal consistency, and submission readiness | Read-only subagent |
| **Red Team / Mock FDA Challenger** | `victor-redteam` | **Victor** | Adversarial stress-testing of regulatory and scientific arguments, exposing weak assumptions and likely agency deficiencies | Read-only subagent |

### Behind-the-Scenes Publishing Utility (1)

| Role | Agent ID | Default Persona | Primary Focus | Default Access |
| --- | --- | --- | --- | --- |
| **eCTD Publisher** | `ectd-publisher` | **eCTD Publisher** | eCTD granularity, formatting, cross-links, table/figure layout, and technical submission readiness | Read-only subagent |

*Note: All personas map cleanly onto project-local skill packs (such as the 10-skill review pack in `~/Projects/dmd-testosterone-pind/skills/`). Every agent checks for a local workspace `GUARDRAILS.md` and domain-matching `skills/` files when present, answers in English, identifies as an AI specialist providing drafts/reviews for human sign-off, and cannot edit files or run shell commands.*

---

## 4. Target Architecture (Layered on Current OpenBio)

```
+-----------------------------------------------------------------------+
| OpenBio Web UI (packages/app on 127.0.0.1:4444)                       |
|  - Mode toggle: Agent | Plan | Chat                                   |
|  - Stage 1: Team Roster, Specialist Avatars, Project Director entry   |
|  - Stage 2: Voice Call / Upload Zoom Recording -> Action Items        |
|  - Stage 4: Animated Multi-Specialist Team Huddle UI                  |
|  - Stage 5: Live WebRTC Video Avatar Tiles (LiveKit)                  |
+----------------------------------+------------------------------------+
                                   | SDK / HTTP (Basic Auth)
                                   v
+-----------------------------------------------------------------------+
| opencode serve (pinned v1.19.6 on 127.0.0.1:4096)                     |
|  - Config: openbio/opencode.jsonc (V1 schema, isolated store)         |
|  - Primary agents: build (Agent), plan (Plan), chat (Chat - isolated) |
|  - Virtual Team subagents: director, sophie-reg, bob-biostats,        |
|    jenny-md, marcus-cmc, claire-writer (read-only)                    |
+----------------------------------+------------------------------------+
                                   ^
                                   | Stage 3: Local Bridge (Plan-only)
                         [ Slack Channels / Email ]
```

---

## 5. Incremental Build Plan

### Stage 1: The Text Team & Project Director *(MVP — Laptop-ready now)*
**Goal:** Bring the named specialist team and Project Director into OpenBio with zero external infrastructure and zero GPU requirements.

**Deliverables:**
- **WP 1.1 — Subagent configuration & verification (`openbio/opencode.jsonc`):**
  - Verify live `opencode` `v1.19.6` subagent schema and `task` delegation behavior via `/agent` and `/doc`.
  - Add read-only specialist subagents (`sophie-reg`, `bob-biostats`, `jenny-md`, `marcus-cmc`, `claire-writer`) plus coordinator instructions for the **Project Director** (allowing delegation to specialist subagents while keeping `edit`, `write`, `bash`, and `opendossier_*` denied).
  - Verify `chat` remains 100% isolated (`*`: `deny`) and `opendossier-mcp` remains disabled.
- **WP 1.2 — Team registry, static portraits & Team Roster UI (`packages/app/src/openbio/`):**
  - Add a structured team registry (id, display name, title, specialty, portrait asset, accent badge, short bio, AI-advisor disclaimer).
  - Add clean static portrait assets stored locally in the repo (no external image CDN requests).
  - Add a **Team** roster view (collapsible panel or tab in the left rail) showing the Project Director and all specialists with role badges and a one-click **"Brief Director"** or **"Ask [Specialist]"** action that pre-fills or routes in `Plan` mode.
- **WP 1.3 — Attributed team reviews & `Send to Agent →` handoff:**
  - When the Project Director consults specialists (or a specialist reviews a draft), display clear specialist attribution (portrait, name, role, `read-only` badge) alongside findings and action items.
  - Reuse existing **`Send to Agent →`** so Filmon can approve specific recommendations and hand them directly to `Agent` (`build`) for file edits.
  - Support reading project-local `skills/` automatically when present in the active workspace.

**Non-goals for Stage 1:** No microphone/voice, no TTS, no Slack/email, no video avatars, no changes to `Chat` mode, no changes to `opendossier`.

**Acceptance check (`openbio/checks/check_vt_stage1.sh`):**
- All specialist subagents present in live `/agent` response.
- Permission check proves every specialist denies `edit`, `write`, `bash`, and `opendossier_*`, and `chat` still denies `*`.
- Playwright E2E test verifies Team Roster renders locally (no external asset calls), specialist consultation/attribution displays cleanly, and `Send to Agent →` handoff works.
- Existing `check_all.sh` and `test:unit` remain 100% PASS.

---

### Stage 2: Voice Briefing & Meeting Transcripts → Action Prompts *(Local Open-Source Audio)*
**Goal:** Talk to the Project Director directly in OpenBio—or drop in a real Zoom call recording—and turn spoken discussions into structured, specialist-assigned action items.

**Deliverables:**
- Local Speech-to-Text via open-source `faster-whisper` or `whisper.cpp` (CPU-friendly, fully offline).
- Local Text-to-Speech via open-source **Kokoro-82M** or **Piper** (distinct voice assigned to the Project Director and each specialist).
- **Push-to-Talk / Voice Briefing** control in OpenBio.
- **"Upload Meeting Recording"** workflow (accepts `.mp3` / `.wav` / `.m4a` / `.mp4` audio from real Zoom calls) → local transcript → Project Director extracts **Meeting Minutes + Action Items** tagged by specialist → one-click approval into OpenBio prompts.

**Acceptance check (`openbio/checks/check_vt_stage2.sh`):**
- Sample audio clip transcribes offline into text with zero outbound network calls.
- Transcript produces structured action items assigned to specialists in Plan mode.
- TTS generates audio locally for at least two distinct specialist voices.

---

### Stage 3: Async Team Channels *(Slack & Email Bridges)*
**Goal:** Interact with the virtual team asynchronously from Slack or email (e.g., forwarding an FDA letter or dropping a note from your phone).

**Deliverables:**
- Lightweight local Bun/Node bridge talking to `opencode serve` (`127.0.0.1:4096`).
- Slack integration mapping channels (`#director`, `#regulatory`, `#biostats`, `#medical`, `#cmc`) or direct mentions to the corresponding OpenBio specialist sessions.
- Email bridge (IMAP/SMTP or local inbound hook) allowing forwarded emails/attachments to create a triage brief for the Project Director.
- **Strict safety boundary:** All inbound Slack/email requests run strictly in **Plan / read-only mode** and produce draft memos or proposed action items; file edits still require explicit approval inside OpenBio.

**Acceptance check (`openbio/checks/check_vt_stage3.sh`):**
- Simulated inbound Slack message and inbound email create a read-only Plan response and cannot create or modify workspace files.

---

### Stage 4: Animated Team Huddle UI *(Browser-Native Zoom-Style Grid)*
**Goal:** Deliver the visual "team call" experience inside OpenBio without needing a GPU server.

**Deliverables:**
- **Team Huddle** panel displaying 2–4 active specialist tiles in a clean Zoom-style grid alongside a live transcript and live action-item sidebar.
- Lightweight browser-side animation (subtle idle presence, active-speaker highlight, and lightweight 2D audio-reactive lip-sync/motion running in WebGL/Canvas).
- **Mock Agency Meeting mode** (e.g., Mock FDA Pre-IND / Type C rehearsal): Sophie, Jenny, Bob, and Marcus challenge the briefing package in turn, then generate a prioritized gap list ready for `Send to Agent →`.

**Acceptance check (`openbio/checks/check_vt_stage4.sh`):**
- Playwright E2E test opens Team Huddle, runs a multi-specialist scripted exchange, captures transcript + action items, and hands off an approved item to Agent mode.

---

### Stage 5: Live Photorealistic Video Avatars *(Hosted v1 / Private GPU)*
**Goal:** Upgrade the Stage 4 Team Huddle tiles to real-time photorealistic talking-head video calls while keeping biotech IP completely private.

**Deliverables:**
- Open-source **LiveKit** WebRTC transport connecting OpenBio UI to the voice/agent pipeline.
- Self-hosted open-source real-time talking-head rendering (e.g., LivePortrait / MuseTalk / EchoMimic, or best open model available at Stage 5) deployed on a private GPU server (e.g., RunPod or dedicated EU/private cloud node).
- Full call recording saved locally to the project workspace with automatic transcript → Meeting Minutes → specialist action items.

**Acceptance check (`openbio/checks/check_vt_stage5.sh`):**
- End-to-end WebRTC call health, round-trip latency within interactive target, call recording archived locally, and transcript-to-action-item extraction verified.

---

## 6. Operational & Orchestrator Rules

- **Guarded paths (never touch):** `~/Projects/opendossier` (without Claude clearance/gate), `~/Projects/ctd-rlvr-foundry`, `~/Projects/foundry_runs`, `~/.config/opencode/`, `~/.local/share/opencode/`, `~/seeds/`, `~/.ssh/`.
- **Orchestrator clearance (`to_openbio_001.md` Case a):**
  - **Stage 1** requires **no** system-wide installs, no new ports, and no changes outside `~/Projects/openbio`—ready to build immediately.
  - **Stages 2–5:** Before installing any system-wide binary (e.g., `whisper.cpp`, `ffmpeg`, `piper`) or opening any additional local port (e.g., Slack/email bridge or LiveKit), send a short `to_claude_NNN.md` note per Case (a) and wait for clearance.
- **Upstream discipline:** Stay pinned on `opencode` `v1.19.6`. Log every modified upstream file in `openbio/TOUCHED.md`. Run Node 22 (`~/.nvm/versions/node/v22.23.2/bin` on `PATH`) for builds and checks.
- **Verification discipline:** Every stage ends with a dedicated check script (`openbio/checks/check_vt_stageN.sh`) plus full `check_all.sh` and `test:unit` regression checks.
