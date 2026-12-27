// Approving a card, step by step: ask pera for a fresh build, check every hash here, sign, send.
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import { ApiError, type Approval } from "@/lib/api";
import { useOwner } from "@/lib/owner";
import { checkedHash, SigningRefused } from "@/lib/signing";

export type Stage = "idle" | "checking" | "signing" | "sending" | "rejecting";

export const words = (e: unknown): string => {
  if (e instanceof SigningRefused || e instanceof ApiError) return e.message;
  if (e instanceof Error && e.message) return e.message;
  return "Something went wrong. Nothing was signed.";
};

export function useApprove(a: Approval | undefined, address: string | undefined) {
  const { owner, api } = useOwner();
  const qc = useQueryClient();
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState<string | null>(null);
  const [busyWith, setBusyWith] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);

  const settle = useCallback(
    (next: Approval) => {
      qc.setQueryData(["approval", next.id], next);
      void qc.invalidateQueries({ queryKey: ["approvals"] });
      void qc.invalidateQueries({ queryKey: ["operations"] });
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
    [qc],
  );

  const approve = useCallback(async () => {
    if (!a || !address) return;
    setError(null);
    setBusyWith(null);
    setChanged(false);
    try {
      setStage("checking");
      const { approval, refreshed } = await api.prepare(a.id);
      settle(approval);
      if (refreshed) {
        setChanged(true);
        return;
      }
      let now: Approval = approval;
      let more = true;
      while (more && now.signingRequests.length) {
        setStage("signing");
        const hashes = await Promise.all(now.signingRequests.map((r) => checkedHash(r, address)));
        const signatures: string[] = [];
        for (const h of hashes) signatures.push(await owner.signHash(address, h));
        setStage("sending");
        const res = await api.sign(a.id, signatures);
        settle(res);
        now = res;
        more = res.next;
      }
    } catch (e) {
      setError(words(e));
      const other = e instanceof ApiError ? (e.details as { busy?: unknown } | undefined)?.busy : null;
      if (typeof other === "string") setBusyWith(other);
      void qc.invalidateQueries({ queryKey: ["approval", a.id] });
    } finally {
      setStage("idle");
    }
  }, [a, address, api, owner, qc, settle]);

  const reject = useCallback(async () => {
    if (!a) return;
    setError(null);
    setStage("rejecting");
    try {
      settle(await api.reject(a.id));
    } catch (e) {
      setError(words(e));
    } finally {
      setStage("idle");
    }
  }, [a, api, settle]);

  return { stage, error, busyWith, changed, approve, reject };
}
