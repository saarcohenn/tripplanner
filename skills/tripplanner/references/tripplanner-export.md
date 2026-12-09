# TripPlanner export block

The TripPlanner app (github.com/saarcohenn/tripplanner) imports a trip from one
pasted block. When the text contains a JSON object whose `format` is
`"tripplanner-import/v1"`, the app reads it directly instead of sending it to an
LLM. That makes the import instant and exact, and it works without an LLM key.

How the traveller uses it: TripPlanner → **Import** → *Start a new trip* → paste →
**Import conversation**. It always creates a new trip; it never changes one they
already have.

## Writing the block

Put the JSON in one fenced code block tagged `json`, with nothing else inside the
fence. Use `null` for anything unknown rather than guessing, and leave a list empty
rather than padding it. The one rule from SKILL.md applies here too: every place is
one the traveller chose.

```json
{
  "format": "tripplanner-import/v1",
  "name": "Japan in December",
  "trip_type": "round",
  "start_date": "2026-12-01",
  "end_date": "2026-12-14",
  "home_city": "Tel Aviv",
  "home_airport": "TLV",
  "budget": 30000,
  "currency": "ILS",
  "notes": "Two adults, early risers, no seafood.",
  "legs": [
    {
      "city": "Tokyo", "country": "Japan", "airport": "HND",
      "arrive_date": "2026-12-01", "arrive_time": "14:20",
      "depart_date": "2026-12-06", "depart_time": null,
      "transport": "transit", "lat": 35.68, "lng": 139.76
    },
    {
      "city": "Kyoto", "country": "Japan", "airport": null,
      "arrive_date": "2026-12-06", "arrive_time": null,
      "depart_date": "2026-12-14", "depart_time": "09:30",
      "transport": "transit", "lat": 35.01, "lng": 135.77
    }
  ],
  "places": [
    {
      "name": "Senso-ji", "city": "Tokyo", "category": "sight",
      "duration_min": 60, "priority": "must", "lat": null, "lng": null, "notes": ""
    },
    {
      "name": "Fushimi Inari Taisha", "city": "Kyoto", "category": "sight",
      "duration_min": 120, "priority": "must", "lat": null, "lng": null,
      "notes": "Go at dawn"
    }
  ],
  "bookings": [
    {
      "kind": "flight", "title": "TLV → HND", "city": "Tokyo",
      "date": "2026-12-01", "end_date": null, "cost": 3800, "currency": "ILS",
      "ref": "", "notes": ""
    },
    {
      "kind": "stay", "title": "Hotel near Kyoto Station", "city": "Kyoto",
      "date": "2026-12-06", "end_date": "2026-12-14", "cost": null, "currency": null,
      "ref": "", "notes": ""
    }
  ],
  "todos": [
    { "text": "Buy a Suica card at the airport", "category": "money", "due_date": null }
  ],
  "plan": {
    "notes": "Kyoto days start early on purpose; afternoons are lighter.",
    "days": [
      {
        "date": "2026-12-07", "city": "Kyoto",
        "wake_time": "05:30", "alarm_time": "05:30",
        "alarm_reason": "Be at Fushimi Inari by 06:30, before the tour buses",
        "summary": "Shrines in the morning, rest after lunch",
        "items": [
          {
            "time": "06:30", "kind": "visit", "title": "Fushimi Inari Taisha",
            "place": "Fushimi Inari Taisha", "duration_min": 120,
            "details": "JR Nara line to Inari; the gates start across the road.",
            "tip": "The lower gates are quietest in the first hour after dawn.",
            "note": ""
          },
          {
            "time": "09:00", "kind": "meal", "title": "Breakfast", "place": null,
            "duration_min": 45, "details": "", "tip": "", "note": ""
          }
        ],
        "warnings": []
      }
    ]
  }
}
```

## Field reference

**Trip**: `trip_type` is `oneway`, `round` or `multicity`. Dates are
`YYYY-MM-DD`. `currency` is a 3-letter code. `home_airport` is an IATA code or null.

**Legs** (cities, in travel order): times are local `HH:MM`, only when stated.
`transport` is how they get around that city: `transit`, `car`, `walk`, `taxi`,
`mixed`, or `""` when unknown. `airport` is the IATA code they fly into, or null.
`lat`/`lng` only for places you're sure of.

**Places**: `city` must match a leg's `city` exactly so the place attaches to it.
`category` is one of `sight`, `attractions`, `landmarks`, `food`, `nature`,
`shopping`, `nightlife`, `other`. `priority` is `must`, `want` or `maybe`.
`duration_min` is a whole number of minutes.

**Bookings**: `kind` is `flight`, `stay`, `train`, `bus`, `ferry`, `car`,
`activity` or `other`. `ref` holds a confirmation code if they gave one.

**Todos**: `category` is `general`, `booking`, `documents`, `packing` or `money`.

**Plan** (optional): one entry per day, `date` within the trip. Item `kind` is
`visit`, `meal`, `transit`, `rest`, `checkin`, `checkout`, `flight` or `other`.
A `visit` names its place in `"place"`, spelled exactly as in `places`, which is
how the app links the two. Non-visits use `"place": null`. Leave `plan` out
entirely if you haven't built a schedule; the app can generate one later.

Anything the app doesn't recognise is ignored, and missing optional fields get
sensible defaults, so a partial block still imports.
