import { chromium } from "@playwright/test"

const ui = process.env.OPENBIO_UI ?? "http://127.0.0.1:4444"
const api = (process.env.OPENBIO_API ?? "http://127.0.0.1:4096").replace(/\/+$/, "")
const password = process.env.OPENBIO_PW
const directory = process.env.OPENBIO_DIR ?? "/home/filmon/Projects/openbio"
const marker = `M5_DEFECT1_CHAT_MARKER_${Date.now()}_${Math.random().toString(16).slice(2)}`

if (!password) {
  console.error("FAIL missing OPENBIO_PW")
  process.exit(1)
}

const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
const query = `?directory=${encodeURIComponent(directory)}`
const created: string[] = []

async function request(method: string, path: string, body?: unknown) {
  const response = await fetch(api + path, {
    method,
    headers: {
      authorization: auth,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path} -> HTTP ${response.status}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : undefined
}

async function cleanup() {
  for (const id of created) {
    await request("DELETE", `/session/${id}${query}`).catch(() => undefined)
  }
}

async function main() {
  const project = await request("GET", `/project/current${query}`)
  if (!project?.id) throw new Error("could not resolve project id")
  const projectID = project.id

  const oldAgent = await request("POST", `/session${query}`, {
    title: "m5-defect1-old-agent",
    agent: "build",
  })
  created.push(oldAgent.id)
  const oldChat = await request("POST", `/session${query}`, {
    title: "m5-defect1-old-chat",
    agent: "chat",
  })
  created.push(oldChat.id)

  await request("POST", `/session/${oldChat.id}/message${query}`, {
    noReply: true,
    parts: [{ type: "text", text: marker }],
  })
  const oldMessages = await request("GET", `/session/${oldChat.id}/message${query}`)
  if (!JSON.stringify(oldMessages).includes(marker)) throw new Error("old chat session did not retain the marker")

  const pair = { agent: oldAgent.id, chat: oldChat.id }
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({
      httpCredentials: { username: "opencode", password },
      viewport: { width: 1400, height: 900 },
    })
    await context.addInitScript(
      (input) => {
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
            projects: { local: [{ worktree: input.directory, expanded: true }] },
            lastProject: { local: input.directory },
          }),
        )
        localStorage.setItem(`openbio.pair.${input.projectID}`, JSON.stringify(input.pair))
        localStorage.setItem(
          `openbio.pairlinks.${input.projectID}`,
          JSON.stringify({ [input.pair.agent]: input.pair, [input.pair.chat]: input.pair }),
        )
      },
      { projectID, pair, directory },
    )

    const page = await context.newPage()
    await page.goto(`${ui}/`, { waitUntil: "domcontentloaded" })
    const rail = page.locator('[data-component="openbio-rail"]')
    await rail.waitFor({ state: "visible", timeout: 60_000 })

    const projectRow = rail.locator('[data-component="openbio-rail-project"]').filter({ hasText: "openbio" }).first()
    await projectRow.waitFor({ state: "visible", timeout: 30_000 })
    await projectRow.click()

    const composer = page.locator('[data-component="openbio-composer"]')
    await composer.waitFor({ state: "visible", timeout: 60_000 })
    const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')
    await editor.fill("M5_DEFECT1_AGENT_MESSAGE")

    const newSessionReady = page.waitForFunction(
      () => /\/session\/[^/]+$/.test(location.pathname),
      undefined,
      { timeout: 60_000 },
    )
    await composer.locator('[data-action="prompt-submit"]').click()
    await newSessionReady

    const newAgent = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
    if (!newAgent || newAgent === "session") throw new Error(`could not read new agent session id from ${page.url()}`)
    created.push(newAgent)

    const linksKey = `openbio.pairlinks.${projectID}`
    await page.waitForFunction(
      (input) => {
        const raw = localStorage.getItem(input.key)
        if (!raw) return false
        const links = JSON.parse(raw)
        return links[input.agent]?.agent === input.agent
      },
      { key: linksKey, agent: newAgent },
      { timeout: 60_000 },
    )

    await page.locator('[data-component="openbio-mode-toggle"] [data-openbio-mode="chat"]').click()
    await page.waitForFunction(
      (previous) => location.pathname.split("/").filter(Boolean).at(-1) !== previous,
      newAgent,
      { timeout: 60_000 },
    )

    const links = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), linksKey)
    const newChat = links[newAgent]?.chat
    if (!newChat) throw new Error(`pairlinks has no chat session for ${newAgent}`)
    if (newChat === oldChat.id) throw new Error(`chat toggle reused the old chat session ${oldChat.id}`)
    created.push(newChat)

    const messages = await request("GET", `/session/${newChat}/message${query}`)
    if (!Array.isArray(messages)) throw new Error("new chat message list was not an array")
    if (JSON.stringify(messages).includes(marker)) {
      throw new Error(`new chat session ${newChat} contains the prior marker`)
    }

    console.log(
      JSON.stringify({
        ok: true,
        projectID,
        oldChat: oldChat.id,
        newAgent,
        newChat,
        newChatMessages: messages.length,
      }),
    )
  } finally {
    await browser.close()
  }
}

try {
  await main()
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await cleanup()
}
