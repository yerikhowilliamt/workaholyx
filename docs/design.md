# Design System: Workaholyx

**Version:** 1.1
**Date:** 2026-09-30
**Status:** Agreed baseline for frontend implementation.
**Inputs:** PRD v1.2 (FR-11, FR-16, FR-18, FR-22–FR-28, FR-30, FR-38–FR-40, NFR-05), System Design (D-10, D-23, §4.5, §4.6), ERD (`UserBoardPreference`, text limits).

This document defines the visual tokens, the state vocabulary, and the component rules that every frontend micro-task must follow. It is a specification, not generated CSS. Section 8 maps the tokens to Tailwind and shadcn/ui.

Version 1.1 follows the first mockup pass. It lets the desktop board scroll horizontally when the columns do not fit, disables the personal sort toggle while disconnected, fixes the phone sort labels, requires one generic sign-in failure message, settles two ambiguous rules (chip text colour, priority glyph bars), fixes the component sizes that 1.0 left open, and adds the components the board, card detail, dispute and administration screens need (§6.11–§6.19).

---

## 1. Design Direction

Workaholyx should feel **premium, elegant, and quiet**, like a private office rather than a colorful ticket tracker. It deliberately rejects the Jira/Trello look of a saturated blue primary, rainbow labels, and dense grey chrome.

The following choices express that direction:

- **Midnight & Champagne.** The UI uses warm charcoal surfaces (dark) or ivory (light) with a single champagne accent. About 90% of any screen is neutral.
- **Restraint carries meaning.** The chrome is monochrome, so the few colors that appear always mean something. Champagne means *you can act here*. A state color means *the system is telling you something* (§2.4).
- **Editorial typography.** Cormorant Garamond appears only at display sizes. Plus Jakarta Sans carries the entire working UI.
- **Tailored geometry.** Corners are small (4–6px), borders are hairline, shadows are nearly invisible, and motion is slow and subtle.

Luxury styling must never cost clarity. This is a daily work tool for accounting, legal, and administration teams, and NFR-05 requires every system state to be distinguishable. When elegance and legibility conflict, legibility wins.

---

## 2. Color Tokens

All tokens are **semantic**: components reference `surface-card`, never a raw hex value or a palette step like `charcoal-900`. Every token has a dark and a light value. **Dark is the default theme**, and light is a user preference.

All contrast ratios below were computed with the WCAG 2.x relative-luminance formula.

### 2.1 Surfaces and borders

| Token | Dark | Light | Usage |
|---|---|---|---|
| `surface-canvas` | `#111214` | `#F7F5F0` | App background, page body |
| `surface-column` | `#16171A` | `#EFECE5` | Board columns, sidebars, sunken areas |
| `surface-card` | `#1C1E21` | `#FFFFFF` | Cards, panels, list rows |
| `surface-raised` | `#232529` | `#FFFFFF` | Popovers, menus, dialogs, dragged card |
| `surface-hover` | `#26282C` | `#F2EFE9` | Hover background of rows, ghost buttons, menu items |
| `border-subtle` | `#2C2E33` | `#E3DFD6` | Decorative dividers, card outlines |
| `border-strong` | `#3D4046` | `#CBC6BB` | Emphasised dividers, column separators |
| `border-input` | `#75726B` | `#878278` | Input and checkbox boundaries (≥ 3:1 against every surface, WCAG 1.4.11) |
| `overlay-scrim` | `rgba(8, 9, 10, 0.72)` | `rgba(26, 25, 24, 0.32)` | Behind dialogs and sheets |

In dark mode, elevation comes from **lighter surfaces plus a border**, not from shadows (§4.3).

### 2.2 Text

| Token | Dark | Light | Usage | Worst-case contrast |
|---|---|---|---|---|
| `text-primary` | `#ECEAE4` | `#1A1918` | Titles, body, card titles | 12.76 (dark, raised) / 14.88 (light, column) |
| `text-secondary` | `#A8A49B` | `#57534B` | Metadata, labels, assignee names | 6.18 / 6.49 |
| `text-tertiary` | `#938F88` | `#6E6A62` | Timestamps, hints, placeholders | 4.77 / 4.56 |
| `text-disabled` | `#5F5D58` | `#A29D93` | Disabled controls only (exempt from contrast minimums) | n/a |

Text must never be lighter (dark mode) or darker (light mode) than `text-tertiary`. Thin grey text that looks elegant in a mock-up fails for eight-hour use.

### 2.3 Accent (champagne)

| Token | Dark | Light | Usage |
|---|---|---|---|
| `accent` | `#C8A96A` | `#7A5D24` | Primary buttons, links, selected state, focus ring |
| `accent-hover` | `#D8BE86` | `#6A5020` | Hover and pressed state of accent elements |
| `accent-subtle` | `#34312B` | `#ECE8E0` | Background of a selected row, tab, or segmented item |
| `on-accent` | `#111214` | `#FFFFFF` | Text and icons on an `accent` fill |

Contrast: `on-accent` on `accent` is 8.34 (dark) and 6.14 (light). As text, `accent` reaches ≥ 6.83 on every dark surface and ≥ 5.03 on every light surface, including `accent-subtle`.

> **Rule: champagne is for interaction only.** Use it for primary action, link, selection, and focus. It **never** marks a system state. Champagne and warning orange have almost identical luminance (a ratio of 1.05 in dark mode and 1.14 in light), so they differ by hue alone. A "selected" card and a "held" card would be indistinguishable to many users if both used a coloured border.

### 2.4 State colors

Workaholyx has five state hues. Each has a foreground token (text, icon, border) and a tint (the foreground mixed at 14% over `surface-card`) for banner and chip backgrounds.

| Token | Dark fg / tint | Light fg / tint | Meaning | Contrast (fg on tint, worst) |
|---|---|---|---|---|
| `state-success` | `#7CC49A` / `#293532` | `#2B7148` / `#E1EBE5` | A positive event completed (connection restored, upload finished, invitation accepted) | 6.20 / 4.84 |
| `state-warning` | `#E8955A` / `#392F29` | `#9A440F` / `#F1E5DD` | Attention needed, action blocked (hold, disconnected, outdated draft, uncertain save, due soon) | 5.51 / 5.30 |
| `state-danger` | `#EC7A78` / `#392B2D` | `#B3261E` / `#F4E1DF` | Failure, rejection, irreversible action, overdue | 4.89 / 5.19 |
| `state-info` | `#93AECF` / `#2D3239` | `#35598A` / `#E3E8EF` | Neutral system information: **not yet final**, resynchronising, read-only | 5.65 / 5.79 |
| `state-case` | `#B99AD6` / `#322F3A` | `#6D4691` / `#EBE5F0` | Owner decision territory: conflict, open dispute case | 5.40 / 5.79 |

`text-primary` on any tint is ≥ 10.58 (dark) and ≥ 13.95 (light).

Rules:

1. **Color is never the only signal.** Every state indicator combines an **icon, a text label, and a color** (WCAG 1.4.1). A coloured border alone is not an indicator.
2. **Success is rare.** A status change is *persisted*, not *final*, while its dispute window is open (FR-29). Moving a card to `Done` or approving a review therefore does **not** use `state-success`. It uses the neutral "Saved" treatment plus the `state-info` non-final indicator (§5.1). The one exception is the transient **milestone toast** (§6.8). It may use the success icon because it also states when the outcome becomes final, and it disappears on its own. Persistent indicators on the card never use `state-success`.
3. **Workflow columns and priorities are not states.** They use no state color (§5.3, §5.4).

### 2.5 Shared usage of red, orange, and green

The workspace workflow statuses (`To Do`, `In Progress`, `Awaiting Review`, `In Review`, `Done`, `Cancelled`) and priorities (High, Normal, Low) have **no colour of their own**. This deliberate choice prevents the "rainbow board" look and keeps red/orange/green reserved for the state meanings in §2.4.

---

## 3. Typography

### 3.1 Families

| Role | Family | Weights loaded | Fallback stack |
|---|---|---|---|
| Display | **Cormorant Garamond** (variable, `wght` 300–700) | 500, 600 | `"Cormorant Garamond", "Cormorant", Garamond, "Times New Roman", serif` |
| UI (everything else) | **Plus Jakarta Sans** (variable, `wght` 200–800) | 400, 500, 600 | `"Plus Jakarta Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif` |

Load both through `next/font/google` with `display: swap`, and subset them to Latin.

No third family is added. Code-like values such as IDs also use Plus Jakarta Sans with `tnum`.

### 3.2 Display scale (Cormorant Garamond)

| Token | Size / line-height | Weight | Tracking | Usage |
|---|---|---|---|---|
| `display-xl` | 48 / 52px | 500 | -0.01em | Auth pages, landing hero |
| `display-lg` | 40 / 46px | 500 | -0.01em | Organization/workspace home title |
| `display-md` | 32 / 38px | 600 | 0 | Board name header, empty-state headline |

Rules:
- Never below **32px**. Cormorant's hairline strokes break up at small sizes, especially on dark backgrounds.
- In dark mode use **≥ 500**, and never 300/400.
- Never use it for card titles, buttons, form labels, numbers, dates, tables, or notifications.
- On phones (< 768px), step down one level (`display-lg` → `display-md`). `display-md` stays at 32px.

### 3.3 UI scale (Plus Jakarta Sans)

| Token | Size / line-height | Weight | Tracking | Usage |
|---|---|---|---|---|
| `title-lg` | 20 / 28px | 600 | -0.01em | Dialog titles, card detail title, section headings |
| `title-md` | 16 / 24px | 600 | -0.01em | Sub-section headings, panel headers |
| `title-sm` | 14 / 20px | 600 | 0 | Card title on the board, list item title |
| `body-lg` | 16 / 24px | 400 | 0 | Card description, comments, long text |
| `body` | 14 / 20px | 400 | 0 | Default UI text |
| `label` | 13 / 18px | 500 | 0 | Form labels, button text (sm), metadata |
| `caption` | 12 / 16px | 400 | 0.01em | Timestamps, helper text |
| `overline` | 11 / 16px | 600 | 0.08em, UPPERCASE | Column names, section eyebrows, table headers |

Button text uses `label` at 14px / 500 (md) or 13px / 500 (sm).

Rules:
- **No weight above 600.** Heavy weights make Plus Jakarta Sans look like a playful startup brand.
- **Tabular numbers** (`font-variant-numeric: tabular-nums`; the font ships the `tnum` feature, verified) for deadlines, timestamps, counters, and countdowns ("Final in 6d").
- **Form inputs on phones use 16px** text to prevent iOS focus zoom.
- Deadlines always include the workspace timezone label (FR-38), for example `12 Oct 2026, 17:00 WIB`, with the zone in `text-tertiary`.

---

## 4. Spacing, Shape, Elevation, Layout

### 4.1 Spacing scale (4px base)

| Token | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 8 | 10 | 12 | 16 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| px | 0 | 4 | 8 | 12 | 16 | 20 | 24 | 32 | 40 | 48 | 64 |

This matches Tailwind's default numeric scale. Arbitrary values (`p-[13px]`) are not allowed. If a value is missing, extend the scale here first.

Common assignments: card padding `3` (12px); dialog padding `6` (24px); gap between cards `2` (8px); gap between columns `4` (16px); page gutter `4` on phone, `8` on desktop.

### 4.2 Radius

| Token | Value | Usage |
|---|---|---|
| `radius-none` | 0 | Full-bleed banners, table cells |
| `radius-xs` | 2px | Chips, focus ring offset corners, priority marks |
| `radius-sm` | 4px | Buttons, inputs, menu items, badges |
| `radius-md` | 6px | Cards, popovers, dialogs, columns (**base `--radius`**) |
| `radius-full` | 9999px | Avatars and status dots only |

Pill-shaped buttons and badges are not used.

### 4.3 Elevation

| Level | Dark | Light | Usage |
|---|---|---|---|
| `elevation-0` | `border-subtle`, no shadow | `border-subtle`, no shadow | Cards at rest, panels |
| `elevation-1` | `surface-raised` + `border-strong` | `0 1px 2px rgba(26,25,24,0.06)` + `border-subtle` | Hovered interactive card |
| `elevation-2` | `surface-raised` + `border-strong` + `0 8px 24px -8px rgba(0,0,0,0.55)` | `0 8px 24px -8px rgba(26,25,24,0.16)` | Menus, popovers, dragged card |
| `elevation-3` | `surface-raised` + `border-strong` + `0 24px 48px -12px rgba(0,0,0,0.65)` | `0 24px 48px -12px rgba(26,25,24,0.24)` | Dialogs, sheets |

The default shadcn `shadow-sm` on every card is removed. Cards at rest are flat.

### 4.4 Breakpoints and board layout

The workflow has five columns with review enabled and three without it (FR-16). Cancelled cards appear only through a filter (FR-26).

| Range | Board layout |
|---|---|
| `< 768px` (phone) | **One column per screen.** A segmented switcher at the top shows each column name and its count. Every card has a "Move to…" menu, and every column has an order menu for Workspace Owners (FR-39, FR-40). Drag-and-drop is optional here and never the only path. |
| `768–1279px` (tablet / small laptop) | Horizontal scroll with scroll-snap per column. Columns are 288px wide. |
| `≥ 1280px` | Columns are 288–320px wide, and the card detail opens as a right-hand panel (480px) rather than a dialog. All columns are visible when they fit; otherwise the board scrolls horizontally with scroll-snap per column, as on tablet. Five columns need 1568px including gaps and gutters, and 480px more while the detail panel is open. The panel never covers the board, and columns never shrink below 288px. |

Touch targets: at least **44×44px** on phones and at least 24×24px everywhere (WCAG 2.2 SC 2.5.8).

Every MVP function must be reachable on phone (FR-40). Administration tables become stacked row cards below 768px rather than scrolling horizontally.

---

## 5. State Vocabulary

This section is the product-specific core of the design system. PRD NFR-05 requires the following states to be distinguishable. None of them exists in shadcn, so they are built as Workaholyx components (`StateIndicator`, `ConnectionBanner`, `SaveStatus`).

### 5.1 Card-level states

| State | Source | Hue | Icon (lucide) | Label pattern | Placement |
|---|---|---|---|---|---|
| Not yet final | FR-29 dispute window | `state-info` | `clock` | "Final in 6d" / "Final at 1 Oct, 17:00" | Card preview footer, card detail header |
| Final | Window closed | none | none | nothing on preview; "Final" in detail | Detail only |
| Conflict — owner decision | FR-29, FR-30 | `state-case` | `git-compare` | "Conflict — awaiting owner" | Preview chip, detail banner |
| Dispute case open | FR-30–FR-36 | `state-case` | `scale` | "Under review by owner" | Preview chip, detail banner |
| Assignment hold | FR-20, FR-21 | `state-warning` | `pause-circle` | "On hold — reviewer unavailable" | Preview chip, detail banner |
| Draft outdated | D-23 | `state-warning` | `refresh-ccw` | "This card changed. Review changes before saving." Submit is disabled until rebase. | Inline above the draft editor |
| Revision requested | FR-18, FR-19 | none (`text-secondary`) | `corner-up-left` | "Revision requested" | Preview meta row |
| Pending permanent deletion | FR-33 | `state-danger` | `trash-2` | "Deleting in 6d" | Preview chip, detail banner |
| Cancelled | FR-16 | none (`text-tertiary`) | `circle-slash` | "Cancelled" | Only visible under the Cancelled filter |
| Board archived (read-only) | FR-41 | `state-info` | `archive` | "Archived — read-only" | Board header banner |
| Due soon (< 24h) | FR-38 | `state-warning` | `calendar-clock` | deadline text in warning hue | Preview meta row |
| Overdue | FR-38 | `state-danger` | `calendar-x` | deadline text in danger hue + "Overdue" | Preview meta row |

At most **two** state chips show on a card preview, in priority order: case/conflict → hold → pending deletion → not final. The card detail lists all of them.

### 5.2 Operation and connection states

| State | Source | Hue | Presentation |
|---|---|---|---|
| Saving | FR-28 | none | Inline `SaveStatus`: spinner + "Saving…" in `text-tertiary`. The card stays in its **original** column with a pending outline until the server confirms (FR-26). |
| Saved | FR-28 | none | `check` + "Saved" in `text-tertiary`, fades after 2s. Never green: saved is not final. |
| Save uncertain | FR-28, NFR-04 | `state-warning` | `help-circle` + "Checking whether your change was saved…", then resolves to Saved or Failed after reconciliation. Never shown as success or failure before reconciliation completes. |
| Failed / rejected | FR-28 | `state-danger` | `alert-circle` + reason + next action (Retry, View current state). The card returns to its confirmed position. |
| Milestone confirmed | FR-16, FR-29 | `state-success` icon only | Milestone toast (§6.8): "Approved · final on 1 Oct, 15:00 WIB". The card itself shows only Saved + the `state-info` non-final chip. |
| Stale order rejected | FR-39 | `state-info` | Toast: "Order was updated by someone else. Showing the current order." |
| Validation error | forms | `state-danger` | See Inputs, §6.3 |
| Disconnected | FR-28 | `state-warning` | Full-width `ConnectionBanner` below the top bar: `wifi-off` + "Offline — changes are paused. Showing data from 14:32." All mutating controls are disabled, including the personal sort toggle, which is stored on the server (ERD `UserBoardPreference`). Search and filters stay available over the loaded data. A change that was saving when the connection dropped shows Save uncertain. |
| Resynchronising | FR-28 | `state-info` | Same banner: spinner + "Reconnected — updating…". Controls stay disabled until resync completes. |
| Reconnected | FR-28 | `state-success` | Banner shows `check` + "Up to date" for 2s, then collapses. |
| Client outdated | D-10 | `state-warning` | Persistent banner: "A new version is available. Save or copy your draft, then reload." with a Reload action. Drafts are preserved. |

### 5.3 Workflow columns

Columns use `surface-column`, the `overline` column name (the customised label, FR-11), and a count in `text-tertiary` with `tnum`. There is no colored header bar or colored dot per status.

### 5.4 Priority

Priority is a monochrome three-bar glyph (12×12px: three equal-height 3px bars with 1.5px gaps, `radius-xs`) followed by the word on hover and in the detail view. Unfilled bars are a 1px outline in the same colour:

| Priority | Glyph | Color |
|---|---|---|
| High | ▮▮▮ (3 filled) | `text-primary` |
| Normal | ▮▮▯ (2 filled) | `text-secondary` |
| Low | ▮▯▯ (1 filled) | `text-tertiary` |

The glyph has `aria-label="Priority: High"`.

---

## 6. Component Patterns

All values reference the tokens above. The focus ring is identical everywhere: **2px `accent` outline with a 2px offset** in the current surface color, shown via `:focus-visible`. Never remove it.

### 6.1 Buttons

| Variant | Default | Hover | Active | Disabled |
|---|---|---|---|---|
| **Primary** | `accent` fill, `on-accent` text | `accent-hover` fill | `accent-hover` fill, translateY(1px) | `surface-hover` fill, `text-disabled` text |
| **Secondary** | transparent, 1px `border-strong`, `text-primary` | `surface-hover` fill | `surface-hover` fill | `border-subtle`, `text-disabled` |
| **Ghost** | transparent, `text-secondary` | `surface-hover` fill, `text-primary` | same as hover | `text-disabled` |
| **Destructive** | transparent, 1px `state-danger` border, `state-danger` text | `state-danger` tint fill | same as hover | `border-subtle`, `text-disabled` |

- Sizes: `sm` 32px tall (padding x 12px), `md` 36px (padding x 16px), `lg` 44px (padding x 20px). **On phones every button renders at least 44px tall.**
- Radius `radius-sm`. There are no shadows or gradients.
- **At most one primary button per view region.** Confirming an irreversible action uses Destructive, never Primary. This includes confirming a dispute decision, which is final for its matter (FR-30).
- Loading: the label stays visible, and a 14px spinner replaces the leading icon. Width does not change.
- Disabled controls that are disabled *because of a state* (offline, hold, outdated draft) show a tooltip, or a helper line on touch, naming that state.

### 6.2 Cards (board card preview)

- `surface-card`, 1px `border-subtle`, `radius-md`, padding `3`, `elevation-0`.
- Content order: title (`title-sm`, max 3 lines) → state chips (§5.1, max 2) → meta row: priority glyph, deadline (`caption`, `tnum`), assignee and reviewer avatars (20px, `radius-full`).

| State | Treatment |
|---|---|
| Hover (pointer) | `elevation-1` |
| Focus-visible | Focus ring |
| Selected (open in detail panel) | 1px `accent` border + `accent-subtle` background |
| Dragging | `elevation-2`, 2° rotation, 96% opacity. The origin slot shows a dashed `border-strong` placeholder. |
| Pending move | Stays in its original column with a dashed `border-strong` outline and "Saving…" until confirmed (§5.2) |
| Read-only (archived board, locked fields) | No hover elevation; cursor default |

Avatars are monochrome initials (`surface-raised` fill, `border-subtle`, `text-secondary`): 20px with 11px / 600 initials on cards, 32px with 13px / 500 in the top bar and lists. Colours are not generated per user.

### 6.3 Inputs (text, textarea, select, date-time)

| State | Border | Background | Other |
|---|---|---|---|
| Default | 1px `border-input` | `surface-card` | Placeholder `text-tertiary` |
| Hover | 1px `text-tertiary` | `surface-card` | — |
| Focus | 1px `accent` + focus ring | `surface-card` | — |
| Error | 1px `state-danger` | `surface-card` | Message below in `caption`, `state-danger`, with `alert-circle` icon; linked via `aria-describedby` |
| Disabled | 1px `border-subtle` | `surface-column` | `text-disabled` |

- Height 36px on desktop and 44px on phone. Radius `radius-sm`. Padding x `3`.
- Labels always sit **above** the field (`label`, `text-secondary`). Placeholder text is never used as a label.
- Required transition text (work summary, revision reason, FR-16) is validated before submit. A whitespace-only value is invalid (OQ-09).
- Deadline inputs show the workspace timezone as a fixed suffix (FR-38).
- Textareas are at least 88px tall (120px for work summaries and decision reasons). Long text fields show a character counter in `caption`, `text-tertiary`, `tnum`, against the ERD limit, e.g. "0 / 5,000" for work summaries, revision and cancellation reasons, objections and decision reasons.

### 6.4 State chips and banners

- **Chip:** 20px tall, `radius-xs`, state tint background, icon (12px) and text (`caption`, 500) both in the state fg. Used on card previews and lists.
- **Banner:** full width of its container, state tint background, 1px top/bottom border in the state fg at 40% opacity, icon (16px) + `body` text in `text-primary` + an optional action button (Ghost). Minimum height 40px, padding `2` vertical and `4` horizontal. Used for card detail headers, the connection state, and board read-only mode.

### 6.5 Menus, popovers, dialogs, sheets

- Menus and popovers use `surface-raised`, `elevation-2`, `radius-md`, padding `1`, with items 32px tall (44px on phone), `radius-sm`, and hover `surface-hover`. Menus are at least 224px wide. A destructive menu item (for example "Remove from workspace…") uses `state-danger` text and icon.
- The **"Move to…" menu** lists only transitions permitted for the current user (FR-16). A transition requiring text opens a dialog before anything is sent (FR-26).
- Dialogs use `surface-raised`, `elevation-3`, `overlay-scrim`, `radius-md`, padding `6`, and a max width of 480px (560px for impact-preview confirmations).
- On phones, dialogs and popovers become bottom sheets (full width, top corners `radius-md`, a 32×4px `border-strong` drag handle). Buttons in a sheet stack full width at 44px, primary first.

### 6.6 Navigation and tabs

- The top bar is 56px tall with `surface-canvas` and a bottom `border-subtle`. The product wordmark is set in Cormorant Garamond 600 at 24px, the single allowed exception to the ≥ 32px rule, because it is a fixed logotype rather than text.
- Tabs and the phone column switcher are segmented controls. The active item uses an `accent-subtle` background with `text-primary`, and inactive items use `text-secondary`. There is no thick underline bar. Items are 28px tall on desktop and 36px on phone; the phone column switcher scrolls horizontally.
- The order toggle reads "Manual order" / "Sort by priority and deadline" on desktop and "Manual" / "By priority" on phones.

### 6.7 Notifications (FR-25)

- An unread item has a 6px `accent` dot and a `title-sm` title. A read item has no dot and `body` weight.
- Each item shows its time in `caption`, `text-tertiary`, `tnum`.
- The bell badge shows an unread count in `on-accent` on `accent`, 16px tall and `radius-full`.

### 6.8 Toasts

- Toasts appear bottom-right on desktop and at the top on phones. They are 360px wide (full width on phones) and use `surface-raised`, `elevation-2`, and `radius-md`, with the state icon in the state fg and the text in `text-primary`.
- A toast confirms or informs. It **never** replaces an inline state that must persist (hold, disconnected, uncertain save).

**Milestone toast.** This toast acknowledges a positive outcome without implying finality (NFR-05). It follows these rules:

| Aspect | Rule |
|---|---|
| Triggers | The acting user's move to `Done` after the server confirms it. This covers a reviewer approving (`In Review → Done`) and an assignee completing on a workspace without review (`In Progress → Done`). There are no other triggers. |
| Content | `check` icon in `state-success` + the event verb + the final instant in workspace time. Examples: "Approved · final on 1 Oct, 15:00 WIB" and "Completed · final on 1 Oct, 15:00 WIB". The final instant is always present. A toast without it is not allowed. |
| Source of the date | The dispute-window end returned by the server for that change (ADR-0005). The client never computes it from its own clock. |
| Timing | Shown only after confirmed persistence. Never shown optimistically. An uncertain save shows it only if reconciliation finds the change saved (§5.2). |
| Duration | 5s, pauses on hover and focus, and can be dismissed. Announced via `aria-live="polite"`. |
| Audience | The acting user only. Other people learn of the outcome through in-app notifications (FR-25), which follow the same "final on" wording. |
| Styling | Standard toast surface (`surface-raised`). The toast background is never tinted green, and the card does not change colour. |

### 6.9 Motion

| Token | Duration | Easing | Usage |
|---|---|---|---|
| `motion-fast` | 120ms | `cubic-bezier(0.2, 0, 0, 1)` | Hover, press, focus |
| `motion-base` | 200ms | `cubic-bezier(0.2, 0, 0, 1)` | Menus, chips, card settle |
| `motion-slow` | 280ms | `cubic-bezier(0.2, 0, 0, 1)` | Dialogs, sheets, panels |

- Animation never implies persistence (NFR-05). A card dropped in a new column settles there *only after* server confirmation. Before that, it stays in its origin column in the pending style.
- `prefers-reduced-motion: reduce` replaces all movement with opacity transitions ≤ 120ms.

### 6.10 Icons

- Use lucide icons with **stroke width 1.5** (not the default 2), at 16px in the UI and 20px in the top bar and empty states. Icons take `currentColor`.
- Icon-only buttons always have an `aria-label` and a tooltip.

### 6.11 Tooltips

- `surface-raised`, 1px `border-strong` (`border-subtle` in light), `radius-sm`, `elevation-2`, padding `1` vertical and `2` horizontal, `caption` text in `text-primary`.
- Shown on hover and focus after the delay Radix uses, never as the only place a required instruction appears. On touch, a disabled control names its state in a helper line instead (§6.1).

### 6.12 Checkboxes and radios

- Native inputs, 16×16px, `accent-color: accent`, with a visible label to the right in `body`. The whole label row is the hit target: at least 32px tall on desktop and 44px on phone.
- **Choice cards** (a radio per option, for example dispute outcomes): each option is a bordered row with a `title-sm` label and a `body` description in `text-secondary`, padding `3`, `radius-sm`, 1px `border-input`. The selected option uses a 1px `accent` border on `accent-subtle`. Group them in a `fieldset` with a visible `legend`.
- Disabled: `border-subtle` and `text-disabled`, with the reason stated nearby ("Claim the case to decide").

### 6.13 Tables and stacked rows

- Tables sit on `surface-card` with a 1px `border-subtle` outline and `radius-md`. Header cells use `overline` in `text-tertiary` over a 1px `border-strong` rule; body cells have padding `3` vertical and `4` horizontal and a 1px `border-subtle` bottom rule. No zebra striping and no coloured header.
- Row actions sit in the last column: at most one visible text button (for example Reactivate) plus an overflow menu (`ellipsis`, §6.5).
- Below 768px each row becomes a stacked card (`surface-card`, `border-subtle`, `radius-md`, padding `3`), with the primary identity first, secondary facts in one wrapped line, and actions at 44px.
- A state without a §5 meaning (for example a deactivated membership) is neutral text in `text-tertiary` with an icon, not a state hue.

### 6.14 Progress bar

- 4px tall, `radius-full`, track `border-subtle`, fill `text-secondary`. Progress is neither an interaction nor a state, so it uses neither champagne nor a state hue.
- Always paired with a text status ("Uploading… 3.1 of 4.8 MB", `tnum`) and `role="progressbar"` with its value.

### 6.15 Attachment rows

- Each file is a row on `surface-column` with a 1px `border-subtle` outline, `radius-md`, padding `2` vertical and `3` horizontal: a 20px file-type icon in `text-secondary`, the filename in `body`, then size, uploader and upload time in `caption`, `text-tertiary`, `tnum` (FR-22). Actions are icon buttons: Download, and Delete only where the user may delete.
- The section header shows the active count against the limit ("2 of 5").
- Uploading: the row shows the progress bar (§6.14) and a Cancel upload button.
- Rejected: the row takes a 1px `state-danger` border, a `circle-alert` icon and a `caption` reason in `state-danger` ("Not uploaded: 14.2 MB is over the 10 MB limit per file."), with a Dismiss button. It never looks like a stored file.
- Locked (review, dispute, archived board): no upload or delete controls, and a `caption` line with a `lock` icon says why.

### 6.16 Comments

- Avatar (32px), author name in `title-sm`, the author's role on the card in `caption` where it helps, time in `caption`, `tnum`, then the body in `body-lg`.
- Edited: a small ghost "edited" control after the time opens the version history (FR-23).
- Deleted by the author: the body is replaced by a `trash-2` icon and "Deleted by the author · <time>" in `text-tertiary`, with a "View versions" control for readers who may see history. The marker must not suggest the content was erased.

### 6.17 Activity history

- A vertical timeline: a 1px `border-subtle` line joining 32px circular markers (`surface-card`, `border-subtle`) that hold the event icon. Dispute events use a `state-case` icon; other events use `text-secondary`.
- Each entry states the actor in 600 weight, the action and its before → after values in `body`, and the time in `caption`, `tnum`. Summaries and reasons appear in a `surface-column` block under their entry.
- Newest first.

### 6.18 Dispute case

- The case page shows each objection as its own `surface-card` section: the kind as a chip (`git-compare` "Conflicting change" or `scale` "Manual objection"), the saved or challenged change and any competing proposal as `surface-column` blocks with an `overline` tag, the change's own dispute window (`clock`, `caption`, `tnum`), the reason, expected outcome and evidence, then its outcome choice cards (§6.12).
- Evidence references are neutral 1px `border-subtle` chips (`radius-sm`, `caption`, a 12px type icon) that name the pinned version or file.
- The side panel (a stacked section on phones) shows status, handler with Claim or Transfer, the card, and the handler history.
- Decision: a required reason with a counter (§6.3), a note that the decision is final and opens no new window, then "Review impact…". The impact confirmation is a 560px dialog (bottom sheet on phones) that lists the server's consequences per objection and confirms with Destructive (§6.1).
- Until the case is claimed, choice cards are disabled and a primary "Claim case" is the only action.

### 6.19 Form-level errors and sign in

- An error that belongs to the whole form (not one field) sits above the form fields: `state-danger` tint, a 1px `state-danger` border at 40%, `radius-sm`, padding `3`, a `circle-alert` icon and `body` text in `text-primary`, announced with `role="alert"`.
- A failed sign-in shows one message whether the email is unknown or the password is wrong: "Email or password is incorrect. Try again, or reset your password." The UI must not reveal whether an account exists.
- The Google button uses Google's own sign-in button, not a Workaholyx recreation.

---

## 7. Accessibility Notes

- **Target: WCAG 2.2 Level AA in both themes.**
- Text contrast is ≥ 4.5:1 for all text tokens on every surface (verified in §2). Non-text UI boundaries (input borders, focus ring) are ≥ 3:1.
- Every state has an icon plus text in addition to color (§2.4 rule 1).
- A visible `:focus-visible` ring appears on every interactive element and is never suppressed for aesthetics.
- Every drag interaction has a keyboard and button alternative: the "Move to…" menu, and Move up/Move down for manual order (FR-39, FR-40). Drag uses `@dnd-kit` keyboard sensors or an equivalent, with live-region announcements.
- `ConnectionBanner` and `SaveStatus` changes are announced through an `aria-live="polite"` region. Failures use `assertive`.
- Radix behaviour is preserved (focus trap, `aria-*`, escape handling), as noted in §8.3.
- Theme: honour `prefers-color-scheme` on first visit, then persist the user's explicit choice.

---

## 8. Implementation Mapping: Tailwind + shadcn/ui

### 8.1 Token → shadcn CSS variable

shadcn's `--accent` means *subtle hover background*, not brand accent. Workaholyx's champagne therefore maps to `--primary`.

| shadcn variable | Workaholyx token |
|---|---|
| `--background` / `--foreground` | `surface-canvas` / `text-primary` |
| `--card` / `--card-foreground` | `surface-card` / `text-primary` |
| `--popover` / `--popover-foreground` | `surface-raised` / `text-primary` |
| `--primary` / `--primary-foreground` | `accent` / `on-accent` |
| `--secondary` / `--secondary-foreground` | `surface-column` / `text-primary` |
| `--muted` / `--muted-foreground` | `surface-column` / `text-secondary` |
| `--accent` / `--accent-foreground` | `surface-hover` / `text-primary` |
| `--destructive` | `state-danger` |
| `--border` | `border-subtle` |
| `--input` | `border-input` |
| `--ring` | `accent` |
| `--radius` | `radius-md` (6px) |

Add the following as extra CSS variables and Tailwind colors: `surface-column`, `surface-raised`, `border-strong`, `text-tertiary`, `accent-hover`, `accent-subtle`, and `state-{success,warning,danger,info,case}` with `-tint` variants.

Dark values live under `:root` (the default), and light values under `[data-theme="light"]`.

### 8.2 Required changes to shadcn defaults

| Component | Change |
|---|---|
| Global | Replace the zinc/slate neutrals with the tokens above; `--radius: 0.375rem`; load both fonts |
| Button | Variants as in §6.1; remove `shadow-sm`; phone min height 44px; remove the `outline` variant's grey fill |
| Card | Remove `shadow-sm`; padding `3`; `border-subtle` |
| Badge | Replace pill variants with §6.4 chips (`radius-xs`); delete the unused rainbow variants |
| Input / Select / Textarea | §6.3 states; 16px text on phone |
| Dialog | Replace the `bg-black/80` overlay with `overlay-scrim`; bottom sheet on phone |
| Tabs | Segmented style from §6.6 |
| Sonner (toast) | Theme from §6.8; disable rich colors |
| lucide | `strokeWidth={1.5}` default via a shared `Icon` wrapper |

### 8.3 Modification boundaries

1. **Tokens first.** Most of the visual identity comes from the CSS variables alone.
2. **Variants second.** Edit `cva` variants in the copied component files.
3. **Do not change Radix behaviour.** Keep focus management, keyboard handling, `aria-*` props, and portal structure intact. A visual change that requires altering behaviour needs review against §7 first.

Workaholyx-specific components (`StateIndicator`, `ConnectionBanner`, `SaveStatus`, `BoardCard`, `ColumnSwitcher`, `PriorityGlyph`) are composed from these primitives and live outside `components/ui/`.

---

## 9. Open Questions

| ID | Question | Needed before |
|---|---|---|
| DQ-01 | Logo / wordmark: is the Cormorant Garamond wordmark (§6.6) final, or will a dedicated logo be designed? | Auth and top-bar implementation |
| DQ-02 | Browser and device verification targets (PRD OQ-08, e.g. latest two versions of Chrome/Safari/Firefox, iOS Safari 17+, Android Chrome) to be fixed in the verification plan. | Frontend QA plan |
| DQ-03 | Empty-state and onboarding illustration style: none (typography only) vs. line illustrations. The default assumption is typography only. | Empty-state tasks |
| DQ-04 | Visual QA of Cormorant Garamond 500 at 32px on low-DPI Windows displays in dark mode. If it breaks up, raise `display-md` to weight 600 or 36px. | First display-heading task |
