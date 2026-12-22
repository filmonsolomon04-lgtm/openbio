import { marked } from "marked"

const DANGEROUS_ELEMENTS = ["script", "iframe", "object", "embed", "style", "link", "meta", "base", "form"]

const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function escapeAttr(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function stripElement(html: string, tag: string) {
  let current = html
  let previous = ""
  while (current !== previous) {
    previous = current
    current = current.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), "")
  }
  return current.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi"), "")
}

function normalizeUrlForCheck(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCharCode(Number.parseInt(dec, 10)))
    .replace(/[\u0000-\u0020\u007f]+/g, "")
    .toLowerCase()
}

function isDangerousUrl(value: string) {
  const normalized = normalizeUrlForCheck(value)
  if (normalized.startsWith("javascript:")) return true
  if (normalized.startsWith("vbscript:")) return true
  if (normalized.startsWith("data:text/html")) return true
  return false
}

function isExternalUrl(value: string) {
  const normalized = normalizeUrlForCheck(value)
  return normalized.startsWith("http://") || normalized.startsWith("https://") || normalized.startsWith("//")
}

function parseAttributes(source: string) {
  const attrs: Array<{ name: string; value?: string }> = []
  let match: RegExpExecArray | null
  ATTR_RE.lastIndex = 0
  while ((match = ATTR_RE.exec(source)) !== null) {
    const name = match[1] ?? ""
    if (!/^[a-zA-Z_:][a-zA-Z0-9:._-]*$/.test(name)) continue
    const value = match[2] ?? match[3] ?? match[4]
    attrs.push({ name, value })
  }
  return attrs
}

function sanitizeTag(tag: string, attrs: Array<{ name: string; value?: string }>) {
  if (tag.toLowerCase() === "img") {
    const src = attrs.find((attr) => attr.name.toLowerCase() === "src")?.value
    if (src && isExternalUrl(src)) {
      const alt = attrs.find((attr) => attr.name.toLowerCase() === "alt")?.value ?? ""
      return `<span class="openbio-doc-image-blocked" role="note">[External image not loaded${alt ? `: ${escapeHtml(alt)}` : ""}]</span>`
    }
  }

  const output: Array<{ name: string; value?: string }> = []
  for (const attr of attrs) {
    const lower = attr.name.toLowerCase()
    if (lower.startsWith("on")) continue
    if (lower === "srcdoc") continue
    const value = attr.value
    if (value !== undefined && (lower === "href" || lower === "src" || lower === "xlink:href" || lower === "poster")) {
      if (isDangerousUrl(value)) continue
      if (lower !== "href" && isExternalUrl(value)) continue
      if (lower === "href" && tag.toLowerCase() === "a" && isExternalUrl(value)) {
        const existingRel = output.find((item) => item.name.toLowerCase() === "rel")
        if (existingRel) {
          const tokens = new Set((existingRel.value ?? "").split(/\s+/).filter(Boolean))
          tokens.add("noopener")
          tokens.add("noreferrer")
          existingRel.value = [...tokens].join(" ")
        } else {
          output.push({ name: "rel", value: "noopener noreferrer" })
        }
      }
    }
    const existing = output.find((item) => item.name.toLowerCase() === lower)
    if (existing) continue
    output.push(attr)
  }

  const attrsText = output
    .map((attr) => {
      if (attr.value === undefined) return ` ${attr.name}`
      return ` ${attr.name}="${escapeAttr(attr.value)}"`
    })
    .join("")
  return `<${tag}${attrsText}>`
}

export function sanitizePreviewHtml(html: string) {
  let output = html.replace(/<!--[\s\S]*?-->/g, "")
  for (const tag of DANGEROUS_ELEMENTS) output = stripElement(output, tag)

  return output.replace(/<(?!\/)[^>]+>/g, (raw) => {
    const parsed = raw.match(/^<\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*?)\/?\s*>$/)
    if (!parsed) return ""
    const tag = parsed[1] ?? ""
    const attrSource = parsed[2] ?? ""
    return sanitizeTag(tag, parseAttributes(attrSource))
  })
}

export function renderMarkdownPreview(source: string) {
  if (!source) return ""
  const rendered = marked.parse(source, { gfm: true, breaks: false })
  const html = typeof rendered === "string" ? rendered : String(rendered ?? "")
  return sanitizePreviewHtml(html)
}
