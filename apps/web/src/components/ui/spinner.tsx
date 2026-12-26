import { LoaderCircle, type LucideProps } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Icon } from '../icon';

/** 14px. Pass `aria-label` when nothing beside it says what is being waited for. */
export function Spinner({ className, ...props }: LucideProps) {
  const named = props['aria-label'] !== undefined;
  return (
    <Icon
      icon={LoaderCircle}
      size={14}
      className={cn('animate-spin', className)}
      {...(named ? { role: 'status', 'aria-hidden': false } : {})}
      {...props}
    />
  );
}
