import {
  createContext,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { MasteryCorrectionInput } from "@lemma/contracts";

type Operation = { payload: MasteryCorrectionInput; pending: boolean };

// Only unresolved writes live here, never graph or projection data. The
// provider is keyed by the authenticated session, not by the Atlas visit.
class CorrectionJournal {
  readonly operations = new Map<string, Operation>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(id: string, operation?: Operation) {
    if (operation) this.operations.set(id, operation);
    else this.operations.delete(id);
    for (const listener of this.listeners) listener();
  }
}

const Context = createContext<CorrectionJournal | null>(null);

export function AtlasCorrectionSession({ children }: { children: ReactNode }) {
  const [journal] = useState(() => new CorrectionJournal());
  return <Context.Provider value={journal}>{children}</Context.Provider>;
}

export function useCorrectionJournal(id: string) {
  const journal = useContext(Context);
  if (!journal) throw new Error("Atlas correction session is missing");
  const operation = useSyncExternalStore(journal.subscribe, () =>
    journal.operations.get(id),
  );
  return { journal, operation };
}
