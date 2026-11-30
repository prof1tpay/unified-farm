import { createContext, useContext } from "react";
import { deriveChiefState, type ChiefState } from "../chief/state";
import { useL } from "../i18n";
import { usePulse } from "../pulse";

/** Действия оболочки, доступные страницам: открыть чат с Шефом. */
export const ShellCtx = createContext<{ openChat: () => void }>({ openChat: () => {} });
export const useShell = () => useContext(ShellCtx);

/** Состояние Шефа, его название и пояснение — только из реальных данных /v1/pulse. */
export function useChief(): { state: ChiefState; name: string; desc: string } {
  const L = useL();
  const { pulse } = usePulse();
  const state = deriveChiefState(pulse);
  const s = L.chiefState[state];
  const desc = state === "off" && pulse?.chief.reason ? `${s.desc} ${pulse.chief.reason}` : s.desc;
  return { state, name: s.name, desc };
}
