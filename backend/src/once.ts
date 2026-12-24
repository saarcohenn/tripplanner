// A save that arrives twice is done once.
//
// On a weak signal a save can go out, be done, and its answer never reach the phone. Sent again,
// by the person or by the browser itself (it repeats a request whose connection died on it), it
// used to create everything a second time. So the app puts a key on each save, the same key
// whenever it is the same save. The answer is kept under that key for a day, and a save that
// comes back with a known key gets it instead of being done again.
//
// Goes inside wrap(), never around it: wrap() turns an error into an answer, and here an error has
// to undo what was written before it.
import crypto from "node:crypto";
import { db } from "./db.js";

type Handler = (req: any, res: any) => Promise<void> | void;
/** `hash`: which request this answers, since a key belongs to one request. `body`: its JSON. */
type Answer = { hash: string; status: number; body: string };

const find = db.prepare("SELECT request_hash AS hash, status, answer AS body FROM idempotency_keys WHERE user_id = ? AND key = ?");
const dropOld = db.prepare("DELETE FROM idempotency_keys WHERE created_at < datetime('now', '-1 day')");
const forget = db.prepare("DELETE FROM idempotency_keys WHERE user_id = ? AND key = ?");
const insert = db.prepare("INSERT INTO idempotency_keys (user_id, key, request_hash, status, answer) VALUES (?, ?, ?, ?, ?)");

/** Saves being worked on right now. An AI import takes a minute or more, and a proxy or the phone
    may give up on it sooner: sent again meanwhile, it waits for the one already running. */
const running = new Map<string, Promise<Answer>>();

/** `there`: whether what an earlier save added still is. Deleted since, say by somebody else, the same
    thing again is a new one. */
export function once(handler: Handler, there: (added: any) => boolean = () => true): Handler {
  return async (req, res) => {
    const key = req.get("idempotency-key");
    if (!key) return handler(req, res); // an app cached from before there were keys
    const user: number = req.user.id;
    const id = `${user} ${key}`;
    const hash = crypto.createHash("sha256")
      .update(`${req.method} ${req.originalUrl} ${JSON.stringify(req.body)}`).digest("hex");
    const send = (a: Answer) => void res.status(a.status).type("json").send(a.body);

    // Nothing is awaited between looking here and adding to the list below, so two can't both miss
    // each other. The first one failing is this one's answer too: it throws here the same way.
    const now = running.get(id);
    let earlier = now ? await now : (find.get(user, key) as Answer | undefined);
    if (!now && earlier?.hash === hash && !there(JSON.parse(earlier.body))) {
      forget.run(user, key);
      earlier = undefined;
    }
    if (earlier) {
      if (earlier.hash !== hash) throw Object.assign(new Error("That wasn't saved. Try again."), { status: 422 });
      res.set("Idempotency-Replayed", "true");
      return send(earlier);
    }

    const work = perform(handler, req, res, (a) => {
      dropOld.run();
      insert.run(user, key, hash, a.status, a.body);
    }, hash);
    running.set(id, work);
    try {
      send(await work);
    } finally {
      running.delete(id);
    }
  };
}

/** Runs the handler with its answer held back until what it wrote is stored, the key included. */
async function perform(handler: Handler, req: any, res: any, keep: (a: Answer) => void, hash: string): Promise<Answer> {
  let answer: Answer = { hash, status: 500, body: "{}" };
  const json = res.json;
  res.json = (body: unknown) => {
    answer = { hash, status: res.statusCode, body: JSON.stringify(body) };
    if (res.statusCode < 300) keep(answer); // an error saved nothing, so there is nothing to repeat
    return res;
  };
  try {
    // One transaction for the handler and its key: both are stored or neither is, whatever stops
    // it half-way. A handler that waits for the AI can't keep a transaction open meanwhile, so
    // for it this ends at the first await, before it has written anything; once the AI has
    // answered it writes and answers in one go, with nothing able to run in between.
    // (In an object, because better-sqlite3 refuses a transaction that returns a promise.)
    await db.transaction(() => ({ done: handler(req, res) }))().done;
  } finally {
    res.json = json;
  }
  return answer;
}
