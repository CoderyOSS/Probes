import { Database, type Changes, type SQLQueryBindings } from "bun:sqlite";

export class SqliteWrapper {
	private db: Database;
	private listeners: Array<(sql: string, result: unknown) => void> = [];

	constructor(path: string) {
		this.db = new Database(path);
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA busy_timeout = 5000");
	}

	onQuery(listener: (sql: string, result: unknown) => void): void {
		this.listeners.push(listener);
	}

	private notify(sql: string, result: unknown): void {
		for (const fn of this.listeners) fn(sql, result);
	}

	prepare(sql: string) {
		const stmt = this.db.prepare<unknown, SQLQueryBindings[]>(sql);
		const self = this;
		return {
			all(...args: SQLQueryBindings[]) {
				const result = stmt.all(...args);
				self.notify(sql, result);
				return result;
			},
			run(...args: SQLQueryBindings[]) {
				const result = stmt.run(...args);
				self.notify(sql, result);
				return result;
			},
			get(...args: SQLQueryBindings[]) {
				const result = stmt.get(...args);
				self.notify(sql, result);
				return result;
			},
		};
	}

	exec(sql: string): Changes {
		const result = this.db.exec(sql);
		this.notify(sql, { changes: "batch" });
		return result;
	}

	transaction<T>(fn: (args: T) => unknown): (args: T) => unknown {
		return this.db.transaction(fn);
	}

	close(): void {
		this.db.close();
	}

	get inTransaction(): boolean {
		return this.db.inTransaction;
	}
}
