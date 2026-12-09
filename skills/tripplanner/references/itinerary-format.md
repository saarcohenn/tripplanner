# Itinerary format

Use this layout for a planned trip. It reads well in a terminal, a chat window and
a saved Markdown file, which is where agents usually show it. Keep the order:
people look for the alarm first and the reasons last.

## Template

```markdown
# {Trip name}: day by day

{N} days · {City A} → {City B} → {City C} · getting around: {transit / car / walking …}

Assumed: {one line per assumption, e.g. "no landing time given, so day 1 is a full day"}

## Day {n} · {Weekday} {d Mon} · {City}

Alarm {HH:MM}: {why this alarm beats the lines}
Wake {HH:MM} · {one-line summary of the day}

- **{HH:MM} {Title}** · {kind} · {duration}
  {How to get there from the previous stop, then what to expect. 1–3 sentences.}
  Tip: {only when there is a real one}
- **{HH:MM} Lunch** · meal · 1 h
- **{HH:MM} {Title}** · transit · {duration}
  {Line or mode, and where to get off.}

Watch out: {pacing warnings for this day, if any}

## Unscheduled

- {Place} ({priority}): {why it didn't fit, and what would make room}

## Notes

{Anything that applies to the whole trip: passes worth buying, a day that's
deliberately light, what to book ahead.}
```

Rules for filling it in:

- **kind** is one of: visit, meal, transit, rest, checkin, checkout, flight, other.
  Every `visit` is a place from the traveller's list, spelled the way they spelled it.
- **Alarm line**: only on days where an early start actually buys something.
  Days without one just show the wake time.
- **Durations** in plain words: `45 min`, `1 h 30`, `2 h`.
- Drop empty lines: no "Tip:" without a tip, no "Watch out:" on an easy day.
- Mark days that need waking before 07:30 in the wake line: `Wake 06:15 (early)`.

## Example day

```markdown
## Day 9 · Wed 9 Dec · Kyoto

Alarm 05:30: be at Fushimi Inari by 06:30, before the tour buses
Wake 05:30 (early) · Shrines in the morning, Gion after dark

- **06:30 Fushimi Inari Taisha** · visit · 2 h
  JR Nara line to Inari, 5 minutes from Kyoto Station; the gates start across the
  road. The full loop to the summit takes about two hours; most people turn back at
  the Yotsutsuji viewpoint.
  Tip: the lower gates are quietest in the first hour after dawn.
- **09:00 Breakfast** · meal · 45 min
- **10:00 To Kiyomizu-dera** · transit · 25 min
  Keihan line to Kiyomizu-Gojo, then about 20 minutes on foot, uphill.
- **10:30 Kiyomizu-dera** · visit · 1 h 30
  The wooden stage looks over the city; the approach streets fill up by late morning.
- **12:30 Lunch** · meal · 1 h
- **13:30 Back at the hotel** · rest · 2 h
  Third early start in a row: a real break now saves the evening.
- **18:00 Gion** · visit · 1 h 30
  Walk from the hotel. The lanes around Hanamikoji look their best once the lanterns are lit.

Watch out: two hours on the mountain, so wear proper shoes.
```

## Machine-readable version

When the traveller wants the plan in the TripPlanner app, don't convert this
Markdown by hand: write the export block in `tripplanner-export.md`. It carries the
same days as JSON, plus the cities, places and bookings they belong to.
