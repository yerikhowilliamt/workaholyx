'use client';

import { Tooltip as Primitive } from 'radix-ui';
import type { ReactElement, ReactNode } from 'react';

/** Shows `label` when its one child, a focusable element, is hovered or focused. */
export function Tooltip({
  label,
  side,
  children,
}: {
  label: ReactNode;
  side?: 'left';
  children: ReactElement;
}) {
  return (
    <Primitive.Provider delayDuration={300}>
      <Primitive.Root>
        <Primitive.Trigger asChild>{children}</Primitive.Trigger>
        <Primitive.Portal>
          {/* No fade: a tooltip that is still leaving takes the Escape meant for the dialog. */}
          <Primitive.Content
            side={side}
            sideOffset={6}
            className="z-50 rounded-sm bg-popover px-2 py-1 text-caption text-popover-foreground shadow-elevation-3"
          >
            {label}
          </Primitive.Content>
        </Primitive.Portal>
      </Primitive.Root>
    </Primitive.Provider>
  );
}
