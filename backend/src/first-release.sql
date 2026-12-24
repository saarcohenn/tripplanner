CREATE TABLE trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  trip_type TEXT NOT NULL DEFAULT 'round',        -- oneway | round | multicity
  start_date TEXT,
  end_date TEXT,
  home_city TEXT,
  budget REAL,
  currency TEXT DEFAULT 'USD',
  notes TEXT DEFAULT '',
  plan_version INTEGER NOT NULL DEFAULT 0,        -- bumped on any change that affects the plan
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
, stage TEXT NOT NULL DEFAULT 'collect');
CREATE TABLE legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL DEFAULT 0,
  city TEXT NOT NULL,
  country TEXT DEFAULT '',
  arrive_date TEXT,
  depart_date TEXT,
  lat REAL,
  lng REAL,
  notes TEXT DEFAULT ''
);
CREATE TABLE places (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  leg_id INTEGER REFERENCES legs(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  category TEXT DEFAULT 'sight',                  -- sight | food | nature | museum | shopping | nightlife | other
  lat REAL,
  lng REAL,
  duration_min INTEGER DEFAULT 90,
  priority TEXT DEFAULT 'want',                   -- must | want | maybe
  status TEXT DEFAULT 'active',                   -- active | dropped
  notes TEXT DEFAULT '',
  gmaps_url TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, google_place_id TEXT DEFAULT '', photo_ref TEXT DEFAULT '', source TEXT DEFAULT 'user');
CREATE TABLE todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  category TEXT DEFAULT 'general',                -- general | booking | documents | packing | money
  due_date TEXT,
  done INTEGER NOT NULL DEFAULT 0
, source TEXT DEFAULT 'user');
CREATE TABLE bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  leg_id INTEGER REFERENCES legs(id) ON DELETE SET NULL,
  kind TEXT DEFAULT 'stay',                       -- flight | stay | train | bus | ferry | car | activity | other
  title TEXT NOT NULL,
  ref TEXT DEFAULT '',
  url TEXT DEFAULT '',
  date TEXT,
  end_date TEXT,
  cost REAL,
  currency TEXT DEFAULT 'USD',
  notes TEXT DEFAULT ''
, source TEXT DEFAULT 'user');
CREATE TABLE plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,                  -- trips.plan_version this plan was generated from
  plan_json TEXT NOT NULL,
  advisor_json TEXT,
  generated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  leg_id INTEGER REFERENCES legs(id) ON DELETE SET NULL,
  category TEXT DEFAULT 'other',                  -- food | transport | lodging | activities | shopping | other
  title TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT DEFAULT 'USD',
  date TEXT,
  notes TEXT DEFAULT ''
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  provider TEXT,
  model TEXT,
  purpose TEXT,                                   -- plan | advisor | import | test | other
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0
, user_id INTEGER REFERENCES users(id));
CREATE TABLE plan_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'plan',              -- plan | advisor
  status TEXT NOT NULL DEFAULT 'running',         -- running | done | error
  error TEXT,
  plan_id INTEGER,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',              -- admin | user
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | approved | rejected
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, llm_provider TEXT, llm_api_key TEXT, llm_model TEXT, llm_price_in TEXT, llm_price_out TEXT, llm_monthly_budget TEXT, plan_system_prompt TEXT, home_currency TEXT DEFAULT 'USD', auto_replan TEXT DEFAULT '0');
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);