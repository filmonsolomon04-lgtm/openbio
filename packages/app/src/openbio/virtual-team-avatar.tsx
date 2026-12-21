import { createEffect, createSignal, Match, Show, Switch } from "solid-js"
import type { VirtualTeamId, VirtualTeamMember } from "./virtual-team"

type HumanId = Exclude<VirtualTeamId, "ectd-publisher">

export type PortraitProfile = {
  skin: string
  skinShade: string
  hair: string
  shirt: string
  background: string
}

const PORTRAIT_PROFILES: Record<HumanId, PortraitProfile> = {
  director: { skin: "#e8c4a2", skinShade: "#d2a887", hair: "#4a352d", shirt: "#233f4a", background: "#edf2f3" },
  "sophie-reg": { skin: "#f0cfb2", skinShade: "#d9b294", hair: "#8a4f36", shirt: "#c9a75a", background: "#f7f1e5" },
  "jenny-md": { skin: "#d9ad8b", skinShade: "#c19272", hair: "#2b2628", shirt: "#3f747a", background: "#edf4f3" },
  "bob-biostats": { skin: "#e6c7ad", skinShade: "#cda78d", hair: "#8a837a", shirt: "#3e5f79", background: "#edf1f5" },
  "marcus-cmc": { skin: "#9b6f52", skinShade: "#7d563e", hair: "#2a2422", shirt: "#66567a", background: "#f1eef4" },
  "hannah-clinpharm": { skin: "#f2d2b8", skinShade: "#dbb396", hair: "#b78e55", shirt: "#9a5e63", background: "#f6eeee" },
  "anders-nonclinical": { skin: "#efd4be", skinShade: "#d8b59c", hair: "#a9a49c", shirt: "#57745c", background: "#eef3ee" },
  "claire-writer": { skin: "#f0cfb6", skinShade: "#d7b095", hair: "#9b5d43", shirt: "#85684c", background: "#f5f0e9" },
  "nadia-qa": { skin: "#c79877", skinShade: "#a97859", hair: "#352b2d", shirt: "#566a7d", background: "#eef1f4" },
  "victor-redteam": { skin: "#e2bda0", skinShade: "#c59b7e", hair: "#5b4c47", shirt: "#7b4c4d", background: "#f5eded" },
}

export function virtualTeamPortraitProfile(id: VirtualTeamId): PortraitProfile | undefined {
  if (id === "ectd-publisher") return undefined
  return PORTRAIT_PROFILES[id]
}

function isLocalPortraitSource(source: string) {
  if (!source || source.startsWith("//")) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(source)) {
    return source.startsWith("data:image/") || source.startsWith("blob:")
  }
  return source.startsWith("/") || source.startsWith("./") || source.startsWith("../")
}

export function resolveLocalPortraitSource(
  member: VirtualTeamMember,
  photoSrc?: string,
): string | undefined {
  if (member.kind === "utility" || member.id === "ectd-publisher") return undefined
  const source = (photoSrc ?? member.photoSrc)?.trim()
  if (!source || !isLocalPortraitSource(source)) return undefined
  return source
}

export function VirtualTeamAvatar(props: {
  member: VirtualTeamMember
  size?: number
  photoSrc?: string
  class?: string
}) {
  const size = () => props.size ?? 36
  const [failed, setFailed] = createSignal(false)

  const portraitSource = () => resolveLocalPortraitSource(props.member, props.photoSrc)
  const showPhoto = () => Boolean(portraitSource()) && !failed()

  createEffect(() => {
    portraitSource()
    setFailed(false)
  })

  return (
    <span
      data-openbio-avatar={props.member.id}
      data-avatar-kind={props.member.kind}
      data-avatar-mode={showPhoto() ? "photo" : "svg"}
      class={`openbio-team-avatar ${props.class ?? ""}`}
      style={{ width: `${size()}px`, height: `${size()}px` }}
      aria-hidden="true"
    >
      <Show when={showPhoto()} fallback={<InlinePortrait member={props.member} size={size()} />}>
        <img
          src={portraitSource()}
          alt=""
          width={size()}
          height={size()}
          loading="eager"
          decoding="async"
          onError={() => setFailed(true)}
        />
      </Show>
    </span>
  )
}

function InlinePortrait(props: { member: VirtualTeamMember; size: number }) {
  if (props.member.kind === "utility") {
    return (
      <svg viewBox="0 0 64 64" width={props.size} height={props.size} class="openbio-team-avatar-svg">
        <rect width="64" height="64" rx="14" fill="#eef1f4" />
        <rect x="16" y="10" width="32" height="44" rx="4" fill="#ffffff" stroke="#1b3440" stroke-width="2" />
        <path d="M40 10v10h8" fill="none" stroke="#1b3440" stroke-width="2" stroke-linejoin="round" />
        <rect x="22" y="27" width="6" height="6" rx="1" fill="#c9a75a" />
        <rect x="31" y="27" width="11" height="4" rx="2" fill="#1b3440" opacity="0.65" />
        <rect x="22" y="37" width="6" height="6" rx="1" fill="#1b3440" opacity="0.45" />
        <rect x="31" y="38" width="11" height="4" rx="2" fill="#1b3440" opacity="0.45" />
        <rect x="22" y="47" width="20" height="3" rx="1.5" fill="#1b3440" opacity="0.25" />
      </svg>
    )
  }

  const profile = () => PORTRAIT_PROFILES[props.member.id as HumanId]
  const id = () => props.member.id

  return (
    <svg viewBox="0 0 64 64" width={props.size} height={props.size} class="openbio-team-avatar-svg">
      <circle cx="32" cy="32" r="31" fill={profile().background} />
      <circle cx="32" cy="32" r="30" fill="none" stroke={props.member.accent} stroke-opacity="0.22" stroke-width="2" />
      <BackHair id={id()} hair={profile().hair} />
      <path d="M9 64c2-11 9-18 19-21h8c10 3 17 10 19 21z" fill={profile().shirt} />
      <path d="M26 43c2 4 4 5 6 5s4-1 6-5l-3-1h-6z" fill="#f8f9fb" opacity="0.82" />
      <rect x="28" y="36" width="8" height="10" rx="4" fill={profile().skinShade} />
      <ellipse cx="32" cy="28" rx="11" ry="13" fill={profile().skin} />
      <circle cx="21" cy="29" r="2.2" fill={profile().skinShade} />
      <circle cx="43" cy="29" r="2.2" fill={profile().skinShade} />
      <FrontHair id={id()} hair={profile().hair} />
      <Beard id={id()} hair={profile().hair} />
      <circle cx="27.4" cy="28.4" r="1.05" fill="#1b3440" />
      <circle cx="36.6" cy="28.4" r="1.05" fill="#1b3440" />
      <path d="M28.8 34.2c1.8 1.5 4.6 1.5 6.4 0" fill="none" stroke="#7e4f4f" stroke-width="1.3" stroke-linecap="round" />
      <Show when={id() === "bob-biostats" || id() === "anders-nonclinical"}>
        <g fill="none" stroke="#1b3440" stroke-width="1.2">
          <rect x="23.8" y="25.2" width="7" height="5.6" rx="1.4" />
          <rect x="33.2" y="25.2" width="7" height="5.6" rx="1.4" />
          <path d="M30.8 28h2.4" />
        </g>
      </Show>
    </svg>
  )
}

function BackHair(props: { id: string; hair: string }) {
  return (
    <Switch>
      <Match when={props.id === "director"}>
        <circle cx="44" cy="14" r="5.5" fill={props.hair} />
      </Match>
      <Match when={props.id === "sophie-reg"}>
        <path d="M18 30c0-11 6-19 14-19s14 8 14 19v13c-2 2-5 2-7 1V28H25v16c-2 1-5 1-7-1z" fill={props.hair} />
      </Match>
      <Match when={props.id === "jenny-md"}>
        <path d="M19 29c0-10 6-18 13-18s13 8 13 18v8c-2 2-5 2-7 1V27H26v11c-2 1-5 1-7-1z" fill={props.hair} />
        <circle cx="45" cy="17" r="5" fill={props.hair} />
      </Match>
      <Match when={props.id === "hannah-clinpharm"}>
        <path d="M17 30c0-12 7-20 15-20s15 8 15 20v15c-2 3-6 3-8 1V27H25v19c-2 2-6 2-8-1z" fill={props.hair} />
      </Match>
      <Match when={props.id === "claire-writer"}>
        <path d="M18 31c0-12 6-20 14-20s14 8 14 20v14c-2 3-5 4-8 2l-2-5V28H28v14l-2 5c-3 2-6 1-8-2z" fill={props.hair} />
      </Match>
      <Match when={props.id === "nadia-qa"}>
        <path d="M18 30c0-11 6-19 14-19s14 8 14 19v11c-2 2-5 3-8 2V28H26v15c-3 1-6 0-8-2z" fill={props.hair} />
      </Match>
      <Match when={props.id === "marcus-cmc"}>
        <circle cx="22" cy="22" r="5" fill={props.hair} />
        <circle cx="28" cy="16" r="5.5" fill={props.hair} />
        <circle cx="36" cy="16" r="5.5" fill={props.hair} />
        <circle cx="42" cy="22" r="5" fill={props.hair} />
      </Match>
      <Match when={props.id === "victor-redteam"}>
        <path d="M20 28c1-10 7-17 14-17 5 0 9 3 11 8-4-1-8 0-11 3-4-2-9-1-14 6z" fill={props.hair} />
      </Match>
    </Switch>
  )
}

function FrontHair(props: { id: string; hair: string }) {
  return (
    <Switch>
      <Match when={props.id === "director"}>
        <path d="M21 25c1-7 5-12 11-12 6 0 10 4 11 10-4-3-8-3-12-1-4-2-7-1-10 3z" fill={props.hair} />
      </Match>
      <Match when={props.id === "sophie-reg"}>
        <path d="M21 25c2-7 6-11 11-11 6 0 10 5 11 12-3-3-7-5-11-4-4-1-8 1-11 3z" fill={props.hair} />
      </Match>
      <Match when={props.id === "jenny-md"}>
        <path d="M21 24c2-7 6-11 11-11 6 0 10 5 11 12-3-3-7-4-11-3-4-1-8 0-11 2z" fill={props.hair} />
      </Match>
      <Match when={props.id === "bob-biostats"}>
        <path d="M21 25c1-7 5-11 11-11 6 0 10 4 11 11-3-3-7-4-11-3-4-1-8 0-11 3z" fill={props.hair} />
      </Match>
      <Match when={props.id === "marcus-cmc"}>
        <path d="M22 23c2-6 6-9 10-9 5 0 9 3 10 9-3-2-6-3-10-3-4 0-7 1-10 3z" fill={props.hair} />
      </Match>
      <Match when={props.id === "hannah-clinpharm"}>
        <path d="M21 25c2-8 6-12 11-12 6 0 10 5 11 13-3-4-8-6-14-5-3 0-6 1-8 4z" fill={props.hair} />
      </Match>
      <Match when={props.id === "anders-nonclinical"}>
        <path d="M21 25c1-7 5-11 11-11 6 0 10 5 11 11-4-4-8-5-12-4-4-1-7 1-10 4z" fill={props.hair} />
      </Match>
      <Match when={props.id === "claire-writer"}>
        <path d="M20 26c1-8 6-13 12-13 7 0 11 6 12 14-3-4-7-7-12-6-4 0-8 2-12 5z" fill={props.hair} />
      </Match>
      <Match when={props.id === "nadia-qa"}>
        <path d="M21 25c1-7 5-12 11-12 6 0 10 5 11 12-3-2-7-4-11-4s-8 1-11 4z" fill={props.hair} />
      </Match>
      <Match when={props.id === "victor-redteam"}>
        <path d="M22 23c2-6 6-10 11-10 5 0 9 4 10 10-4-3-8-4-12-3-3-1-6 0-9 3z" fill={props.hair} />
      </Match>
    </Switch>
  )
}

function Beard(props: { id: string; hair: string }) {
  return (
    <Switch>
      <Match when={props.id === "marcus-cmc"}>
        <path d="M23 30c1 6 4 10 9 10s8-4 9-10c-2 3-5 4-9 4s-7-1-9-4z" fill={props.hair} opacity="0.85" />
      </Match>
      <Match when={props.id === "victor-redteam"}>
        <path d="M23 31c1 7 4 11 9 11s8-4 9-11c-2 4-5 6-9 6s-7-2-9-6z" fill={props.hair} opacity="0.9" />
      </Match>
    </Switch>
  )
}
