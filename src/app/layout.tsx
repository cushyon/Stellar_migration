import type { Metadata } from "next";
import {
  networkConfigProblems,
  networkConfigWarnings,
  stellarNetwork,
} from "@/config/networkConfig";
import { pageDescriptionText, pageTitleText } from "@/content/customerText";
import "./globals.css";

const building = process.env.NEXT_PHASE === "phase-production-build";

if (networkConfigProblems.length > 0) {
  const message = `The network configuration has problems:\n${networkConfigProblems
    .map((problem) => `- ${problem}`)
    .join("\n")}`;
  // A wrong value stops the build. The dev server starts and shows the config error screen.
  if (building) throw new Error(message);
  console.error(message);
}

// stderr and not console: the dev server copies the console lines of the server to the browser.
if (building || process.env.NODE_ENV === "development") {
  for (const warning of networkConfigWarnings) {
    process.stderr.write(`Network configuration: ${warning}\n`);
  }
}

export const metadata: Metadata = {
  title: stellarNetwork === "testnet" ? pageTitleText.testnet : pageTitleText.mainnet,
  description: pageDescriptionText,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body>{children}</body>
    </html>
  );
}
