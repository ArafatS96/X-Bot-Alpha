import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomInt } from 'node:crypto';
import { check } from './common.js';

const defaults = {
  channel: null, message: null, target: null, retired: [],
  welcome: { enabled: true, style: 'clean', template: '' },
  presence: {
    interval: 60, mode: 'auto', index: 0, next: 0,
    items: [{ type: 3, name: '{member_count} members' }, { type: 0, name: 'Community games' }]
  }
};

export class Store {
  constructor(path, guild) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.guild = guild;
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS config(guild TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS giveaways(
        id TEXT PRIMARY KEY, guild TEXT NOT NULL, channel TEXT NOT NULL,
        prize TEXT NOT NULL, count INTEGER NOT NULL, deadline INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', winners TEXT NOT NULL DEFAULT '[]',
        drawn TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1,
        synced INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS due ON giveaways(guild,status,deadline);
      CREATE INDEX IF NOT EXISTS dirty ON giveaways(guild) WHERE revision<>synced;
      CREATE TABLE IF NOT EXISTS entries(
        giveaway TEXT REFERENCES giveaways(id) ON DELETE CASCADE, user TEXT NOT NULL,
        PRIMARY KEY(giveaway,user)
      ) WITHOUT ROWID;
    `);
    this.db.prepare('INSERT OR IGNORE INTO config VALUES (?,?)').run(guild, JSON.stringify(defaults));
  }

  config() {
    const config = JSON.parse(this.db.prepare('SELECT body FROM config WHERE guild=?').get(this.guild).body);
    // Older config rows acquire the new settings on their next normal write.
    config.welcome = { ...defaults.welcome, ...config.welcome };
    return config;
  }

  // Synchronous read/modify/write. No async boundaries inside a transaction.
  change(fn) {
    const config = this.config();
    fn(config);
    this.db.prepare('UPDATE config SET body=? WHERE guild=?').run(JSON.stringify(config), this.guild);
    return config;
  }

  create(id, channel, prize, count, deadline) {
    this.db.prepare('INSERT INTO giveaways(id,guild,channel,prize,count,deadline) VALUES(?,?,?,?,?,?)')
      .run(id, this.guild, channel, prize, count, deadline);
  }

  get(id) {
    const g = this.db.prepare(`SELECT *, (SELECT count(*) FROM entries WHERE giveaway=id) AS total
      FROM giveaways WHERE guild=? AND id=?`).get(this.guild, id);
    check(g, 'Giveaway not found. Use the giveaway message ID from this server.');
    return { ...g, winners: JSON.parse(g.winners), drawn: JSON.parse(g.drawn) };
  }

  active() {
    return this.db.prepare("SELECT id,prize,channel,deadline FROM giveaways WHERE guild=? AND status='active' ORDER BY deadline")
      .all(this.guild);
  }

  pending() {
    return this.db.prepare('SELECT id FROM giveaways WHERE guild=? AND revision<>synced').all(this.guild);
  }

  mark(id, revision) {
    this.db.prepare('UPDATE giveaways SET synced=? WHERE guild=? AND id=? AND revision=?')
      .run(revision, this.guild, id, revision);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  enter(id, channel, user, now) {
    return this.transaction(() => {
      const g = this.db.prepare('SELECT channel,status,deadline FROM giveaways WHERE guild=? AND id=?')
        .get(this.guild, id);
      check(g?.channel === channel && g.status === 'active' && now < g.deadline, 'This giveaway is closed.');
      const added = this.db.prepare('INSERT OR IGNORE INTO entries VALUES(?,?)').run(id, user).changes;
      if (added) this.db.prepare('UPDATE giveaways SET revision=revision+1 WHERE id=?').run(id);
      return Boolean(added);
    });
  }

  finish(id, action) {
    return this.transaction(() => {
      const g = this.get(id);
      const reroll = action === 'reroll';
      check(['end','cancel','reroll'].includes(action), 'Invalid action.');
      check(reroll ? g.status === 'ended' : g.status === 'active',
        reroll ? 'Only completed giveaways can be rerolled.' : 'Giveaway already closed.');
      const winners = [];
      if (action !== 'cancel') {
        const used = new Set(g.drawn);
        const pool = this.db.prepare('SELECT user FROM entries WHERE giveaway=?').all(id)
          .map(e => e.user).filter(u => !used.has(u));
        check(!reroll || pool.length, 'No new eligible entrants remain. The previous result is unchanged.');
        while (pool.length && winners.length < g.count) {
          const i = randomInt(pool.length);
          winners.push(pool[i]);
          pool[i] = pool.at(-1);
          pool.pop();
        }
      }
      this.db.prepare(`UPDATE giveaways SET status=?,winners=?,drawn=?,revision=revision+1 WHERE id=?`)
        .run(action === 'cancel' ? 'cancelled' : 'ended', JSON.stringify(winners),
          JSON.stringify([...g.drawn, ...winners]), id);
      return winners;
    });
  }

  close() { this.db.close(); }
}
