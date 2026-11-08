# Design System: Workaholyx

**Version:** 1.1
**Date:** 2026-11-09
**Status:** Agreed baseline for frontend implementation.
**Inputs:** PRD v1.2 (FR-11, FR-16, FR-25–FR-28, FR-38–FR-40, NFR-05), System Design (D-10, D-23, §4.6).

Version 1.1 replaces the visual identity at the project owner's request (2026-11-09). The Midnight & Champagne palette becomes Obsidian & Platinum (§1, §2.1–§2.4, §4.3), and the typefaces become Switzer for display and Figtree for the UI (§3, §6.6). The platinum accent is a near-neutral silver so that it cannot be confused with the blue `state-info` hue (§2.3). State hues, spacing, shape, motion, and component behavior are unchanged. All contrast ratios were recomputed for the new surfaces. It also adopts the Pill Dock layout. Navigation moves into a floating capsule (§6.6), depth tokens replace flat cards (§4.3), radii grow (§4.2), the display scale grows (§3.2), columns lose their background (§5.3), and buttons become pills with a platinum material on Primary (§6.1). The spacing scale gains the intermediate Tailwind steps the layout uses (§4.1), the wide-screen board layout is corrected so five columns fit (§4.4), and a confirmed card move gains a travel motion (§6.9). DQ-04 is closed because Cormorant Garamond is no longer used.

This document defines the visual tokens, the state vocabulary, and the component rules that every frontend micro-task must follow. It is a specification, not generated CSS. Section 8 maps the tokens to Tailwind and shadcn/ui.

---

## 1. Design Direction

Workaholyx should feel **premium, elegant, modern, and quiet**, like a private office rather than a colorful ticket tracker. It deliberately rejects the Jira/Trello look of a saturated blue primary, rainbow labels, and dense grey chrome.

The following choices express that direction:

- **Obsidian & Platinum.** The UI uses cool near-black surfaces (dark) or cool white (light) with a single platinum accent: neutral silver in dark mode and graphite in light mode. About 90% of any screen is neutral.
- **Restraint carries meaning.** The chrome is monochrome, so the few colors that appear always mean something. Platinum means *you can act here*. A state color means *the system is telling you something* (§2.4).
- **Precise typography.** Switzer, a neo-grotesk, appears only at display sizes. Figtree carries the entire working UI.
- **Soft geometry, layered depth.** Corners are generous (6–18px, pills for controls), edges are hairline rings with a light top highlight, shadows are soft and offset, and motion is quick and settles gently. Navigation floats as one capsule above the board (§6.6).

Luxury styling must never cost clarity. This is a daily work tool for accounting, legal, and administration teams, and NFR-05 requires every system state to be distinguishable. When elegance and legibility conflict, legibility wins.

---

## 2. Color Tokens

All tokens are **semantic**: components reference `surface-card`, never a raw hex value or a palette step like `charcoal-900`. Every token has a dark and a light value. **Dark is the default theme**, and light is a user preference.

All contrast ratios below were computed with the WCAG 2.x relative-luminance formula.

### 2.1 Surfaces and borders

| Token | Dark | Light | Usage |
|---|---|---|---|
| `surface-canvas` | `#0F1217` | `#F3F5F9` | App background, page body |
| `surface-column` | `#14171D` | `#E9EBEF` | Sunken areas |
| `surface-card` | `#191C22` | `#FFFFFF` | Cards, panels, list rows |
| `surface-raised` | `#1F2228` | `#FFFFFF` | Popovers, menus, dialogs, dragged card |
| `surface-hover` | `#24262C` | `#EEF0F4` | Hover background of rows, ghost buttons, menu items |
| `border-subtle` | `#2D3037` | `#DCDEE2` | Decorative dividers |
| `border-strong` | `#3F4249` | `#C5C7CB` | Emphasised dividers, column separators |
| `border-input` | `#7D8088` | `#7E8084` | Input and checkbox boundaries (≥ 3:1 against every surface, WCAG 1.4.11) |
| `overlay-scrim` | `rgba(6, 8, 12, 0.72)` | `rgba(25, 27, 30, 0.32)` | Behind dialogs and sheets |

In both themes, elevation comes from the depth tokens in §4.3: an edge highlight, a hairline ring, and a soft offset shadow.

### 2.2 Text

| Token | Dark | Light | Usage | Worst-case contrast |
|---|---|---|---|---|
| `text-primary` | `#E9EBF0` | `#191B1E` | Titles, body, card titles | 12.68 (dark, hover) / 14.46 (light, column) |
| `text-secondary` | `#ABAEB4` | `#535559` | Metadata, labels, assignee names | 6.80 / 6.26 |
| `text-tertiary` | `#9A9DA3` | `#67696D` | Timestamps, hints, placeholders | 5.56 / 4.61 (4.73 / 4.56 on `accent-subtle`) |
| `text-disabled` | `#5A5E65` | `#A3A5A8` | Disabled controls only (exempt from contrast minimums) | n/a |

Text must never be lighter (dark mode) or darker (light mode) than `text-tertiary`. Thin grey text that looks elegant in a mock-up fails for eight-hour use.

### 2.3 Accent (platinum)

| Token | Dark | Light | Usage |
|---|---|---|---|
| `accent` | `#B4B8BC` | `#393D44` | Primary buttons, links, selected state, focus ring |
| `accent-hover` | `#C7CBD0` | `#2A2E34` | Hover and pressed state of accent elements |
| `accent-subtle` | `#2F3238` | `#E9EAEA` | Background of a selected row, tab, or segmented item |
| `on-accent` | `#0F1217` | `#FFFFFF` | Text and icons on an `accent` fill |

Contrast: `on-accent` on `accent` is 9.40 (dark) and 10.91 (light). As text, `accent` reaches ≥ 6.44 on every dark surface and ≥ 9.05 on every light surface, including `accent-subtle`. `border-input` reaches ≥ 3.83 (dark) and ≥ 3.31 (light) against every surface.

> **Rule: platinum is for interaction only.** Use it for primary action, link, selection, and focus. It **never** marks a system state. Platinum is close in luminance to two state hues: warning orange (a ratio of 1.19 in dark mode and 1.67 in light) and info blue (1.14 and 1.53). It stays distinguishable only because it is nearly neutral: its HSL saturation is 6% (dark) and 9% (light), against 38% and 45% for `state-info`. **Never add hue to the accent.** A blue-tinted platinum and a "not yet final" chip would read as the same color, and a "selected" card and a "held" card would be indistinguishable to many users if both used a coloured border.

### 2.4 State colors

Workaholyx has five state hues. Each has a foreground token (text, icon, border) and a tint (the foreground mixed at 14% over `surface-card`) for banner and chip backgrounds.

| Token | Dark fg / tint | Light fg / tint | Meaning | Contrast (fg on tint, worst) |
|---|---|---|---|---|
| `state-success` | `#7CC49A` / `#273433` | `#2B7148` / `#E1EBE5` | A positive event completed (connection restored, upload finished, invitation accepted) | 6.29 / 4.84 |
| `state-warning` | `#E8955A` / `#362D2A` | `#9A440F` / `#F1E5DD` | Attention needed, action blocked (hold, disconnected, outdated draft, uncertain save, due soon) | 5.67 / 5.30 |
| `state-danger` | `#EC7A78` / `#37292E` | `#B3261E` / `#F4E1E0` | Failure, rejection, irreversible action, overdue | 5.02 / 5.20 |
| `state-info` | `#93AECF` / `#2A303A` | `#35598A` / `#E3E8EF` | Neutral system information: **not yet final**, resynchronising, read-only | 5.81 / 5.79 |
| `state-case` | `#B99AD6` / `#2F2E3B` | `#6D4691` / `#EBE5F0` | Owner decision territory: conflict, open dispute case | 5.50 / 5.79 |

`text-primary` on any tint is ≥ 10.83 (dark) and ≥ 13.72 (light).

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
| Display | **Switzer** (variable, `wght` 100–900) | 500, 600 | `"Switzer", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif` |
| UI (everything else) | **Figtree** (variable, `wght` 300–900) | 400, 500, 600 | `"Figtree", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif` |

Load Figtree through `next/font/google`. Switzer is not on Google Fonts: self-host its variable WOFF2 from Fontshare (Indian Type Foundry, ITF Free Font License, which permits commercial and web use) through `next/font/local`, and commit the license file next to the font file. Both use `display: swap` and the Latin subset.

No third family is added. Code-like values such as IDs also use Figtree with `tnum`.

### 3.2 Display scale (Switzer)

| Token | Size / line-height | Weight | Tracking | Usage |
|---|---|---|---|---|
| `display-xl` | 64 / 68px | 500 | -0.04em | Auth pages, landing hero |
| `display-lg` | 52 / 56px | 500 | -0.04em | Board name header, organization/workspace home title |
| `display-md` | 36 / 40px | 500 | -0.03em | Empty-state headline; board name on phones |

Rules:
- Display sizes only: never below **32px**, except the wordmark (§6.6). Below 32px, Switzer and Figtree are too close to tell apart, so the display role would carry no meaning.
- Never use it for card titles, buttons, form labels, numbers, dates, tables, or notifications.
- On phones (< 768px), step down one level (`display-xl` → `display-lg`, `display-lg` → `display-md`). `display-md` stays at 36px.

### 3.3 UI scale (Figtree)

| Token | Size / line-height | Weight | Tracking | Usage |
|---|---|---|---|---|
| `title-lg` | 20 / 28px | 600 | -0.01em | Dialog titles, card detail title, section headings |
| `title-md` | 16 / 24px | 600 | -0.01em | Sub-section headings, panel headers |
| `title-sm` | 14 / 20px | 600 | 0 | Card title on the board, column name, list item title |
| `body-lg` | 16 / 24px | 400 | 0 | Card description, comments, long text |
| `body` | 14 / 20px | 400 | 0 | Default UI text |
| `label` | 13 / 18px | 500 | 0 | Form labels, button text (sm), metadata |
| `caption` | 12 / 16px | 400 | 0.01em | Timestamps, helper text |
| `overline` | 11 / 16px | 600 | 0.08em, UPPERCASE | Table headers only |

Button text uses `label` at 14px / 500 (md) or 13px / 500 (sm).

Rules:
- **No weight above 600.** Heavy weights make Figtree's round shapes look like a playful startup brand.
- **Tabular numbers** (`font-variant-numeric: tabular-nums`; Figtree ships the `tnum` feature, verified on 2026-11-09) for deadlines, timestamps, counters, and countdowns ("Final in 6d").
- **Form inputs on phones use 16px** text to prevent iOS focus zoom.
- Deadlines always include the workspace timezone label (FR-38), for example `12 Oct 2026, 17:00 WIB`, with the zone in `text-tertiary`.

---

## 4. Spacing, Shape, Elevation, Layout

### 4.1 Spacing scale (4px base)

| Token | 0 | 0.5 | 1 | 1.5 | 2 | 2.5 | 3 | 3.5 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 16 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| px | 0 | 2 | 4 | 6 | 8 | 10 | 12 | 14 | 16 | 20 | 24 | 28 | 32 | 36 | 40 | 44 | 48 | 64 |

This matches Tailwind's default numeric scale. Arbitrary values (`p-[13px]`) are not allowed. If a value is missing, extend the scale here first.

Common assignments: card padding `4` (16px); dialog padding `6` (24px); gap between cards `2.5` (10px); gap between columns `6` (24px); page gutter `4` on phone, `10` (40px) on desktop.

### 4.2 Radius

| Token | Value | Usage |
|---|---|---|
| `radius-none` | 0 | Full-bleed banners, table cells |
| `radius-xs` | 6px | Chips, the logo mark |
| `radius-sm` | 10px | Inputs, menu and notification items, banners inside a card or sheet |
| `radius-md` | 16px | Cards, popovers, menus, toasts (**base `--radius`**) |
| `radius-lg` | 18px | Dialogs, the card detail sheet (20px top corners for phone bottom sheets) |
| `radius-full` | 9999px | Buttons, the top navigation capsule, segmented controls, count badges, the connection pill, avatars, status dots |

Pill shapes are for controls and small badges only. Containers that hold content (cards, sheets, dialogs) never become pills.

### 4.3 Depth and elevation

Every raised element combines three layers: a light **edge** on the top of its inside (a 1px inset highlight, like a machined surface), a **hairline** ring in place of a border, and a soft offset **shadow**. Shadows always have a vertical offset and a blur. There are no zero-offset glows.

| Token | Dark | Light |
|---|---|---|
| `edge` | `inset 0 1px 0 rgba(255,255,255,0.055)` | `inset 0 1px 0 rgba(255,255,255,0.9)` |
| `hairline` | `0 0 0 1px rgba(255,255,255,0.07)` | `0 0 0 1px rgba(20,24,32,0.08)` |
| `shadow-card` | `0 1px 0 rgba(0,0,0,0.35), 0 8px 18px -12px rgba(0,0,0,0.8)` | `0 1px 1px rgba(20,24,32,0.04), 0 6px 14px -8px rgba(20,24,32,0.16)` |
| `shadow-lift` | `0 2px 4px rgba(0,0,0,0.3), 0 18px 36px -16px rgba(0,0,0,0.85)` | `0 2px 4px rgba(20,24,32,0.06), 0 18px 36px -16px rgba(20,24,32,0.26)` |
| `shadow-float` | `0 2px 6px rgba(0,0,0,0.35), 0 32px 80px -24px rgba(0,0,0,0.8)` | `0 2px 6px rgba(20,24,32,0.08), 0 32px 80px -24px rgba(20,24,32,0.32)` |

| Level | Composition | Usage |
|---|---|---|
| `elevation-0` | `hairline` only | Ghost surfaces, the empty-column outline |
| `elevation-1` | `edge` + `hairline` + `shadow-card` | Cards at rest, count badges, the active segment |
| `elevation-2` | `edge` + `hairline` + `shadow-lift` | Hovered card (raised 2px), selected card, the top navigation capsule |
| `elevation-3` | `edge` + `hairline` + `shadow-float` | Popovers, menus, toasts, dialogs, the card detail sheet, a card in flight (§6.9) |

`hairline` is decorative. It never replaces `border-input` on a form control, which keeps its ≥ 3:1 boundary (§2.3).

### 4.4 Breakpoints and board layout

The workflow has five columns with review enabled and three without it (FR-16). Cancelled cards appear only through a filter (FR-26).

| Range | Board layout |
|---|---|
| `< 768px` (phone) | **One column per screen.** A segmented switcher at the top shows each column name and its count. Every card has a "Move to…" menu, and every column has an order menu for Workspace Owners (FR-39, FR-40). Drag-and-drop is optional here and never the only path. |
| `768–1279px` (tablet / small laptop) | Horizontal scroll with scroll-snap per column. Columns are 288px wide. The card detail opens as a floating sheet over a scrim. |
| `≥ 1280px` | Columns share the width equally (at least 220px each), so all five fit at 1280px. While the card detail is open, the board scrolls horizontally with 288px columns beside it. The card detail is a floating right-hand sheet (480px wide, starting 14px below the navigation capsule and inset 16px from the right and bottom edges, `radius-lg`, `elevation-3`), not a dialog, with no scrim. It never covers the capsule. |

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
| Disconnected | FR-28 | `state-warning` | Full-width `ConnectionBanner` below the top navigation: `wifi-off` + "Offline — changes are paused. Showing data from 14:32." All mutating controls are disabled. |
| Resynchronising | FR-28 | `state-info` | Same banner: spinner + "Reconnected — updating…". Controls stay disabled until resync completes. |
| Reconnected | FR-28 | `state-success` | Banner shows `check` + "Up to date" for 2s, then collapses. |
| Client outdated | D-10 | `state-warning` | Persistent banner: "A new version is available. Save or copy your draft, then reload." with a Reload action. Drafts are preserved. |

The top navigation's connection pill mirrors these states as **Live**, **Offline**, or **Updating** in `text-secondary`, with a 6px status dot: `text-secondary` and pulsing while live, `state-warning` while offline, still while updating. It is a secondary signal. `ConnectionBanner` remains the primary one, and the pill never uses `state-success`.

### 5.3 Workflow columns

Columns have no background of their own: cards sit directly on `surface-canvas`. The header shows the column name (the customised label, FR-11) in `title-sm`, followed by the card count in a `radius-full` badge (`surface-card`, `elevation-1`, `caption` at 600 in `text-secondary`, `tnum`). There is no colored header bar or colored dot per status.

### 5.4 Priority

Priority is a monochrome three-bar glyph (12×12px, bars with a 1px radius) followed by the word on hover and in the detail view:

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
| **Primary** | Platinum material (below), `on-accent` text | Brightness +6% | Brightness −3%, translateY(1px) | `text-primary` 4% fill, `hairline`, `text-disabled` text |
| **Secondary** | `text-primary` 5% fill, `edge` + `hairline`, `text-primary` text | `text-primary` 9% fill | `text-primary` 9% fill | `text-primary` 4% fill, `hairline`, `text-disabled` |
| **Ghost** | transparent, `text-secondary` | `surface-hover` fill, `text-primary` | same as hover | `text-disabled` |
| **Destructive** | transparent, 1px `state-danger` border, `state-danger` text | `state-danger` tint fill | same as hover | `border-subtle`, `text-disabled` |

- Sizes: `sm` 32px tall (padding x 12px), `md` 36px (padding x 16px), `lg` 44px (padding x 20px). **On phones every button renders at least 44px tall.**
- Shape `radius-full`. **Platinum material** (Primary only): a vertical gradient from `accent` mixed 18% toward white, through `accent` at 60%, to `accent` mixed 12% toward black; an inset top highlight `rgba(255,255,255,0.45)`; an inset bottom shade `rgba(0,0,0,0.18)`; a 1px ring of `accent` mixed 30% toward black; and `0 4px 10px -4px rgba(0,0,0,0.5)`. No other button has a gradient or a drop shadow.
- **At most one primary button per view region.** Confirming an irreversible action uses Destructive, never Primary.
- Loading: the label stays visible, and a 14px spinner replaces the leading icon. Width does not change.
- Disabled controls that are disabled *because of a state* (offline, hold, outdated draft) show a tooltip, or a helper line on touch, naming that state.

### 6.2 Cards (board card preview)

- `surface-card`, `radius-md` (16px), padding `4`, `elevation-1`. No border: the `hairline` ring outlines it.
- Content order: title (`title-sm`, max 3 lines) → state chips (§5.1, max 2) → meta row: priority glyph, deadline (`caption`, `tnum`), assignee and reviewer avatars (22px, `radius-full`, overlapping by 2px with a 3px ring in the card color). The meta row wraps when the column is narrow.

| State | Treatment |
|---|---|
| Hover (pointer) | `elevation-2`, raised 2px (`motion-base`) |
| Focus-visible | Focus ring |
| Selected (open in detail panel) | 1px `accent` ring in place of `hairline`, `accent` mixed 7% into `surface-card`, `shadow-lift` |
| Dragging | `elevation-3`, 2° rotation, 96% opacity. The origin slot shows a dashed `border-strong` placeholder. |
| Pending move | Stays in its original column with a dashed `border-strong` outline, no fill and no shadow, and "Saving… moving to <column>" until confirmed (§5.2) |
| Read-only (archived board, locked fields) | No hover elevation; cursor default |

Avatars are monochrome initials (`text-primary` mixed 7% into `surface-card`, `edge` + `hairline`, `text-secondary`). Colours are not generated per user.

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

### 6.4 State chips and banners

- **Chip:** 22px tall, `radius-xs` (6px), padding x `2`, state tint background with a 1px inset ring of the state fg at 22%, state fg icon (12px) and text (`caption`, 500). Used on card previews and lists.
- **Banner:** state tint background, icon (16px) + `body` text in `text-primary` + an optional action button (Ghost). Full-width banners (the connection state, board read-only mode) span their container with a 1px bottom border in the state fg at 35%. Banners inside the card detail sheet are inset blocks with `radius-sm` and a 1px inset ring of the state fg at 28%.

### 6.5 Menus, popovers, dialogs, sheets

- Menus and popovers use `surface-raised`, `elevation-3`, `radius-md`, padding `1.5`, with items at least 32px tall (44px on phone), `radius-sm`, and a hover fill of `text-primary` at 5%.
- The **"Move to…" menu** lists only transitions permitted for the current user (FR-16). A transition requiring text opens a dialog before anything is sent (FR-26).
- Dialogs use `surface-raised`, `elevation-3`, `overlay-scrim` with a 3px backdrop blur, `radius-lg`, padding `6`, and a max width of 480px (560px for impact-preview confirmations).
- On phones, dialogs and the card detail become bottom sheets (full width, 88% of the viewport height, 20px top corners, drag handle).

### 6.6 Navigation and tabs

- **Top navigation (Pill Dock).** Navigation is one floating capsule, and there is no sidebar. The capsule is 48px tall, min(760px, viewport − 32px) wide, centered 14px below the top of the viewport (12px and full width minus 24px on phones), `radius-full`, `surface-raised`, `elevation-2`. Left to right: the logo mark (22px, `radius-xs`, platinum material), the wordmark, a vertical `border-strong` divider, and the location (workspace › board, with the board name in `text-primary` 600). Each location segment opens a menu of the workspaces or boards the user can open. On the right: the connection pill (§5.2), the notifications button with its unread badge, and the user's avatar. Below 768px the location and the connection pill are hidden from the capsule, and `ConnectionBanner` still shows every connection state.
- The wordmark is set in Switzer 600 at 17px with -0.02em tracking, the single allowed exception to the ≥ 32px rule, because it is a fixed logotype rather than text.
- **Board header.** Below the capsule: the board name in `display-lg` (`display-md` on phones); a meta line in `body` `text-secondary` (review mode, workspace timezone, card count, overdue count, cards due within 24h, all `tnum`); the member avatar stack (28px); and the region's one Primary button (New card).
- Tabs and the phone column switcher are segmented controls with `radius-full`. The track is `text-primary` at 5%. The active item is `surface-card` with `elevation-1` and `text-primary`, and inactive items use `text-secondary`. There is no thick underline bar.

### 6.7 Notifications (FR-25)

- An unread item has a 6px `accent` dot and a `title-sm` title. A read item has no dot and `body` weight.
- Each item shows its time in `caption`, `text-tertiary`, `tnum`.
- The bell badge shows an unread count in `on-accent` on `accent`, 16px tall and `radius-full`.

### 6.8 Toasts

- Toasts appear bottom-right on desktop and at the top on phones. They use `surface-raised`, `elevation-3`, and `radius-md`, with the state icon in the state fg and the text in `text-primary`.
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
| `motion-fast` | 140ms | `cubic-bezier(0.2, 0, 0, 1)` | Press, focus, colour changes |
| `motion-base` | 220ms | `cubic-bezier(0.16, 1, 0.3, 1)` | Hover lift, menus, popovers, chips |
| `motion-slow` | 320ms | `cubic-bezier(0.16, 1, 0.3, 1)` | Dialogs, sheets, panels, toasts |
| `motion-travel` | 640ms | `cubic-bezier(0.16, 1, 0.3, 1)` | A confirmed card move (below) |

- Animation never implies persistence (NFR-05). A card dropped in a new column settles there *only after* server confirmation. Before that, it stays in its origin column in the pending style. After confirmation, the card travels from its origin slot to its new position (`motion-travel`, `elevation-3` while in flight). This is the one signature motion: nothing else animates position.
- `prefers-reduced-motion: reduce` replaces all movement with opacity transitions ≤ 120ms: the card travel and the hover lift do not run, and the connection pill does not pulse.

### 6.10 Icons

- Use lucide icons with **stroke width 1.5** (not the default 2), at 16px in the UI, including the top navigation, and 20px in empty states. Icons take `currentColor`.
- Icon-only buttons always have an `aria-label` and a tooltip.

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

shadcn's `--accent` means *subtle hover background*, not brand accent. Workaholyx's platinum therefore maps to `--primary`.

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
| `--radius` | `radius-md` (16px) |

Add the following as extra CSS variables and Tailwind colors: `surface-column`, `surface-raised`, `border-strong`, `text-tertiary`, `accent-hover`, `accent-subtle`, and `state-{success,warning,danger,info,case}` with `-tint` variants. Add the depth tokens `edge`, `hairline`, `shadow-card`, `shadow-lift` and `shadow-float` (§4.3) as CSS variables and Tailwind box-shadow utilities.

Dark values live under `:root` (the default), and light values under `[data-theme="light"]`.

### 8.2 Required changes to shadcn defaults

| Component | Change |
|---|---|
| Global | Replace the zinc/slate neutrals with the tokens above; `--radius: 1rem`; load both fonts |
| Button | Variants as in §6.1, including the platinum material on Primary; `rounded-full`; phone min height 44px; remove the `outline` variant's grey fill |
| Card | Replace `shadow-sm` and the border with `elevation-1` (§4.3); padding `4` |
| Badge | Replace the variants with §6.4 chips (`radius-xs`) and the count badge (§5.3); delete the unused rainbow variants |
| Input / Select / Textarea | §6.3 states; 16px text on phone |
| Dialog | Replace the `bg-black/80` overlay with `overlay-scrim` and a 3px backdrop blur; bottom sheet on phone |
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
| DQ-01 | Logo / wordmark: is the Switzer wordmark (§6.6) final, or will a dedicated logo be designed? | Auth and top-bar implementation |
| DQ-02 | Browser and device verification targets (PRD OQ-08, e.g. latest two versions of Chrome/Safari/Firefox, iOS Safari 17+, Android Chrome) to be fixed in the verification plan. | Frontend QA plan |
| DQ-03 | Empty-state and onboarding illustration style: none (typography only) vs. line illustrations. The default assumption is typography only. | Empty-state tasks |
| DQ-04 | Closed in version 1.1: the display face is now Switzer, which has no hairline strokes, so the Cormorant Garamond rendering check no longer applies. | n/a |
