export function Logo({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="lume-logo-grad" x1="7" y1="3" x2="17" y2="21" gradientUnits="userSpaceOnUse">
          <stop stopColor="var(--accent)" />
          <stop offset="1" stopColor="var(--chart-2, var(--accent))" />
        </linearGradient>
      </defs>
      <path
        d="M14.9 2.4a9.6 9.6 0 1 0 6.7 16.3 7.9 7.9 0 0 1-6.7-16.3Z"
        fill="url(#lume-logo-grad)"
      />
      <circle cx="17.6" cy="5.4" r="1.05" fill="var(--accent)" opacity="0.85" />
    </svg>
  );
}
