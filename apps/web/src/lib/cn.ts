import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// Without these names tailwind-merge takes text-label for a color and drops it beside one.
const merge = extendTailwindMerge({
  extend: {
    theme: {
      text: [
        'display-xl',
        'display-lg',
        'display-md',
        'title-lg',
        'title-md',
        'title-card',
        'title-sm',
        'body-lg',
        'body',
        'label',
        'caption',
        'overline',
        'wordmark',
      ],
      radius: ['card', 'sheet'],
      shadow: [
        'elevation-0',
        'elevation-1',
        'elevation-2',
        'elevation-3',
        'elevation-sheet',
        'raised',
        'selected',
      ],
      spacing: [
        'gutter',
        'bar',
        'sheet',
        'dialog',
        'menu',
        'menu-room',
        'popover',
        'popover-room',
        'dock-gap',
        'dock-room',
        'avatar-sm',
        'column',
        'column-min',
        'card-min',
        'panel',
        'panel-room',
        'panel-top',
      ],
    },
  },
});

/** Joins class names; of two classes for the same property the later one wins. */
export function cn(...classes: ClassValue[]): string {
  return merge(clsx(classes));
}
