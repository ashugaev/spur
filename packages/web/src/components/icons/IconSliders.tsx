export function IconSliders({ className = "h-[13px] w-[13px]" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
    >
      <line x1="4" y1="6" x2="20" y2="6" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="18" x2="20" y2="18" />
      <circle cx="9" cy="6" r="2" fill="var(--color-bg-base)" />
      <circle cx="16" cy="12" r="2" fill="var(--color-bg-base)" />
      <circle cx="11" cy="18" r="2" fill="var(--color-bg-base)" />
    </svg>
  );
}
