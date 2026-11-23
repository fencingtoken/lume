import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

interface EmptyStateProps {
  icon?: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}

export function EmptyState({ icon: Icon, title, description, action, compact }: EmptyStateProps) {
  return (
    <div className={compact ? "lm-empty lm-empty--compact" : "lm-empty"}>
      {Icon ? (
        <span className="lm-empty__icon">
          <Icon size={compact ? 18 : 22} strokeWidth={1.6} />
        </span>
      ) : null}
      <div className="lm-empty__title">{title}</div>
      {description ? <div className="lm-empty__desc">{description}</div> : null}
      {action ? <div className="lm-empty__action">{action}</div> : null}
    </div>
  );
}
