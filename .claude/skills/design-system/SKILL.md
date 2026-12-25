---
name: design-system
description: TripPlanner's visual rules, the "boarding pass" look of paper, ink and one amber highlighter. Covers what each colour token means, the contrast floor, buttons, warnings, charts, type and the phone-first layout, plus how to check a change in the /?kitchen page. Use before adding or restyling any component, choosing a colour, adding a chart, or reviewing a UI change in this app.
metadata:
  internal: true
---

# TripPlanner design system

Three layers, each with one job:

| Layer | Where | Holds |
|---|---|---|
| **Rules** | this file | what each colour *means*, and the constraints below |
| **Values** | the token block at the top of `frontend/src/styles.css` | every hex, for light and dark |
| **Look** | `/?kitchen` (`frontend/src/components/KitchenSink.tsx`) | every shared component, in every state, in either theme |

This file never copies a hex value: those live in `styles.css` only, so the two can't drift.
To change a colour, change the token there and check `/?kitchen` in both themes.

## Colour has one job per hue

The look is a printed itinerary: paper, ink, and one highlighter marking *now*.

- **Paper**: `--bg`, `--card`, `--card-tint`, `--border`, `--border-strong`. Surfaces only.
- **Ink**: `--text`, `--muted`, `--selected` / `--on-selected`, `--selected-tint`, `--chip-bg`,
  `--link`. Ink covers everything that isn't one of the jobs below: body text, active tabs, the
  active day chip, toggled chips, selected rows, primary buttons, links (ink plus underline),
  focus rings, rest and transit rows, the "planned" dot. Tell states apart by fill, weight and
  icon, not by adding a hue.
- **Amber** (`--accent`, `--accent-dark`, `--accent-tint`) means only **now / do this next**:
  the plan row running now (`.item.live.now`), the Today card's now pill, the one call to
  action on a screen (`button.cta`), the add FAB, the brand mark, unread notifications, a
  drop target while dragging. It is never a selected state.
  - Amber is a **fill under ink text** (`--on-accent`). White on amber is about 1.6:1, so
    never use it.
  - Amber is never text on paper. When it has to be a word, icon or thin line, use
    `--accent-ink`.
- **Stamp red** (`--warn`, `--danger` and their tints) means warnings and destructive
  actions: early starts, overload, unset transport, over budget, delete. Always pair it with
  an **icon and a word**, so colour is never the only signal. Don't put red next to green as
  the only difference between two states (the pair is indistinguishable for the most common
  colour blindness).
- **Offline is a state, not an error.** The offline notice (`.banner.offline`) wears the busy
  banner's ink tint with a cloud icon and a word for what's in the way ("Offline", "Server
  down", "Blocked"): never stamp red (nothing is wrong with the trip) and never amber (it isn't
  "now"). Its second line is where every control that can't work offline says why.
- **`--good`** is for a quiet "saved / done" confirmation only. Don't use it for status
  scales.
- **Charts and map pins** use `--series-1…6` plus `--series-other`, and only there. The set
  has no yellow or red, because those mean now and warning in this app. Rules:
  - **Fixed order.** Categories own their slot (food is always `--series-2`). Never
    cycle or reassign colours by rank.
  - **One categorical dimension per view.** A second category on the same page (cities next
    to categories on Expenses) gets neutral ranked bars (`RankedBars`), not the same hues
    again.
  - **Always a legend or direct labels.** Text wears ink, never the series colour.
  - Before changing a series value, re-validate the set for colour-blind separation in both
    modes (adjacent pairs, ΔE ≥ 8 in OKLab ×100). The dataviz skill's
    `validate_palette.js` does this if you have it.
  - Map libraries need literal colours, so `frontend/src/mapColors.ts` mirrors the series
    values in `CATEGORY_COLORS` and the route ink in `ROUTE_COLOR`. Update both places together.

## Hard rules

1. **No raw colours outside the token blocks** in `styles.css`, and none in components. A
   hex anywhere else is a dark-mode bug. Inline styles may only reference tokens
   (`style={{ background: "var(--series-1)" }}`). The map constants above are the one
   documented exception.
2. **Contrast floor:** every text/background pair is at least 4.5:1, in both themes. That
   includes `--muted` on the darkest surface it sits on, `--placeholder` in an empty field, and
   text on tints and chips. Large display numerals (24px and up) need at least 3:1. Check new
   pairs; don't eyeball them. The WCAG formula is a few lines:
   ```js
   const lum = (h) => { const c = h.match(/\w\w/g).map((x) => parseInt(x, 16) / 255)
     .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
     return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
   const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
     return (x + 0.05) / (y + 0.05); };
   ```
3. **Dark mode is designed, not inverted.** Each token has its own dark value. In dark mode
   "emphatic" means lighter: `--accent-dark` is a *lighter* amber there. The one exception is
   the Leaflet tile pane, which is a filtered inversion because OpenStreetMap has no dark
   tiles.
4. **At most one `button.cta` per screen.** Everything else that matters is
   `button.primary` (ink).
5. **No decoration.** No per-trip accent colours, background artwork or gradients beyond the
   departure-day sheen. Every extra colour costs a contrast check, and the council that chose
   this look ruled them out.
6. **No component library or CSS framework.** Shared classes live in `styles.css`. Reuse one
   before writing a new one, and add any new shared class to the kitchen sink.

## Type

- System fonts only: `--font-ui` for everything and `--font-mono` for clock times. They're
  native on every device, instant, and work offline. No webfonts.
- Times, codes and amounts are each row's anchor: tabular figures
  (`font-variant-numeric: tabular-nums`), and plan times in `--font-mono`, bold, ink. Make
  them read like a printed timetable (06:00, KIX, ¥18,000).
- Headings are tight (-0.01 to -0.02em). Uppercase is only for small kickers and labels,
  with letter-spacing.
- Words are plain. Name a thing by what the traveller wants ("Sharing", not "Rooms";
  "Review this day", not "Read this day"). Label a bare number ("5 stops"). A control that
  can't be used says why on tap, because hover tooltips don't exist on a phone. It stays in
  place as `button.unavailable` (a `--muted` label on `--card`, a dashed `--border-strong`
  edge, no fill), never faded with opacity: 0.55 measured 3.75:1, under the floor.

## Layout: phone first

- **Phones (≤768px):** a bottom tab bar (Overview, Plan, Places, Expenses, More) within reach
  of the thumb. Everything else lives behind More, in the drawer.
- **Touch targets:** on a phone everything a finger presses is at least `--tap` (44px) each
  way. Grow the control first (min-height, or a 44px square for an icon button). Where a 44px
  box would wreck a dense row, keep the look and give it an invisible 44px `::after` hit area,
  with that much room kept clear around it. Only links inside a sentence, map attribution and
  pins, and the pass dots (the arrows beside them do the same job) are exempt; on a 320px
  phone the date picker's day cells also narrow to 39px rather than run off the screen. The
  floor and every override live in the "touch targets (phones)" block, which stays the last
  block in `styles.css` because its overrides win only by coming after the rules they
  override. A new control that sizes itself smaller has to opt out there, on purpose.
- **Fields are 16px on a phone**, held either way: iOS Safari zooms the page into anything
  smaller and leaves it zoomed in. One `!important` rule in `styles.css` sees to it, so a
  field's own `font-size` only counts on a desktop. Check that its text still fits at 320px.
  Never cap the zoom in `index.html` instead.
- **Pop-ups:** a dialog or sheet is a `Modal.tsx`, which gives it a name, the focus and Escape.
  Anything else that opens over the page (a panel, a list of suggestions) calls `useEscape` from
  `popups.ts`, so that Escape closes only what's on top. Don't listen for Escape on `document`
  yourself.
- **The boarding pass on a phone** is as tall as what's printed on it (260px at 390px wide),
  with 12px of each pass behind showing below it. Its geometry lives in `styles.css`;
  `BoardingPass.tsx` only says where each pass is in the order.
- **Overview leads with the Today card while a trip is under way** (day N of M, now/next,
  alarm, spent today, and a CTA into today's plan). Before and after the trip, the boarding
  pass leads, starting on the next hop rather than a past one.
- **Plan:** the first stop must be visible without scrolling. The map is closed by default on
  narrow screens and the choice is remembered. Stamps are relative ("edited 2 h ago"), with
  the exact time in `title`. Never show UTC.
- Each page renders inside an `ErrorBoundary`, so a crash in one page leaves navigation
  working.
- Every page but Overview downloads its code on first use (`frontend/src/pages.ts`). Meanwhile
  it shows `PageLoading`, a quiet ink skeleton with no amber. A page that can't be fetched
  (offline, or renamed by an update) gets a notice card with an ink heading, not the red crash
  card.

## Checking a change

1. Run the frontend dev server and open `http://localhost:5173/?kitchen`. It needs no login
   or data. Toggle Light/Dark at the top and look at it at phone width (390px) too.
2. Then check the real pages you touched, in both themes, at 390px and desktop width.
3. For a before/after, screenshot the kitchen sink. Playwright example:
   `page.goto(".../?kitchen")`, set `localStorage.theme` to `"light"` or `"dark"` before
   load, screenshot full page. Compare against the previous run.
4. Run `npx tsc --noEmit -p frontend` and `npm run build` in `frontend/`.
