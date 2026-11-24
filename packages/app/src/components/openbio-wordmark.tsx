import { useLanguage } from "@/context/language"

export function OpenBioWordmark(props: { class?: string }) {
  const language = useLanguage()

  return (
    <span data-slot="openbio-wordmark" class={`openbio-wordmark ${props.class ?? ""}`}>
      <span class="openbio-wordmark-open">{language.t("openbio.wordmark.open")}</span>
      <span class="openbio-wordmark-bio">{language.t("openbio.wordmark.bio")}</span>
    </span>
  )
}

export function OpenBioMark(props: { class?: string }) {
  return (
    <svg
      data-slot="openbio-mark"
      aria-hidden="true"
      viewBox="0 0 128 128"
      class={`openbio-brand-mark ${props.class ?? ""}`}
    >
      <g fill="none" stroke="#c9a75a" stroke-width="3.5" stroke-linecap="round">
        <line x1="64" y1="27" x2="64" y2="18" transform="rotate(-75 64 50)" />
        <line x1="64" y1="27" x2="64" y2="18" transform="rotate(-50 64 50)" />
        <line x1="64" y1="27" x2="64" y2="18" transform="rotate(-25 64 50)" />
        <line x1="64" y1="27" x2="64" y2="18" />
        <line x1="64" y1="27" x2="64" y2="18" transform="rotate(25 64 50)" />
        <line x1="64" y1="27" x2="64" y2="18" transform="rotate(50 64 50)" />
        <line x1="64" y1="27" x2="64" y2="18" transform="rotate(75 64 50)" />
      </g>
      <circle cx="64" cy="50" r="13" fill="#c9a75a" />
      <path
        d="M22 96 L44 68 L58 84 L76 60 L106 96"
        fill="none"
        stroke="#ffffff"
        stroke-width="5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  )
}
