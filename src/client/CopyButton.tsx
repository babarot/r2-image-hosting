import { useEffect, useState } from "react";

type Props = { text: string; label: string; className?: string; onCopied?: () => void };

// A button that copies text and says so on itself for a moment, instead of a separate notice.
export function CopyButton({ text, label, className = "btn", onCopied }: Props) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 1400);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <button
      type="button"
      className={`${className}${state === "copied" ? " copied" : ""}`}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => {
            setState("copied");
            onCopied?.();
          },
          () => setState("failed"),
        )
      }
    >
      {state === "copied" ? "✓ Copied" : state === "failed" ? "Copy failed" : label}
    </button>
  );
}
