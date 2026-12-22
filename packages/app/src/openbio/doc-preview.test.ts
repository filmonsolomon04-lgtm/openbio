import { describe, expect, test } from "bun:test"
import { renderMarkdownPreview, sanitizePreviewHtml } from "./doc-preview"

describe("doc-preview sanitizer", () => {
  test("renders Markdown headings, tables, lists, blockquotes, and inline code", () => {
    const html = renderMarkdownPreview(
      [
        "# Regulatory Brief",
        "",
        "| Item | Status |",
        "| --- | --- |",
        "| CMC | Ready |",
        "",
        "- First point",
        "- Second point",
        "",
        "> Quoted guidance",
        "",
        "Use `AUC` carefully.",
      ].join("\n"),
    )
    expect(html).toContain("<h1")
    expect(html).toContain("Regulatory Brief")
    expect(html).toContain("<table")
    expect(html).toContain("<th")
    expect(html).toContain("<td")
    expect(html).toContain("CMC")
    expect(html).toContain("<ul")
    expect(html).toContain("<li")
    expect(html).toContain("<blockquote")
    expect(html).toContain("<code")
    expect(html).toContain("AUC")
  })

  test("strips dangerous elements, event handlers, script URLs, and external images", () => {
    const source = [
      "# Safe",
      "",
      "<script>alert('xss')</script>",
      "<iframe src=\"https://evil.example/frame\"></iframe>",
      "<style>body { background: url(https://evil.example/bg.png) }</style>",
      "<form action=\"https://evil.example\"><input></form>",
      "<img src=\"https://evil.example/tracker.png\" alt=\"tracker\" onerror=\"alert(1)\">",
      "<a href=\"javascript:alert(1)\">bad link</a>",
      "<a href=\"https://example.org/guidance\" target=\"_blank\" onclick=\"alert(2)\">external guidance</a>",
      "",
      "Safe paragraph.",
    ].join("\n")

    const html = renderMarkdownPreview(source)
    expect(html).toContain("<h1")
    expect(html).toContain("Safe paragraph.")
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/alert\('xss'\)/i)
    expect(html).not.toMatch(/<iframe/i)
    expect(html).not.toMatch(/<style/i)
    expect(html).not.toMatch(/<form/i)
    expect(html).not.toMatch(/onerror/i)
    expect(html).not.toMatch(/onclick/i)
    expect(html).not.toMatch(/javascript:/i)
    expect(html).not.toContain("https://evil.example")
    expect(html).toContain("External image not loaded: tracker")
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain("https://example.org/guidance")
  })

  test("neutralizes srcdoc, vbscript, data:text/html, and external src attributes", () => {
    const html = sanitizePreviewHtml(
      [
        '<div srcdoc="<script>alert(1)</script>" onclick="bad()">text</div>',
        '<a href="vbscript:msgbox(1)">vb</a>',
        '<a href="data:text/html;base64,PHNjcmlwdD4=">data</a>',
        '<video poster="https://cdn.example/poster.png" src="https://cdn.example/video.mp4"></video>',
        '<img src="/local/image.png" alt="local" onload="bad()">',
      ].join(""),
    )
    expect(html).not.toMatch(/srcdoc/i)
    expect(html).not.toMatch(/onclick/i)
    expect(html).not.toMatch(/onload/i)
    expect(html).not.toMatch(/vbscript:/i)
    expect(html).not.toMatch(/data:text\/html/i)
    expect(html).not.toContain("https://cdn.example")
    expect(html).toContain("/local/image.png")
    expect(html).toContain("text")
  })
})
