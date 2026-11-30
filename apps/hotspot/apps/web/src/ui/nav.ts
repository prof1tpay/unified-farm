import type { IconName } from "./Icon";

/** Разделы левой панели (порядок и иконки). Подписи — в i18n: L.nav[key]. */
export const NAV = [
  { key: "overview", icon: "overview" },
  { key: "map", icon: "map" },
  { key: "flow", icon: "flow" },
  { key: "chief", icon: "chief" },
  { key: "devices", icon: "devices" },
  { key: "incidents", icon: "incidents" },
  { key: "accounts", icon: "accounts" },
  { key: "sims", icon: "sim" },
  { key: "approvals", icon: "approvals" },
  { key: "apks", icon: "apk" },
  { key: "events", icon: "journal" },
  { key: "settings", icon: "settings" },
] as const satisfies readonly { key: string; icon: IconName }[];

export type NavKey = (typeof NAV)[number]["key"];
