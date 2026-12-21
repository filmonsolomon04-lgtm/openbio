import { useLanguage } from "@/context/language"
import type { ParsedMeetingRecordingMessage } from "./meeting-minutes"

export function MeetingRecordingUserBubble(props: {
  parsed: ParsedMeetingRecordingMessage
  partID?: string
}) {
  const language = useLanguage()
  return (
    <div
      data-component="user-message"
      data-timeline-part-id={props.partID}
      data-openbio-meeting-recording-message
      class="openbio-meeting-recording-message-wrap"
    >
      <div data-slot="user-message-body">
        <div data-slot="user-message-text" class="openbio-meeting-recording-message">
          <div data-testid="openbio-meeting-recording-pill" class="openbio-meeting-recording-pill">
            {language.t("openbio.meeting.pill", { title: props.parsed.title })}
          </div>
          <details
            data-testid="openbio-meeting-recording-preview"
            class="openbio-meeting-recording-preview"
          >
            <summary>{language.t("openbio.meeting.transcriptPreview")}</summary>
            <pre>{props.parsed.transcript || "—"}</pre>
          </details>
        </div>
      </div>
    </div>
  )
}
