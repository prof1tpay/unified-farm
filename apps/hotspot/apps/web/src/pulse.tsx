import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type Pulse } from "./api";

/** Единый «пульс» системы для верхней строки, сферы и обзора — опрос /v1/pulse раз в 2.5 с (пауза при скрытой вкладке). */
const Ctx = createContext<{ pulse: Pulse | null; error: boolean; refresh: () => void }>({ pulse: null, error: false, refresh: () => {} });

export function PulseProvider({ children }: { children: ReactNode }) {
  const [pulse, setPulse] = useState<Pulse | null>(null);
  const [error, setError] = useState(false);
  const load = () => api<Pulse>("/v1/pulse").then((p) => { setPulse(p); setError(false); }).catch(() => setError(true));
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (!document.hidden) void load(); }, 2500);
    return () => clearInterval(t);
  }, []);
  return <Ctx.Provider value={{ pulse, error, refresh: () => void load() }}>{children}</Ctx.Provider>;
}

export const usePulse = () => useContext(Ctx);
