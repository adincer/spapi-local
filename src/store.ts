import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Everything the mock remembers. Reads come from memory; when a file is given,
 * each write also goes to SQLite so the data survives a restart.
 */
export class Store {
  private readonly data = new Map<string, Map<string, unknown>>();
  private readonly db: DatabaseSync | undefined;
  private readonly seed: string;

  constructor(options: { seed: string; file?: string }) {
    this.seed = options.seed;
    if (options.file) {
      // Loaded only when needed, because Node prints an "experimental" warning for it.
      const sqlite = process.getBuiltinModule('node:sqlite');
      this.db = new sqlite.DatabaseSync(options.file);
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS entities (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id))',
      );
      for (const row of this.db.prepare('SELECT kind, id, json FROM entities ORDER BY rowid').all()) {
        this.collection(String(row.kind)).set(String(row.id), JSON.parse(String(row.json)));
      }
    }
  }

  private collection(kind: string): Map<string, unknown> {
    let items = this.data.get(kind);
    if (!items) this.data.set(kind, (items = new Map()));
    return items;
  }

  get<T>(kind: string, id: string): T | undefined {
    const value = this.collection(kind).get(id);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  list<T>(kind: string): T[] {
    return [...this.collection(kind).values()].map((value) => structuredClone(value) as T);
  }

  put(kind: string, id: string, value: unknown): void {
    this.collection(kind).set(id, structuredClone(value));
    this.db
      ?.prepare(
        'INSERT INTO entities (kind, id, json) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET json = excluded.json',
      )
      .run(kind, id, JSON.stringify(value));
  }

  delete(kind: string, id: string): boolean {
    this.db?.prepare('DELETE FROM entities WHERE kind = ? AND id = ?').run(kind, id);
    return this.collection(kind).delete(id);
  }

  clearKind(kind: string): void {
    this.data.delete(kind);
    this.db?.prepare('DELETE FROM entities WHERE kind = ?').run(kind);
  }

  clear(): void {
    this.data.clear();
    this.db?.exec('DELETE FROM entities');
  }

  /**
   * Repeatable ids: the same seed and the same calls give the same values. The
   * counter is stored, so a restarted server never hands out an id twice.
   */
  digits(length: number): string {
    const counter = (this.get<number>('meta', 'counter') ?? 0) + 1;
    this.put('meta', 'counter', counter);
    const hash = createHash('sha256').update(`${this.seed}:${counter}`).digest('hex');
    return (BigInt(`0x${hash}`) % 10n ** BigInt(length)).toString().padStart(length, '0');
  }

  close(): void {
    this.db?.close();
  }
}
