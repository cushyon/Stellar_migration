"use client";

import { useState } from "react";
import { testnetFaucetText } from "@/content/customerText";

/** Testnet only: ask Friendbot to create and fund the account with test XLM. */
async function fundWithFriendbot(address: string): Promise<boolean> {
  try {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`);
    return res.ok;
  } catch {
    return false;
  }
}

export default function TestnetFaucetButton({
  address,
  funding,
  onFundingChange,
}: {
  address: string;
  funding: boolean;
  onFundingChange: (funding: boolean) => void;
}) {
  const [failed, setFailed] = useState(false);
  const requestTestXlm = async () => {
    setFailed(false);
    onFundingChange(true);
    setFailed(!(await fundWithFriendbot(address)));
    onFundingChange(false);
  };

  return (
    <div className="flex flex-col gap-2 rounded border border-neutral-700 bg-neutral-900 p-3 text-xs">
      <span className="text-gray-300">{testnetFaucetText.noXlm}</span>
      <button
        onClick={requestTestXlm}
        disabled={funding}
        className="self-start rounded-sm bg-[#2a3142] px-2 py-1 text-gray-200 hover:bg-[#343c52] disabled:opacity-50"
      >
        {funding ? testnetFaucetText.busy : testnetFaucetText.button}
      </button>
      {failed && <span className="text-red-400">{testnetFaucetText.noAnswer}</span>}
    </div>
  );
}
