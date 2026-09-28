import React, { createContext, useContext, useState, ReactNode } from 'react';
import type { PushStatus } from '../push/pushRegistration';

const Ctx = createContext<{ status: PushStatus | null; setStatus: (s: PushStatus | null) => void }>(
  {
    status: null,
    setStatus: () => undefined,
  }
);

/** Last push-registration outcome, shown read-only in Settings. */
export function PushStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<PushStatus | null>(null);
  return <Ctx.Provider value={{ status, setStatus }}>{children}</Ctx.Provider>;
}

export const usePushStatus = () => useContext(Ctx);
