"use client";

import { useId, type ReactNode } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";

/** One line that states a fact. A click opens the sentences that explain it. */
export function ExpandableLine({
  icon: Icon,
  tone = "info",
  title,
  open,
  onToggle,
  children,
}: {
  icon?: LucideIcon;
  /** "warning": an amber icon, for a state that matters now. */
  tone?: "info" | "warning";
  title: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className="group flex w-full items-center gap-3 rounded-lg py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[#7CBBFF]/70"
      >
        {Icon && (
          <span
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#2a3142] ${
              tone === "warning" ? "text-amber-300" : "text-[#7CBBFF]"
            }`}
          >
            <Icon size={15} aria-hidden />
          </span>
        )}
        <span className="min-w-0 grow text-[13px] font-medium leading-5 text-gray-100">{title}</span>
        <ChevronDown
          size={16}
          aria-hidden
          className={`shrink-0 text-gray-500 transition-transform duration-200 group-hover:text-gray-300 motion-reduce:transition-none ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>
      <div
        id={id}
        role="region"
        aria-hidden={!open}
        className={`grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
        }`}
      >
        <div className="overflow-hidden">
          <p className={`pb-3 text-xs leading-5 text-gray-400 ${Icon ? "pl-10" : ""}`}>{children}</p>
        </div>
      </div>
    </div>
  );
}
