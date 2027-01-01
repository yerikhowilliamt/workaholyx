# Design System: Workaholyx

**Version:** 2.2.1
**Date:** 2027-01-01
**Status:** Agreed baseline for frontend implementation.
**Inputs:** PRD v1.2 (FR-11, FR-16, FR-25–FR-28, FR-38–FR-40, NFR-05), System Design (D-10, D-23, §4.6).

Version 2.2.1 gives a card on the board a minimum height from 768px, decided by the project owner on 2027-01-01 (§6.2). Tokens, colors and every other rule are unchanged.

Version 2.2 adds the switch, decided by the project owner on 2026-12-30 (§6.3). Tokens, colors and every other rule are unchanged.

Version 2.1 puts the logo mark beside the wordmark everywhere, so also on the pages before the sign-in, decided by the project owner on 2026-12-28 (§6.6). Tokens, colors and every other rule are unchanged.

Version 2.0 replaces the visual identity and the board layout, decided by the project owner on 2026-12-28 after looking at a working study. The palette Obsidian & Platinum becomes Ivory & Ink: warm neutrals, with an accent that is ink in the light theme and ivory in the dark one (§1, §2.1–§2.4, §4.3). The state hues are unchanged; their dark tints are recomputed for the new card surface. The floating capsule becomes a navigation bar of full width with a logo mark, which reopens and closes DQ-01 (§6.6). The board header is centered, `display-lg` grows to 48px (§3.2), and the actions of the board move into a dock at the bottom of the screen (§6.6). Cards and columns get a little more room (§4.1, §5.3, §6.2). Three details of the study were rejected: its display typeface, whose license does not allow the font file in a public repository (§3.1); a "Completed" dial, because `Done` is not final while its dispute window is open (§2.4 rule 2); and a board overview, which the PRD does not specify. The dock also holds the search and the filters that FR-26 requires. The board header, the dock, and the location, the connection pill and the notifications button of the navigation bar, are specified here before they are built. Every contrast ratio was recomputed. Statements in the notes below that differ from this one are superseded.

Version 1.6 adds one rule to lists, decided by the project owner on 2026-12-28: a refusal (403 or 404) takes the rows away, while every other failed read leaves them (§6.11). Tokens, colors and every other rule are unchanged.

Version 1.5 adds the patterns of administration pages, decided on 2026-12-27: the link above a heading, sections, lists, the empty state and the confirmation dialog (§6.11). Textarea and select get their own rules (§6.3), and a link may look like the Primary button (§6.1). DQ-03 is closed. Tokens, colors and every other rule are unchanged.

Version 1.4 records three details of the built account pages, decided by the project owner on 2026-12-26. The account menu is not modal, and the chosen item of a menu of choices shows a 16px `check` icon (§6.5). Google's own sign-in button may be less than 44px tall on phones, because Google draws it (§4.4, §6.1). Tokens, colors and every other rule are unchanged.

Version 1.3 changes one component, decided by the project owner on 2026-12-24 after looking at the built design system: the Destructive button read as too thin in the dark theme. In both themes it now rests on the `state-danger` tint, and on hover and press its border reads as 2px (§6.1). Tokens, colors and contrast ratios are unchanged; `state-danger` on its tint stays as computed in §2.4.

Version 1.2 adopts the premium refinement of the Pill Dock layout, decided by the project owner on 2026-12-23. Primary buttons are a flat platinum fill (§6.1). Shadows on cards, the navigation capsule and the detail sheet are much lighter, and cards lose their edge highlight (§4.3). Cards get their own radius and title size (§3.3, §4.2, §6.2), the board name shrinks to 40px (§3.2), columns get a monochrome status icon and a plain count (§5.3), chips lose their ring and may wrap (§6.4), and column spacing tightens (§4.1). Controls scale slightly when pressed, a confirmed move travels faster while its neighbours settle, and the connection dot no longer pulses (§5.2, §6.9). Two details of the study were rejected: a green "Live" dot (§2.4 rule 2) and a board name below 32px on phones (§3.2). Switzer is replaced by Figtree in the display role, because its license does not allow the font file in a public repository (§3.1). DQ-01 is closed: the text wordmark is final. Colors, the state vocabulary and all contrast ratios are unchanged; statements in the version 1.1 note below that differ from this one are superseded.

Version 1.1 replaces the visual identity at the project owner's request (2026-11-09). The Midnight & Champagne palette becomes Obsidian & Platinum (§1, §2.1–§2.4, §4.3), and the typefaces become Switzer for display and Figtree for the UI (§3, §6.6). The platinum accent is a near-neutral silver so that it cannot be confused with the blue `state-info` hue (§2.3). State hues, spacing, shape, motion, and component behavior are unchanged. All contrast ratios were recomputed for the new surfaces. It also adopts the Pill Dock layout. Navigation moves into a floating capsule (§6.6), depth tokens replace flat cards (§4.3), radii grow (§4.2), the display scale grows (§3.2), columns lose their background (§5.3), and buttons become pills with a platinum material on Primary (§6.1). The spacing scale gains the intermediate Tailwind steps the layout uses (§4.1), the wide-screen board layout is corrected so five columns fit (§4.4), and a confirmed card move gains a travel motion (§6.9). DQ-04 is closed because Cormorant Garamond is no longer used.

This document defines the visual tokens, the state vocabulary, and the component rules that every frontend micro-task must follow. It is a specification, not generated CSS. Section 8 maps the tokens to Tailwind and shadcn/ui.

---

## 1. Design Direction

Workaholyx should feel **premium, elegant, modern, and quiet**, like a private office rather than a colorful ticket tracker. It deliberately rejects the Jira/Trello look of a saturated blue primary, rainbow labels, and dense grey chrome.

The following choices express that direction:

- **Ivory & Ink.** The UI uses warm near-black surfaces (dark) or a warm paper white (light) with a single accent: ivory in dark mode and ink in light mode. About 90% of any screen is neutral.
- **Restraint carries meaning.** The chrome is monochrome, so the few colors that appear always mean something. The accent means *you can act here*. A state color means *the system is telling you something* (§2.4).
- **Precise typography.** One family, Figtree, carries the whole product. Display sizes differ by size, weight and tracking, not by a second typeface.
- **Soft geometry, quiet depth.** Corners are generous (6–18px, pills for controls), edges are hairline rings, shadows are barely visible on resting surfaces and deeper only on floating ones, and motion is quick and settles gently. Navigation is one quiet bar at the top, and the actions of a board float in one dock at the bottom (§6.6).

Luxury styling must never cost clarity. This is a daily work tool for accounting, legal, and administration teams, and NFR-05 requires every system state to be distinguishable. When elegance and legibility conflict, legibility wins.

---

## 2. Color Tokens

All tokens are **semantic**: components reference `surface-card`, never a raw hex value or a palette step like `charcoal-900`. Every token has a dark and a light value. **Dark is the default theme**, and light is a user preference.

All contrast ratios below were computed with the WCAG 2.x relative-luminance formula.

### 2.1 Surfaces and borders

| Token | Dark | Light | Usage |
|---|---|---|---|
| `surface-canvas` | `#101110` | `#F7F6F3` | App background, page body |
| `surface-column` | `#151615` | `#EFEEEA` | Sunken areas |
| `surface-card` | `#191A19` | `#FFFFFF` | Cards, panels, list rows |
| `surface-raised` | `#1F201E` | `#FFFFFF` | Popovers, menus, dialogs, dragged card |
| `surface-hover` | `#292A27` | `#EBEAE4` | Hover background of rows, ghost buttons, menu items |
| `border-subtle` | `#30312F` | `#E2E1DC` | Decorative dividers |
| `border-strong` | `#454641` | `#C9C8C2` | Emphasised dividers, column separators |
| `border-input` | `#81837C` | `#7E7E77` | Input and checkbox boundaries (≥ 3:1 against every surface, WCAG 1.4.11) |
| `overlay-scrim` | `rgba(8, 8, 7, 0.72)` | `rgba(36, 36, 33, 0.32)` | Behind dialogs and sheets |

In both themes, elevation comes from the depth tokens in §4.3: a hairline ring and a soft offset shadow, plus an edge highlight on floating surfaces.

### 2.2 Text

| Token | Dark | Light | Usage | Worst-case contrast |
|---|---|---|---|---|
| `text-primary` | `#EDEDE9` | `#242421` | Titles, body, card titles | 12.30 / 12.91 (hover) |
| `text-secondary` | `#ABADA7` | `#55554F` | Metadata, labels, assignee names | 6.37 / 6.23 (hover) |
| `text-tertiary` | `#9A9C96` | `#666660` | Timestamps, hints, placeholders | 5.20 / 4.79 (hover); 4.79 / 4.79 on `accent-subtle` |
| `text-disabled` | `#5C5E58` | `#A5A49E` | Disabled controls only (exempt from contrast minimums) | n/a |

Text must never be lighter (dark mode) or darker (light mode) than `text-tertiary`. Thin grey text that looks elegant in a mock-up fails for eight-hour use.

### 2.3 Accent (ivory and ink)

| Token | Dark | Light | Usage |
|---|---|---|---|
| `accent` | `#E2E2DC` | `#282825` | Primary buttons, links, selected state, focus ring |
| `accent-hover` | `#F4F4EF` | `#11110F` | Hover and pressed state of accent elements |
| `accent-subtle` | `#2F302C` | `#EBEAE4` | Background of a selected row, tab, or segmented item |
| `on-accent` | `#101110` | `#F7F6F3` | Text and icons on an `accent` fill |

Contrast: `on-accent` on `accent` is 14.55 (dark) and 13.68 (light). As text, `accent` reaches ≥ 10.22 on every dark surface and ≥ 12.26 on every light surface, including `accent-subtle`. `border-input` reaches ≥ 3.46 (dark) and ≥ 3.39 (light) against every surface, including `accent-subtle`.

> **Rule: the accent is for interaction only.** Use it for primary action, link, selection, and focus. It **never** marks a system state. It is close in luminance to two state hues: warning orange (a ratio of 1.82 in dark mode and 2.26 in light) and info blue (1.76 and 2.07). It stays distinguishable because it is nearly neutral: its HSL saturation is 9% (dark) and 4% (light), against 38% and 45% for `state-info`. **Never add hue to the accent.** A "selected" card and a "held" card would be indistinguishable to many users if both used a coloured border.
>
> **Rule: the accent alone does not mark a link.** It is almost the color of `text-primary`, so a link inside text is always underlined.

### 2.4 State colors

Workaholyx has five state hues. Each has a foreground token (text, icon, border) and a tint (the foreground mixed at 14% over `surface-card`) for banner and chip backgrounds and for the Destructive button (§6.1).

| Token | Dark fg / tint | Light fg / tint | Meaning | Contrast (fg on tint, worst) |
|---|---|---|---|---|
| `state-success` | `#7CC49A` / `#27322B` | `#2B7148` / `#E1EBE5` | A positive event completed (connection restored, upload finished, invitation accepted) | 6.48 / 4.84 |
| `state-warning` | `#E8955A` / `#362B22` | `#9A440F` / `#F1E5DD` | Attention needed, action blocked (hold, disconnected, outdated draft, uncertain save, due soon) | 5.82 / 5.30 |
| `state-danger` | `#EC7A78` / `#372726` | `#B3261E` / `#F4E1E0` | Failure, rejection, irreversible action, overdue | 5.15 / 5.20 |
| `state-info` | `#93AECF` / `#2A2F32` | `#35598A` / `#E3E8EF` | Neutral system information: **not yet final**, resynchronising, read-only | 5.93 / 5.79 |
| `state-case` | `#B99AD6` / `#2F2C33` | `#6D4691` / `#EBE5F0` | Owner decision territory: conflict, open dispute case | 5.66 / 5.79 |

`text-primary` on any tint is ≥ 11.34 (dark) and ≥ 12.36 (light).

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
| Display and UI | **Figtree** (variable, `wght` 300–900) | 400, 500, 600 | `"Figtree", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif` |

Load Figtree through `next/font/google` with `display: swap` and the Latin subset.

Version 1.1 used Switzer for display sizes. The ITF Free Font License (version 2.0, 17 August 2026, sections 01 and 02) allows self-hosting the font on one's own website, but forbids distributing the font file through a repository or a publicly accessible server and forbids subsetting it. This repository is public, so the file cannot be committed.

No second family is added. Code-like values such as IDs also use Figtree with `tnum`.

### 3.2 Display scale

| Token | Size / line-height | Weight | Tracking | Usage |
|---|---|---|---|---|
| `display-xl` | 64 / 68px | 500 | -0.03em | Auth pages, landing hero |
| `display-lg` | 48 / 52px | 500 | -0.03em | Board name header, organization/workspace home title |
| `display-md` | 36 / 40px | 500 | -0.03em | Empty-state headline; board name on phones |

Rules:
- Display sizes only: never below **32px**, except the wordmark (§6.6). Smaller headings use the UI scale (§3.3).
- Never use it for card titles, buttons, form labels, numbers, dates, tables, or notifications.
- On phones (< 768px), step down one level (`display-xl` → `display-lg`, `display-lg` → `display-md`). `display-md` stays at 36px.

### 3.3 UI scale (Figtree)

| Token | Size / line-height | Weight | Tracking | Usage |
|---|---|---|---|---|
| `title-lg` | 20 / 28px | 600 | -0.01em | Dialog titles, card detail title, section headings |
| `title-md` | 16 / 24px | 600 | -0.01em | Sub-section headings, panel headers |
| `title-card` | 15 / 21px | 600 | -0.015em | Card title on the board |
| `title-sm` | 14 / 20px | 600 | 0 | Column name, list item title |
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

| Token | 0 | 0.5 | 1 | 1.5 | 2 | 2.5 | 3 | 3.5 | 4 | 4.5 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 16 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| px | 0 | 2 | 4 | 6 | 8 | 10 | 12 | 14 | 16 | 18 | 20 | 24 | 28 | 32 | 36 | 40 | 44 | 48 | 64 |

This matches Tailwind's default numeric scale. Arbitrary values (`p-[13px]`) are not allowed. If a value is missing, extend the scale here first.

Common assignments: card padding `4.5` (18px); dialog padding `6` (24px); gap between cards `3` (12px); gap between columns `5` (20px); page gutter `4` on phone and `clamp(24px, 3vw, 56px)` from 768px (the one fluid value, token `gutter`).

### 4.2 Radius

| Token | Value | Usage |
|---|---|---|
| `radius-none` | 0 | Full-bleed banners, table cells |
| `radius-xs` | 6px | Chips |
| `radius-sm` | 10px | Inputs, menu and notification items, banners inside a card or sheet |
| `radius-card` | 14px | Cards on the board |
| `radius-md` | 16px | Popovers, menus, toasts, panels (**base `--radius`**) |
| `radius-lg` | 18px | Dialogs, the card detail sheet (20px top corners for phone bottom sheets) |
| `radius-full` | 9999px | Buttons, the board dock, segmented controls, the unread badge, the connection pill, avatars, status dots |

Pill shapes are for controls and small badges only. Containers that hold content (cards, sheets, dialogs) never become pills.

### 4.3 Depth and elevation

Every raised element has a **hairline** ring in place of a border and a soft offset **shadow**. Floating surfaces (level 3) add a light **edge** on the top of their inside (a 1px inset highlight). Resting surfaces stay almost flat: the ring separates them, not the shadow. Shadows always have a vertical offset and a blur. There are no zero-offset glows.

| Token | Dark | Light |
|---|---|---|
| `edge` | `inset 0 1px 0 rgba(255,255,255,0.055)` | `inset 0 1px 0 rgba(255,255,255,0.9)` |
| `hairline` | `0 0 0 1px rgba(255,255,255,0.11)` | `0 0 0 1px rgba(40,40,37,0.125)` |
| `shadow-card` | `0 2px 4px rgba(0,0,0,0.02)` | same |
| `shadow-soft` | `0 6px 20px rgba(38,35,20,0.07)` | same |
| `shadow-sheet` | `0 16px 48px rgba(0,0,0,0.08)` | same |
| `shadow-lift` | `0 2px 4px rgba(0,0,0,0.3), 0 18px 36px -16px rgba(0,0,0,0.85)` | `0 2px 4px rgba(38,35,20,0.06), 0 18px 36px -16px rgba(38,35,20,0.26)` |
| `shadow-float` | `0 2px 6px rgba(0,0,0,0.35), 0 32px 80px -24px rgba(0,0,0,0.8)` | `0 2px 6px rgba(38,35,20,0.08), 0 32px 80px -24px rgba(38,35,20,0.32)` |

| Level | Composition | Usage |
|---|---|---|
| `elevation-0` | `hairline` only | Ghost surfaces, the empty-column outline |
| `elevation-1` | `hairline` + `shadow-card` | Cards at rest, the active segment |
| `elevation-2` | `hairline` + `shadow-soft` | A hovered card (§6.2) |
| `elevation-sheet` | `hairline` + `shadow-sheet` | The card detail sheet |
| `elevation-3` | `edge` + `hairline` + `shadow-float` | Popovers, menus, toasts, dialogs, the board dock, a dragged card, a card in flight (§6.9) |

`hairline` is decorative. It never replaces `border-input` on a form control, which keeps its ≥ 3:1 boundary (§2.3).

### 4.4 Breakpoints and board layout

The workflow has five columns with review enabled and three without it (FR-16). Cancelled cards appear only through a filter (FR-26).

| Range | Board layout |
|---|---|
| `< 768px` (phone) | **One column per screen.** A segmented switcher at the top shows each column name and its count. Every card has a "Move to…" menu, and every column has an order menu for Workspace Owners (FR-39, FR-40). Drag-and-drop is optional here and never the only path. |
| `768–1279px` (tablet / small laptop) | Horizontal scroll with scroll-snap per column. Columns are 288px wide. The card detail opens as a floating sheet over a scrim. |
| `≥ 1280px` | Columns share the width equally (at least 220px each), so all five fit at 1280px. While the card detail is open, the board scrolls horizontally with 288px columns beside it. The card detail is a floating right-hand sheet (480px wide, starting 12px below the navigation bar and inset 16px from the right and bottom edges, `radius-lg`, `elevation-sheet`), not a dialog, with no scrim. It never covers the navigation bar, the dock is centered on the board that stays visible, and the selected card stays in view beside it. Below 1280px the sheet is modal: it traps focus and the board behind it is inert. |

Touch targets: at least **44×44px** on phones and at least 24×24px everywhere (WCAG 2.2 SC 2.5.8). One exception: Google's own sign-in button may be less than 44px tall on phones, because Google draws it and offers only fixed sizes. It is asked for in Google's largest size, and the 24px minimum still holds.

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

The top navigation's connection pill mirrors these states as **Live**, **Offline**, or **Updating** in `text-secondary`, with a 6px status dot: `text-secondary` while live or updating, `state-warning` while offline. The dot never pulses. It is a secondary signal. `ConnectionBanner` remains the primary one, and the pill never uses `state-success`.

### 5.3 Workflow columns

Columns have no background of their own: cards sit directly on `surface-canvas`. The header shows, left to right, a 16px status icon in `text-secondary`, the column name (the customised label, FR-11) in `title-sm`, and, at the right end of the column, the card count as plain text (`label`, `text-tertiary`, `tnum`), with no badge. The icon follows the canonical status, not the label: To Do `circle-dashed`, In Progress `circle-dot`, Awaiting Review `circle-pause`, In Review `scan-eye`, Done `circle-check`. It is monochrome and decorative (`aria-hidden`), because the name beside it carries the meaning. There is no colored header bar or colored dot per status.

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
| **Primary** | `accent` fill, `on-accent` text | `accent-hover` fill | `accent-hover` fill | `text-primary` 4% fill, `hairline`, `text-disabled` text |
| **Secondary** | `text-primary` 5% fill, `edge` + `hairline`, `text-primary` text | `text-primary` 9% fill | `text-primary` 9% fill | `text-primary` 4% fill, `hairline`, `text-disabled` |
| **Ghost** | transparent, `text-secondary` | `surface-hover` fill, `text-primary` | same as hover | `text-disabled` |
| **Destructive** | `state-danger` tint fill, 1px `state-danger` border, `state-danger` text | the border thickens to 2px, inward, so the size stays | same as hover | no fill, `border-subtle`, `text-disabled` |

- Sizes: `sm` 32px tall (padding x 12px), `md` 36px (padding x 16px), `lg` 44px (padding x 20px). **On phones every button renders at least 44px tall**, except Google's own (§4.4).
- Shape `radius-full`. No button has a gradient, an inset highlight or a drop shadow, except the `edge` + `hairline` of Secondary. Every enabled button scales to 0.98 while pressed (§6.9).
- **At most one primary button per view region.** Confirming an irreversible action uses Destructive, never Primary.
- Loading: the label stays visible, and a 14px spinner replaces the leading icon. Width does not change.
- Disabled controls that are disabled *because of a state* (offline, hold, outdated draft) show a tooltip, or a helper line on touch, naming that state.
- A link that starts something, such as "New organization", may look like the Primary button. It stays a link, and it counts as the region's one Primary button.

### 6.2 Cards (board card preview)

- `surface-card`, `radius-card` (14px), padding `4.5`, gap `4` between its rows, `elevation-1`. No border: the `hairline` ring outlines it.
- Content order: title (`title-card`, max 3 lines) → state chips (§5.1, max 2) → meta row: priority glyph, deadline (`caption`, `tnum`), assignee and reviewer avatars (22px, `radius-full`, overlapping by 2px with a 3px ring in the card color). The meta row wraps when the column is narrow.
- From 768px a card is at least 120px high, with its meta row at the bottom; a longer title or an overdue deadline makes it taller.

| State | Treatment |
|---|---|
| Hover (pointer) | `elevation-2`, raised 2px (`motion-fast`) |
| Pressed | Scales to 0.98, except while pending |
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
- **Textarea:** the states, radius and padding x of the other inputs, padding y `2`, at least four lines tall. A person can make it taller, never wider.
- **Select:** the browser's own `<select>` with the height, states and radius of an input and a 16px `chevron-down` icon at its right end. The open list is the browser's.
- **Switch:** for a setting that is saved at once, without a Save button. The label stands above and the explanation below, as for every field. The track is 44×24px, `radius-full`: on, `accent` with an `on-accent` thumb; off, `surface-card` with 1px `border-input` and a `text-secondary` thumb; disabled, `surface-column` with 1px `border-subtle` and a `text-disabled` thumb. The thumb is 16px. On phones the target is at least 44px tall. A disabled switch says why in its explanation.

### 6.4 State chips and banners

- **Chip:** at least 22px tall, `radius-xs` (6px), padding x `2`, state tint background without a ring, state fg icon (12px) and text (`caption`, 500). A long label wraps instead of being cut. Used on card previews and lists.
- **Banner:** state tint background, icon (16px) + `body` text in `text-primary` + an optional action button (Ghost). Full-width banners (the connection state, board read-only mode) span their container with a 1px bottom border in the state fg at 35%. Banners inside the card detail sheet are inset blocks with `radius-sm` and a 1px inset ring of the state fg at 28%.

### 6.5 Menus, popovers, dialogs, sheets

- Menus and popovers use `surface-raised`, `elevation-3`, `radius-md`, padding `1.5`, with items at least 32px tall (44px on phone), `radius-sm`, and a hover fill of `text-primary` at 5%.
- In a menu of choices, such as the theme, the chosen item shows a 16px `check` icon at its right end.
- The **account menu is not modal**: the rest of the page stays available to screen readers while it is open, so the error of a sign-out is announced, and the focus stays on the heading of the page the menu led to. This is an option of Radix, not a change to its behaviour (§8.3).
- The **"Move to…" menu** lists only transitions permitted for the current user (FR-16). A transition requiring text opens a dialog before anything is sent (FR-26).
- Dialogs use `surface-raised`, `elevation-3`, `overlay-scrim` with a 3px backdrop blur, `radius-lg`, padding `6`, and a max width of 480px (560px for impact-preview confirmations).
- On phones, dialogs and the card detail become bottom sheets (full width, 88% of the viewport height, 20px top corners, drag handle). Only the handle starts a drag, so the content scrolls normally; dragging it down far enough closes the sheet.

### 6.6 Navigation and tabs

- **Navigation bar.** One bar spans the page at the top, and there is no sidebar. It is 64px tall (56px on phones), with the page gutter as its padding x. It stays at the top while the page scrolls, so it is filled with `surface-canvas`; it has no ring, shadow or radius. Left to right: the logo mark, the wordmark, and the location (workspace › board, with the board name in `text-primary` 600). Each location segment opens a menu of the workspaces or boards the user can open. On the right: the connection pill (§5.2), the notifications button with its unread badge, and the user's avatar. Below 768px the location and the connection pill are hidden from the bar, and `ConnectionBanner` still shows every connection state.
- **Logo mark.** A "W" in three parts: two slanted outer strokes with pointed feet and, apart from them, an "X" between them whose legs widen at the foot and leave a gap. It is filled with `accent`, so it is ink in the light theme and ivory in the dark one. It has no color of its own: a red mark would read as `state-danger`. It is 32px wide and about 22px tall, without a background, 10px left of the wordmark. It is an inline SVG with the view box `0 0 830 565` and this one path, and it is decorative (`aria-hidden`) because the wordmark beside it is the name:

  ```text
  M0 0H67L268 425L235 496ZM230 0H297L416 252L534 0H601L450 323L564 565H439L468 503L416 394L367 499L398 565H269L383 323ZM762 0H830L598 494L564 423Z
  ```

- The wordmark is the text "Workaholyx" in Figtree 600 at 17px with -0.02em tracking. It always stands beside the logo mark: in the navigation bar, and above the content of the pages before the sign-in, where the two are not a link.
- **Board header.** Below the navigation bar, centered: the board name in `display-lg` (`display-md` on phones), and a meta line in `label` `text-secondary` (review mode, workspace timezone, card count, overdue count, cards due within 24h, all `tnum`). It holds no buttons and no avatars. Every other page keeps its heading at the left (§6.11).
- **Board dock.** The actions of a board float in one dock, centered 24px above the bottom of the screen (12px on phones, and never inside the safe area of the device). It is `radius-full`, `surface-raised` at 90% over a 20px backdrop blur, `elevation-3`, padding x `3` and y `1.5`, with a gap of `1`. Its buttons are icon-only, 44×44px, with 20px icons:
  - **Search**, `search`: a Ghost button that opens a popover above the dock with one input for card titles (FR-26). Each result shows the title and its column, and choosing one opens the card. Without a match the popover says "No matching cards".
  - **New card**, `plus`: the region's one Primary button, shown only to a Workspace Owner on an active board (FR-14, FR-34).
  - **Filter**, `sliders-horizontal`: a Ghost button that opens a menu with the filters of FR-26: assignee, reviewer (only while review is enabled), priority, due date, and "Cancelled cards", which shows those in place of the active ones. While a filter is on, the button is Secondary, and above the columns stands one Secondary button per filter, with its value and an `x` icon, that ends it.

  The dock is a group with the name "Board actions", and it comes before the columns in the reading and tab order. The board keeps 112px free below its last card, so the dock never hides one. On a screen at most 580px tall the dock does not float: its buttons stand at the right of the board header, which is then left-aligned.
- Tabs and the phone column switcher are segmented controls with `radius-full`. The track is `text-primary` at 5%. The active item is `surface-card` with `elevation-1` and `text-primary`, and inactive items use `text-secondary`. There is no thick underline bar. The phone column switcher has no track: it scrolls horizontally, its items are at least 44px tall, and the active one is `surface-card` with `hairline`.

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
| `motion-fast` | 140ms | `cubic-bezier(0.2, 0, 0, 1)` | Press (scale 0.98), focus, colour changes, the card hover lift |
| `motion-base` | 220ms | `cubic-bezier(0.16, 1, 0.3, 1)` | Menus, popovers, chips, cards settling after a confirmed move |
| `motion-slow` | 320ms | `cubic-bezier(0.16, 1, 0.3, 1)` | Dialogs, sheets, panels, toasts, the confirmed card move (below) |

- Animation never implies persistence (NFR-05). A card dropped in a new column settles there *only after* server confirmation. Before that, it stays in its origin column in the pending style. After confirmation, the card travels from its origin slot to its new position (`motion-slow`, `elevation-3` while in flight), and the cards around it settle into their new slots (`motion-base`, from 1280px only). Nothing else animates position.
- `prefers-reduced-motion: reduce` replaces all movement with opacity transitions ≤ 120ms: the card travel, the settling, the hover lift and the press scale do not run.

### 6.10 Icons

- Use lucide icons with **stroke width 1.5** (not the default 2), at 16px in the UI, including the navigation bar, and 20px in empty states and the board dock. Icons take `currentColor`.
- Icon-only buttons always have an `aria-label` and a tooltip.

### 6.11 Administration pages and lists

- **Heading.** Every page of an organization or a workspace has its name as the heading, in `display-lg`, at the left. Above the heading is a link to what it belongs to: "Organizations", the home page, above an organization, and the organization above a workspace. Below it is a meta line in `label`, `text-secondary`, for example the person's own role. A page that creates something has the heading "New organization" or "New workspace", with the same link above it.
- **Sections.** The pages of one organization or workspace are segmented links in the style of §6.6, below the meta line. They are links, not tabs, and the current one carries `aria-current="page"`. A section the person may not open is not shown. When the links do not fit, the track scrolls sideways and the page does not. On phones each link is at least 44px tall.
- **List.** A list is one panel: `surface-card`, `radius-md`, `elevation-1`, with a 1px `border-subtle` line between rows. A row has padding x `4` and y `3` and holds, left to right, the name (`title-sm`), metadata (`label`, `text-secondary`), chips (§6.4) and, at the right end, its buttons. Below 768px these parts stack in the same order; this is the row card of §4.4.
- **A row that leads to a page.** The name is the link and the whole row is its target, with a `surface-hover` fill on hover. A row the person cannot open has no link and no hover fill. When their membership is deactivated, it shows the chip "Deactivated" in `state-warning` with the icon `user-x`.
- **More rows.** While the server has more rows, a Secondary button "Load more" stands below the panel. The total is never shown, because the server does not give it.
- **Loading and error.** While the first rows load, a spinner stands in the place of the list. When a read fails, a danger banner with "Try again" stands there; rows that are already shown stay below it. A refusal (403 or 404) is different: the rows go away, because the person may no longer see them, and they return only when a read succeeds.
- **Empty state.** Typography only, no illustration: a headline in `display-md`, one sentence in `body-lg`, `text-secondary`, and the one Primary action of the region, if the person has one.
- **Confirmation dialog.** On these pages only an action that takes away a person's access asks for confirmation. The title asks the question and names whom it is about, the text says what follows, and the buttons are a Ghost "Cancel" and a Destructive one that names the action. A refusal shows inside the dialog as a danger banner, and the dialog stays open.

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

shadcn's `--accent` means *subtle hover background*, not brand accent. Workaholyx's accent therefore maps to `--primary`.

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

Add the following as extra CSS variables and Tailwind colors: `surface-column`, `surface-raised`, `border-strong`, `text-tertiary`, `accent-hover`, `accent-subtle`, and `state-{success,warning,danger,info,case}` with `-tint` variants. Add the depth tokens `edge`, `hairline`, `shadow-card`, `shadow-soft`, `shadow-sheet`, `shadow-lift` and `shadow-float` (§4.3) as CSS variables and Tailwind box-shadow utilities.

Dark values live under `:root` (the default), and light values under `[data-theme="light"]`.

### 8.2 Required changes to shadcn defaults

| Component | Change |
|---|---|
| Global | Replace the zinc/slate neutrals with the tokens above; `--radius: 1rem`; load Figtree |
| Button | Variants as in §6.1; `rounded-full`; phone min height 44px; remove the `outline` variant's grey fill |
| Card | Replace `shadow-sm` and the border with `elevation-1` (§4.3); `radius-card`; padding `4` |
| Badge | Replace the variants with §6.4 chips (`radius-xs`) and the unread badge (§6.7); delete the unused rainbow variants |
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
| DQ-01 | Closed in version 2.0: a logo mark stands beside the text wordmark (§6.6). | n/a |
| DQ-02 | Browser and device verification targets (PRD OQ-08, e.g. latest two versions of Chrome/Safari/Firefox, iOS Safari 17+, Android Chrome) to be fixed in the verification plan. | Frontend QA plan |
| DQ-03 | Closed in version 1.5: empty states are typography only, without an illustration (§6.11). | n/a |
| DQ-04 | Closed in version 1.1; Figtree, the only family since version 1.2, has no hairline strokes either. | n/a |
| DQ-05 | Which choices the due date filter (§6.6) offers. FR-26 requires the filter and names none. | The board page |
