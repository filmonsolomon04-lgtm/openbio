import andersNonclinicalPortrait from "./assets/portraits/anders-nonclinical.webp"
import bobBiostatsPortrait from "./assets/portraits/bob-biostats.webp"
import claireWriterPortrait from "./assets/portraits/claire-writer.webp"
import directorPortrait from "./assets/portraits/director.webp"
import hannahClinpharmPortrait from "./assets/portraits/hannah-clinpharm.webp"
import jennyMdPortrait from "./assets/portraits/jenny-md.webp"
import marcusCmcPortrait from "./assets/portraits/marcus-cmc.webp"
import nadiaQaPortrait from "./assets/portraits/nadia-qa.webp"
import sophieRegPortrait from "./assets/portraits/sophie-reg.webp"
import victorRedteamPortrait from "./assets/portraits/victor-redteam.webp"
import type { VirtualTeamId } from "./virtual-team"

export type VirtualTeamHumanId = Exclude<VirtualTeamId, "ectd-publisher">

export const VIRTUAL_TEAM_PORTRAITS: Record<VirtualTeamHumanId, string> = {
  director: directorPortrait,
  "sophie-reg": sophieRegPortrait,
  "jenny-md": jennyMdPortrait,
  "bob-biostats": bobBiostatsPortrait,
  "marcus-cmc": marcusCmcPortrait,
  "hannah-clinpharm": hannahClinpharmPortrait,
  "anders-nonclinical": andersNonclinicalPortrait,
  "claire-writer": claireWriterPortrait,
  "nadia-qa": nadiaQaPortrait,
  "victor-redteam": victorRedteamPortrait,
}

export function virtualTeamPortraitSrc(id: VirtualTeamId): string | undefined {
  if (id === "ectd-publisher") return undefined
  return VIRTUAL_TEAM_PORTRAITS[id]
}
