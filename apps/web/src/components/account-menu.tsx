'use client';

import { LogOut, Settings } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Avatar, initials } from './avatar';
import { Icon } from './icon';
import { ThemeChoice } from './theme-choice';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Spinner } from './ui/spinner';
import { Tooltip } from './ui/tooltip';

/** `onSignOut` settles when the sign-out has ended, also when it failed. */
export function AccountMenu({
  name,
  signingOut,
  onSignOut,
}: {
  name: string;
  signingOut: boolean;
  onSignOut: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return (
    // Not modal: that hides the rest of the page from screen readers until the menu has faded, so
    // they would miss the error of a sign-out, and it takes the focus back from the heading of the
    // page the menu led to.
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <Tooltip label="Account menu">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`Account menu, ${initials(name)}`}>
            <Avatar name={name} />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        // Clear of the capsule the button sits in.
        sideOffset={10}
      >
        <DropdownMenuItem asChild>
          <Link href="/settings">
            <Icon icon={Settings} />
            Settings
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <ThemeChoice />
        <DropdownMenuSeparator />
        <DropdownMenuItem
          aria-busy={signingOut || undefined}
          aria-disabled={signingOut || undefined}
          onSelect={(event) => {
            // Open until it has ended, so that the person sees it work.
            event.preventDefault();
            if (signingOut) return;
            void onSignOut().then(() => {
              setOpen(false);
            });
          }}
        >
          {signingOut ? <Spinner /> : <Icon icon={LogOut} />}
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
