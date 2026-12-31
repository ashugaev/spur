"use client";

export function SidecarIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 24 24"
    >
      <path d="M9.5 7.5h-1.5a4.5 4.5 0 0 0 0 9h1.5" />
      <path d="M14.5 7.5h1.5a4.5 4.5 0 0 1 0 9h-1.5" />
      <path d="M8.5 12h7" />
    </svg>
  );
}
