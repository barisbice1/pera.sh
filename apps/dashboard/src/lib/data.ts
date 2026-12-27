import { QueryClient, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { ApiError, type Approval, type StreamEvent } from "./api";
import { API_URL } from "./config";
import { useOwner } from "./owner";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 15_000, refetchOnWindowFocus: true, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status >= 400 && e.status < 500) },
  },
});

export const useMe = () => {
  const { api } = useOwner();
  return useQuery({ queryKey: ["me"], queryFn: api.me, refetchInterval: 60_000 });
};
export const usePending = () => {
  const { api } = useOwner();
  // the stream keeps this fresh; the interval covers a card that expires while nobody says so
  return useQuery({ queryKey: ["approvals", "open"], queryFn: () => api.approvals("pending,preparing,awaiting_signature,submitting"), select: (d) => d.items, refetchInterval: 20_000 });
};
/** The last fifty requests that are settled. Their cards say what an operation alone does not: how much, and to whom. */
export const useAnswered = () => {
  const { api } = useOwner();
  return useQuery({ queryKey: ["approvals", "answered"], queryFn: () => api.approvals("succeeded,rejected,expired,denied,failed,unknown"), select: (d) => d.items });
};
export const useApproval = (id: string) => {
  const { api } = useOwner();
  return useQuery({ queryKey: ["approval", id], queryFn: () => api.approval(id) });
};
export const useTokens = () => {
  const { api } = useOwner();
  return useQuery({ queryKey: ["tokens"], queryFn: api.tokens, select: (d) => d.items });
};
export const useOperations = (verdict?: string, limit = 30) => {
  const { api } = useOwner();
  return useInfiniteQuery({
    queryKey: ["operations", verdict ?? "all", limit],
    queryFn: ({ pageParam }) => api.operations({ verdict, limit, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (d) => d.nextCursor ?? undefined,
  });
};

export const isOpen = (a: Approval) => a.status === "pending" || a.status === "preparing" || a.status === "awaiting_signature" || a.status === "submitting";

const TYPES = ["approval.requested", "approval.resolved", "operation.succeeded", "grant.recorded", "grant.activated", "grant.ended", "bridge.burned", "bridge.minted", "wallet.funded", "wallet.other_chain"];

/** Listens to pera and refreshes whatever an event touches. Mounted once, by the shell. */
export function useLive() {
  const { api } = useOwner();
  const qc = useQueryClient();
  useEffect(() => {
    let es: EventSource | null = null;
    let timer = 0;
    let dead = false;
    let cursor = "";
    let wait = 1000;
    const on = (m: MessageEvent<string>) => {
      if (m.lastEventId) cursor = m.lastEventId;
      const e = JSON.parse(m.data) as StreamEvent;
      if (e.type.startsWith("approval") || e.type.startsWith("operation") || e.type.startsWith("bridge")) {
        void qc.invalidateQueries({ queryKey: ["approvals"] });
        void qc.invalidateQueries({ queryKey: ["approval"] });
        void qc.invalidateQueries({ queryKey: ["operations"] });
      }
      if (!e.type.startsWith("approval.requested")) void qc.invalidateQueries({ queryKey: ["me"] });
    };
    const connect = async () => {
      try {
        const { ticket } = await api.eventTicket();
        if (dead) return;
        es = new EventSource(`${API_URL}/v1/events/stream?ticket=${encodeURIComponent(ticket)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        es.onopen = () => (wait = 1000);
        for (const t of TYPES) es.addEventListener(t, on as EventListener);
        // a ticket works once, so the browser's own reconnect would fail: start over instead
        es.onerror = () => {
          es?.close();
          again();
        };
      } catch {
        again();
      }
    };
    const again = () => {
      if (dead) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void connect(), wait);
      wait = Math.min(wait * 2, 30_000);
    };
    void connect();
    return () => {
      dead = true;
      window.clearTimeout(timer);
      es?.close();
    };
  }, [api, qc]);
}
