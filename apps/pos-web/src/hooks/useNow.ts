import { useEffect, useState } from 'react';

/** Current time, re-rendered at most once per `intervalMs`, aligned to the interval boundary. */
export function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      setNow(new Date());
      // Re-align each tick so a clock showing minutes flips on the minute, not up to 59s late.
      timer = setTimeout(tick, intervalMs - (Date.now() % intervalMs));
    };
    timer = setTimeout(tick, intervalMs - (Date.now() % intervalMs));
    return () => clearTimeout(timer);
  }, [intervalMs]);

  return now;
}
