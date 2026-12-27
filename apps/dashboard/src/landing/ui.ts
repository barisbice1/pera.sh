// The small amount of state the scene and the page share.
import { useSyncExternalStore } from "react";

export type Phase = "arriving" | "waiting" | "opening" | "passed" | "rejected" | "refused";

export interface Ui {
  ready: boolean;
  /** the scene has gone dark even though the theme is light */
  dusk: boolean;
  /** which part of the page is on screen */
  act: number;
  phase: Phase;
  request: number;
  /** which line of the opened request is being explained */
  line: number;
  /** the tool whose column the visitor points at, or -1 */
  tool: number;
  days: number;
  pulled: boolean;
  /** which end of the sentence is being read */
  never: number;
}

const initial: Ui = { ready: false, dusk: false, act: 0, phase: "arriving", request: 0, line: 0, tool: -1, days: 7, pulled: false, never: 0 };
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
