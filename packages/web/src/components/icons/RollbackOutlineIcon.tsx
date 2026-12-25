"use client";

// Outline counter-clockwise arrow from the approved compact footer design (version slot rollback).
export function RollbackOutlineIcon({
  className = "h-3 w-3",
  "data-testid": dataTestid,
}: {
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      data-testid={dataTestid}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.5"
      viewBox="0 0 24 24"
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}
