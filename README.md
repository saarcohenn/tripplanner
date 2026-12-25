# 🧭 TripPlanner

Self-hosted travel planner that turns **your** chosen places into a realistic day-by-day
schedule — and, unlike every other travel site, **never suggests new places**. Instead it
tells you what to *drop*, when to *rest*, and when you'll have to *wake up early* to make
your own plan work.

![Daily plan with the advisor rail](docs/screenshots/plan-desktop.png)

<sub>Screenshots are of a seeded demo trip.</sub>

## TL;DR — run it in 2 minutes

```bash
mkdir tripplanner && cd tripplanner

# docker-compose.yml
cat > docker-compose.yml <<'EOF'
services:
  tripplanner:
    image: ghcr.io/saarcohenn/tripplanner:latest
    container_name: tripplanner
    ports:
      - "8080:8080"
    environment:
      - GOOGLE_MAPS_API_KEY=${GOOGLE_MAPS_API_KEY:-}
    volumes:
      - tripplanner-data:/app/data
    restart: unless-stopped
volumes:
  tripplanner-data:
EOF

# .env — optional but recommended (Google map tiles, English labels, place photos)
echo "GOOGLE_MAPS_API_KEY=your-browser-key-here" > .env

docker compose up -d
# open http://localhost:8080 — first visit prompts you to create the admin account,
# then add your LLM key under Profile
```

That's it. Everything (trips, accounts, your API keys) lives in the `tripplanner-data`
volume; the `.env` file stays on your machine and is never baked into the image. Exchange
rates need no key; [Exchange rates](#exchange-rates) says where they come from and how to
point them at your own server.

## What it does

| | |
|---|---|
| **Plan, not suggestions** | Your configured LLM arranges *only the places you added* into a detailed daily guide: directions between stops, queue-avoidance tips, meals, transit, rest blocks, and a per-day **alarm suggestion** ("Alarm 06:20 — be at Fushimi Inari by 07:15, before the coaches"). |
| **A review of the day you're looking at** | Each day gets its own read — how full it is, what the order costs you in travel, whether the morning works — capped at three points, and cached against a fingerprint of the day so it can tell you when it's describing a day you've since changed. The trip-wide review sits underneath it, folded away. |
| **Build it by hand too** | The plan isn't take-it-or-leave-it: edit mode lets you drag places onto a day, reorder stops, retime the day around them, move a day to another date, and add days the generator never made. Hand-built plans get reviewed the same way. |
| **A chat per day** | Ask for a change to one day and it proposes a rewrite you accept or discard. It cannot invent a place: if it needs somewhere new it may only reply with search queries, which the server runs against Google Places — the model picks the search, Google picks the places, and the server rebuilds every field from its own record. |
| **Multi-city trips** | A trip is an ordered list of legs (city + date range). One-way, round-trip and multi-city all work, and each leg carries how you get around that city. |
| **Money** | Log expenses in any currency (trip-local ones suggested first), booking costs included automatically, each converted to **your home currency** at the exchange rate of the day it was paid, and tracked against the budget — with the list grouped into one card per day. |
| **Import** | Paste a planning conversation (Claude / ChatGPT / any language, Hebrew included) and the LLM extracts destinations, dates, places, budget and todos. Paste a Google Maps list link and the places come in with your own notes attached. Nothing is invented. A price keeps the currency it was written in, and a budget in another currency than the trip's goes into the notes. |
| **BYO LLM** | Anthropic, OpenAI, Google Gemini or OpenRouter. Keys are per-user, stored only in the app's SQLite DB on your server, and used server-side. Profile tracks token spend against a monthly budget you set. |
| **Multi-user & sharing** | The first account created becomes the admin; anyone else can sign up but needs admin approval. Each user brings their own LLM key/budget/prompt. On the **Sharing** page, a shared room holds one or more trips and the people you invite — invite someone to a room and they get access to everything in it. |

### The day

The day strip pins to the top as you scroll, the map draws the day's stops in order, and
every stop carries what the model actually knows about it — how long to give it, what to
skip, which entrance. The alarm line is the one the advisor argues for; the transport chip
states the assumption the timings rest on, because an estimate you can't see the
assumption behind is worthless.

On the day itself, the row that's running now gets the highlighter — an amber wash and a
**Now** pill — and the next one gets a **Next** marker, by your phone's clock (which follows
the local time zone when you travel). On a phone the map starts folded away so the first stop
is on screen, and the choice is remembered.

### Trip at a glance

![Trip overview with the boarding pass and legs](docs/screenshots/overview-desktop.png)

While a trip is under way, Overview leads with **Today**: day N of M, where you are, what's on
now and next, the alarm (tomorrow's, in the evening) and what you've spent today, with one tap
into the day. Legs are drag-to-reorder, and the boarding pass counts down to the next flight.

### Places with photos, map, bookings

Places are collected from an interactive map (Google Maps with English labels + place
photos when a key is set; Leaflet/OpenStreetMap otherwise), from a text search, or from a
Google Maps list you already made. Each place carries its city, category, priority, how
long you want there, and a note — yours or the one that came with the list, marked for
which.

Place photos are downloaded from Google once and cached to disk (inside the same data
volume as the database) — repeat views are served locally instead of re-billing the
Places Photo API.

Bookings get one-click Google Flights / Skyscanner / Expedia and Booking.com / Airbnb /
Agoda searches, pre-filled with each city and your leg dates.

![Bookings with pre-filled provider searches](docs/screenshots/bookings-desktop.png)

### Expense tracking in your home currency

![Expense summary by category and city](docs/screenshots/expenses-desktop.png)

Every expense is converted at the exchange rate of the day it was spent, and every booking at
the rate of the day it was paid, once you fill that in (European Central Bank reference rates,
see [Exchange rates](#exchange-rates)), split by category and by city, and counted against the
budget. The list underneath is one card per day of the trip — the day's
number, its date, what it came to, and a bar of where the money went:

![Expenses grouped into one card per day](docs/screenshots/expenses-days-desktop.png)

### Mobile-first PWA

Installable on iOS/Android (Add to Home Screen). A bottom tab bar keeps Overview, Plan,
Places and Expenses under your thumb (everything else is under **More**), with a
`trip › page` breadcrumb top bar, and the day and the expense cards hold down to 320px.

Overview and Plan stay readable offline: with no signal (or one bar), the app opens on the
copy of the trip saved the last time you had signal, read-only, with a notice saying how old
it is. Editing, and the pages that need the server, come back once it answers again. The copy
lives only on that phone, and logging out or another account logging in deletes it.

When something else answers in TripPlanner's place, the notice says what is in the way instead of
"Offline": **Server down** (a proxy's error page while the server restarts), or **Blocked**, with
what to do about it: reload to see a sign-in page, or clear this site's data when the server
refuses its cookies, which signs you out. A server that is off with nothing in front of it also
reads "Offline".

If an installed copy ever seems stuck on an old version after an update, open
`https://<your-host>/?reset`: it drops both caches, the app's files and the trip copy, and
reloads straight from the server — no need to delete and re-add the home-screen icon. While
TripPlanner can't be reached it deletes nothing.

<p>
  <img src="docs/screenshots/mobile-plan.png" width="290" alt="The day on a phone">
  <img src="docs/screenshots/mobile-expenses.png" width="290" alt="Expenses by day on a phone">
</p>

### Plan lifecycle

1. **Collect** — add legs, then places (map pin, search, or import). Trip dot is grey.
2. **Plan** — one click generates the daily guide + advisor review. Trip dot turns **green**.
3. **Guard** — adding a place to a planned trip asks for confirmation first. A change to the
   trip, its cities or its places, or to a booking's kind, title, dates or notes, marks the plan
   outdated (a price, a link or a to-do doesn't), and with *Auto-replan* on it regenerates
   itself seconds later, unless it was edited by hand.

### Use it from your AI agent

The planning rules behind TripPlanner also ship as an [Agent Skill](https://agentskills.io)
in [`skills/tripplanner`](skills/tripplanner/SKILL.md), so Claude Code, Codex, Cursor,
Gemini CLI, GitHub Copilot and other agents that read skills can plan a trip the same way:
only the places you chose, real travel times, alarms that beat the queues, and a review that
only ever takes things away.

```bash
# into every project, for one agent (drop -g to install into the current project only)
npx skills add saarcohenn/tripplanner --skill tripplanner -g -a claude-code
# or pick agents interactively
npx skills add saarcohenn/tripplanner --skill tripplanner
```

No installer? Copy the `skills/tripplanner` folder into your agent's skills folder:
`~/.claude/skills/` (Claude Code), `~/.codex/skills/` (Codex), `~/.cursor/skills/` (Cursor),
`~/.gemini/skills/` (Gemini CLI), `~/.copilot/skills/` (GitHub Copilot).

The skill folder is MIT-licensed ([`skills/tripplanner/LICENSE`](skills/tripplanner/LICENSE)):
copy it, change it and share it, as long as the licence notice travels with it.

When the plan is settled, ask the agent for the **TripPlanner export**. Paste the block into
**Import → Start a new trip** and the whole trip lands in the app (cities, places, bookings,
to-dos and the day-by-day plan) without an LLM key.

## First-time setup

1. **First visit ever**: you'll be asked to create the admin account (email + password).
   That's the only account that exists until you approve others.
2. Open **Profile** → pick your LLM provider, paste the API key, **Save**, then **Test**.
   Use **Load model list** to pick a model from the provider's live catalog. Set your
   **home currency** here too — all spending is converted to it.
3. Optionally add a Google Maps key (env var or **Settings**, admin-only) for Google
   tiles + photos — this is shared across every user on the server.
4. Create a trip (or **Import** one from a planning conversation), add legs in
   **Overview**, add places from the **Places** tab, then **Plan → Generate**.
5. Sharing a trip with someone else? Open **Sharing** (under More on a phone), create a room (or use your default
   personal one), invite them by email, and create/move trips into it — every member of
   a room can see and edit every trip inside it, using their own LLM key. Two people can edit one plan
   at the same time: their changes are put together, and where both changed the same thing the app
   shows both versions and asks. It asks as well before a text or an amount you typed, or the trip's
   dates, replaces what somebody else has saved there since.

### Adding more people

Anyone can sign up, but new accounts sit in **pending** until an admin approves them
from **Settings → Users**. From there you can also promote/demote admins or disable an
account. There's no invite-by-admin flow — people create their own account and wait for
approval.

## Deployment

### Image

Every push to `main` builds and pushes `ghcr.io/saarcohenn/tripplanner:latest`
(multi-stage build, Node 24 slim) via [`docker.yml`](.github/workflows/docker.yml).
Tagged releases (`v*`) get version tags.

### Auto-deploy to a homelab server

GitHub's hosted runners can't reach a LAN server, so deployment uses a
**self-hosted runner** on the box itself: [`deploy.yml`](.github/workflows/deploy.yml)
waits for the image build to succeed, then runs `docker compose pull tripplanner && up -d
tripplanner` against wherever the `tripplanner` service is defined — on this deployment
that's a service inside a shared `docker-compose.yml` alongside other homelab containers,
not its own directory (see [`deploy/docker-compose.server.yml`](deploy/docker-compose.server.yml)
for the standalone version if you're starting fresh).

One-time server setup:

```bash
# on the server
mkdir -p ~/docker/tripplanner   # or add the tripplanner service to an existing compose file
# install a runner: GitHub repo → Settings → Actions → Runners → New self-hosted runner
# (run it as a service: ./svc.sh install && ./svc.sh start)
```

The deploy job is pinned to that runner, so with the box offline it queues rather than
failing. `docker compose pull tripplanner && docker compose up -d tripplanner` on the
server does the same thing by hand, and
[Watchtower](https://containrrr.dev/watchtower/) or ssh/cron works just as well.

### Behind a reverse proxy

Everything on one host name shares its cookies, whatever the port, so a server full of apps can
send TripPlanner a lot of them. It accepts 64 KB; a proxy in front may stop sooner. nginx answers
400 above 8 KB unless you raise it: `large_client_header_buffers 4 64k;` in the `http` block.

### Before each deploy: keep an undo

Re-pulling an older image brings back the old *code*, not your data — and after a schema
change an old image may not even start against the new database. So before each deploy
(and before any trip you're relying on the app for), keep both halves of an undo:

```bash
# on the server
docker tag ghcr.io/saarcohenn/tripplanner:latest tripplanner:known-good   # the code that works today
docker compose stop tripplanner                                          # SQLite runs in WAL mode: copy it stopped
docker cp tripplanner:/app/data ./tripplanner-backup-$(date +%F)          # the database (holds API keys: keep it private)
docker compose start tripplanner
```

Prove the backup restores, once, in a throwaway container on a spare port:

```bash
cp -a ./tripplanner-backup-$(date +%F) ./restore-test
docker run -d --name tripplanner-restore-test -p 8099:8080 -v "$PWD/restore-test:/app/data" tripplanner:known-good
# open http://<server>:8099, log in, open a trip — then:
docker rm -f tripplanner-restore-test && rm -rf ./restore-test
```

To roll back: point the compose service at `image: tripplanner:known-good` (or stop it,
copy the backup back into the volume with `docker cp`, and start it). If an installed phone
copy keeps showing the broken version, `/?reset` clears it.

## Local development

```bash
# terminal 1 — API on :8090 (so it can run next to the production container on :8080)
cd backend && npm install && npm run dev

# terminal 2 — Vite dev server on :5173 (proxies /api)
cd frontend && npm install && npm run dev

# backend tests (no network needed: they bring their own stand-in rates server)
cd backend && npm test

# frontend tests: two people editing one plan, saving on a bad line, exchange rates (no browser needed)
cd frontend && npm test
```

The look has written rules: [`.claude/skills/design-system/SKILL.md`](.claude/skills/design-system/SKILL.md)
says what each colour means and what the contrast floor is, the values live in the token block at
the top of `frontend/src/styles.css`, and <http://localhost:5173/?kitchen> shows every shared
component in every state (no login needed) — check it in both themes after a visual change.

## Architecture

```
frontend/   React + TypeScript + Vite + Leaflet (react-leaflet) + @vis.gl/react-google-maps
backend/    Node 24 + Express + better-sqlite3 (single-file DB in ./data or $DATA_DIR)
Dockerfile  multi-stage: builds frontend, compiles backend, single runtime image on :8080
```

The backend proxies all LLM calls server-side (`/api/trips/:id/generate-plan`,
`/api/trips/:id/advise`, `/api/trips/:id/plan/day-advice`, `/api/trips/:id/plan/chat`,
`/api/import/conversation`), so API keys never reach the browser — `GET /api/auth/me`
returns only a masked fingerprint of your key. Plan generation runs as a detached job and
streams its result back over SSE, so a slow model can't time out the browser's request.
Sessions are plain server-side tokens in an httpOnly cookie (no JWT, no third-party auth).

### Exchange rates

Each expense is converted to your home currency at the European Central Bank reference rate of
the day it was spent, from [Frankfurter](https://frankfurter.dev). A weekend or bank holiday uses
the last business day before it. A booking uses the day under "Paid on" in its card, or its
check-in or departure day while that's empty. Today's rate, from
[open.er-api.com](https://open.er-api.com), covers amounts dated today or later, undated ones, ones
more than 10 years old, and currencies the ECB doesn't publish (TWD, VND, AED and others); Expenses
and Bookings say which amounts used it. A budget is compared in the trip's own currency, so a budget
in yen is used up when the yen are, whatever the rate does afterwards.
Both are cached in SQLite: a published day rate for good (table `fx_history`), today's rates for
12 h, or for up to a week while their source is down. The server sends only your home currency and date ranges, never amounts or what they were for.

Either source can be replaced, for example by your own Frankfurter instance. Both variables are
optional; set them on the container (see `docker-compose.yml` and `.env.example`):

| Variable | Default | Expects |
|---|---|---|
| `FX_HISTORY_URL` | `https://api.frankfurter.dev/v1` | a Frankfurter-compatible API (`/currencies`, `/2026-12-01..2026-12-08?base=ILS`) |
| `FX_LATEST_URL` | `https://open.er-api.com/v6/latest` | an open.er-api-compatible API; the base currency is appended (`/ILS`), and each answer lists every currency the source has (a code no kept answer lists is refused without asking) |

A value that isn't an `http://` or `https://` URL turns that source off and logs one error at
startup; the app never falls back to the default host behind your back. Answers are cached (day
rates for good, the day-rate source's list of currencies for a week, today's rates for 12 h), so
after pointing either variable at a different provider, clear the cache once:

```bash
docker exec tripplanner node -e "require('better-sqlite3')('/app/data/tripplanner.db').exec(\"DELETE FROM fx_history; DELETE FROM settings WHERE key GLOB 'fx_*'\")"
```
