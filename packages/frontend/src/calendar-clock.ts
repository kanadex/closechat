/*
 * Calendar clock for lists that show relative labels. Rows are memoized and the label
 * depends on "now", so a timestamp rendered at 23:59 would still read 今天 after midnight.
 * This hook bumps once when the local day changes, and again when a sleeping tab wakes.
 * It deliberately does not tick per minute: nothing on screen changes at 00:01 except the
 * day, which the single midnight timer already covers.
 */
import { useEffect, useState } from 'react';

export function useCalendarClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer = 0;
    const schedule = () => {
      const date = new Date();
      const nextMidnight = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
      timer = window.setTimeout(() => { setNow(Date.now()); schedule(); }, Math.max(1000, nextMidnight - Date.now() + 1000));
    };
    schedule();
    const onVisible = () => { if (document.visibilityState === 'visible') setNow(Date.now()); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  return now;
}
