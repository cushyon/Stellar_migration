"use client";

import { useEffect } from "react";
import { configErrorText } from "@/content/customerText";

export function ConfigErrorScreen({ problems }: { problems: string[] }) {
  useEffect(() => {
    console.error(`Network configuration problems:\n${problems.join("\n")}`);
  }, [problems]);

  return (
    <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
      <h1 className="text-2xl font-bold">{configErrorText.title}</h1>
      <p className="mt-2 max-w-xl text-gray-400">{configErrorText.body}</p>
    </div>
  );
}
