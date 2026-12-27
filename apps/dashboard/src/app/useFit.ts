import { useCallback, useEffect, useRef, useState } from "react";

type Ref = (el: HTMLElement | null) => void;

/**
 * How many rows of a given height fit in a box, so that a list never makes its page scroll.
 * With `cell`, how many cells of at least that width and height do. Sizes include the gap.
 */
export function useFit(row: number, first: number, cell?: number): [Ref, number] {
  const [n, set] = useState(first);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback(
    (el: HTMLElement | null) => {
      ro.current?.disconnect();
      if (!el) return;
      const read = () => {
        // where the page scrolls anyway, on a phone, the list has no height of its own to fill
        const free = getComputedStyle(el).getPropertyValue("--fit").trim() === "1";
        const gap = cell ? 20 : 2;
        set(free ? Math.max(1, Math.floor((el.clientHeight + gap) / row)) * (cell ? Math.max(1, Math.floor((el.clientWidth + gap) / cell)) : 1) : first);
      };
      ro.current = new ResizeObserver(read);
      ro.current.observe(el);
      read();
    },
    [row, first, cell],
  );
  return [ref, n];
}

export interface Turning {
  page: number;
  /** null while there may be more than has been read */
  last: number | null;
  turn: (by: number) => void;
}

export interface Pager<T> extends Turning {
  items: T[];
  /** put on the box the rows have to fit in */
  fit: Ref;
  rows: number;
}

/** A list that is all here already, a screenful at a time. */
export function usePager<T>(all: T[], opts: { row: number; first: number; cell?: number; /** places on every page that are taken */ taken?: number }): Pager<T> {
  const [fit, n] = useFit(opts.row, opts.first, opts.cell);
  const rows = Math.max(1, n - (opts.taken ?? 0));
  const [page, setPage] = useState(0);
  const last = Math.max(0, Math.ceil(all.length / rows) - 1);
  const at = Math.min(page, last);
  // something new goes to the end of the list: show it
  const count = useRef(all.length);
  useEffect(() => {
    if (all.length === count.current + 1) setPage(last);
    count.current = all.length;
  }, [all.length, last]);
  return { items: all.slice(at * rows, (at + 1) * rows), page: at, last, turn: (by) => setPage(Math.max(0, at + by)), fit, rows };
}
