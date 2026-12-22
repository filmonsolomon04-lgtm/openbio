import type { Message, Part } from "@opencode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import type { Prompt } from "@/context/prompt-state"
import { extractOpenDocDirectives, stripOpenDocDirectives } from "./doc-client"
import { isPlanFamilyAgent } from "./virtual-team"

export const HANDOFF_TEXT_LIMIT = 24000
export const AGENT_REVIEW_TEXT_LIMIT = 1200
export const HANDOFF_TRUNCATION_NOTE = "\n\n[Truncated due to length limit]"

export function resolveHandoffMode(input: {
  agent?: string
  mode: "agent" | "plan" | "chat"
}): "agent" | "plan" | "chat" {
  if (input.agent === "chat") return "chat"
  if (isPlanFamilyAgent(input.agent)) return "plan"
  return input.mode
}

export type HandoffLabels = {
  planToAgentPrefix: string
  reviewTitle: string
  filesModified: string
  reviewFooter: string
  emptySummary: string
}

export type HandoffDiff = {
  file?: string | null
}

export type AgentSummary = {
  messageID?: string
  summary: string
  files: string[]
}

function clip(text: string, limit = HANDOFF_TEXT_LIMIT) {
  const value = text.trim()
  if (value.length <= limit) return value
  const budget = Math.max(0, limit - HANDOFF_TRUNCATION_NOTE.length)
  const slice = value.slice(0, budget)
  const paragraph = slice.lastIndexOf("\n\n")
  const line = slice.lastIndexOf("\n")
  const boundary = Math.max(paragraph, line)
  if (boundary > 0) return `${slice.slice(0, boundary).trimEnd()}${HANDOFF_TRUNCATION_NOTE}`
  const space = slice.lastIndexOf(" ")
  const cut = space > 0 ? slice.slice(0, space) : slice
  return `${cut.trimEnd()}${HANDOFF_TRUNCATION_NOTE}`
}

export function rawAssistantText(parts: readonly Part[] | undefined, limit = HANDOFF_TEXT_LIMIT) {
  if (!parts) return ""
  return clip(
    parts
      .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
      .map((part) => (part.type === "text" ? part.text.trim() : ""))
      .filter(Boolean)
      .join("\n\n"),
    limit,
  )
}

export function cleanAssistantText(parts: readonly Part[] | undefined, limit = HANDOFF_TEXT_LIMIT) {
  if (!parts) return ""
  return clip(
    parts
      .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
      .map((part) => (part.type === "text" ? stripOpenDocDirectives(part.text).trim() : ""))
      .filter(Boolean)
      .join("\n\n"),
    limit,
  )
}

export const DOC_OPEN_ACK_LIMIT = 400

export type ShouldShowPlanToAgentButtonInput = {
  completed: boolean
  streaming?: boolean
  thinking?: boolean
  isFinalReply?: boolean
  rawText?: string
  text?: string
}

function hasMultiItemActionList(text: string) {
  const items = text
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:[-*+•]|\d+[.)])\s+\S/.test(line))
  return items.length >= 2
}

export function shouldShowPlanToAgentButton(input: ShouldShowPlanToAgentButtonInput): boolean {
  if (!input.completed || input.streaming === true || input.thinking === true) return false
  if (input.isFinalReply === false) return false
  const raw = input.rawText ?? ""
  const visible = (input.text ?? stripOpenDocDirectives(raw)).trim()
  if (!visible) return false
  const hasDirective =
    extractOpenDocDirectives(raw).length > 0 || /\[\[\s*OPEN_DOC\s*:/i.test(raw)
  if (
    hasDirective &&
    visible.length <= DOC_OPEN_ACK_LIMIT &&
    !hasMultiItemActionList(visible)
  ) {
    return false
  }
  return true
}

export function modifiedFiles(diffs: readonly HandoffDiff[] | undefined) {
  if (!diffs) return []
  const files = diffs.flatMap((diff) => (typeof diff.file === "string" && diff.file.trim() ? [diff.file] : []))
  return [...new Set(files)]
}

export function formatPlanToAgentPrompt(text: string, labels: HandoffLabels) {
  const clean = clip(text)
  if (!clean) return labels.planToAgentPrefix
  return `${labels.planToAgentPrefix}\n\n${clean}`
}

export function formatAgentReviewPrompt(input: {
  summary: string
  files?: readonly string[]
  labels: HandoffLabels
}) {
  const sections = [input.labels.reviewTitle]
  const files = [...new Set((input.files ?? []).filter((file) => file.trim()))]
  if (files.length > 0) {
    sections.push([input.labels.filesModified, ...files.map((file) => `- ${file}`)].join("\n"))
  }
  sections.push(clip(input.summary, AGENT_REVIEW_TEXT_LIMIT) || input.labels.emptySummary)
  sections.push(input.labels.reviewFooter)
  return sections.join("\n\n")
}

export async function collectAgentSummary(input: {
  sessionID: string
  messageID?: string
  messages: () => readonly Message[] | undefined
  parts: (messageID: string) => readonly Part[] | undefined
  diffs: () => readonly HandoffDiff[] | undefined
  syncMessages?: () => Promise<unknown>
  fetchDiff?: () => Promise<readonly HandoffDiff[] | undefined>
}): Promise<AgentSummary> {
  const findAssistant = () => {
    const messages = input.messages()
    if (!messages) return undefined
    const assistants = messages.filter((message) => message.role === "assistant")
    if (input.messageID) return assistants.find((message) => message.id === input.messageID)
    return assistants.at(-1)
  }

  let message = findAssistant()
  if (!message && input.syncMessages) {
    await input.syncMessages().catch(() => undefined)
    message = findAssistant()
  }

  let diffs = input.diffs()
  if ((!diffs || diffs.length === 0) && input.fetchDiff) {
    diffs = await input.fetchDiff().catch(() => undefined)
  }

  return {
    messageID: message?.id,
    summary: message ? cleanAssistantText(input.parts(message.id) ?? [], AGENT_REVIEW_TEXT_LIMIT) : "",
    files: modifiedFiles(diffs),
  }
}

type PendingPromptPrefill = {
  text: string
  autoSubmit: boolean
}

const pending = new Map<string, PendingPromptPrefill>()
const [prefillRevision, setPrefillRevision] = createSignal(0)

export function queuePromptPrefill(sessionID: string, prompt: string, options?: { autoSubmit?: boolean }) {
  if (!sessionID || !prompt.trim()) return
  pending.set(sessionID, { text: prompt, autoSubmit: options?.autoSubmit === true })
  setPrefillRevision((value) => value + 1)
}

export function promptPrefillRevision() {
  return prefillRevision()
}

export function takePromptPrefill(sessionID: string | undefined) {
  if (!sessionID) return undefined
  const value = pending.get(sessionID)
  if (value === undefined) return undefined
  pending.delete(sessionID)
  return value
}

export function applyPromptPrefill(input: {
  sessionID?: string
  ready: boolean
  set: (prompt: Prompt, cursor?: number) => void
  focus: (cursor: number) => void
  submit?: () => void
}) {
  if (!input.sessionID || !input.ready) return false
  const pendingPrompt = takePromptPrefill(input.sessionID)
  if (pendingPrompt === undefined) return false
  const text = pendingPrompt.text
  input.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
  input.focus(text.length)
  if (pendingPrompt.autoSubmit) input.submit?.()
  return true
}
