"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import Image from "next/image";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Footer } from "@/components/Footer";
import { ConfigErrorScreen } from "@/components/ConfigErrorScreen";
import { NetworkBadge } from "@/components/NetworkBadge";
import { networkConfigProblems } from "@/config/networkConfig";
import { headerText } from "@/content/customerText";
import { checkRpcNetwork } from "@/services/rpcNetworkCheck";

const StellarWalletProvider = dynamic(
  () => import("@/components/stellar/StellarWalletProvider"),
  { ssr: false }
);

const StellarConnectButton = dynamic(
  () => import("@/components/stellar/StellarConnectButton"),
  { ssr: false }
);

export default function StellarLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [rpcProblems, setRpcProblems] = useState<string[]>([]);

  // One read of the RPC passphrase after load. A call that fails changes nothing.
  useEffect(() => {
    if (networkConfigProblems.length > 0) return;
    checkRpcNetwork().then((problem) => {
      if (problem) setRpcProblems([problem]);
    });
  }, []);

  const problems = networkConfigProblems.length > 0 ? networkConfigProblems : rpcProblems;
  if (problems.length > 0) {
    return <ConfigErrorScreen problems={problems} />;
  }

  return (
    <StellarWalletProvider>
      <TooltipProvider>
        <div className="flex flex-col items-center w-full flex-1">
          <div className="max-w-[1200px] w-full flex flex-col gap-4 flex-1 p-4">
            <div className="flex flex-row items-center justify-between w-full">
              <Link href="/vaults" className="flex items-center">
                <Image
                  src="/logo_white.svg"
                  width={280}
                  height={80}
                  priority
                  alt={headerText.logoAlt}
                  className="-translate-x-7"
                />
              </Link>
              <div className="flex shrink-0 items-center gap-2">
                <NetworkBadge />
                <StellarConnectButton />
              </div>
            </div>
            <main className="flex-1 flex flex-col items-center">
              {/* On a phone the outer container already gives the side padding. */}
              <div className="w-full max-w-[1200px] px-0 py-4 sm:px-4 flex flex-col gap-4">
                {children}
              </div>
            </main>
          </div>
        </div>
        <Footer />
      </TooltipProvider>
    </StellarWalletProvider>
  );
}
