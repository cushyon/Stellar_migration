import { getNetworkConfig } from "@/config/networkConfig";
import { networkBadgeText } from "@/content/customerText";

export function NetworkBadge() {
  const { network } = getNetworkConfig();
  // Only the test site shows the tag.
  if (network === "mainnet") return null;
  const text = networkBadgeText[network];
  return (
    <span
      title={text.hover}
      className="shrink-0 whitespace-nowrap rounded-full border border-neutral-700 px-2 py-0.5 text-xs text-gray-300"
    >
      {text.label}
      <span className="sr-only"> {text.hover}</span>
    </span>
  );
}
