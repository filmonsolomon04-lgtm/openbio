import { Show } from "solid-js"
import { useLanguage } from "@/context/language"
import type { AttachedPdfContext } from "./doc-client"
import { attachedDoc, clearAttachedDoc } from "./doc-state"
import type { OpenBioMode } from "./pair"

export function OpenBioDocAttachmentPill(props: { mode: () => OpenBioMode }) {
  const language = useLanguage()
  const current = () => {
    if (props.mode() === "chat") return null
    return attachedDoc()
  }

  return (
    <Show when={current()}>
      {(doc) => (
        <div
          data-testid="openbio-doc-attachment-pill"
          data-archived={doc().archived ? "true" : undefined}
          class="openbio-doc-attachment-pill"
          role="status"
          title={doc().pdfPath}
        >
          <span class="openbio-doc-attachment-icon" aria-hidden="true">
            📄
          </span>
          <span class="openbio-doc-attachment-name">{doc().name}</span>
          <Show when={doc().archived}>
            <span class="openbio-doc-archived-badge">{language.t("openbio.doc.archived")}</span>
          </Show>
          <button
            type="button"
            data-testid="openbio-doc-attachment-clear"
            class="openbio-doc-attachment-clear"
            aria-label={language.t("prompt.attachment.remove")}
            title={language.t("prompt.attachment.remove")}
            onClick={() => clearAttachedDoc()}
          >
            ×
          </button>
        </div>
      )}
    </Show>
  )
}

export function OpenBioDocMessageChip(props: { doc: AttachedPdfContext }) {
  const language = useLanguage()
  return (
    <div
      data-testid="openbio-doc-message-chip"
      class="openbio-doc-message-chip"
      title={props.doc.pdfPath}
    >
      <span class="openbio-doc-message-chip-icon" aria-hidden="true">
        📄
      </span>
      <span class="openbio-doc-message-chip-name">{props.doc.name}</span>
      <Show when={props.doc.archived}>
        <span class="openbio-doc-archived-badge">{language.t("openbio.doc.archived")}</span>
      </Show>
    </div>
  )
}
