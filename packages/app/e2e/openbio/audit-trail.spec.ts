import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_audit_trail"
const agentSessionID = "ses_openbio_audit_agent"
const planSessionPrefix = "ses_openbio_audit_plan"
const chatSessionPrefix = "ses_openbio_audit_chat"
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
]

type MockMessage = {
  info: Record<string, unknown> & { id: string; role: "user" | "assistant" }
  parts: Array<Record<string, unknown> & { id: string; type: string }>
}

type MockAuditChange = {
  path: string
  status: string
  beforeSha256: string
  afterSha256: string
  additions: number
  deletions: number
  diff?: string
}

type MockAuditEntry = {
  sequence: number
  id: string
  timestampUtc: string
  projectDirectory: string
  sessionId: string
  messageId: string
  approvedBy: string
  executedBy: string
  reviewedBy: string[]
  reasonForChange: string
  changes: MockAuditChange[]
  prevEntryHash: string
  entryHash: string
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

function userMessage(input: {
  id: string
  sessionID: string
  agent: string
  text: string
  created: number
}): MockMessage {
  return {
    info: {
      id: input.id,
      sessionID: input.sessionID,
      role: "user",
      time: { created: input.created },
      agent: input.agent,
      model,
    },
    parts: [
      {
        id: `prt_${input.id}`,
        sessionID: input.sessionID,
        messageID: input.id,
        type: "text",
        text: input.text,
      },
    ],
  }
}

function assistantMessage(input: {
  id: string
  parentID: string
  sessionID: string
  agent: string
  text: string
  created: number
  completed?: number
}): MockMessage {
  return {
    info: {
      id: input.id,
      sessionID: input.sessionID,
      parentID: input.parentID,
      role: "assistant",
      time: { created: input.created, ...(input.completed ? { completed: input.completed } : {}) },
      agent: input.agent,
      model,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        id: `prt_${input.id}`,
        sessionID: input.sessionID,
        messageID: input.id,
        type: "text",
        text: input.text,
      },
    ],
  }
}

test.describe("OpenBio 21 CFR Part 11-style edit audit trail", () => {
  test("records new Agent edits once, verifies chain UI, exports locally, and stays isolated in Chat", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-audit-e2e-"))
    const sessions: Array<{ id: string } & Record<string, unknown>> = [
      {
        id: agentSessionID,
        projectID,
        directory,
        title: "Agent session",
        agent: "build",
        time: { created: Date.now() - 30_000, updated: Date.now() - 5_000 },
      },
    ]
    const created: Array<{ sessionID: string; body: Record<string, unknown> }> = []
    const auditRecords: Array<{ body: Record<string, unknown>; header: string | undefined }> = []
    const auditLists: Array<{ header: string | undefined }> = []
    const auditRequestUrls: string[] = []
    const externalRequests: string[] = []
    const pendingEvents: Array<{ directory: string; payload: Record<string, unknown> }> = []
    const messagesBySession = new Map<string, MockMessage[]>()
    const sessionDiffs = new Map<string, Array<Record<string, unknown>>>()
    let planCount = 0
    let chatCount = 0
    let eventCounter = 0

    const oldUser = userMessage({
      id: "msg_audit_old_user",
      sessionID: agentSessionID,
      agent: "build",
      text: "Old request before reload",
      created: Date.now() - 20_000,
    })
    const oldAssistant = assistantMessage({
      id: "msg_audit_old_assistant",
      parentID: oldUser.info.id,
      sessionID: agentSessionID,
      agent: "build",
      text: "Old work complete.",
      created: Date.now() - 19_000,
      completed: Date.now() - 18_000,
    })
    messagesBySession.set(agentSessionID, [oldUser, oldAssistant])
    sessionDiffs.set(agentSessionID, [
      {
        file: "docs/old.md",
        patch: "diff --git a/docs/old.md b/docs/old.md",
        additions: 1,
        deletions: 0,
        status: "modified",
      },
    ])

    const auditEntries: MockAuditEntry[] = [
      {
        sequence: 1,
        id: "audit_seed_1",
        timestampUtc: "2026-01-02T03:04:05.000Z",
        projectDirectory: directory,
        sessionId: agentSessionID,
        messageId: "msg_audit_seed",
        approvedBy: "Project Lead",
        executedBy: "Agent (build)",
        reviewedBy: ["Nadia (QA / QC)"],
        reasonForChange: "Update Module 3 stability section",
        changes: [
          {
            path: "docs/stability.md",
            status: "modified",
            beforeSha256: "a".repeat(64),
            afterSha256: "b".repeat(64),
            additions: 5,
            deletions: 2,
            diff: "--- a/docs/stability.md\n+++ b/docs/stability.md\n@@ -1 +1 @@\n-old line\n+new line",
          },
        ],
        prevEntryHash: "GENESIS",
        entryHash: "c".repeat(64),
      },
    ]

    const pushEvents = (messages: MockMessage[]) => {
      for (const message of messages) {
        eventCounter += 1
        pendingEvents.push({
          directory,
          payload: {
            id: `evt_audit_msg_${eventCounter}`,
            type: "message.updated",
            properties: { info: message.info },
          },
        })
        for (const part of message.parts) {
          eventCounter += 1
          pendingEvents.push({
            directory,
            payload: {
              id: `evt_audit_part_${eventCounter}`,
              type: "message.part.updated",
              properties: { part },
            },
          })
        }
      }
    }

    const pushSessionStatus = (sessionID: string, status: Record<string, unknown>) => {
      eventCounter += 1
      pendingEvents.push({
        directory,
        payload: {
          id: `evt_audit_status_${eventCounter}`,
          type: "session.status",
          properties: { sessionID, status },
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
          name: "OpenBio Audit Trail E2E",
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
              ? `${planSessionPrefix}_${++planCount}`
              : agent === "chat"
                ? `${chatSessionPrefix}_${++chatCount}`
                : `ses_openbio_audit_agent_${++planCount}`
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

        const diff = path.match(/^\/session\/([^/]+)\/diff$/)
        if (diff && request.method() === "GET") {
          return json(route, sessionDiffs.get(diff[1]!) ?? [])
        }

        if (path.startsWith("/api/openbio/audit/")) {
          auditRequestUrls.push(request.url())
          const header = request.headers()["x-openbio-audit"]
          if (path === "/api/openbio/audit/list" && request.method() === "GET") {
            auditLists.push({ header })
            if (header !== "1") {
              return json(route, { error: "forbidden", message: "Missing or invalid X-OpenBio-Audit header" }, 403)
            }
            return json(route, {
              directory: url.searchParams.get("directory") ?? directory,
              entries: auditEntries,
              integrity: { valid: true, checkedCount: auditEntries.length },
            })
          }

          if (path === "/api/openbio/audit/record" && request.method() === "POST") {
            const body = (request.postDataJSON() ?? {}) as Record<string, unknown>
            auditRecords.push({ body, header })
            if (header !== "1") {
              return json(route, { error: "forbidden", message: "Missing or invalid X-OpenBio-Audit header" }, 403)
            }
            const existing = auditEntries.find(
              (entry) => entry.sessionId === body.sessionId && entry.messageId === body.messageId,
            )
            const integrity = { valid: true, checkedCount: auditEntries.length }
            if (existing) {
              return json(route, { recorded: false, duplicate: true, entry: existing, integrity })
            }
            const sequence = auditEntries.length + 1
            const previous = auditEntries.at(-1)
            const rawChanges = Array.isArray(body.changes) ? (body.changes as Array<Record<string, unknown>>) : []
            const changes: MockAuditChange[] = rawChanges.map((change, index) => ({
              path: String(change.file ?? change.path ?? `file-${index + 1}`),
              status:
                change.status === "created" || change.status === "deleted" || change.status === "regenerated"
                  ? change.status
                  : "modified",
              beforeSha256: `${sequence}`.repeat(64).slice(0, 64),
              afterSha256: `${sequence + 1}`.repeat(64).slice(0, 64),
              additions: typeof change.additions === "number" ? change.additions : 0,
              deletions: typeof change.deletions === "number" ? change.deletions : 0,
              ...(typeof change.diff === "string" ? { diff: change.diff } : {}),
            }))
            const entry: MockAuditEntry = {
              sequence,
              id: `audit_recorded_${sequence}`,
              timestampUtc: new Date().toISOString(),
              projectDirectory: String(body.directory ?? directory),
              sessionId: String(body.sessionId ?? ""),
              messageId: String(body.messageId ?? ""),
              approvedBy: String(body.approvedBy ?? "Project User"),
              executedBy: String(body.executedBy ?? "Agent (build)"),
              reviewedBy: Array.isArray(body.reviewedBy)
                ? body.reviewedBy.filter((item): item is string => typeof item === "string")
                : [],
              reasonForChange: String(body.reasonForChange ?? ""),
              changes,
              prevEntryHash: previous?.entryHash ?? "GENESIS",
              entryHash: `${sequence + 2}`.repeat(64).slice(0, 64),
            }
            auditEntries.push(entry)
            return json(route, {
              recorded: true,
              duplicate: false,
              entry,
              integrity: { valid: true, checkedCount: auditEntries.length },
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
          localStorage.removeItem("openbio.audit.approver")
        },
        { directory },
      )

      const serverHost = process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"
      const serverPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
      const serverKey = `http://${serverHost}:${serverPort}`
      await page.goto(`/server/${base64Encode(serverKey)}/session/${agentSessionID}`)
      await expect(page).toHaveURL(/\/server\/[^/]+\/session\/ses_openbio_audit_agent$/)

      const composer = page.locator('[data-component="openbio-composer"]')
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      const auditToggle = page.getByTestId("openbio-audit-toggle-btn")
      const panel = page.getByTestId("openbio-audit-panel")

      await expectAppVisible(composer)
      await expect(page.getByText("Old work complete.")).toBeVisible()
      await expect(auditToggle).toHaveCount(1)
      await expect(auditToggle).toBeVisible()
      expect(auditRecords).toHaveLength(0)

      // Open the audit trail panel and verify the seeded chain and entry details.
      await auditToggle.click()
      await expect(panel).toBeVisible()
      await expect(panel).toContainText("21 CFR Part 11–Style Edit Audit Trail (Drafting & Review)")
      const integrity = page.getByTestId("openbio-audit-integrity")
      await expect(integrity).toHaveText("Chain Verified")
      await expect(integrity).toHaveAttribute("data-integrity", "valid")

      const sealedEntry = page.locator('[data-testid="openbio-audit-entry"][data-sequence="1"]')
      await expect(sealedEntry).toBeVisible()
      await expect(sealedEntry).toContainText("2026-01-02T03:04:05.000Z")
      await expect(sealedEntry).toContainText("Project Lead")
      await expect(sealedEntry).toContainText("Agent (build)")
      await expect(sealedEntry).toContainText("Nadia (QA / QC)")
      await expect(sealedEntry).toContainText("Update Module 3 stability section")
      await expect(sealedEntry).toContainText("docs/stability.md")
      await expect(sealedEntry).toContainText("+5 / -2")
      await expect(sealedEntry).toContainText("c".repeat(64))
      const sealedChange = sealedEntry.getByTestId("openbio-audit-change")
      await expect(sealedChange).toHaveAttribute("data-before-sha256", "a".repeat(64))
      await expect(sealedChange).toHaveAttribute("data-after-sha256", "b".repeat(64))
      await expect(sealedEntry.locator(".openbio-audit-hash-row")).toHaveAttribute(
        "title",
        `${"a".repeat(64)} → ${"b".repeat(64)}`,
      )
      const diffDetails = sealedEntry.getByTestId("openbio-audit-diff")
      await expect(diffDetails).not.toHaveAttribute("open", "")
      await diffDetails.locator("summary").click()
      await expect(diffDetails).toHaveAttribute("open", "")
      await expect(diffDetails).toContainText("+new line")

      // Approver name updates persist locally.
      const approverInput = page.getByTestId("openbio-audit-approver-input")
      await expect(approverInput).toHaveValue("Project Lead")
      await approverInput.fill("Filmon Reviewer")
      await expect
        .poll(() => page.evaluate(() => localStorage.getItem("openbio.audit.approver")))
        .toBe("Filmon Reviewer")

      // Search filter narrows the entry list.
      const search = page.getByTestId("openbio-audit-search")
      await search.fill("stability")
      await expect(page.getByTestId("openbio-audit-entry")).toHaveCount(1)
      await search.fill("no-such-audit-entry")
      await expect(page.getByTestId("openbio-audit-entry")).toHaveCount(0)
      await expect(page.getByTestId("openbio-audit-empty")).toContainText("No audit entries match your search.")
      await search.fill("")
      await expect(page.getByTestId("openbio-audit-entry")).toHaveCount(1)

      // Local Markdown and CSV exports download without external requests.
      const [mdDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("openbio-audit-export-md").click(),
      ])
      expect(mdDownload.suggestedFilename()).toMatch(/\.md$/)
      const mdPath = await mdDownload.path()
      expect(mdPath).toBeTruthy()
      const mdText = readFileSync(mdPath!, "utf8")
      expect(mdText).toContain("21 CFR Part 11–Style Edit Audit Trail Report")
      expect(mdText).toContain("Chain Verified")
      expect(mdText).toContain("Update Module 3 stability section")
      expect(mdText).toContain("b".repeat(64))

      const [csvDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("openbio-audit-export-csv").click(),
      ])
      expect(csvDownload.suggestedFilename()).toMatch(/\.csv$/)
      const csvPath = await csvDownload.path()
      expect(csvPath).toBeTruthy()
      const csvText = readFileSync(csvPath!, "utf8")
      expect(csvText).toContain("sequence,timestamp_utc,approved_by,executed_by,reviewed_by,reason_for_change,files,sha256_hashes,entry_hash")
      expect(csvText).toContain("Update Module 3 stability section")
      expect(csvText).toContain("c".repeat(64))

      // A new completed Agent (build) turn posts exactly once with hidden source context stripped.
      const now = Date.now()
      const newUser = userMessage({
        id: "msg_audit_new_user",
        sessionID: agentSessionID,
        agent: "build",
        text: "Please update section 4.2 with Elena (Project Director) and Nadia (QA / QC).",
        created: now,
      })
      const newAssistant = assistantMessage({
        id: "msg_audit_new_assistant",
        parentID: newUser.info.id,
        sessionID: agentSessionID,
        agent: "build",
        text: "Updated section 4.2.",
        created: now + 50,
        completed: now + 100,
      })
      sessionDiffs.set(agentSessionID, [
        {
          file: "src/feature.ts",
          patch: "diff --git a/src/feature.ts b/src/feature.ts\n@@ -1 +1 @@\n-old\n+new",
          additions: 12,
          deletions: 2,
          status: "modified",
        },
        {
          file: "tests/feature.test.ts",
          patch: "diff --git a/tests/feature.test.ts b/tests/feature.test.ts\n+new test",
          additions: 8,
          deletions: 0,
          status: "added",
        },
      ])
      messagesBySession.set(agentSessionID, [oldUser, oldAssistant, newUser, newAssistant])
      pushSessionStatus(agentSessionID, { type: "busy" })
      pushEvents([newUser, newAssistant])
      pushSessionStatus(agentSessionID, { type: "idle" })

      await expect.poll(() => auditRecords.length).toBe(1)
      const recorded = auditRecords[0]!
      expect(recorded.header).toBe("1")
      expect(recorded.body.sessionId).toBe(agentSessionID)
      expect(recorded.body.messageId).toBe(newAssistant.info.id)
      expect(recorded.body.approvedBy).toBe("Filmon Reviewer")
      expect(recorded.body.executedBy).toBe("Agent (build)")
      expect(String(recorded.body.reasonForChange)).toContain("Please update section 4.2")
      expect(String(recorded.body.reasonForChange)).not.toContain("OPENBIO_DOC_CONTEXT")
      expect(recorded.body.reviewedBy).toEqual(["Elena (Project Director)", "Nadia (QA / QC)"])
      expect(typeof recorded.body.turnStartedAtMs).toBe("number")
      expect(Array.isArray(recorded.body.changes)).toBe(true)
      expect((recorded.body.changes as Array<Record<string, unknown>>).map((change) => change.file)).toEqual([
        "src/feature.ts",
        "tests/feature.test.ts",
      ])

      const newEntry = page.locator('[data-testid="openbio-audit-entry"][data-sequence="2"]')
      await expect(newEntry).toBeVisible()
      await expect(newEntry).toContainText("Filmon Reviewer")
      await expect(newEntry).toContainText("Please update section 4.2")
      await expect(newEntry).toContainText("src/feature.ts")
      await expect(newEntry).toContainText("tests/feature.test.ts")

      // Re-rendering the completed turn must not create a duplicate audit entry.
      pushEvents([newAssistant])
      pushSessionStatus(agentSessionID, { type: "idle" })
      const listCountBeforeRefresh = auditLists.length
      await page.getByTestId("openbio-audit-refresh").click()
      await expect.poll(() => auditLists.length).toBeGreaterThan(listCountBeforeRefresh)
      expect(auditRecords).toHaveLength(1)

      // Plan keeps the audit toggle visible; Chat hides the toggle and unmounts/closes the panel.
      await page.getByTestId("openbio-audit-close").click()
      await expect(panel).toHaveCount(0)
      await modeToggle.locator('[data-openbio-mode="plan"]').click()
      await expect(page).toHaveURL(new RegExp(`${planSessionPrefix}_`))
      await expect(modeToggle.locator('[data-openbio-mode="plan"]')).toHaveAttribute("aria-pressed", "true")
      await expect(auditToggle).toHaveCount(1)
      await expect(auditToggle).toBeVisible()
      await expect(composer).toBeVisible()

      const recordsBeforeChat = auditRecords.length
      const listsBeforeChat = auditLists.length
      const chatCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await modeToggle.locator('[data-openbio-mode="chat"]').click()
      await chatCreate
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_`))
      await expect(modeToggle.locator('[data-openbio-mode="chat"]')).toHaveAttribute("aria-pressed", "true")
      await expectAppVisible(composer)
      await expect(auditToggle).toHaveCount(0)
      await expect(panel).toHaveCount(0)
      expect(auditRecords).toHaveLength(recordsBeforeChat)
      expect(auditLists).toHaveLength(listsBeforeChat)
      expect(auditRecords.every((request) => request.header === "1")).toBe(true)
      expect(auditLists.every((request) => request.header === "1")).toBe(true)
      expect(auditRequestUrls.length).toBeGreaterThan(0)
      const uiOrigin = new URL(page.url()).origin
      for (const requestUrl of auditRequestUrls) {
        const parsed = new URL(requestUrl)
        expect(parsed.origin).toBe(uiOrigin)
        expect(parsed.pathname.startsWith("/api/openbio/audit/")).toBe(true)
        expect(parsed.pathname).not.toContain("/server/")
        expect(parsed.port).not.toBe("4096")
      }
      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
