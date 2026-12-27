import { useEffect, useState } from "react";

export function useNow(ms = 1000) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => set(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}
