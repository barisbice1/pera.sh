import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark";
const subs = new Set<() => void>();

const read = (): Theme => (document.documentElement.classList.contains("dark") ? "dark" : "light");

export function setTheme(t: Theme) {
  document.documentElement.classList.toggle("dark", t === "dark");
  try {
    localStorage.setItem("pera:theme", t);
  } catch {
    // private mode: the choice lasts for this page only
  }
  subs.forEach((f) => f());
}

export function useTheme() {
  const theme = useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    read,
    (): Theme => "light",
  );
  return { theme, toggle: () => setTheme(theme === "dark" ? "light" : "dark") };
}
