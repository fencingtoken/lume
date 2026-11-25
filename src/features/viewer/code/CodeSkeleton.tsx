const SKELETON_WIDTHS = [36, 58, 44, 72, 26, 64, 49, 82, 33, 56, 70, 24, 61, 46, 76, 40, 53, 30, 67, 42, 57, 35];

export function CodeSkeleton({ label }: { label: string }) {
  return (
    <div className="code-skeleton" aria-busy="true" aria-label={label} role="status">
      {SKELETON_WIDTHS.map((width, index) => (
        <div className="code-skeleton__row" key={index}>
          <span className="code-skeleton__gutter">{index + 1}</span>
          <span className="code-skeleton__line" style={{ width: width + "%" }} />
        </div>
      ))}
    </div>
  );
}
