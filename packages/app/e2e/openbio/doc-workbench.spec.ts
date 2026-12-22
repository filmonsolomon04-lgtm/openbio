import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_doc_workbench"
const planSessionID = "ses_openbio_doc_plan"
const agentSessionPrefix = "ses_openbio_doc_agent"
const chatSessionPrefix = "ses_openbio_doc_chat"
const model = { providerID: "mock", modelID: "mock-model" }

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  {
    name: "plan",
    description:
      "Read-only strategy, planning, and draft review (reads workspace files, never edits or runs commands)",
    mode: "primary",
    native: false,
    model,
  },
  { name: "chat", description: "Plain AI chat, no tools", mode: "primary", native: false, model },
  { name: "director", description: "Elena · Project Director", mode: "all", native: false, model },
  { name: "sophie-reg", description: "Sophie · Regulatory Affairs", mode: "all", native: false, model },
  { name: "jenny-md", description: "Jenny, MD · Clinical & Medical Reviewer", mode: "all", native: false, model },
  { name: "bob-biostats", description: "Bob · Biostatistician", mode: "all", native: false, model },
  { name: "marcus-cmc", description: "Marcus · CMC & Biopharm", mode: "all", native: false, model },
  { name: "hannah-clinpharm", description: "Hannah · Clinical Pharmacology", mode: "all", native: false, model },
  { name: "anders-nonclinical", description: "Anders · Nonclinical", mode: "all", native: false, model },
  { name: "claire-writer", description: "Claire · Medical Writer", mode: "all", native: false, model },
  { name: "nadia-qa", description: "Nadia · QA / QC Verifier", mode: "all", native: false, model },
  { name: "victor-redteam", description: "Victor · Red Team / Mock FDA", mode: "all", native: false, model },
  { name: "ectd-publisher", description: "eCTD Publisher · Publishing & Layout", mode: "subagent", native: false, model },
]

const PDF_PATH = "regulatory/pind_briefing.pdf"
const SECOND_PDF_PATH = "regulatory/second_review.pdf"
const DIRECTIVE_PDF_PATH = "drafts/pind_meeting_request.pdf"
const ARCHIVED_PDF_PATH = "archive/old_briefing.pdf"
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n")
const UPDATED_PDF_BYTES = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Updated true >>\nendobj\ntrailer\n<<>>\n%%EOF\n",
)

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

type MockMessage = {
  info: Record<string, unknown> & { id: string; role: "user" | "assistant" }
  parts: Array<Record<string, unknown> & { id: string; type: string }>
}

function userMessage(id: string, sessionID: string, text: string): MockMessage {
  return {
    info: {
      id,
      sessionID,
      role: "user",
      time: { created: Date.now() - 7_000 },
      agent: "plan",
      model,
    },
    parts: [{ id: `prt_${id}`, sessionID, messageID: id, type: "text", text }],
  }
}

function assistantMessage(id: string, parentID: string, sessionID: string, text: string): MockMessage {
  return {
    info: {
      id,
      sessionID,
      parentID,
      role: "assistant",
      time: { created: Date.now() - 6_000, completed: Date.now() - 5_000 },
      agent: "director",
      model,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: `prt_${id}`, sessionID, messageID: id, type: "text", text }],
  }
}

async function openPdfFromPicker(page: Page, path: string) {
  await page.getByTestId("openbio-doc-browse-btn").click()
  const picker = page.getByTestId("openbio-doc-picker")
  await expect(picker).toBeVisible()
  const search = page.getByTestId("openbio-doc-search")
  await expect(search).toHaveAttribute("placeholder", "Search project files...")
  await search.fill("")
  const item = page.locator(`[data-testid="openbio-doc-item"][data-doc-path="${path}"]`)
  await expect(item).toBeVisible()
  await item.click()
  await expect(picker).toHaveCount(0)
  await expect(page.getByTestId("openbio-doc-workbench")).toBeVisible()
}

test.describe("OpenBio PDF-only multi-tab read-only workbench", () => {
  test("opens multiple PDF tabs, closes one tab safely, auto-opens [[OPEN_DOC]] directives, shares quiet active-tab context, and remains read-only in Chat", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-doc3-e2e-"))
    const sessions: Array<{ id: string } & Record<string, unknown>> = [
      {
        id: planSessionID,
        projectID,
        directory,
        title: "Plan session",
        agent: "plan",
        time: { created: Date.now() - 10_000, updated: Date.now() - 5_000 },
      },
    ]
    const created: Array<{ sessionID: string; body: Record<string, unknown> }> = []
    const prompts: Array<{ sessionID: string; body: Record<string, unknown> }> = []
    const externalRequests: string[] = []
    const docRequests: Array<{ path: string; method: string; header: string | undefined }> = []
    const forbiddenReadWrite: string[] = []
    const rawRequests: Array<{ path: string | null; header: string | undefined }> = []
    const pendingEvents: Array<{ directory: string; payload: Record<string, unknown> }> = []
    const messagesBySession = new Map<string, MockMessage[]>()
    let planCount = 0
    let chatCount = 0
    let agentCount = 0
    let replyCounter = 0

    const userMsg = userMessage("msg_doc_user", planSessionID, "Review the workspace strategy.")
    const initialAssistant = assistantMessage(
      "msg_doc_assistant_initial",
      userMsg.info.id,
      planSessionID,
      "Plan is ready for review.",
    )
    messagesBySession.set(planSessionID, [userMsg, initialAssistant])

    const docs = new Map<
      string,
      {
        path: string
        name: string
        ext: ".pdf"
        kind: "pdf"
        content: Buffer
        mtimeMs: number
        archived?: boolean
        companionSourcePath?: string
      }
    >([
      [
        ARCHIVED_PDF_PATH,
        {
          path: ARCHIVED_PDF_PATH,
          name: "old_briefing.pdf",
          ext: ".pdf",
          kind: "pdf",
          content: PDF_BYTES,
          mtimeMs: 1100,
          archived: true,
        },
      ],
      [
        PDF_PATH,
        {
          path: PDF_PATH,
          name: "pind_briefing.pdf",
          ext: ".pdf",
          kind: "pdf",
          content: PDF_BYTES,
          mtimeMs: 1200,
          companionSourcePath: "regulatory/pind_briefing.md",
        },
      ],
      [
        SECOND_PDF_PATH,
        {
          path: SECOND_PDF_PATH,
          name: "second_review.pdf",
          ext: ".pdf",
          kind: "pdf",
          content: PDF_BYTES,
          mtimeMs: 1300,
        },
      ],
      [
        DIRECTIVE_PDF_PATH,
        {
          path: DIRECTIVE_PDF_PATH,
          name: "pind_meeting_request.pdf",
          ext: ".pdf",
          kind: "pdf",
          content: PDF_BYTES,
          mtimeMs: 1400,
          companionSourcePath: "drafts/pind_meeting_request.md",
        },
      ],
    ])

    const pushAssistantReply = (
      sessionID: string,
      parentID: string,
      text: string,
      options?: { completed?: boolean },
    ) => {
      replyCounter += 1
      const messageID = `msg_doc_auto_${Date.now()}_${replyCounter}`
      const assistant = assistantMessage(messageID, parentID, sessionID, text)
      const created = Date.now()
      assistant.info.time =
        options?.completed === false ? { created } : { created, completed: created + 1 }
      const list = messagesBySession.get(sessionID) ?? []
      list.push(assistant)
      messagesBySession.set(sessionID, list)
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
      return messageID
    }
    const pushSessionStatus = (status: Record<string, unknown>) => {
      pendingEvents.push({
        directory,
        payload: {
          id: `evt_status_${Date.now()}_${replyCounter++}`,
          type: "session.status",
          properties: { sessionID: planSessionID, status },
        },
      })
    }

    page.on("request", (request) => {
      const url = new URL(request.url())
      if (url.protocol !== "http:" && url.protocol !== "https:") return
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return
      externalRequests.push(request.url())
    })

    try {
      await mockOpenCodeServer(page, {
        directory,
        project: {
          id: projectID,
          name: "OpenBio PDF Workbench E2E",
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
        pageMessages: (sessionID) => ({ items: messagesBySession.get(sessionID) ?? [] }),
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
          const id =
            agent === "plan"
              ? `${planSessionID}_${++planCount}`
              : agent === "chat"
                ? `${chatSessionPrefix}_${++chatCount}`
                : `${agentSessionPrefix}_${++agentCount}`
          const session = {
            id,
            projectID,
            directory,
            title: `${agent === "chat" ? "Chat" : agent === "plan" ? "Plan" : "Agent"} ${id}`,
            agent,
            time: { created: Date.now(), updated: Date.now() },
          }
          created.push({ sessionID: id, body })
          sessions.push(session)
          messagesBySession.set(id, [])
          return json(route, session)
        }

        const session = path.match(/^\/session\/([^/]+)$/)
        if (session && request.method() === "GET") {
          const id = session[1]!
          if (id !== "status" && id !== "active" && !sessions.some((item) => item.id === id)) {
            return json(route, { name: "NotFoundError", data: { message: `Session not found: ${id}` } }, 404)
          }
        }

        const prompt = path.match(/^\/session\/([^/]+)\/prompt_async$/)
        if (prompt && request.method() === "POST") {
          prompts.push({
            sessionID: prompt[1]!,
            body: (request.postDataJSON() ?? {}) as Record<string, unknown>,
          })
          return noContent(route)
        }

        if (path.startsWith("/api/openbio/doc/")) {
          const header = request.headers()["x-openbio-doc"]
          docRequests.push({ path, method: request.method(), header })
          if (header !== "1") {
            return json(route, { error: "forbidden", message: "Missing X-OpenBio-Doc header" }, 403)
          }

          if ((path === "/api/openbio/doc/read" || path === "/api/openbio/doc/write") && request.method() !== "GET") {
            forbiddenReadWrite.push(`${request.method()} ${path}`)
          }

          if (path === "/api/openbio/doc/list" && request.method() === "GET") {
            const files = [...docs.values()].map((entry) => ({
              path: entry.path,
              name: entry.name,
              ext: entry.ext,
              kind: entry.kind,
              size: entry.content.byteLength,
              mtimeMs: entry.mtimeMs,
              archived: entry.archived === true,
              ...(entry.companionSourcePath ? { companionSourcePath: entry.companionSourcePath } : {}),
            }))
            return json(route, { ok: true, directory: url.searchParams.get("directory"), files, truncated: false })
          }

          if (path === "/api/openbio/doc/raw" && request.method() === "GET") {
            const rel = url.searchParams.get("path") ?? ""
            rawRequests.push({ path: rel, header })
            const entry = docs.get(rel)
            if (!entry) return json(route, { error: "not_found", message: "File not found" }, 404)
            return route.fulfill({
              status: 200,
              contentType: "application/pdf",
              headers: {
                "Content-Disposition": `inline; filename="${entry.name}"`,
                "X-Content-Type-Options": "nosniff",
                "X-OpenBio-Doc-Mtime": String(entry.mtimeMs),
                "Cache-Control": "no-store",
              },
              body: entry.content,
            })
          }

          if (path === "/api/openbio/doc/read" || path === "/api/openbio/doc/write") {
            forbiddenReadWrite.push(`${request.method()} ${path}`)
            return json(
              route,
              {
                error: "read_only",
                message: "Document viewer is strictly read-only; edits must be executed by Agent.",
              },
              405,
            )
          }

          return json(route, { error: "not_found", message: "Not found" }, 404)
        }

        return route.fallback()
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

      await page.goto(`/${base64Encode(directory)}/session/${planSessionID}`)

      const composer = page.locator('[data-component="openbio-composer"]')
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      const docToggle = page.getByTestId("openbio-doc-toggle-btn")
      const workbench = page.getByTestId("openbio-doc-workbench")
      const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')

      await expectAppVisible(composer)
      await expect(modeToggle.locator('[data-openbio-mode="plan"]')).toHaveAttribute("aria-pressed", "true")
      await expect(docToggle).toHaveCount(1)
      await expect(docToggle).toBeVisible()
      await expect(workbench).toHaveCount(0)

      // Open split-screen viewer; strictly one Documents header button.
      await docToggle.click()
      await expect(workbench).toBeVisible()
      await expect(page.getByTestId("openbio-doc-tabbar")).toBeVisible()
      await expect(page.getByTestId("openbio-doc-browse-btn")).toContainText("+ Files")
      await expect(page.getByTestId("openbio-doc-collapse-btn")).toBeVisible()
      await expect(workbench).not.toContainText(/workspace/i)

      // File picker search copy uses project wording and Escape closes the picker.
      await page.getByTestId("openbio-doc-browse-btn").click()
      await expect(page.getByTestId("openbio-doc-picker")).toBeVisible()
      await expect(page.getByTestId("openbio-doc-search")).toHaveAttribute(
        "placeholder",
        "Search project files...",
      )
      const pickerPaths = await page
        .getByTestId("openbio-doc-item")
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-doc-path")))
      expect(pickerPaths).toEqual([
        DIRECTIVE_PDF_PATH,
        PDF_PATH,
        SECOND_PDF_PATH,
        ARCHIVED_PDF_PATH,
      ])
      const archivedPickerItem = page.locator(
        `[data-testid="openbio-doc-item"][data-doc-path="${ARCHIVED_PDF_PATH}"]`,
      )
      await expect(archivedPickerItem.getByTestId("openbio-doc-archived-badge")).toBeVisible()
      const activePickerItem = page.locator(`[data-testid="openbio-doc-item"][data-doc-path="${PDF_PATH}"]`)
      await expect(activePickerItem.getByTestId("openbio-doc-archived-badge")).toHaveCount(0)
      await page.keyboard.press("Escape")
      await expect(page.getByTestId("openbio-doc-picker")).toHaveCount(0)
      await page.getByTestId("openbio-doc-browse-btn").click()
      await expect(page.getByTestId("openbio-doc-picker")).toBeVisible()
      await page.locator('[data-component="openbio-composer"]').click({ position: { x: 4, y: 4 } })
      await expect(page.getByTestId("openbio-doc-picker")).toHaveCount(0)

      // Opening an archived copy shows Archived badges in the tab and action bar.
      await openPdfFromPicker(page, ARCHIVED_PDF_PATH)
      const archivedTab = page.locator(
        `[data-testid="openbio-doc-tab"][data-path="${ARCHIVED_PDF_PATH}"]`,
      )
      await expect(archivedTab.getByTestId("openbio-doc-tab-archived-badge")).toBeVisible()
      await expect(page.getByTestId("openbio-doc-active-archived-badge")).toBeVisible()
      await archivedTab.getByTestId("openbio-doc-tab-close").click()
      await expect(page.getByTestId("openbio-doc-tab")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-active-archived-badge")).toHaveCount(0)

      await openPdfFromPicker(page, PDF_PATH)
      await expect(page.getByTestId("openbio-doc-pdf-frame")).toHaveAttribute("src", /^blob:/)
      await openPdfFromPicker(page, SECOND_PDF_PATH)
      await expect(page.getByTestId("openbio-doc-tab")).toHaveCount(2)
      const firstTab = page.locator(`[data-testid="openbio-doc-tab"][data-path="${PDF_PATH}"]`)
      const secondTab = page.locator(`[data-testid="openbio-doc-tab"][data-path="${SECOND_PDF_PATH}"]`)
      await expect(firstTab).toBeVisible()
      await expect(secondTab).toBeVisible()
      await expect(secondTab).toHaveAttribute("data-active", "")
      await expect(page.getByTestId("openbio-doc-toggle-count")).toHaveText("2")

      // Switch tabs and close only the second tab with ×.
      await firstTab.click()
      await expect(firstTab).toHaveAttribute("data-active", "")
      await expect(page.getByTestId("openbio-doc-pdf-frame")).toHaveAttribute("src", /^blob:/)
      await expect
        .poll(() => rawRequests.map((item) => item.path))
        .toContain(PDF_PATH)
      await secondTab.getByTestId("openbio-doc-tab-close").click()
      await expect(page.getByTestId("openbio-doc-tab")).toHaveCount(1)
      await expect(secondTab).toHaveCount(0)
      await expect(firstTab).toHaveAttribute("data-active", "")
      await expect(page.getByTestId("openbio-doc-toggle-count")).toHaveText("1")

      // No direct Markdown/editor controls remain in the PDF-only viewer.
      await expect(page.getByTestId("openbio-doc-editor")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-save-btn")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-mode-edit")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-preview")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-companion-btn")).toHaveCount(0)
      await expect(page.locator("textarea")).toHaveCount(0)

      // Recompiled PDF on disk auto-refreshes the active visible tab.
      docs.get(PDF_PATH)!.content = UPDATED_PDF_BYTES
      docs.get(PDF_PATH)!.mtimeMs = 6200
      const rawBeforeUpdate = rawRequests.length
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      await expect.poll(() => rawRequests.length).toBeGreaterThan(rawBeforeUpdate)
      await expect(page.getByTestId("openbio-doc-updated-pill")).toContainText("PDF updated")
      await expect.poll(() => rawRequests.at(-1)?.path).toBe(PDF_PATH)

      // Simplified viewer header: bridge buttons and their secondary row are gone.
      await expect(page.getByTestId("openbio-doc-review-plan-btn")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-edit-agent-btn")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-open-tab-btn")).toBeVisible()
      await expect(page.getByTestId("openbio-doc-open-tab-btn")).toBeEnabled()
      await expect(page.getByTestId("openbio-doc-readonly-pill")).toHaveText("Read-only PDF")
      await expect(page.getByTestId("openbio-doc-collapse-btn")).toBeVisible()

      // While thinking/exploring, no Send to Agent button appears even with actionable text without [[READY_FOR_AGENT]].
      const sendToAgent = page.locator('[data-action="openbio-send-to-agent"]')
      pushSessionStatus({ type: "busy" })
      pushAssistantReply(
        planSessionID,
        userMsg.info.id,
        "## Draft Plan\n\n1. Update the clinical section.\n2. Recompile the briefing PDF.",
      )
      pushAssistantReply(planSessionID, userMsg.info.id, "Exploring 2 reads, 4 searches", {
        completed: false,
      })
      await expect(page.getByText("Exploring 2 reads, 4 searches")).toBeVisible()
      await expect(sendToAgent).toHaveCount(0)
      pushSessionStatus({ type: "idle" })

      // Q&A without [[READY_FOR_AGENT]] does not show Send to Agent.
      pushAssistantReply(planSessionID, userMsg.info.id, "The PIND number is PIND 172578.")
      await expect(page.getByText("The PIND number is PIND 172578.")).toBeVisible()
      await expect(sendToAgent).toHaveCount(0)

      // Short [[OPEN_DOC: ...]] acknowledgement opens the PDF without any Send to Agent button.
      const directiveMessageID = pushAssistantReply(
        planSessionID,
        userMsg.info.id,
        "Here is the meeting request — I've opened it in the viewer for you. [[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
      )
      await expect(page.getByText("Here is the meeting request")).toBeVisible()
      await expect(page.locator("body")).not.toContainText("[[OPEN_DOC")
      await expect(page.locator("body")).not.toContainText("[[READY_FOR_AGENT")
      await expect(sendToAgent).toHaveCount(0)
      await expect
        .poll(() => rawRequests.map((item) => item.path))
        .toContain(DIRECTIVE_PDF_PATH)
      const directiveTab = page.locator(
        `[data-testid="openbio-doc-tab"][data-path="${DIRECTIVE_PDF_PATH}"]`,
      )
      await expect(directiveTab).toBeVisible()
      await expect(directiveTab).toHaveAttribute("data-active", "")
      await expect(page.getByTestId("openbio-doc-tab")).toHaveCount(2)
      expect(directiveMessageID).toContain("msg_doc_auto_")

      // Plan mode quietly includes active and other open PDF tabs behind the scenes, with no visible chip.
      const planRequest = page.waitForRequest(
        (candidate) =>
          candidate.method() === "POST" &&
          new URL(candidate.url()).pathname === `/session/${planSessionID}/prompt_async`,
      )
      await editor.click()
      await page.keyboard.type("Summarize the open meeting request.")
      await page.locator('[data-component="openbio-composer"] [data-action="prompt-submit"]').click()
      await planRequest
      await expect.poll(() => prompts.length).toBe(1)
      const planBody = JSON.stringify(prompts[0]!.body)
      expect(planBody).toContain("OPENBIO_DOC_CONTEXT")
      expect(planBody).toContain(DIRECTIVE_PDF_PATH)
      expect(planBody).toContain(PDF_PATH)
      expect(planBody).toContain("Summarize the open meeting request.")
      await expect(page.getByTestId("openbio-doc-message-chip")).toHaveCount(0)
      await expect(page.getByText("Summarize the open meeting request.")).toBeVisible()
      await expect(page.locator("body")).not.toContainText("OPENBIO_DOC_CONTEXT")

      // Switching to Agent keeps the PDF viewer and also sends quiet open-tab context.
      const agentCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await modeToggle.locator('[data-openbio-mode="agent"]').click()
      await agentCreate
      await expect(page).toHaveURL(new RegExp(`${agentSessionPrefix}_1`))
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByTestId("openbio-doc-toggle-btn")).toHaveCount(1)
      const agentRequest = page.waitForRequest(
        (candidate) =>
          candidate.method() === "POST" &&
          new URL(candidate.url()).pathname === `/session/${agentSessionPrefix}_1/prompt_async`,
      )
      await editor.click()
      await page.keyboard.type("Please tighten the clinical summary.")
      await page.locator('[data-component="openbio-composer"] [data-action="prompt-submit"]').click()
      await agentRequest
      await expect.poll(() => prompts.length).toBe(2)
      const agentBody = JSON.stringify(prompts[1]!.body)
      expect(agentBody).toContain("OPENBIO_DOC_CONTEXT")
      expect(agentBody).toContain(DIRECTIVE_PDF_PATH)
      expect(agentBody).toContain(PDF_PATH)
      expect(agentBody).toContain("Please tighten the clinical summary.")
      await expect(page.locator("body")).not.toContainText("OPENBIO_DOC_CONTEXT")

      // Chat mode keeps the PDF viewer read-only, hides all workspace/PDF context, and injects nothing into Chat.
      const chatCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await modeToggle.locator('[data-openbio-mode="chat"]').click()
      await chatCreate
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(modeToggle.locator('[data-openbio-mode="chat"]')).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByTestId("openbio-doc-toggle-btn")).toHaveCount(1)
      await expect(workbench).toBeVisible()
      await expect(page.getByTestId("openbio-doc-pdf-frame")).toHaveAttribute("src", /^blob:/)
      await expect(page.getByTestId("openbio-doc-chat-isolated-badge")).toHaveText(
        "Chat AI cannot access project files",
      )
      await expect(workbench).not.toContainText(/workspace/i)
      await expect(page.getByTestId("openbio-doc-review-plan-btn")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-edit-agent-btn")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-readonly-pill")).toHaveText("Read-only PDF")
      await expect(page.getByTestId("openbio-doc-attachment-pill")).toHaveCount(0)
      await expect.poll(async () => (await editor.innerText()).trim()).toBe("")
      expect(prompts).toHaveLength(2)

      const chatRequest = page.waitForRequest(
        (candidate) =>
          candidate.method() === "POST" &&
          new URL(candidate.url()).pathname === `/session/${chatSessionPrefix}_1/prompt_async`,
      )
      await editor.click()
      await page.keyboard.type("Explain the concept without files.")
      await page.locator('[data-component="openbio-composer"] [data-action="prompt-submit"]').click()
      await chatRequest
      await expect.poll(() => prompts.length).toBe(3)
      const chatBody = JSON.stringify(prompts[2]!.body)
      expect(chatBody).toContain("Explain the concept without files.")
      expect(chatBody).not.toContain("OPENBIO_DOC_CONTEXT")
      expect(chatBody).not.toContain("OPEN_DOC")
      expect(chatBody).not.toContain(DIRECTIVE_PDF_PATH)
      expect(chatBody).not.toContain(PDF_PATH)
      expect(chatBody).not.toContain("Read-only PDF")
      await expect(page.getByTestId("openbio-doc-message-chip")).toHaveCount(0)

      // Collapse hides the viewer while preserving open tabs; reopening restores them.
      await page.getByTestId("openbio-doc-collapse-btn").click()
      await expect(workbench).toHaveCount(0)
      await page.getByTestId("openbio-doc-toggle-btn").click()
      await expect(workbench).toBeVisible()
      await expect(page.getByTestId("openbio-doc-tab")).toHaveCount(2)

      expect(forbiddenReadWrite).toEqual([])
      expect(docRequests.every((request) => request.header === "1")).toBe(true)
      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
