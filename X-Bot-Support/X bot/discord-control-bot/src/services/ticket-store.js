import { randomUUID } from 'node:crypto';

// One process per SQLite file. State survives restarts without storing chat history.
export class TicketStore {
  constructor(store) {
    this.db = store.db;
    this.guild = store.guild;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, owner TEXT NOT NULL,
        channel TEXT UNIQUE, state TEXT NOT NULL, dirty INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_ticket ON tickets(guild,owner)
        WHERE state='open';
      CREATE INDEX IF NOT EXISTS ticket_sync ON tickets(guild,dirty);
    `);
  }

  create(owner, config, data) {
    const body = { ...data, role: config.staff, category: config.category,
      created: Date.now(), marker: randomUUID(), rev: 1, claimed: null, message: null };
    const r = this.db.prepare(`INSERT INTO tickets(guild,owner,state,dirty,body) VALUES(?,?,'open',1,?)`)
      .run(this.guild,owner,JSON.stringify(body));
    return this.get(Number(r.lastInsertRowid));
  }

  unpack(row) {
    if (!row) return null;
    const { body, ...fields } = row;
    return { ...JSON.parse(body), ...fields };
  }

  get(id) {
    return this.unpack(this.db.prepare('SELECT * FROM tickets WHERE guild=? AND id=?').get(this.guild,id));
  }

  active(owner) {
    return this.unpack(this.db.prepare("SELECT * FROM tickets WHERE guild=? AND owner=? AND state='open'")
      .get(this.guild,owner));
  }

  byChannel(id) {
    return this.unpack(this.db.prepare('SELECT * FROM tickets WHERE guild=? AND channel=?').get(this.guild,id));
  }

  overview() {
    return this.db.prepare("SELECT id,channel FROM tickets WHERE guild=? AND state='open' ORDER BY id LIMIT 10").all(this.guild);
  }

  count() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild=? AND state='open'").get(this.guild).n;
  }

  pending() {
    return this.db.prepare('SELECT id FROM tickets WHERE guild=? AND dirty=1 ORDER BY id').all(this.guild);
  }

  save(ticket, dirty = true) {
    const { id, owner, guild, channel, state, dirty: ignored, ...body } = ticket;
    this.db.prepare('UPDATE tickets SET channel=?,state=?,dirty=?,body=? WHERE guild=? AND id=?')
      .run(channel,state,Number(dirty),JSON.stringify(body),this.guild,id);
  }

  forget(id) {
    this.db.prepare('DELETE FROM tickets WHERE guild=? AND id=?').run(this.guild,id);
  }
}
