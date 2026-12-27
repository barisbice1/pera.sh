// The small amount of state the scene and the page share.
import { useSyncExternalStore } from "react";

export type Phase = "arriving" | "waiting" | "opening" | "passed" | "rejected" | "refused";

export interface Ui {
  ready: boolean;
  /** the scene has gone dark even though the theme is light */
  dusk: boolean;
  phase: Phase;
  request: number;
  /** which line of the opened request is being explained */
  line: number;
  tool: number;
  days: number;
  pulled: boolean;
  never: number;
}

const initial: Ui = { ready: false, dusk: false, phase: "arriving", request: 0, line: 0, tool: 0, days: 7, pulled: false, never: 0 };
let state = initial;
const subs = new Set<() => void>();

export const ui = {
  get: () => state,
  reset() {
    state = initial;
    subs.forEach((f) => f());
  },
  set(patch: Partial<Ui>) {
    for (const k of Object.keys(patch) as Array<keyof Ui>)
      if (state[k] !== patch[k]) {
        state = { ...state, ...patch };
        subs.forEach((f) => f());
        return;
      }
  },
};

export function useUi<T>(pick: (s: Ui) => T): T {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => pick(state),
  );
}
