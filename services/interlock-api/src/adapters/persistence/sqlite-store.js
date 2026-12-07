import { DatabaseSync } from "node:sqlite";

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS junctions (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY, junction_id TEXT NOT NULL REFERENCES junctions(id),
      timestamp INTEGER NOT NULL, type TEXT NOT NULL, direction TEXT, mode TEXT NOT NULL,
      details TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS history_junction ON history(junction_id, id);
    CREATE TRIGGER IF NOT EXISTS history_no_update BEFORE UPDATE ON history
      BEGIN SELECT RAISE(ABORT, 'Audit history is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS history_no_delete BEFORE DELETE ON history
      BEGIN SELECT RAISE(ABORT, 'Audit history is immutable'); END;
  `);
  const list = db.prepare("SELECT state FROM junctions ORDER BY id");
  const get = db.prepare("SELECT state FROM junctions WHERE id = ?");
  const update = db.prepare("UPDATE junctions SET state = ? WHERE id = ?");
  const insert = db.prepare(
    "INSERT INTO junctions VALUES (?, ?) ON CONFLICT DO NOTHING",
  );
  const addAudit = db.prepare(
    "INSERT INTO history (junction_id,timestamp,type,direction,mode,details) VALUES (?,?,?,?,?,?)",
  );
  const claim = db.prepare(
    "INSERT INTO events VALUES (?) ON CONFLICT DO NOTHING",
  );

  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function mutate(id, now, action) {
    return transaction(() => {
      const row = get.get(id);
      if (!row) return null;
      const state = JSON.parse(row.state);
      const audit = (type, direction, details = {}) =>
        addAudit.run(
          id,
          now,
          type,
          direction ?? null,
          state.mode,
          JSON.stringify(details),
        );
      const result = action(
        state,
        audit,
        (eventId) => claim.run(eventId).changes === 1,
      );
      const serialized = JSON.stringify(state);
      if (serialized !== row.state) update.run(serialized, id);
      return { state, result };
    });
  }

  return {
    list: () => list.all().map((row) => JSON.parse(row.state)),
    get: (id) => JSON.parse(get.get(id)?.state ?? "null"),
    create: (state, now) =>
      transaction(() => {
        if (!insert.run(state.id, JSON.stringify(state)).changes) return false;
        addAudit.run(state.id, now, "JUNCTION_CREATED", null, state.mode, "{}");
        return true;
      }),
    mutate,
    history(id, filters) {
      const clauses = ["junction_id = ?", "id < ?"];
      const values = [id, filters.before];
      for (const field of ["type", "direction", "mode"]) {
        if (!filters[field]) continue;
        clauses.push(field + " = ?");
        values.push(filters[field]);
      }
      return db
        .prepare(
          "SELECT * FROM history WHERE " +
            clauses.join(" AND ") +
            " ORDER BY id DESC LIMIT ?",
        )
        .all(...values, filters.limit)
        .map((row) => ({ ...row, details: JSON.parse(row.details) }));
    },
    close: () => db.close(),
  };
}
