'use client';

import { useState } from 'react';
import { chooseTheme, themeSetting } from '../lib/theme';
import {
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from './ui/dropdown-menu';

const SETTINGS = { system: 'System', light: 'Light', dark: 'Dark' } as const;

/** The theme, as part of a menu. Mounted when the menu opens, so it reads the choice of now. */
export function ThemeChoice() {
  const [setting, setSetting] = useState(themeSetting);
  return (
    <DropdownMenuRadioGroup value={setting} aria-label="Theme">
      <DropdownMenuLabel>Theme</DropdownMenuLabel>
      {(['system', 'light', 'dark'] as const).map((value) => (
        <DropdownMenuRadioItem
          key={value}
          value={value}
          onSelect={() => {
            chooseTheme(value);
            setSetting(value);
          }}
        >
          {SETTINGS[value]}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}
