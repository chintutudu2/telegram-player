import { cn } from "@/utils/cn";

interface ProgressBarProps {
  /** 0–1. */
  value: number;
  className?: string;
}

/** Thin watched-so-far bar laid over artwork. */
export function ProgressBar({ value, className }: ProgressBarProps) {
  const percent = Math.round(Math.min(Math.max(value, 0), 1) * 100);
  return (
    <span
      role="progressbar"
      aria-label="Watched"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className={cn("block h-1 overflow-hidden rounded-full bg-white/25", className)}
    >
      <span className="block h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
    </span>
  );
}
