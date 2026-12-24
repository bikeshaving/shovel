// The part of node:sqlite (Node 22.13 and later) the SQLite backend uses.
// The repository's @types/node predates the module; delete this file once
// it does not.
declare module "node:sqlite" {
	interface StatementSync {
		get(...params: any[]): any;
		all(...params: any[]): any[];
		run(...params: any[]): {changes: number | bigint};
	}

	export class DatabaseSync {
		constructor(path: string);
		exec(sql: string): void;
		prepare(sql: string): StatementSync;
		close(): void;
	}
}
