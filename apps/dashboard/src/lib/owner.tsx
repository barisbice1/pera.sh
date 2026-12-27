// Who the owner is and how they sign. Two implementations share this shape: Privy in the real
// app, and the dev mock (pnpm dev:mock) while there is no Privy app to talk to.
import { createContext, use, useEffect, useMemo, useState, type ReactNode } from "react";

import { createApi, type Api } from "./api";
import { API_URL } from "./config";

export interface Owner {
  kind: "privy" | "mock";
  ready: boolean;
  signedIn: boolean;
  email: string | null;
  /** The Stellar address known to the browser, before the API has answered. */
  address: string | null;
  signIn: () => void | Promise<void>;
  signOut: () => void | Promise<void>;
  /** Create the Stellar wallet if this account has none yet. */
  ensureWallet: () => Promise<void>;
  identityToken: () => Promise<string | null>;
  /** Signs 32 bytes with the owner's key; returns 0x-hex. Callers pass only hashes they computed themselves. */
  signHash: (address: string, hashHex: string) => Promise<string>;
  addPeraSigner: (address: string, signerId: string) => Promise<void>;
  removePeraSigner: (address: string) => Promise<void>;
  exportKey: ((address: string) => Promise<void>) | null;
  error: string | null;
}

export const OwnerContext = createContext<{ owner: Owner; api: Api } | null>(null);

export function useOwner() {
  const v = use(OwnerContext);
  if (!v) throw new Error("useOwner outside its provider");
  return v;
}

export function OwnerProvider({ owner, children }: { owner: Owner; children: ReactNode }) {
  const { identityToken } = owner;
  const api = useMemo(() => createApi(identityToken), [identityToken]);
  const value = useMemo(() => ({ owner, api }), [owner, api]);
  return <OwnerContext value={value}>{children}</OwnerContext>;
}

const KEY = "pera:mock-session";

export function MockOwner({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ token: string; address: string } | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(() => sessionStorage.getItem(KEY) === "1");

  useEffect(() => {
    fetch(`${API_URL}/__dev/state`)
      .then((r) => r.json())
      .then((s: { owner: { identityToken: string; address: string } }) => setState({ token: s.owner.identityToken, address: s.owner.address }))
      .catch(() => setError("The dev mock is not running. Start it with pnpm dev:mock."))
      .finally(() => setReady(true));
  }, []);

  const owner = useMemo<Owner>(() => {
    const dev = async <T,>(path: string, body: unknown): Promise<T> => {
      const r = await fetch(`${API_URL}/__dev/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error("The dev mock refused.");
      return (await r.json()) as T;
    };
    const token = state?.token ?? null;
    return {
      kind: "mock",
      ready,
      signedIn: signedIn && !!state,
      email: "test owner",
      address: state?.address ?? null,
      error,
      signIn: () => {
        sessionStorage.setItem(KEY, "1");
        setSignedIn(true);
      },
      signOut: () => {
        sessionStorage.removeItem(KEY);
        setSignedIn(false);
      },
      ensureWallet: () => Promise.resolve(),
      identityToken: () => Promise.resolve(token),
      signHash: async (_address, hashHex) => (await dev<{ signature: string }>("sign", { hashHex })).signature,
      addPeraSigner: () => dev("signers", { action: "add" }),
      removePeraSigner: () => dev("signers", { action: "remove" }),
      exportKey: null,
    };
  }, [ready, signedIn, state, error]);

  return <OwnerProvider owner={owner}>{children}</OwnerProvider>;
}
