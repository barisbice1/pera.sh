// The real owner: an email login with Privy and a Stellar wallet only that person controls.
// The calls follow docs/gate-day1.md.
import { PrivyProvider, useIdentityToken, usePrivy, useSigners } from "@privy-io/react-auth";
import { useCreateWallet, useExportWallet, useSignRawHash } from "@privy-io/react-auth/extended-chains";
import { useMemo, useRef, type ReactNode } from "react";

import { useTheme } from "./theme";
import { PRIVY_APP_ID } from "./config";
import { OwnerProvider, type Owner } from "./owner";

interface LinkedStellar {
  type: string;
  chainType?: string;
  address?: string;
}

function Inner({ children }: { children: ReactNode }) {
  const { ready, authenticated, user, login, logout } = usePrivy();
  const { identityToken } = useIdentityToken();
  const { createWallet } = useCreateWallet();
  const { signRawHash } = useSignRawHash();
  const { exportWallet } = useExportWallet();
  const { addSigners, removeSigners } = useSigners();

  const address = useMemo(() => {
    const w = (user?.linkedAccounts as LinkedStellar[] | undefined)?.find((a) => a.type === "wallet" && a.chainType === "stellar");
    return w?.address ?? null;
  }, [user]);

  // the token is refreshed by Privy; always hand out the newest one
  const token = useRef(identityToken);
  token.current = identityToken;

  const owner = useMemo<Owner>(
    () => ({
      kind: "privy",
      ready,
      signedIn: ready && authenticated && !!identityToken,
      email: user?.email?.address ?? null,
      address,
      error: null,
      signIn: () => login(),
      signOut: () => logout(),
      ensureWallet: async () => {
        if (!address) await createWallet({ chainType: "stellar" });
      },
      identityToken: () => Promise.resolve(token.current),
      signHash: async (a, hashHex) => (await signRawHash({ address: a, chainType: "stellar", hash: `0x${hashHex}` })).signature,
      addPeraSigner: async (a, signerId) => void (await addSigners({ address: a, signers: [{ signerId, policyIds: [] }] })),
      removePeraSigner: async (a) => void (await removeSigners({ address: a })),
      exportKey: async (a) => void (await exportWallet({ address: a })),
    }),
    [ready, authenticated, identityToken, user, address, login, logout, createWallet, signRawHash, addSigners, removeSigners, exportWallet],
  );
  return <OwnerProvider owner={owner}>{children}</OwnerProvider>;
}

export default function PrivyOwner({ children }: { children: ReactNode }) {
  const { theme } = useTheme();
  return (
    <PrivyProvider
      appId={PRIVY_APP_ID!}
      config={{
        loginMethods: ["email"],
        appearance: { theme, accentColor: theme === "dark" ? "#85CED1" : "#0A6670" },
        embeddedWallets: { ethereum: { createOnLogin: "off" }, solana: { createOnLogin: "off" } },
      }}
    >
      <Inner>{children}</Inner>
    </PrivyProvider>
  );
}
