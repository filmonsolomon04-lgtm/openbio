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

const MARKDOWN_PATH = "regulatory/pind_briefing.md"
const PDF_PATH = "regulatory/pind_briefing.pdf"
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n")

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

async function openDoc(page: Page, path: string) {
  await page.getByTestId("openbio-doc-picker-btn").click()
  await page.getByTestId("openbio-doc-search").fill("")
  await page.locator('[data-filter="all"]').click()
  const item = page.locator(`[data-testid="openbio-doc-item"][data-doc-path="${path}"]`)
  await expect(item).toBeVisible()
  await item.click()
  await expect(page.getByTestId("openbio-doc-workbench")).toBeVisible()
}

test.describe("OpenBio Document & PDF Workbench", () => {
  test("previews/edits Markdown with conflict recovery, streams local PDFs with companion source bridging, and stays isolated from Chat", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-doc2-e2e-"))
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
    const writeRequests: Array<{ body: Record<string, unknown>; header: string | undefined }> = []
    const rawRequests: Array<{ path: string | null; header: string | undefined }> = []
    let planCount = 0
    let chatCount = 0
    let agentCount = 0
    let messageCount = 0
    let conflictArmed = false

    const docs = new Map<
      string,
      { path: string; name: string; ext: string; kind: "markdown" | "pdf" | "text"; content: string | Buffer; mtimeMs: number }
    >([
      [
        MARKDOWN_PATH,
        {
          path: MARKDOWN_PATH,
          name: "pind_briefing.md",
          ext: ".md",
          kind: "markdown",
          content: [
            "# PIND Briefing Draft",
            "",
            "| Section | Owner |",
            "| --- | --- |",
            "| CMC | Marcus |",
            "| Biostatistics | Bob |",
            "",
            "Initial regulatory narrative.",
          ].join("\n"),
          mtimeMs: 1000,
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
        },
      ],
    ])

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
          name: "OpenBio Doc Workbench E2E",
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
        pageMessages: () => ({ items: [] }),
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

          if (path === "/api/openbio/doc/list" && request.method() === "GET") {
            const files = [...docs.values()].map((entry) => ({
              path: entry.path,
              name: entry.name,
              ext: entry.ext,
              kind: entry.kind,
              size: typeof entry.content === "string" ? Buffer.byteLength(entry.content) : entry.content.byteLength,
              mtimeMs: entry.mtimeMs,
            }))
            return json(route, { ok: true, directory: url.searchParams.get("directory"), files, truncated: false })
          }

          if (path === "/api/openbio/doc/read" && request.method() === "GET") {
            const rel = url.searchParams.get("path") ?? ""
            const entry = docs.get(rel)
            if (!entry || typeof entry.content !== "string") {
              return json(route, { error: "not_found", message: "File not found" }, 404)
            }
            return json(route, {
              ok: true,
              path: entry.path,
              content: entry.content,
              mtimeMs: entry.mtimeMs,
              size: Buffer.byteLength(entry.content),
              kind: entry.kind,
            })
          }

          if (path === "/api/openbio/doc/raw" && request.method() === "GET") {
            const rel = url.searchParams.get("path") ?? ""
            rawRequests.push({ path: rel, header })
            if (rel !== PDF_PATH) return json(route, { error: "not_found", message: "File not found" }, 404)
            return route.fulfill({
              status: 200,
              contentType: "application/pdf",
              headers: {
                "Content-Disposition": 'inline; filename="pind_briefing.pdf"',
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
              },
              body: PDF_BYTES,
            })
          }

          if (path === "/api/openbio/doc/write" && request.method() === "POST") {
            const body = (request.postDataJSON() ?? {}) as Record<string, unknown>
            writeRequests.push({ body, header })
            if (!body || typeof body.path !== "string" || typeof body.content !== "string") {
              return json(route, { error: "invalid_request", message: "Invalid write payload" }, 400)
            }
            const entry = docs.get(body.path)
            if (!entry || typeof entry.content !== "string") {
              return json(route, { error: "not_found", message: "File not found" }, 404)
            }
            if (body.force !== true && conflictArmed) {
              conflictArmed = false
              return json(
                route,
                { error: "conflict", message: "File changed on disk since last load", currentMtimeMs: entry.mtimeMs },
                409,
              )
            }
            entry.content = body.content
            entry.mtimeMs = entry.mtimeMs + 1000
            return json(route, {
              ok: true,
              path: entry.path,
              mtimeMs: entry.mtimeMs,
              size: Buffer.byteLength(body.content),
            })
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
      await expect(docToggle).toBeVisible()
      await expect(docToggle).toContainText("Documents")
      await expect(workbench).toHaveCount(0)

      // Plan mode: open split-screen workbench with composer still visible and interactive.
      await docToggle.click()
      await expect(workbench).toBeVisible()
      await expect(page.getByTestId("openbio-doc-resize-handle")).toBeVisible()
      await expect(composer).toBeVisible()
      await expect(editor).toBeEditable()
      await editor.fill("Composer remains usable beside the document")

      // Picker search/filter and Markdown preview rendering.
      await page.getByTestId("openbio-doc-picker-btn").click()
      const search = page.getByTestId("openbio-doc-search")
      await expect(search).toBeVisible()
      await search.fill("pind")
      await expect(page.locator('[data-testid="openbio-doc-item"]')).toHaveCount(2)
      await page.locator('[data-filter="markdown"]').click()
      await expect(page.locator('[data-testid="openbio-doc-item"]')).toHaveCount(1)
      await page.locator('[data-filter="pdf"]').click()
      await expect(page.locator('[data-testid="openbio-doc-item"]')).toHaveCount(1)
      await page.locator('[data-filter="markdown"]').click()
      await page.locator(`[data-testid="openbio-doc-item"][data-doc-path="${MARKDOWN_PATH}"]`).click()

      const preview = page.getByTestId("openbio-doc-preview")
      await expect(preview).toBeVisible()
      await expect(preview.locator("h1")).toHaveText("PIND Briefing Draft")
      await expect(preview.locator("table")).toBeVisible()
      await expect(preview).toContainText("Marcus")

      // Direct edit, save with expectedMtimeMs + CSRF header.
      await page.getByTestId("openbio-doc-mode-edit").click()
      const docEditor = page.getByTestId("openbio-doc-editor")
      await expect(docEditor).toBeVisible()
      await docEditor.fill("# PIND Briefing Draft\n\nSaved edit from workbench.\n")
      await expect(page.getByTestId("openbio-doc-dirty")).toHaveText("Unsaved changes")
      await page.getByTestId("openbio-doc-save-btn").click()
      await expect(page.getByTestId("openbio-doc-dirty")).toHaveText("Saved")
      expect(writeRequests).toHaveLength(1)
      expect(writeRequests[0]!.header).toBe("1")
      expect(writeRequests[0]!.body.expectedMtimeMs).toBe(1000)
      expect(writeRequests[0]!.body.content).toContain("Saved edit from workbench.")
      expect(String(docs.get(MARKDOWN_PATH)!.content)).toContain("Saved edit from workbench.")

      // Simulate 409 conflict and recover via Reload Disk Version.
      docs.get(MARKDOWN_PATH)!.content = "Disk version from reviewer\n\n# Changed on disk\n"
      docs.get(MARKDOWN_PATH)!.mtimeMs = 5000
      await docEditor.fill("Local draft that conflicts\n")
      conflictArmed = true
      await page.getByTestId("openbio-doc-save-btn").click()
      const conflict = page.getByTestId("openbio-doc-conflict")
      await expect(conflict).toBeVisible()
      await expect(conflict).toContainText("409 Conflict")
      await conflict.getByRole("button", { name: "Reload Disk Version" }).click()
      await expect(conflict).toHaveCount(0)
      await expect(docEditor).toHaveValue("Disk version from reviewer\n\n# Changed on disk\n")

      // Trigger another conflict and recover via Overwrite Disk (force: true).
      await docEditor.fill("Force overwrite from workbench\n")
      conflictArmed = true
      await page.getByTestId("openbio-doc-save-btn").click()
      await expect(conflict).toBeVisible()
      await conflict.getByRole("button", { name: "Overwrite Disk" }).click()
      await expect(conflict).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-dirty")).toHaveText("Saved")
      expect(writeRequests.at(-1)?.body.force).toBe(true)
      expect(String(docs.get(MARKDOWN_PATH)!.content)).toBe("Force overwrite from workbench\n")

      // Local PDF viewer with companion source + Edit in Agent bridge.
      await openDoc(page, PDF_PATH)
      const pdfFrame = page.getByTestId("openbio-doc-pdf-frame")
      await expect(pdfFrame).toBeVisible()
      await expect(pdfFrame).toHaveAttribute("src", /^blob:/)
      expect(rawRequests).toHaveLength(1)
      expect(rawRequests[0]!.header).toBe("1")
      expect(rawRequests[0]!.path).toBe(PDF_PATH)
      const companionBtn = page.getByTestId("openbio-doc-companion-btn")
      await expect(companionBtn).toBeVisible()
      await expect(companionBtn).toContainText("Open Source (pind_briefing.md)")

      const promptsBeforeBridge = prompts.length
      await page.getByTestId("openbio-doc-edit-agent-btn").click()
      await expect(page).toHaveURL(new RegExp(`${agentSessionPrefix}_1`))
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      await expect
        .poll(async () => (await editor.innerText()).trim())
        .toContain(`@${MARKDOWN_PATH}`)
      const agentPrefill = (await editor.innerText()).trim()
      expect(agentPrefill).toContain(`@${MARKDOWN_PATH}`)
      expect(agentPrefill).not.toContain(`@${PDF_PATH}`)
      expect(agentPrefill).toContain("binary PDF")
      expect(prompts.length).toBe(promptsBeforeBridge)

      // Review in Plan on Markdown switches back to Plan and prefills without auto-submit.
      await openDoc(page, MARKDOWN_PATH)
      await page.getByTestId("openbio-doc-review-plan-btn").click()
      await expect(page).toHaveURL(new RegExp(planSessionID))
      await expect(modeToggle.locator('[data-openbio-mode="plan"]')).toHaveAttribute("aria-pressed", "true")
      await expect
        .poll(async () => (await editor.innerText()).trim())
        .toContain(`@${MARKDOWN_PATH}`)
      expect(prompts.length).toBe(promptsBeforeBridge)

      // Chat isolation: toggle and workbench completely hidden/unmounted.
      const chatCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await modeToggle.locator('[data-openbio-mode="chat"]').click()
      await chatCreate
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(modeToggle.locator('[data-openbio-mode="chat"]')).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByTestId("openbio-doc-toggle-btn")).toHaveCount(0)
      await expect(page.getByTestId("openbio-doc-workbench")).toHaveCount(0)
      expect(docRequests.every((request) => request.header === "1")).toBe(true)
      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
