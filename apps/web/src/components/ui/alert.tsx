import {
  CircleAlert,
  CircleCheck,
  GitCompare,
  Info,
  type LucideIcon,
  TriangleAlert,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Icon } from '../icon';

const TONES = {
  success: {
    icon: CircleCheck,
    text: 'text-state-success',
    box: 'bg-state-success-tint',
    banner: 'border-state-success/35',
    inset: 'ring-state-success/28',
  },
  warning: {
    icon: TriangleAlert,
    text: 'text-state-warning',
    box: 'bg-state-warning-tint',
    banner: 'border-state-warning/35',
    inset: 'ring-state-warning/28',
  },
  danger: {
    icon: CircleAlert,
    text: 'text-state-danger',
    box: 'bg-state-danger-tint',
    banner: 'border-state-danger/35',
    inset: 'ring-state-danger/28',
  },
  info: {
    icon: Info,
    text: 'text-state-info',
    box: 'bg-state-info-tint',
    banner: 'border-state-info/35',
    inset: 'ring-state-info/28',
  },
  case: {
    icon: GitCompare,
    text: 'text-state-case',
    box: 'bg-state-case-tint',
    banner: 'border-state-case/35',
    inset: 'ring-state-case/28',
  },
} as const;

/**
 * A state banner: tint, icon, text and an optional action (design.md 6.4). `banner` spans its
 * container; the default is an inset block. A danger banner is announced at once, others when
 * the reader is free.
 */
export function Alert({
  tone,
  icon = TONES[tone].icon,
  banner = false,
  action,
  children,
}: {
  tone: keyof typeof TONES;
  /** For a state with an icon of its own (design.md 5.1). */
  icon?: LucideIcon;
  banner?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const style = TONES[tone];
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cn(
        'flex items-center gap-3 px-3 py-2 text-body text-foreground',
        style.box,
        banner ? ['border-b', style.banner] : ['rounded-sm ring-1 ring-inset', style.inset],
      )}
    >
      <Icon icon={icon} className={cn('shrink-0', style.text)} />
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}

/** A state chip (design.md 6.4): the state of one row or card, always with its text. */
export function Chip({
  tone,
  icon,
  children,
}: {
  tone: keyof typeof TONES;
  icon: LucideIcon;
  children: ReactNode;
}) {
  const style = TONES[tone];
  return (
    <span
      className={cn(
        'inline-flex w-fit items-center gap-1 rounded-xs px-2 py-1 text-caption font-medium',
        style.box,
        style.text,
      )}
    >
      <Icon icon={icon} size={12} className="shrink-0" />
      {children}
    </span>
  );
}
