// Everything behind the chain. Loaded only when somebody comes in, so the landing page
// does not carry Privy or the API client.
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";

import { Logo } from "@/brand/Logo";
import { PRIVY_APP_ID, USE_MOCK } from "@/lib/config";
import { queryClient } from "@/lib/data";
import { MockOwner, useOwner } from "@/lib/owner";
import { Button } from "@/ui/Button";
import { Notice } from "@/ui/kit";

import { words } from "./approve";
import { ChainLine } from "./ChainLine";
import { Activity } from "./pages/Activity";
import { ApprovalPage, Approvals } from "./pages/Approvals";
import { Assistants } from "./pages/Assistants";
import { Auto } from "./pages/Auto";
import { Home } from "./pages/Home";
import { Rules } from "./pages/Rules";
import { WalletPage } from "./pages/WalletPage";
import { Shell } from "./Shell";

const PrivyOwner = lazy(() => import("@/lib/owner-privy"));

const Quay = ({ children }: { children: ReactNode }) => (
  <div className="grid min-h-svh place-items-center bg-bg px-6 text-ink">
    <div className="w-full max-w-[400px]">
      <Logo className="text-[26px]" />
      <ChainLine down={false} className="mt-8" />
      <div className="mt-8">{children}</div>
    </div>
  </div>
);

function Gate({ children }: { children: ReactNode }) {
  const { owner, api } = useOwner();
  const boot = useQuery({
    queryKey: ["bootstrap", owner.address],
    enabled: owner.signedIn,
    staleTime: Infinity,
    queryFn: async () => {
      await owner.ensureWallet();
      const me = await api.bootstrap();
      queryClient.setQueryData(["me"], me);
      return true;
    },
  });
  if (owner.error)
    return (
      <Quay>
        <Notice>{owner.error}</Notice>
      </Quay>
    );
  if (owner.ready && !owner.signedIn)
    return (
      <Quay>
        <h1 className="font-display text-[34px] leading-[1.04] font-[740] tracking-[-0.03em]">Take your end of the chain</h1>
        <p className="mt-3 text-[16.5px] leading-[1.5] text-ink-2">{owner.kind === "privy" ? "Sign in with your email. If you are new, pera makes you a Stellar testnet wallet that only you can sign for." : "No Privy app is set, so this is a test wallet on the dev mock. Nothing here is real."}</p>
        <Button onClick={() => void owner.signIn()} className="mt-6 h-13 w-full text-[17px]">
          {owner.kind === "privy" ? "Sign in with email" : "Open the test wallet"}
        </Button>
      </Quay>
    );
  if (boot.error)
    return (
      <Quay>
        <Notice>{words(boot.error)}</Notice>
        <Button look="line" onClick={() => void boot.refetch()} className="mt-5">
          Try again
        </Button>
      </Quay>
    );
  if (!boot.data)
    return (
      <Quay>
        <p className="text-[16.5px] text-ink-2">Opening your wallet</p>
      </Quay>
    );
  return children;
}

export default function App() {
  const inside = (
    <Gate>
      <Shell>
        <Routes>
          <Route path="/home" element={<Home />} />
          <Route path="/approvals" element={<Approvals />} />
          <Route path="/approvals/:id" element={<ApprovalPage />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/rules" element={<Rules />} />
          <Route path="/auto" element={<Auto />} />
          <Route path="/assistants" element={<Assistants />} />
          <Route path="/wallet" element={<WalletPage />} />
          <Route path="*" element={<Navigate to="/home" replace />} />
        </Routes>
      </Shell>
    </Gate>
  );
  return (
    <QueryClientProvider client={queryClient}>
      {PRIVY_APP_ID ? (
        <Suspense fallback={<div className="min-h-svh bg-bg" />}>
          <PrivyOwner>{inside}</PrivyOwner>
        </Suspense>
      ) : USE_MOCK ? (
        <MockOwner>{inside}</MockOwner>
      ) : (
        <Quay>
          <Notice>Signing in is not set up on this deployment yet.</Notice>
        </Quay>
      )}
    </QueryClientProvider>
  );
}
