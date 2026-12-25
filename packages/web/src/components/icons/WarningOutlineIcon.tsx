"use client";

// Outline warning triangle from the approved compact footer design (version slot).
export function WarningOutlineIcon({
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
      <path d="M12 3 2 21h20z" />
      <path d="M12 10v4M12 17.5v.01" />
    </svg>
  );
}
