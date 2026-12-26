import type { LucideIcon, LucideProps } from 'lucide-react';

/** A lucide icon as the design draws them: 16px, stroke 1.5, decorative (design.md 6.10). */
export function Icon({ icon: Glyph, ...props }: LucideProps & { icon: LucideIcon }) {
  return <Glyph size={16} strokeWidth={1.5} aria-hidden="true" {...props} />;
}
