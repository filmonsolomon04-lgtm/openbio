import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_vt_huddle"
const planSessionID = "ses_vt_huddle_plan_1"
const agentSessionID = "ses_vt_huddle_agent_1"
const model = { providerID: "mock", modelID: "mock-model" }

const VT_IDS = [
  "director",
  "sophie-reg",
  "jenny-md",
  "bob-biostats",
  "marcus-cmc",
  "hannah-clinpharm",
  "anders-nonclinical",
  "claire-writer",
  "nadia-qa",
  "victor-redteam",
  "ectd-publisher",
]

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  { name: "plan", mode: "primary", native: false, model },
  { name: "chat", mode: "primary", native: false, model },
  ...VT_IDS.map((name) => ({
    name,
    mode: name === "ectd-publisher" ? "subagent" : "all",
    native: false,
    model,
  })),
]

const VOICE_STATUS = {
  ok: true,
  available: true,
  stt_ready: true,
  tts_ready: true,
  tts_engine: "piper",
  max_upload_bytes: 150 * 1024 * 1024,
  max_speak_chars: 4000,
  voices: [...VT_IDS, "chat"].map((id) => ({ id, voice: `voice-${id}`, lang: "en-us", label: id })),
}

type PromptBody = {
  messageID?: string
  agent?: string
  parts?: Array<{ type?: string; text?: string }>
}

function promptText(body: PromptBody) {
  return (body.parts ?? [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

function noContent(route: Route) {
  return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
}

function silentWav(seconds: number) {
  const sampleRate = 24000
  const channels = 1
  const bitsPerSample = 16
  const frames = Math.round(sampleRate * seconds)
  const dataSize = frames * channels * (bitsPerSample / 8)
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write("RIFF", 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write("WAVE", 8)
  buffer.write("fmt ", 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28)
  buffer.writeUInt16LE(channels * (bitsPerSample / 8), 32)
  buffer.writeUInt16LE(bitsPerSample, 34)
  buffer.write("data", 36)
  buffer.writeUInt32LE(dataSize, 40)
  return buffer
}

const WAV_BYTES = silentWav(1.8)

const OPENING_REPLY =
  "Welcome to Round 1 Kickoff Discovery. I'm Elena, chairing today with Sophie, Jenny, and Bob. To get us a strong first draft, what is the asset stage and main goal for this briefing?\nNEXT_SPEAKER: none"

test.describe("OpenBio Stage 4 Team Huddle iterative discovery call", () => {
  test("auto-opens with Elena as Meeting Chair, routes to one specialist at a time, highlights wrap-up, builds the scoped plan, and hands it to Agent", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const routingBeatOne = [
      "Great — that gives us a clear starting point for the briefing.",
      "FACT: Asset is Phase 1/2",
      "FACT: Goal is a US pre-IND briefing",
      "OPEN: Which clinical endpoint anchors the package?",
      "NEXT_SPEAKER: sophie-reg",
    ].join("\n")
    const routingBeatTwo = [
      "I think we have enough to put together a solid first draft for you to review — does this feel like a good stopping point for this round, or is there anything else you want us to factor in before we go draft it and schedule a follow-up review call?",
      "FACT: Primary endpoint is overall survival",
      "NEXT_SPEAKER: none",
      "READY_FOR_WRAPUP: true",
    ].join("\n")
    const wrapUpReply = [
      "Thanks everyone — we have enough for a focused first draft, and the team will regroup on the endpoint and CMC checkpoints.",
      "",
      "## Confirmed Project Brief & Decisions",
      "- Phase 1/2 asset targeting a US pre-IND briefing.",
      "- Primary endpoint is overall survival.",
      "",
      "## Scoped Draft Plan (for Agent Mode)",
      "1. Draft the clinical overview and overall survival endpoint rationale.",
      "2. Add a concise Module 3 gap summary.",
      "",
      "## Specialist Action Items",
      "- **[bob-biostats | High]** Draft endpoint estimand — Pre-specify the overall survival analysis.",
      "",
      "## Follow-Up Review Call Agenda",
      "- Review the endpoint estimand and sensitivity plan.",
      "- Confirm CMC release specifications.",
    ].join("\n")
    const harness = await setupHuddleHarness(page, {
      replyFor: ({ agent, text }) => {
        if (agent === "director") {
          if (text.includes("Latest answer from the user: We have a Phase 1/2 asset")) return routingBeatOne
          if (text.includes("Latest answer from the user: Use overall survival")) return routingBeatTwo
          if (text.includes("Scoped Draft Plan (for Agent Mode)")) return wrapUpReply
          if (text.includes("opening this")) return OPENING_REPLY
          return "Let's keep going.\nNEXT_SPEAKER: none"
        }
        if (agent === "sophie-reg") {
          return "Quick qualifying question: have you had any prior FDA interaction or feedback on this asset?"
        }
        if (agent === "bob-biostats") {
          return "Which endpoint estimand assumption is most uncertain for the power calculation?"
        }
        return "Specialist should not be called in this discovery beat."
      },
    })
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      await page.locator('[data-testid="openbio-home-huddle-btn"]').click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      await expect(huddleView.locator('[data-testid="openbio-huddle-setup"]')).toBeVisible()
      const roundSelect = huddleView.locator('[data-testid="openbio-huddle-round-select"]')
      await expect(roundSelect).toHaveValue("kickoff")
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("4 selected")

      const marcusCheckbox = huddleView.locator(
        '[data-testid="openbio-huddle-specialist-checkbox"][data-agent-id="marcus-cmc"]',
      )
      await marcusCheckbox.uncheck()
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("3 selected")
      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Phase 1/2 PIND Strategy Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()

      // Elena is visibly the Meeting Chair alongside the selected specialists.
      const tiles = huddleView.locator('[data-testid="openbio-huddle-tile"]')
      await expect(tiles).toHaveCount(4)
      const elenaTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="director"]')
      const sophieTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="sophie-reg"]')
      const jennyTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="jenny-md"]')
      await expect(elenaTile).toBeVisible()
      await expect(elenaTile).toHaveAttribute("data-chair", "true")
      await expect(elenaTile).toContainText("Elena")
      await expect(elenaTile).toContainText("Meeting Chair")
      await expect(sophieTile).toBeVisible()
      await expect(jennyTile).toBeVisible()

      // The call auto-opens out loud as soon as Start is clicked — no cold silent room.
      const caption = huddleView.locator('[data-testid="openbio-huddle-caption"]')
      await expect(caption).toBeVisible()
      await expect(elenaTile).toHaveAttribute("data-speaking", "true", { timeout: 20_000 })
      await expect.poll(() => harness.speakRequests[0]?.agentId).toBe("director")
      await expect(caption).toContainText("Welcome to Round 1 Kickoff Discovery")
      await expect.poll(() => harness.speakRequests[0]?.text).toContain("Welcome to Round 1 Kickoff Discovery")
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })

      expect(harness.promptRequests).toHaveLength(1)
      expect(harness.promptRequests[0]?.agent).toBe("director")
      expect(harness.promptRequests[0]?.text).toContain("Meeting Chair")
      expect(harness.promptRequests[0]?.text).toContain("Round 1 · Kickoff Discovery")
      expect(harness.promptRequests[0]?.text).toContain("Sophie (sophie-reg)")
      expect(harness.promptRequests[0]?.text).toContain("NEXT_SPEAKER:")

      // The live caption strips Chair control lines.
      await expect(caption).not.toContainText("NEXT_SPEAKER")

      // Answer Elena: she reacts, logs FACT/OPEN into the Discovery Brief, and routes to exactly ONE specialist.
      await huddleView
        .locator('[data-testid="openbio-huddle-input"]')
        .fill("We have a Phase 1/2 asset and want a US pre-IND briefing.")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()

      await expect(sophieTile).toHaveAttribute("data-speaking", "true", { timeout: 30_000 })
      await expect(caption).toContainText(
        "Quick qualifying question: have you had any prior FDA interaction",
      )
      const facts = huddleView.locator('[data-testid="openbio-huddle-facts"]')
      await expect(facts).toContainText("Asset is Phase 1/2")
      await expect(facts).toContainText("Goal is a US pre-IND briefing")
      await expect(huddleView.locator('[data-testid="openbio-huddle-unknowns"]')).toContainText(
        "Which clinical endpoint anchors the package?",
      )
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })

      expect(harness.promptRequests.map((item) => item.agent)).toEqual([
        "director",
        "director",
        "sophie-reg",
      ])
      const chairRouting = harness.promptRequests[1]!.text
      expect(chairRouting).toContain("Latest answer from the user: We have a Phase 1/2 asset")
      expect(chairRouting).toContain("FACT: <concise confirmed fact/decision>")
      expect(chairRouting).toContain("NEXT_SPEAKER: <single_id>")
      const specialistPrompt = harness.promptRequests[2]!.text
      expect(specialistPrompt).toContain("ask 1 razor-sharp, high-leverage qualifying question")
      expect(specialistPrompt).toContain("1–2 crisp, natural spoken sentences")
      expect(specialistPrompt).toContain("max ~45 words")
      expect(specialistPrompt).toContain("Elena's lead-in")
      expect(specialistPrompt).toContain("Asset is Phase 1/2")
      expect(harness.promptRequests.some((item) => item.agent === "jenny-md")).toBe(false)
      expect(harness.promptRequests.some((item) => item.agent === "bob-biostats")).toBe(false)
      expect(harness.speakRequests.map((item) => item.agentId)).toContain("director")
      expect(harness.speakRequests.map((item) => item.agentId)).toContain("sophie-reg")

      // Second answer triggers Elena's proactive wrap-up check-in and highlights the Wrap Up button.
      await huddleView
        .locator('[data-testid="openbio-huddle-input"]')
        .fill("Use overall survival as the primary endpoint.")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()
      const wrapUpButton = huddleView.locator('[data-testid="openbio-huddle-wrapup-btn"]')
      await expect(wrapUpButton).toHaveAttribute("data-ready", "true", { timeout: 30_000 })
      await expect(wrapUpButton).toHaveClass(/openbio-huddle-wrapup-btn-ready/)
      await expect(caption).toContainText("good stopping point for this round")
      await expect(facts).toContainText("Primary endpoint is overall survival")
      expect(harness.promptRequests.map((item) => item.agent)).toEqual([
        "director",
        "director",
        "sophie-reg",
        "director",
      ])

      // Wrap up builds the Scoped Draft Plan + action items and shows the prominent Send Full Plan button.
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })
      await wrapUpButton.click()
      const plan = huddleView.locator('[data-testid="openbio-huddle-plan"]')
      await expect(plan).toBeVisible({ timeout: 30_000 })
      await expect(plan).toContainText("Scoped Draft Plan (for Agent Mode)")
      await expect(plan).toContainText("Follow-Up Review Call Agenda")
      const actionItem = huddleView.locator(
        '[data-testid="openbio-huddle-action-item"][data-agent-id="bob-biostats"]',
      )
      await expect(actionItem).toContainText("Draft endpoint estimand")
      await expect(actionItem).toContainText("High")
      const sendPlanButton = huddleView.locator('[data-testid="openbio-huddle-send-plan-btn"]')
      await expect(sendPlanButton).toBeVisible()
      expect(harness.promptRequests.at(-1)?.agent).toBe("director")
      expect(harness.promptRequests.at(-1)?.text).toContain("Scoped Draft Plan (for Agent Mode)")
      expect(harness.promptRequests.at(-1)?.text).toContain("Follow-Up Review Call Agenda")

      // Export Minutes includes the round, facts, unknowns, scoped plan, action items, and follow-up agenda.
      const exportButton = huddleView.locator('[data-testid="openbio-huddle-export-btn"]')
      const [download] = await Promise.all([page.waitForEvent("download"), exportButton.click()])
      expect(download.suggestedFilename()).toBe("openbio-team-huddle-strategy.md")
      const downloadPath = await download.path()
      expect(downloadPath).toBeTruthy()
      const minutes = readFileSync(downloadPath!, "utf8")
      expect(minutes).toContain("- **Call Round:** Round 1 · Kickoff Discovery")
      expect(minutes).toContain("## Uncovered Facts / Decisions")
      expect(minutes).toContain("- Asset is Phase 1/2")
      expect(minutes).toContain("## Open Unknowns")
      expect(minutes).toContain("- Which clinical endpoint anchors the package?")
      expect(minutes).toContain("## Scoped Draft Plan")
      expect(minutes).toContain("1. Draft the clinical overview")
      expect(minutes).toContain("## Specialist Action Items")
      expect(minutes).toContain("Draft endpoint estimand")
      expect(minutes).toContain("## Follow-Up Review Call Agenda")
      expect(minutes).toContain("- Review the endpoint estimand and sensitivity plan.")

      // Send Full Plan to Agent uses the safe Plan→Agent handoff.
      await sendPlanButton.click()
      await expect(huddleView).toBeHidden()
      await expect.poll(() => new URL(page.url()).pathname).toContain(`/session/${agentSessionID}`)
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      const editor = page
        .locator('[data-component="openbio-composer"]')
        .locator('[data-component="prompt-input"][contenteditable="true"]')
      await expect(editor).toContainText("Execute the following plan from Plan mode:")
      await expect(editor).toContainText("Scoped Draft Plan (for Agent Mode)")
      await expect(editor).toContainText("Follow-Up Review Call Agenda")
      expect(harness.promptRequests).toHaveLength(5)
      expect(
        harness.createdSessions.some((item) => item.id === agentSessionID && item.body.agent === "build"),
      ).toBe(true)
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test("supports Follow-up Review Call in Mock FDA Pre-IND mode with auto-opening Chair handoff to one specialist and gap wrap-up", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const followupOpening = [
      "Welcome to this Follow-up Review Call — I'm Elena, chairing with Sophie, Jenny, Bob, and Marcus. We'll inspect your current draft and focus on the open gaps and comments; Sophie, please start us off.",
      "NEXT_SPEAKER: sophie-reg",
    ].join("\n")
    const followupWrapReply = [
      "Thanks — we have enough to scope the next revision, and the panel will regroup on the updated Module 3 gaps.",
      "",
      "## Confirmed Project Brief & Decisions",
      "- Updated Module 3 is the priority for this revision.",
      "",
      "## Scoped Draft Plan (for Agent Mode)",
      "1. Revise the Module 3 stability summary and release specifications.",
      "",
      "## Specialist Action Items",
      "- **[marcus-cmc | High]** Update Module 3 stability — Add the revised stability summary.",
      "",
      "## Follow-Up Review Call Agenda",
      "- Review the revised Module 3 stability summary with the panel.",
    ].join("\n")
    const harness = await setupHuddleHarness(page, {
      replyFor: ({ agent, text }) => {
        if (agent === "director") {
          if (text.includes("opening this")) return followupOpening
          if (text.includes("Scoped Draft Plan (for Agent Mode)")) return followupWrapReply
          if (text.includes("Latest answer from the user:")) {
            return [
              "Got it — we'll focus the next revision on the updated Module 3.",
              "FACT: Updated Module 3 is the priority",
              "NEXT_SPEAKER: none",
              "READY_FOR_WRAPUP: true",
            ].join("\n")
          }
          return "Let's keep going.\nNEXT_SPEAKER: none"
        }
        if (agent === "sophie-reg") {
          return "Which specific Module 3 comments changed since the last draft that we should address first?"
        }
        return "No other specialist should be called on this beat."
      },
    })
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      await page.locator('[data-testid="openbio-home-huddle-btn"]').click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      const roundSelect = huddleView.locator('[data-testid="openbio-huddle-round-select"]')
      await expect(roundSelect.locator("option")).toHaveCount(2)
      await roundSelect.selectOption("followup")
      await expect(roundSelect).toHaveValue("followup")
      await huddleView.locator('[data-testid="openbio-huddle-mode-select"]').selectOption("mock-fda-pre-ind")
      await expect(roundSelect).toHaveValue("followup")
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("4 selected")
      const wrapUp = huddleView.locator('[data-testid="openbio-huddle-wrapup-toggle"]')
      await expect(wrapUp).toBeChecked()
      await expect(wrapUp).toBeDisabled()

      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Phase 1/2 PIND Strategy Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()

      await expect(huddleView.locator('[data-testid="openbio-huddle-mode-badge"]')).toContainText(
        "Mock FDA Pre-IND Rehearsal · Read-only",
      )
      await expect(huddleView.locator('[data-testid="openbio-huddle-tile"]')).toHaveCount(5)
      await expect(huddleView.locator('[data-testid="openbio-huddle-run-challenge-btn"]')).toHaveCount(0)
      const elenaTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="director"]')
      await expect(elenaTile).toContainText("Meeting Chair")
      await expect(elenaTile).toHaveAttribute("data-speaking", "true", { timeout: 20_000 })
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 30_000,
      })

      // Opening handoff called exactly one specialist (Sophie), not the full panel.
      expect(harness.promptRequests.map((item) => item.agent)).toEqual(["director", "sophie-reg"])
      const openingPrompt = harness.promptRequests[0]!.text
      expect(openingPrompt).toContain("Follow-up Review Call")
      expect(openingPrompt).toContain("Mock FDA Pre-IND Meeting Rehearsal")
      expect(openingPrompt).toContain("existing workspace drafts")
      const sophiePrompt = harness.promptRequests[1]!.text
      expect(sophiePrompt).toContain("Follow-up Review Call")
      expect(sophiePrompt).toContain("changes since the last draft")
      expect(sophiePrompt).toContain("do not re-ask basic project questions")
      const caption = huddleView.locator('[data-testid="openbio-huddle-caption"]')
      await expect(caption).toContainText("Which specific Module 3 comments changed")
      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      await expect(transcript.locator('[data-testid="openbio-huddle-transcript-entry"]')).toHaveCount(2)
      await expect(transcript).not.toContainText("NEXT_SPEAKER")

      await huddleView
        .locator('[data-testid="openbio-huddle-input"]')
        .fill("We updated the Module 3 stability summary and release specs.")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()
      const wrapUpButton = huddleView.locator('[data-testid="openbio-huddle-wrapup-btn"]')
      await expect(wrapUpButton).toHaveAttribute("data-ready", "true", { timeout: 30_000 })
      await expect(huddleView.locator('[data-testid="openbio-huddle-facts"]')).toContainText(
        "Updated Module 3 is the priority",
      )
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })
      expect(harness.promptRequests.map((item) => item.agent)).toEqual([
        "director",
        "sophie-reg",
        "director",
      ])

      await wrapUpButton.click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-plan"]')).toBeVisible({
        timeout: 30_000,
      })
      await expect(huddleView.locator('[data-testid="openbio-huddle-tab-actions"]')).toContainText(
        "Gap List (1)",
      )
      const gap = huddleView.locator(
        '[data-testid="openbio-huddle-action-item"][data-agent-id="marcus-cmc"]',
      )
      await expect(gap).toContainText("Update Module 3 stability")
      await expect(gap).toContainText("High")

      const exportButton = huddleView.locator('[data-testid="openbio-huddle-export-btn"]')
      const [download] = await Promise.all([page.waitForEvent("download"), exportButton.click()])
      expect(download.suggestedFilename()).toBe("openbio-team-huddle-mock-fda-pre-ind.md")
      const downloadPath = await download.path()
      expect(downloadPath).toBeTruthy()
      const minutes = readFileSync(downloadPath!, "utf8")
      expect(minutes).toContain("# Team Huddle Minutes — Mock FDA Pre-IND")
      expect(minutes).toContain("- **Call Round:** Follow-up Review Call")
      expect(minutes).toContain("## Prioritized Gap List")
      expect(minutes).toContain("marcus-cmc")
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test("supports Hands-Free Call VAD, resumes listening after AI speech, interrupts cleanly, and tears down the mic", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const harness = await setupHuddleHarness(page, {
      handsFreeStub: true,
      voiceTranscript: "What should we confirm for the Phase 1/2 PIND package?",
      transcribeDelayMs: 1500,
      replyFor: ({ agent, text }) => {
        if (agent === "director") {
          if (text.includes("opening this")) {
            return "Welcome to this clinical huddle — I'm Elena, and I'm joined by Sophie and Jenny. What would you like to confirm for the package?\nNEXT_SPEAKER: none"
          }
          if (text.includes("Latest answer from the user:")) {
            return "Thanks — let's bring in the clinical lens.\nNEXT_SPEAKER: jenny-md"
          }
          return "Let's keep going.\nNEXT_SPEAKER: none"
        }
        if (agent === "jenny-md") {
          return "Quick question: is the primary endpoint overall survival or progression-free survival?"
        }
        return "Sophie should not be called on this beat."
      },
    })
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      await page.locator('[data-testid="openbio-home-huddle-btn"]').click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      await huddleView.locator('[data-testid="openbio-huddle-preset-clinical"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("2 selected")
      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Hands-Free PIND Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-tile"]')).toHaveCount(3)
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })

      const handsFreeButton = huddleView.locator('[data-testid="openbio-huddle-handsfree-btn"]')
      const status = huddleView.locator('[data-testid="openbio-huddle-handsfree-status"]')
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "false")
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "true")
      await expect(status).toBeVisible()
      await expect(status).toHaveAttribute("data-state", "listening")
      await expect(status).toContainText("Listening — speak freely")
      await expect(huddleView.locator(".openbio-huddle-mic-meter")).toBeVisible()

      const voiceState = () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __huddleVoiceTest: {
                  tracksStopped: number
                  streamsCreated: number
                  audioContextsClosed: number
                  speechFrames: number
                  level: number
                }
              }
            ).__huddleVoiceTest,
        )

      await page.evaluate(() => {
        ;(window as unknown as { __huddleVoiceTest: { level: number } }).__huddleVoiceTest.level = 0.2
      })
      await expect(status).toHaveAttribute("data-state", "hearing", { timeout: 15_000 })
      await expect(status).toContainText("Hearing you…")
      await expect
        .poll(async () => (await voiceState()).speechFrames, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(30)
      await page.evaluate(() => {
        ;(window as unknown as { __huddleVoiceTest: { level: number } }).__huddleVoiceTest.level = 0
      })
      await expect(status).toHaveAttribute("data-state", "transcribing", { timeout: 15_000 })
      await expect(status).toContainText("Transcribing locally…")
      await expect.poll(() => harness.transcribeRequests.length, { timeout: 15_000 }).toBe(1)
      expect(harness.transcribeRequests[0]?.voiceHeader).toBe("1")

      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      await expect(transcript).toContainText(
        "What should we confirm for the Phase 1/2 PIND package?",
      )
      await expect(status).toHaveAttribute("data-state", "paused_for_ai", { timeout: 15_000 })
      await expect(status).toContainText("Team speaking (mic paused)")

      const interruptButton = huddleView.locator('[data-testid="openbio-huddle-interrupt-btn"]')
      await expect(interruptButton).toBeVisible()
      const jennyTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="jenny-md"]')
      await expect(jennyTile).toHaveAttribute("data-speaking", "true", { timeout: 30_000 })
      await expect.poll(() => harness.speakRequests.at(-1)?.agentId).toBe("jenny-md")

      await interruptButton.click()
      await expect(jennyTile).toHaveAttribute("data-speaking", "false")
      await expect(interruptButton).toHaveCount(0)
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 15_000,
      })
      await expect(status).toHaveAttribute("data-state", "listening", { timeout: 15_000 })
      await expect(status).toContainText("Listening — speak freely")

      const beforeOff = await voiceState()
      expect(beforeOff.streamsCreated).toBeGreaterThanOrEqual(1)
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "false")
      await expect(status).toHaveCount(0)
      await expect
        .poll(async () => (await voiceState()).tracksStopped)
        .toBeGreaterThanOrEqual(1)
      await expect
        .poll(async () => (await voiceState()).audioContextsClosed)
        .toBeGreaterThanOrEqual(1)

      await page.evaluate(() => {
        ;(
          window as unknown as {
            __huddleVoiceTest: { denyNext: boolean }
          }
        ).__huddleVoiceTest.denyNext = true
      })
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "false")
      const notice = huddleView.locator('[data-testid="openbio-huddle-handsfree-notice"]')
      await expect(notice).toBeVisible()
      await expect(notice).toContainText("Microphone access was blocked")
      await notice.locator("button").click()
      await expect(notice).toHaveCount(0)

      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "true")
      await expect(status).toHaveAttribute("data-state", "listening")
      const beforeLeave = await voiceState()
      await huddleView.locator('[data-testid="openbio-huddle-leave-btn"]').click()
      await expect(huddleView).toBeHidden()
      await expect
        .poll(async () => (await voiceState()).tracksStopped)
        .toBeGreaterThan(beforeLeave.tracksStopped)
      await expect
        .poll(async () => (await voiceState()).audioContextsClosed)
        .toBeGreaterThan(beforeLeave.audioContextsClosed)

      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test("renders archived chair, specialist, and wrap-up Huddle prompts as compact pills instead of raw instructions", async ({
    page,
  }) => {
    const archivedPrompt = [
      "[OpenBio Team Huddle]",
      "Mode: mock-fda-pre-ind",
      "Round: kickoff",
      "Stage: chair-opening",
      "Topic: Phase 1/2 PIND Strategy Review",
      "Speaker: Elena",
      "Agent: director",
      "WrapUp: false",
      "Question: How should we position the Phase 1/2 PIND strategy?",
      "[/OpenBio Team Huddle]",
      "",
      "You are Elena (director) · Project Director, the Meeting Chair opening this Mock FDA Pre-IND Meeting Rehearsal.",
      "Open the call out loud right now in 2–3 short spoken sentences.",
      "Meeting topic: Phase 1/2 PIND Strategy Review",
    ].join("\n")
    const messages = [
      {
        info: {
          id: "msg_archived_huddle_user",
          sessionID: planSessionID,
          role: "user",
          time: { created: Date.now() - 5_000 },
          agent: "director",
          model,
        },
        parts: [
          {
            id: "prt_archived_huddle_user_text",
            sessionID: planSessionID,
            messageID: "msg_archived_huddle_user",
            type: "text",
            text: archivedPrompt,
          },
        ],
      },
      {
        info: {
          id: "msg_archived_huddle_assistant",
          sessionID: planSessionID,
          parentID: "msg_archived_huddle_user",
          role: "assistant",
          time: { created: Date.now() - 4_000, completed: Date.now() - 1_000 },
          agent: "director",
          model,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: "prt_archived_huddle_assistant_text",
            sessionID: planSessionID,
            messageID: "msg_archived_huddle_assistant",
            type: "text",
            text: "Welcome to the call — what is the asset stage and main goal?",
          },
        ],
      },
    ]
    const harness = await setupHuddleHarness(page, {
      initialSessions: [
        {
          id: planSessionID,
          projectID,
          directory: "",
          title: "Archived Team Huddle",
          agent: "plan",
          time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
        },
      ],
      messagesBySession: { [planSessionID]: messages },
    })
    try {
      await page.goto(`/${base64Encode(harness.directory)}/session/${planSessionID}`)
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))

      const bubble = page.locator("[data-openbio-huddle-message]")
      await expect(bubble).toBeVisible()
      await expect(bubble.locator('[data-testid="openbio-huddle-archived-pill"]')).toContainText(
        "Team Huddle · Mock FDA Pre-IND · Phase 1/2 PIND Strategy Review",
      )
      await expect(bubble.locator('[data-testid="openbio-huddle-archived-focus"]')).toHaveText(
        "How should we position the Phase 1/2 PIND strategy?",
      )
      await expect(bubble).toContainText("To Elena")
      await expect(bubble).not.toContainText("You are Elena")
      await expect(bubble).not.toContainText("[OpenBio Team Huddle]")
      await expect(bubble).not.toContainText("NEXT_SPEAKER")
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })
})

type HuddleReplyInput = { agent: string; text: string; index: number }

type HuddleHarnessOptions = {
  replies?: Record<string, string>
  replyFor?: (input: HuddleReplyInput) => string | undefined
  handsFreeStub?: boolean
  voiceTranscript?: string
  transcribeDelayMs?: number
  initialSessions?: Array<{ id: string } & Record<string, unknown>>
  messagesBySession?: Record<string, unknown[]>
}

async function setupHuddleHarness(page: Page, options: HuddleHarnessOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "openbio-vt4-4-e2e-"))
  const sessions: Array<{ id: string } & Record<string, unknown>> = (options.initialSessions ?? []).map(
    (session) => ({
      ...session,
      directory,
    }),
  )
  const pendingEvents: Array<{ directory: string; payload: Record<string, unknown> }> = []
  const promptRequests: Array<{ sessionID: string; agent?: string; text: string }> = []
  const speakRequests: Array<{ agentId?: string; text?: string }> = []
  const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = []
  const transcribeRequests: Array<{ voiceHeader?: string; contentType: string }> = []
  const externalRequests: string[] = []
  let replyCounter = 0

  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.protocol !== "http:" && url.protocol !== "https:") return
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return
    externalRequests.push(request.url())
  })

  const pushReply = (sessionID: string, agent: string, parentID: string, text: string) => {
    replyCounter += 1
    const messageID = `msg_vt_huddle_reply_${replyCounter}`
    const assistant = {
      info: {
        id: messageID,
        sessionID,
        parentID,
        role: "assistant",
        time: { created: Date.now() - 100, completed: Date.now() },
        agent,
        model,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: `prt_${messageID}`,
          sessionID,
          messageID,
          type: "text",
          text,
        },
      ],
    }
    pendingEvents.push(
      {
        directory,
        payload: { id: `evt_msg_${messageID}`, type: "message.updated", properties: { info: assistant.info } },
      },
      {
        directory,
        payload: {
          id: `evt_part_${messageID}`,
          type: "message.part.updated",
          properties: { part: assistant.parts[0] },
        },
      },
    )
    return assistant
  }

  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: projectID,
      name: "OpenBio Huddle E2E",
      worktree: directory,
      vcs: "git",
      sandboxes: [],
      time: { created: Date.now() - 60_000, updated: Date.now() },
    },
    provider: {
      all: [
        {
          id: "mock",
          name: "Mock",
          models: {
            "mock-model": {
              id: "mock-model",
              name: "Mock Model",
              cost: { input: 0, output: 0 },
              limit: { context: 200_000 },
            },
          },
        },
      ],
      connected: ["mock"],
      default: model,
    },
    sessions,
    pageMessages: (sessionID) => ({ items: options.messagesBySession?.[sessionID] ?? [] }),
    events: () => pendingEvents.splice(0),
    eventRetry: 16,
    fileList: () => [],
  })

  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname

    if (path === "/agent" && request.method() === "GET") return json(route, AGENTS)

    if (path === "/session" && request.method() === "POST") {
      const body = (request.postDataJSON() ?? {}) as Record<string, unknown>
      const agent = typeof body.agent === "string" ? body.agent : "build"
      const id = agent === "plan" ? planSessionID : agent === "chat" ? "ses_vt_huddle_chat_1" : agentSessionID
      const session = {
        id,
        projectID,
        directory,
        title: agent === "plan" ? "Team Huddle Plan" : "Team Huddle Agent",
        agent,
        model,
        time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
      }
      createdSessions.push({ id, body })
      if (!sessions.some((item) => item.id === id)) sessions.push(session)
      return json(route, session)
    }

    const prompt = path.match(/^\/session\/([^/]+)\/prompt_async$/)
    if (prompt && request.method() === "POST") {
      const sessionID = prompt[1]!
      const body = (request.postDataJSON() ?? {}) as PromptBody
      const agent = body.agent ?? "plan"
      const text = promptText(body)
      const index = promptRequests.length
      promptRequests.push({ sessionID, agent, text })
      const reply =
        options.replyFor?.({ agent, text, index }) ??
        options.replies?.[agent] ??
        `${agent} replies to the huddle.`
      const parentID = body.messageID ?? `msg_vt_huddle_user_${replyCounter + 1}`
      pushReply(sessionID, agent, parentID, reply)
      return noContent(route)
    }

    return route.fallback()
  })

  await page.route("**/api/openbio/voice/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())

    if (url.pathname === "/api/openbio/voice/status" && request.method() === "GET") {
      return json(route, VOICE_STATUS)
    }
    if (url.pathname === "/api/openbio/voice/transcribe" && request.method() === "POST") {
      transcribeRequests.push({
        voiceHeader: request.headers()["x-openbio-voice"],
        contentType: request.headers()["content-type"] ?? "",
      })
      if (options.transcribeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.transcribeDelayMs))
      }
      return json(route, {
        ok: true,
        text: options.voiceTranscript ?? "Hands-free follow-up question",
        language: "en",
        duration_sec: 1.2,
        elapsed_sec: 0.3,
        rtf: 0.25,
        segments: [{ start: 0, end: 1.2, text: options.voiceTranscript ?? "Hands-free follow-up question" }],
      })
    }
    if (url.pathname === "/api/openbio/voice/speak" && request.method() === "POST") {
      expect(request.headers()["x-openbio-voice"]).toBe("1")
      const body = (request.postDataJSON() ?? {}) as { agentId?: string; text?: string }
      speakRequests.push(body)
      return route.fulfill({
        status: 200,
        contentType: "audio/wav",
        headers: {
          "cache-control": "no-store",
          "x-openbio-voice-agent": body.agentId ?? "director",
          "x-openbio-voice-id": `voice-${body.agentId ?? "director"}`,
          "x-openbio-voice-cache": "miss",
        },
        body: WAV_BYTES,
      })
    }
    return route.fulfill({ status: 404, contentType: "application/json", body: '{"ok":false}' })
  })

  await page.addInitScript(
    ({ directory }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: {
            newLayoutDesigns: true,
            editToolPartsExpanded: true,
            showReasoningSummaries: true,
          },
        }),
      )
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
    },
    { directory },
  )

  if (options.handsFreeStub) {
    await page.addInitScript(() => {
      const state = {
        tracksStopped: 0,
        streamsCreated: 0,
        audioContextsClosed: 0,
        recordersStopped: 0,
        speechFrames: 0,
        level: 0,
        denyNext: false,
      }
      ;(window as unknown as { __huddleVoiceTest: typeof state }).__huddleVoiceTest = state

      const mediaDevices = {
        getUserMedia: async () => {
          if (state.denyNext) {
            state.denyNext = false
            const error = new Error("Permission denied")
            error.name = "NotAllowedError"
            throw error
          }
          state.streamsCreated += 1
          const track = {
            kind: "audio",
            stop: () => {
              state.tracksStopped += 1
            },
          }
          return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
          }
        },
      }
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices })

      class FakeAudioContext {
        state = "running"
        createMediaStreamSource() {
          return { connect: () => {}, disconnect: () => {} }
        }
        createAnalyser() {
          return {
            fftSize: 256,
            smoothingTimeConstant: 0,
            connect: () => {},
            disconnect: () => {},
            getByteTimeDomainData: (buffer: Uint8Array) => {
              const level = state.level
              if (level > 0) state.speechFrames += 1
              for (let index = 0; index < buffer.length; index++) {
                if (level <= 0) {
                  buffer[index] = 128
                  continue
                }
                const sign = index % 2 === 0 ? 1 : -1
                buffer[index] = Math.max(0, Math.min(255, Math.round(128 + sign * level * 128)))
              }
            },
          }
        }
        resume() {
          return Promise.resolve()
        }
        close() {
          state.audioContextsClosed += 1
          this.state = "closed"
          return Promise.resolve()
        }
      }
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        writable: true,
        value: FakeAudioContext,
      })

      class FakeMediaRecorder {
        static isTypeSupported(type: string) {
          return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].includes(type)
        }
        state = "inactive"
        mimeType: string
        ondataavailable: ((event: { data: Blob }) => void) | null = null
        onstop: (() => void) | null = null
        onerror: (() => void) | null = null
        constructor(_stream: unknown, recorderOptions?: { mimeType?: string }) {
          this.mimeType = recorderOptions?.mimeType ?? "audio/webm"
        }
        start() {
          this.state = "recording"
        }
        stop() {
          if (this.state === "inactive") return
          this.state = "inactive"
          state.recordersStopped += 1
          setTimeout(() => {
            this.ondataavailable?.({ data: new Blob(["huddle-voice"], { type: this.mimeType }) })
            this.onstop?.()
          }, 10)
        }
      }
      Object.defineProperty(window, "MediaRecorder", {
        configurable: true,
        writable: true,
        value: FakeMediaRecorder,
      })
    })
  }

  return {
    directory,
    promptRequests,
    speakRequests,
    createdSessions,
    transcribeRequests,
    externalRequests,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}
