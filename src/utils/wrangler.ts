/**
 * Wrangler config sync for Cloudflare builds.
 *
 * "--save semantics": shovel knows a handful of wrangler settings the build
 * output requires (entry point, assets binding, html_handling for directory
 * reads). Like npm editing only "dependencies", we fill in missing keys and
 * never rewrite ones the user set — an existing value, even one we disagree
 * with, is an explicit choice and gets a notice instead of an edit.
 *
 * Edits are text insertions, so comments and formatting survive. Every edit is
 * checked by parsing the file before and after: unless the result differs by
 * exactly the intended additions, nothing is written.
 */

import * as FS from "fs";
import {dirname, isAbsolute, join, relative, resolve, sep} from "path";
import {isDeepStrictEqual} from "util";

import {getLogger} from "@logtape/logtape";
import * as JSONC from "jsonc-parser";
import * as TOML from "smol-toml";

const logger = getLogger(["shovel", "build"]);

// ============================================================================
// TYPES
// ============================================================================

/** The wrangler settings a shovel build requires. */
export interface WranglerDesired {
	main: string;
	compatibilityDate: string;

	/** Flags the worker needs present in compatibility_flags */
	compatibilityFlags: string[];
	assets: {
		directory: string;
		binding: string;

		/** Set when a directory is served over the ASSETS binding */
		htmlHandling: "none" | null;

		/**
		 * False when the build has no static assets and the user configured no
		 * directory over ASSETS. A config without assets is then complete.
		 */
		required: boolean;
	};
}

export interface WranglerAction {
	kind: "add" | "notice";

	/** Human-readable, e.g. `[assets] html_handling = "none"` */
	description: string;
}

export interface WranglerSyncResult {
	/** Config file path, or the path that would be created */
	path: string;

	/** True when no config existed and a scaffold is involved */
	created: boolean;

	/** True when `save` was set and the file was written */
	wrote: boolean;

	/** Why the additions can't be written, or null when they can */
	blocked: string | null;
	actions: WranglerAction[];

	/** The full contents that were (or would be) written; null if no changes */
	contents: string | null;
}

interface DirectoryModuleConfig {
	module?: string;
	export?: string;
}

// ============================================================================
// DESIRED SETTINGS
// ============================================================================

/**
 * Whether the effective directories config serves a directory over the
 * ASSETS binding. Platform defaults map "public" to CloudflareAssetsDirectory,
 * so this is true unless the user overrides every such directory away.
 * A directory over ASSETS needs literal paths: the default html_handling
 * canonicalizes .html URLs (and newer workerd 500s on the explicit path),
 * which breaks getFileHandle for any .html file.
 */
export function usesAssetsDirectory(
	platformDirectories: Record<string, DirectoryModuleConfig>,
	userDirectories: Record<string, DirectoryModuleConfig>,
): boolean {
	const names = new Set([
		...Object.keys(platformDirectories),
		...Object.keys(userDirectories),
	]);
	for (const name of names) {
		const platformConfig = platformDirectories[name] || {};
		const userConfig = userDirectories[name] || {};
		const merged = {...platformConfig, ...userConfig};
		// A user module without an export means the module's default export,
		// not the platform default's named export (same rule as config codegen).
		if (userConfig.module && !userConfig.export) {
			delete merged.export;
		}

		if (
			merged.module === "@b9g/platform-cloudflare/directories" &&
			merged.export === "CloudflareAssetsDirectory"
		) {
			return true;
		}
	}

	return false;
}

/**
 * @param configDir - Directory of the wrangler config; wrangler resolves the
 * paths in the file against it.
 */
export function computeDesired(
	{configDir, outDir, assetsDirectory, assetsRequired = true}: {
		configDir: string;
		outDir: string;
		assetsDirectory: boolean;
		assetsRequired?: boolean;
	},
): WranglerDesired {
	const rel = (p: string) => relative(configDir, p).split("\\").join("/");
	return {
		main: rel(join(outDir, "server", "worker.js")),
		compatibilityDate: "2024-09-23",
		compatibilityFlags: ["nodejs_compat"],
		assets: {
			directory: rel(join(outDir, "public")) + "/",
			binding: "ASSETS",
			htmlHandling: assetsDirectory ? "none" : null,
			required: assetsRequired,
		},
	};
}

// ============================================================================
// PLAN (what's missing, independent of file format)
// ============================================================================

type ConfigFormat = "toml" | "json";
type ConfigObject = Record<string, unknown>;
type AssetsTable = Record<string, string | boolean>;
type SettingValue = string | string[] | boolean | AssetsTable;

/** A missing setting: a top-level key, or a key of an existing assets table */
interface Addition {
	table: "assets" | null;
	key: string;
	value: SettingValue;
}

function isTable(value: unknown): value is ConfigObject {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Date)
	);
}

function assetsSettings(desired: WranglerDesired): AssetsTable {
	const {directory, binding, htmlHandling} = desired.assets;
	return {
		directory,
		binding,
		...(htmlHandling ? {html_handling: htmlHandling} : {}),
		// Otherwise Cloudflare answers a request for a static file by itself,
		// and middleware such as authentication never runs for it. Node and Bun
		// always run the app first.
		run_worker_first: true,
	};
}

/** These values are written the same way in TOML and JSON. */
function formatEntries(table: AssetsTable, separator: string): string[] {
	return Object.entries(table)
		.map(([key, value]) => `${key}${separator}${JSON.stringify(value)}`);
}

function describe(addition: Addition, format: ConfigFormat): string {
	const {table, key, value} = addition;
	if (format === "json") {
		return `${table ? `${table}.` : ""}${key}: ${JSON.stringify(value)}`;
	}
	if (isTable(value)) {
		return `[${key}] ${formatEntries(value as AssetsTable, " = ").join(", ")}`;
	}
	return `${table ? `[${table}] ` : ""}${key} = ${JSON.stringify(value)}`;
}

function planAdditions(
	config: ConfigObject,
	desired: WranglerDesired,
): {additions: Addition[]; notices: string[]} {
	const additions: Addition[] = [];
	const notices: string[] = [];
	const assets = assetsSettings(desired);
	const assetsText = formatEntries(assets, " = ").join(", ");

	// Wrangler rejects main and assets in a Pages config, and Pages provides
	// the ASSETS binding itself.
	const isPages = config.pages_build_output_dir !== undefined;

	if (config.main === undefined && !isPages) {
		additions.push({table: null, key: "main", value: desired.main});
	}
	if (config.compatibility_date === undefined) {
		additions.push({
			table: null,
			key: "compatibility_date",
			value: desired.compatibilityDate,
		});
	}
	if (config.compatibility_flags === undefined) {
		additions.push({
			table: null,
			key: "compatibility_flags",
			value: desired.compatibilityFlags,
		});
	} else {
		const flags = Array.isArray(config.compatibility_flags)
			? config.compatibility_flags
			: [];
		for (const flag of desired.compatibilityFlags) {
			if (!flags.includes(flag) && !flags.includes(`${flag}_v2`)) {
				notices.push(`compatibility_flags should include "${flag}"`);
			}
		}
	}

	if (isPages) {
		return {additions, notices};
	}

	if (config.assets === undefined) {
		if (config.site !== undefined) {
			// Wrangler refuses a config with both.
			if (desired.assets.required) {
				notices.push(
					"site (Workers Sites) can't be combined with assets, which this " +
						`build needs; replace it with an assets table: ${assetsText}`,
				);
			}
		} else if (desired.assets.required) {
			additions.push({table: null, key: "assets", value: assets});
		}
	} else if (isTable(config.assets)) {
		// With a directory, the table is already serving files. Settings that
		// change how it does are the user's to choose, so they get a notice.
		const serving = config.assets.directory !== undefined;
		for (const [key, value] of Object.entries(assets)) {
			const changesServing =
				key === "html_handling" || key === "run_worker_first";
			if (config.assets[key] === undefined && !(serving && changesServing)) {
				additions.push({table: "assets", key, value});
			}
		}
		if (
			serving &&
			desired.assets.required &&
			desired.assets.htmlHandling &&
			config.assets.html_handling !== desired.assets.htmlHandling
		) {
			notices.push(
				'assets.html_handling is not "none", so directory reads of .html ' +
					'files over ASSETS are unreliable. With "none", Cloudflare no ' +
					"longer serves index.html at / or about.html at /about; those " +
					"requests go to the worker",
			);
		}
		if (
			serving &&
			desired.assets.required &&
			config.assets.run_worker_first === undefined
		) {
			notices.push(
				"assets.run_worker_first is not set, so Cloudflare serves static " +
					"files without running the worker, and middleware such as " +
					"authentication does not apply to them. Set it to true to run " +
					"the worker first, or to false to keep this",
			);
		}
	} else {
		notices.push(`assets is not a table; this build needs ${assetsText}`);
	}

	return {additions, notices};
}

/**
 * Whether `contents` means exactly what `original` does plus `additions`.
 */
function matchesAdditions(
	original: string,
	contents: string,
	additions: Addition[],
	parse: (raw: string) => ConfigObject,
): boolean {
	const expected = parse(original);
	// Parsers differ in the prototype they give tables, and the comparison is
	// strict about it.
	const createTable = (entries: object) =>
		Object.assign(Object.create(Object.getPrototypeOf(expected)), entries);
	for (const {table, key, value} of additions) {
		const target = table ? (expected[table] as ConfigObject) : expected;
		target[key] = isTable(value) ? createTable(value) : value;
	}

	try {
		return isDeepStrictEqual(parse(contents), expected);
	} catch (_err) {
		// The edit broke the syntax.
		return false;
	}
}

function detectEOL(raw: string): string {
	return raw.includes("\r\n") ? "\r\n" : "\n";
}

// ============================================================================
// TOML
// ============================================================================

/**
 * Insert lines at the last position `accepts` approves of. Trying positions
 * against the real parser finds the end of a table without having to recognise
 * headers, dotted keys or multi-line strings in the text. With `blankAfter`,
 * a blank line keeps the insertion apart from text that would follow directly.
 */
function insertLines(
	raw: string,
	additions: string[],
	accepts: (contents: string) => boolean,
	{blankAfter = false} = {},
): string | null {
	const eol = detectEOL(raw);
	const lines = raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];

	const insertAt = (index: number) => {
		let before = lines.slice(0, index).join("");
		if (before !== "" && !before.endsWith("\n")) {
			before += eol;
		}
		const crowded = blankAfter && (lines[index] ?? "").trim() !== "";
		return (
			before +
			additions.map((line) => line + eol).join("") +
			(crowded ? eol : "") +
			lines.slice(index).join("")
		);
	};

	for (let index = lines.length; index >= 0; index--) {
		const contents = insertAt(index);
		if (!accepts(contents)) {
			continue;
		}

		// Prefer to follow the previous key directly: step back over the
		// comment that introduces the next table, and the blank lines before it.
		let preferred = index;
		if (index < lines.length) {
			while (preferred > 0 && /^\s*#/.test(lines[preferred - 1])) {
				preferred--;
			}
		}
		while (preferred > 0 && lines[preferred - 1].trim() === "") {
			preferred--;
		}
		const tidy = insertAt(preferred);
		return accepts(tidy) ? tidy : contents;
	}

	return null;
}

function editTOML(raw: string, additions: Addition[]): string | null {
	const eol = detectEOL(raw);
	const topLevel = additions.filter((a) => !a.table && !isTable(a.value));
	const tables = additions.filter((a) => !a.table && isTable(a.value));
	const nested = additions.filter((a) => a.table);
	let contents: string | null = raw;

	if (topLevel.length > 0) {
		contents = insertLines(
			raw,
			topLevel.map((a) => describe(a, "toml")),
			(edited) => matchesAdditions(raw, edited, topLevel, TOML.parse),
			{blankAfter: true},
		);
		if (contents === null) {
			return null;
		}
	}

	if (nested.length > 0) {
		const before = contents;
		const accepts = (edited: string) =>
			matchesAdditions(before, edited, nested, TOML.parse);
		const plain = nested.map((a) => `${a.key} = ${JSON.stringify(a.value)}`);
		// In the [assets] table, or as `assets.key` where the file has only
		// dotted keys. Neither fits an inline table, which can't be extended.
		contents =
			insertLines(before, plain, accepts) ??
			insertLines(
				before,
				plain.map((line, i) => `${nested[i].table}.${line}`),
				accepts,
			);
		if (contents === null) {
			return null;
		}
	}

	for (const {key, value} of tables) {
		if (contents !== "" && !contents.endsWith("\n")) {
			contents += eol;
		}
		if (contents !== "" && !/\n\r?\n$/.test(contents)) {
			contents += eol;
		}
		contents +=
			[`[${key}]`, ...formatEntries(value as AssetsTable, " = "), ""].join(eol);
	}

	return contents;
}

export function scaffoldTOML(desired: WranglerDesired, name: string): string {
	return [
		`name = ${JSON.stringify(name)}`,
		`main = ${JSON.stringify(desired.main)}`,
		`compatibility_date = ${JSON.stringify(desired.compatibilityDate)}`,
		`compatibility_flags = ${JSON.stringify(desired.compatibilityFlags)}`,
		"",
		"[assets]",
		...formatEntries(assetsSettings(desired), " = "),
		"",
	].join("\n");
}

// ============================================================================
// JSON / JSONC
// ============================================================================

// Wrangler reads wrangler.json and wrangler.jsonc with the same parser, so
// comments and trailing commas are fine in both.
const JSONC_OPTIONS: JSONC.ParseOptions = {allowTrailingComma: true};

function parseJsonc(raw: string): ConfigObject {
	const errors: JSONC.ParseError[] = [];
	const config = JSONC.parse(raw, errors, JSONC_OPTIONS);
	if (errors.length > 0) {
		const {error, offset} = errors[0];
		const line = raw.slice(0, offset).split("\n").length;
		throw new Error(`${JSONC.printParseErrorCode(error)} at line ${line}`);
	}
	if (!isTable(config)) {
		throw new Error("the top level is not an object");
	}
	return config;
}

/** The whitespace that starts the line containing `offset`. */
function indentAt(raw: string, offset: number): string {
	const lineStart = raw.lastIndexOf("\n", offset - 1) + 1;
	return /^[ \t]*/.exec(raw.slice(lineStart, offset))![0];
}

/**
 * Add properties to the end of an object. jsonc-parser's own modify() puts
 * them before a comment that trails the last property, which hands the comment
 * to the new property.
 */
function insertProperties(
	raw: string,
	object: JSONC.Node,
	additions: Addition[],
	indentUnit: string,
): string {
	const eol = detectEOL(raw);
	const print = ({key, value}: Addition, indent: string | null) => {
		const text = indent !== null && isTable(value)
			? JSON.stringify(value, null, indentUnit).replace(/\n/g, eol + indent)
			: JSON.stringify(value);
		return `${JSON.stringify(key)}: ${text}`;
	};

	const last = object.children?.at(-1);
	if (!last) {
		const close = object.offset + object.length - 1;
		const outer = indentAt(raw, object.offset);
		const indent = outer + indentUnit;
		return (
			raw.slice(0, close).trimEnd() +
			additions.map((a) => eol + indent + print(a, indent)).join(",") +
			eol +
			outer +
			raw.slice(close)
		);
	}

	// Find where the last property ends, with its comma and trailing comments.
	const lastEnd = last.offset + last.length;
	const scanner = JSONC.createScanner(raw);
	scanner.setPosition(lastEnd);
	let position = lastEnd;
	let hasComma = false;
	let sameLine = true;
	let afterLineComment = false;
	for (;;) {
		const token = scanner.scan();
		const end = scanner.getTokenOffset() + scanner.getTokenLength();
		if (token === JSONC.SyntaxKind.CommaToken) {
			hasComma = true;
			sameLine = true;
			afterLineComment = false;
			position = end;
		} else if (token === JSONC.SyntaxKind.LineBreakTrivia) {
			sameLine = false;
		} else if (
			token === JSONC.SyntaxKind.LineCommentTrivia ||
			token === JSONC.SyntaxKind.BlockCommentTrivia
		) {
			if (sameLine) {
				position = end;
				afterLineComment = token === JSONC.SyntaxKind.LineCommentTrivia;
			}
		} else if (token !== JSONC.SyntaxKind.Trivia) {
			break;
		}
	}

	const indent = indentAt(raw, last.offset);
	const startsLine =
		raw.slice(0, last.offset).endsWith("\n" + indent) || afterLineComment;
	const separator = startsLine ? eol + indent : " ";
	return (
		raw.slice(0, lastEnd) +
		(hasComma ? "" : ",") +
		raw.slice(lastEnd, position) +
		additions
			.map((a) => separator + print(a, startsLine ? indent : null))
			.join(",") +
		(hasComma ? "," : "") +
		raw.slice(position)
	);
}

function editJsonc(raw: string, additions: Addition[]): string | null {
	const {children} = JSONC.parseTree(raw, [], JSONC_OPTIONS) ?? {};
	const firstProperty = children?.[0];
	const indentUnit =
		(firstProperty && indentAt(raw, firstProperty.offset)) || "  ";

	let contents = raw;
	for (const table of ["assets", null] as const) {
		const group = additions.filter((a) => a.table === table);
		if (group.length === 0) {
			continue;
		}
		const root = JSONC.parseTree(contents, [], JSONC_OPTIONS);
		const object =
			root && (table ? JSONC.findNodeAtLocation(root, [table]) : root);
		if (object?.type !== "object") {
			return null;
		}
		contents = insertProperties(contents, object, group, indentUnit);
	}
	return contents;
}

// ============================================================================
// SYNC
// ============================================================================

const FORMATS = {
	toml: {parse: TOML.parse as (raw: string) => ConfigObject, edit: editTOML},
	json: {parse: parseJsonc, edit: editJsonc},
};

/**
 * Find the config wrangler would read for a project. Like wrangler, look for
 * each name in the directory and all its parents before trying the next name,
 * so a wrangler.json in a parent beats a wrangler.toml in the project.
 */
export function findWranglerConfig(projectRoot: string): string | null {
	for (const name of ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]) {
		let dir = resolve(projectRoot);
		for (;;) {
			const path = join(dir, name);
			if (FS.statSync(path, {throwIfNoEntry: false})?.isFile()) {
				return path;
			}
			const parent = dirname(dir);
			if (parent === dir) {
				break;
			}
			dir = parent;
		}
	}
	return null;
}

function workerName(projectRoot: string): string {
	let name = "shovel-app";
	try {
		const pkg = JSON.parse(
			FS.readFileSync(join(projectRoot, "package.json"), "utf8"),
		);
		if (typeof pkg.name === "string" && pkg.name.length > 0) {
			name = pkg.name;
		}
	} catch (error) {
		// package.json is optional here; the fallback name is fine.
		logger.debug("no package.json name for worker name", {error});
	}
	// Worker names: lowercase alphanumerics and dashes.
	const sanitized = name
		.toLowerCase()
		.replace(/^@/, "")
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return sanitized || "shovel-app";
}

function isInside(directory: string, path: string): boolean {
	const fromDirectory = relative(directory, path);
	return !isAbsolute(fromDirectory) && fromDirectory.split(sep)[0] !== "..";
}

/**
 * Replace a file's contents in one step, so that a write that fails partway
 * leaves the original as it was.
 */
function replaceFile(path: string, contents: string): void {
	const temporary = `${path}.${process.pid}.tmp`;
	const {mode} = FS.statSync(path);
	try {
		FS.writeFileSync(temporary, contents, {flag: "wx", mode});
		FS.chmodSync(temporary, mode);
		FS.renameSync(temporary, path);
	} catch (error) {
		FS.rmSync(temporary, {force: true});
		throw error;
	}
}

/**
 * Compare the project's wrangler config with what the build requires.
 * Returns the additions (and notices for user-set values we won't touch);
 * with `save`, missing keys are written — existing values are never changed.
 */
export function syncWranglerConfig(
	{projectRoot, configPath = findWranglerConfig(projectRoot), desired, save}: {
		projectRoot: string;

		/** From findWranglerConfig(); null when the project has no config */
		configPath?: string | null;
		desired: WranglerDesired;
		save: boolean;
	},
): WranglerSyncResult {
	if (configPath === null) {
		const scaffoldPath = join(projectRoot, "wrangler.toml");
		const contents = scaffoldTOML(desired, workerName(projectRoot));
		// Not a config, but something: a link to a missing file, or a directory
		const taken = FS.lstatSync(scaffoldPath, {throwIfNoEntry: false});
		if (save && !taken) {
			FS.writeFileSync(scaffoldPath, contents, {flag: "wx"});
		}
		return {
			path: scaffoldPath,
			created: true,
			wrote: save && !taken,
			blocked: taken
				? taken.isSymbolicLink()
					? "it is a link to a file that does not exist"
					: "it is not a file"
				: null,
			actions: [{kind: "add", description: "create wrangler.toml"}],
			contents,
		};
	}

	const result: WranglerSyncResult = {
		path: configPath,
		created: false,
		wrote: false,
		blocked: null,
		actions: [],
		contents: null,
	};
	const format = configPath.endsWith(".toml") ? "toml" : "json";
	const {parse, edit} = FORMATS[format];

	// Wrangler ignores a byte order mark, but the parsers don't.
	const file = FS.readFileSync(configPath, "utf8");
	const bom = file.startsWith("\uFEFF") ? "\uFEFF" : "";
	const raw = file.slice(bom.length);

	let config: ConfigObject;
	try {
		config = parse(raw);
	} catch (error) {
		const reason = (error as Error).message.split("\n")[0];
		const {additions} = planAdditions({}, desired);
		result.blocked = `it could not be parsed: ${reason}`;
		result.actions.push({
			kind: "notice",
			description:
				`the file could not be parsed (${reason}), so it was not checked. ` +
				`This build needs: ${additions.map((a) => describe(a, format)).join("; ")}`,
		});
		return result;
	}

	const {additions, notices} = planAdditions(config, desired);
	for (const addition of additions) {
		result.actions.push({kind: "add", description: describe(addition, format)});
	}
	for (const description of notices) {
		result.actions.push({kind: "notice", description});
	}
	if (additions.length === 0) {
		return result;
	}

	// The file itself can be elsewhere when the config is a symlink
	const realPath = FS.realpathSync(configPath);
	if (
		dirname(configPath) !== resolve(projectRoot) ||
		!isInside(FS.realpathSync(projectRoot), realPath)
	) {
		result.blocked = "it is outside this project";
		return result;
	}

	const contents = edit(raw, additions);
	if (contents === null || !matchesAdditions(raw, contents, additions, parse)) {
		result.blocked = "its layout can't be extended safely";
		return result;
	}

	result.contents = bom + contents;
	if (save) {
		replaceFile(realPath, result.contents);
		result.wrote = true;
	}
	return result;
}
