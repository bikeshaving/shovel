import * as FS from "fs/promises";
import * as OS from "os";
import {join} from "path";

import {configure, reset} from "@logtape/logtape";
import {describe, expect, test} from "bun:test";
import * as JSONC from "jsonc-parser";
import * as TOML from "smol-toml";

import {buildCommand} from "../src/commands/build.js";
import {
	computeDesired,
	findWranglerConfig,
	scaffoldTOML,
	syncWranglerConfig,
	usesAssetsDirectory,
	type WranglerDesired,
} from "../src/utils/wrangler.js";
// @ts-expect-error -- plain JavaScript without type declarations
import {copyFixtureToTemp} from "./utils.js";

const CF_DIRECTORIES_MODULE = "@b9g/platform-cloudflare/directories";
const PLATFORM_DEFAULTS = {
	public: {module: CF_DIRECTORIES_MODULE, export: "CloudflareAssetsDirectory"},
};

function desired(assetsDirectory = true): WranglerDesired {
	return computeDesired({
		configDir: "/proj",
		outDir: "/proj/dist",
		assetsDirectory,
	});
}

async function tempProject(
	files: Record<string, string>,
): Promise<{
	dir: string;
	read: (name: string) => Promise<string>;
	cleanup: () => Promise<void>;
}> {
	const dir = join(
		OS.tmpdir(),
		`shovel-wrangler-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	await FS.mkdir(dir, {recursive: true});
	for (const [name, contents] of Object.entries(files)) {
		await FS.writeFile(join(dir, name), contents);
	}
	return {
		dir,
		read: (name: string) => FS.readFile(join(dir, name), "utf8"),
		cleanup: () => FS.rm(dir, {recursive: true, force: true}),
	};
}

describe("usesAssetsDirectory", () => {
	test("true under platform defaults alone", () => {
		expect(usesAssetsDirectory(PLATFORM_DEFAULTS, {})).toBe(true);
	});

	test("false when the user overrides public with another module", () => {
		// A user module without an export means that module's default export,
		// not the platform default's named export.
		expect(
			usesAssetsDirectory(PLATFORM_DEFAULTS, {
				public: {module: "@b9g/filesystem/node-fs"},
			}),
		).toBe(false);
	});

	test("true when any user directory targets CloudflareAssetsDirectory", () => {
		expect(
			usesAssetsDirectory(
				{},
				{
					content: {
						module: CF_DIRECTORIES_MODULE,
						export: "CloudflareAssetsDirectory",
					},
				},
			),
		).toBe(true);
	});
});

describe("computeDesired", () => {
	test("paths are project-relative with forward slashes", () => {
		const d = desired();
		expect(d.main).toBe("dist/server/worker.js");
		expect(d.assets.directory).toBe("dist/public/");
		expect(d.assets.htmlHandling).toBe("none");
	});

	test("html_handling not required without an assets directory", () => {
		expect(desired(false).assets.htmlHandling).toBe(null);
	});
});

describe("syncWranglerConfig: no config file", () => {
	test("reports a scaffold without writing when save is off", async () => {
		const project = await tempProject({
			"package.json": JSON.stringify({name: "@me/My App!"}),
		});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: false,
			});
			expect(result.created).toBe(true);
			expect(result.wrote).toBe(false);
			expect(result.contents).toContain('name = "me-my-app"');
			expect(
				await FS.access(join(project.dir, "wrangler.toml"))
					.then(() => true, () => false),
			).toBe(false);
		} finally {
			await project.cleanup();
		}
	});

	test("writes a complete scaffold with save", async () => {
		const project = await tempProject({
			"package.json": JSON.stringify({name: "blog"}),
		});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(result.wrote).toBe(true);
			const written = await project.read("wrangler.toml");
			expect(written).toBe(scaffoldTOML(desired(), "blog"));
			expect(written).toContain('main = "dist/server/worker.js"');
			expect(written).toContain('compatibility_flags = ["nodejs_compat"]');
			expect(written).toContain("[assets]");
			expect(written).toContain('html_handling = "none"');
		} finally {
			await project.cleanup();
		}
	});
});

describe("syncWranglerConfig: wrangler.toml", () => {
	test("fills missing keys and leaves existing lines untouched", async () => {
		const original = [
			`name = "my-worker"`,
			`main = "dist/server/worker.js"`,
			"",
			"[vars]",
			`FOO = "bar"`,
			"",
			"[assets]",
			`directory = "dist/public/"`,
			"",
		].join("\n");
		const project = await tempProject({"wrangler.toml": original});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(result.wrote).toBe(true);
			const written = await project.read("wrangler.toml");

			// Every original line survives verbatim.
			for (const line of original.split("\n")) {
				expect(written).toContain(line);
			}
			// Top-level additions land before the first table.
			const compatIndex = written.indexOf("compatibility_date");
			expect(compatIndex).toBeGreaterThan(-1);
			expect(compatIndex).toBeLessThan(written.indexOf("[vars]"));
			// [assets] additions land inside [assets], and [vars] stays clean.
			const varsSection = written.slice(
				written.indexOf("[vars]"),
				written.indexOf("[assets]"),
			);
			expect(varsSection).not.toContain("binding");
			const assetsSection = written.slice(written.indexOf("[assets]"));
			expect(assetsSection).toContain(`binding = "ASSETS"`);
			// How its files are served is left to the user, with a notice.
			expect(assetsSection).not.toContain("html_handling");
			expect(assetsSection).not.toContain("run_worker_first");
			expect(descriptions(result, "notice").join("\n")).toMatch(
				/html_handling[^]*run_worker_first/,
			);
			// main already existed; it is not duplicated.
			expect(written.split("main =").length).toBe(2);
		} finally {
			await project.cleanup();
		}
	});

	test("appends an [assets] table when absent", async () => {
		const project = await tempProject({
			"wrangler.toml": `name = "w"\nmain = "dist/server/worker.js"\ncompatibility_date = "2025-01-01"\ncompatibility_flags = ["nodejs_compat"]\n`,
		});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(result.wrote).toBe(true);
			const written = await project.read("wrangler.toml");
			expect(written).toContain(
				`[assets]\ndirectory = "dist/public/"\nbinding = "ASSETS"\nhtml_handling = "none"\nrun_worker_first = true`,
			);
			// The user's compatibility_date is not touched.
			expect(written).toContain(`compatibility_date = "2025-01-01"`);
		} finally {
			await project.cleanup();
		}
	});

	test("never overrides a user-set html_handling; notices instead", async () => {
		const original = `name = "w"\nmain = "dist/server/worker.js"\ncompatibility_date = "2025-01-01"\ncompatibility_flags = ["nodejs_compat"]\n\n[assets]\ndirectory = "dist/public/"\nbinding = "ASSETS"\nhtml_handling = "auto-trailing-slash"\n`;
		const project = await tempProject({"wrangler.toml": original});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(result.wrote).toBe(false);
			expect(await project.read("wrangler.toml")).toBe(original);
			expect(
				result.actions.some(
					(a) => a.kind === "notice" && a.description.includes("html_handling"),
				),
			).toBe(true);
		} finally {
			await project.cleanup();
		}
	});

	test("notices when compatibility_flags lacks nodejs_compat", async () => {
		const project = await tempProject({
			"wrangler.toml": `name = "w"\nmain = "dist/server/worker.js"\ncompatibility_date = "2025-01-01"\ncompatibility_flags = []\n\n[assets]\ndirectory = "dist/public/"\nbinding = "ASSETS"\nhtml_handling = "none"\n`,
		});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(
				result.actions.some(
					(a) => a.kind === "notice" && a.description.includes("nodejs_compat"),
				),
			).toBe(true);
		} finally {
			await project.cleanup();
		}
	});
});

describe("syncWranglerConfig: wrangler.json / wrangler.jsonc", () => {
	test("fills missing keys in wrangler.json", async () => {
		const project = await tempProject({
			"wrangler.json": JSON.stringify({
				name: "w",
				vars: {FOO: "bar"},
			}, null, "\t"),
		});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(result.wrote).toBe(true);
			const written = JSON.parse(await project.read("wrangler.json"));
			expect(written.name).toBe("w");
			expect(written.vars).toEqual({FOO: "bar"});
			expect(written.main).toBe("dist/server/worker.js");
			expect(written.assets).toEqual({
				directory: "dist/public/",
				binding: "ASSETS",
				html_handling: "none",
				run_worker_first: true,
			});
			// Indentation style is preserved.
			expect(await project.read("wrangler.json")).toContain("\n\t");
		} finally {
			await project.cleanup();
		}
	});

	test("a fully configured file yields no actions", async () => {
		const project = await tempProject({
			"wrangler.json": JSON.stringify({
				name: "w",
				main: "dist/server/worker.js",
				compatibility_date: "2025-01-01",
				compatibility_flags: ["nodejs_compat"],
				assets: {
					directory: "dist/public/",
					binding: "ASSETS",
					html_handling: "none",
					run_worker_first: true,
				},
			}),
		});
		try {
			const result = syncWranglerConfig({
				projectRoot: project.dir,
				desired: desired(),
				save: true,
			});
			expect(result.wrote).toBe(false);
			expect(result.actions).toEqual([]);
		} finally {
			await project.cleanup();
		}
	});
});

/** Save over a single config file and return the result with the new text. */
async function saveOver(
	name: string,
	original: string,
	wanted = desired(),
): Promise<{result: ReturnType<typeof syncWranglerConfig>; written: string}> {
	const project = await tempProject({[name]: original});
	try {
		const options = {projectRoot: project.dir, desired: wanted, save: true};
		const result = syncWranglerConfig(options);
		const written = await project.read(name);
		if (result.wrote) {
			// A second run always finds nothing left to do.
			const again = syncWranglerConfig(options);
			expect(again.wrote).toBe(false);
			expect(again.actions.filter((a) => a.kind === "add")).toEqual([]);
			expect(await project.read(name)).toBe(written);
		} else {
			expect(written).toBe(original);
		}
		return {result, written};
	} finally {
		await project.cleanup();
	}
}

function descriptions(
	result: ReturnType<typeof syncWranglerConfig>,
	kind: "add" | "notice",
): string[] {
	return result.actions
		.filter((a) => a.kind === kind)
		.map((a) => a.description);
}

const BASE = {
	name: "w",
	main: "dist/server/worker.js",
	compatibility_date: "2025-01-01",
	compatibility_flags: ["nodejs_compat"],
};
const BASE_TOML = `name = "w"
main = "dist/server/worker.js"
compatibility_date = "2025-01-01"
compatibility_flags = ["nodejs_compat"]
`;
const ASSETS = {
	directory: "dist/public/",
	binding: "ASSETS",
	html_handling: "none",
	run_worker_first: true,
};

describe("wrangler.toml syntax", () => {
	test("extends dotted assets keys instead of adding a second table", async () => {
		const {result, written} = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}assets.binding = "ASSETS"\n\n[vars]\nFOO = "bar"\n`,
		);
		expect(result.wrote).toBe(true);
		expect(TOML.parse(written)).toEqual({
			...BASE,
			assets: ASSETS,
			vars: {FOO: "bar"},
		});
		expect(written).not.toContain("[assets]");
	});

	test("recognises quoted keys and headers", async () => {
		const {result, written} = await saveOver(
			"wrangler.toml",
			`name = "w"\n"main" = "mine.js"\n'compatibility_date' = "2025-01-01"\ncompatibility_flags = ["nodejs_compat"]\n\n[ "assets" ]\n"binding" = "STATIC"\n`,
		);
		expect(result.wrote).toBe(true);
		expect(TOML.parse(written)).toEqual({
			...BASE,
			main: "mine.js",
			assets: {...ASSETS, binding: "STATIC"},
		});
	});

	test("recognises an [assets] header with a trailing comment", async () => {
		const {written} = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}\n[assets] # static files [public]\nbinding = "ASSETS"\n\n# Secrets\n[vars]\nFOO = "bar"\n`,
		);
		expect(written).toBe(
			`${BASE_TOML}\n[assets] # static files [public]\nbinding = "ASSETS"\ndirectory = "dist/public/"\nhtml_handling = "none"\nrun_worker_first = true\n\n# Secrets\n[vars]\nFOO = "bar"\n`,
		);
	});

	test("ignores keys and headers inside multi-line strings", async () => {
		const text = `\n[assets]\nmain = "no"\nbinding = "no"\n`;
		const {result, written} = await saveOver(
			"wrangler.toml",
			`name = "w"\n\n[vars]\nBASIC = """${text}"""\nLITERAL = '''${text}'''\n`,
		);
		expect(result.wrote).toBe(true);
		const config = TOML.parse(written);
		expect(config.main).toBe("dist/server/worker.js");
		expect(config.assets).toEqual(ASSETS);
		expect(config.vars).toEqual({BASIC: text.slice(1), LITERAL: text.slice(1)});
	});

	test("keeps CRLF line endings", async () => {
		const {written} = await saveOver(
			"wrangler.toml",
			`name = "w"\r\n\r\n[assets]\r\nbinding = "ASSETS"\r\n\r\n[vars]\r\nFOO = "bar"\r\n`,
		);
		expect(written.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
		expect(TOML.parse(written)).toMatchObject({
			main: "dist/server/worker.js",
			assets: ASSETS,
			vars: {FOO: "bar"},
		});
	});

	test("keeps a byte order mark, as wrangler accepts one", async () => {
		const {result, written} = await saveOver(
			"wrangler.toml",
			`\uFEFF${BASE_TOML}`,
		);
		expect(result.wrote).toBe(true);
		expect(written.startsWith(`\uFEFFname = "w"`)).toBe(true);
	});

	test("does not take [env.x.assets] for [assets]", async () => {
		const {written} = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}\n[env.staging.assets]\ndirectory = "staging"\n`,
		);
		expect(TOML.parse(written)).toEqual({
			...BASE,
			env: {staging: {assets: {directory: "staging"}}},
			assets: ASSETS,
		});
	});

	test("puts keys after the last key and keeps the blank line", async () => {
		const {written} = await saveOver(
			"wrangler.toml",
			`name = "w"\nmain = "a.js"\n\n# Settings\n[vars]\nFOO = "bar"\n\n[assets]\ndirectory = "d"\nbinding = "A"\nhtml_handling = "none"\n`,
		);
		expect(written).toStartWith(
			`name = "w"\nmain = "a.js"\ncompatibility_date = "2024-09-23"\ncompatibility_flags = ["nodejs_compat"]\n\n# Settings\n[vars]\n`,
		);
	});

	test("separates keys from a table at the top of the file", async () => {
		const {written} = await saveOver("wrangler.toml", `[vars]\nFOO = "bar"\n`);
		expect(written).toContain(`["nodejs_compat"]\n\n[vars]\n`);
	});

	test("handles a last line without a newline", async () => {
		const {written} = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}\n[assets]\ndirectory = "d"`,
		);
		expect(TOML.parse(written).assets).toEqual({
			directory: "d",
			binding: "ASSETS",
		});
	});

	test("lists what an inline assets table lacks without writing", async () => {
		const {result} = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}assets = {directory = "dist/public/"}\n`,
		);
		expect(result.wrote).toBe(false);
		expect(result.contents).toBe(null);
		expect(result.blocked).toBeString();
		expect(
			descriptions(result, "add"),
		).toEqual([`[assets] binding = "ASSETS"`]);
	});

	test("lists the settings when the file does not parse", async () => {
		const {result} = await saveOver("wrangler.toml", "name = \n");
		expect(result.wrote).toBe(false);
		const [notice] = descriptions(result, "notice");
		expect(notice).toContain("could not be parsed");
		expect(notice).toContain(`main = "dist/server/worker.js"`);
		expect(notice).toContain(`binding = "ASSETS"`);
	});

	test("a flag in a comment does not count as set", async () => {
		const {result} = await saveOver(
			"wrangler.toml",
			`name = "w"\ncompatibility_flags = [] # not nodejs_compat\n`,
		);
		expect(descriptions(result, "notice")).toEqual([
			`compatibility_flags should include "nodejs_compat"`,
		]);
	});
});

describe("wrangler.jsonc syntax", () => {
	const REAL = `{
	// See https://developers.cloudflare.com/workers/wrangler/configuration/
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "w", /* the name */
	"vars": {
		"API": "https://example.com/*not a comment*/", // the API
	},
	"assets": {
		"directory": "public" // user's own
	}, // trailing
	// "workers_dev": true,
}
`;

	test("fills in a commented file with trailing commas in place", async () => {
		const {result, written} = await saveOver("wrangler.jsonc", REAL);
		expect(result.wrote).toBe(true);
		expect(written).toBe(
			REAL.replace(
				`"public" // user's own\n`,
				`"public", // user's own\n\t\t"binding": "ASSETS"\n`,
			)
				.replace(
					"}, // trailing\n",
					`}, // trailing\n\t"main": "dist/server/worker.js",\n\t"compatibility_date": "2024-09-23",\n\t"compatibility_flags": ["nodejs_compat"],\n`,
				),
		);
	});

	test("adds an assets object in the file's indentation", async () => {
		const original = `{\n    "name": "w",\n    "list": [1,2,   3]\n}`;
		const {written} = await saveOver("wrangler.json", original);
		expect(written).toStartWith(original.slice(0, -2) + ",\n    ");
		expect(written).toEndWith(
			`    "assets": {\n        "directory": "dist/public/",\n        "binding": "ASSETS",\n        "html_handling": "none",\n        "run_worker_first": true\n    }\n}`,
		);
	});

	for (const [title, original] of Object.entries({
		"an empty object": "{}",
		"an object with only a comment": "{\n\t// todo\n}\n",
		"a single line": `{"name": "w", "assets": {}}`,
		"a single line with a trailing comma": `{"name": "w",}`,
		"a line comment after a one-line object's property": `{"name": "w" // x\n}`,
		"leading commas": `{\n  "name": "w"\n  , "vars": {}\n}`,
		"a comma on its own line": `{\n  "name": "w" // x\n  ,\n}`,
		CRLF: `{\r\n  // c\r\n  "name": "w"\r\n}\r\n`,
	})) {
		test(`fills in ${title}`, async () => {
			const {result, written} = await saveOver("wrangler.jsonc", original);
			expect(result.wrote).toBe(true);
			const errors: JSONC.ParseError[] = [];
			const config = JSONC.parse(written, errors, {allowTrailingComma: true});
			expect(errors).toEqual([]);
			expect(config).toMatchObject({
				main: "dist/server/worker.js",
				assets: ASSETS,
			});
			if (original.includes("\r\n")) {
				expect(written.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
			}
		});
	}

	test("lists the settings when the file does not parse", async () => {
		const {result} = await saveOver("wrangler.jsonc", `{\n"name": \n}`);
		const [notice] = descriptions(result, "notice");
		expect(notice).toContain("could not be parsed (ValueExpected at line 3)");
		expect(notice).toContain(`main: "dist/server/worker.js"`);
	});

	test("leaves null and non-object assets alone", async () => {
		const {result, written} = await saveOver(
			"wrangler.json",
			JSON.stringify({name: "w", main: null, assets: "public"}),
		);
		expect(JSON.parse(written)).toMatchObject({main: null, assets: "public"});
		expect(descriptions(result, "notice")[0]).toContain("not a table");
	});
});

describe("settings that don't apply", () => {
	test("no assets table for a build without assets", async () => {
		const wanted = computeDesired({
			configDir: "/proj",
			outDir: "/proj/dist",
			assetsDirectory: true,
			assetsRequired: false,
		});
		const bare = await saveOver("wrangler.toml", BASE_TOML, wanted);
		expect(bare.result.actions).toEqual([]);

		// An assets table the user wrote is still completed.
		const partial = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}\n[assets]\ndirectory = "d"\n`,
			wanted,
		);
		expect(TOML.parse(partial.written).assets).toEqual({
			directory: "d",
			binding: "ASSETS",
		});
	});

	test("no assets next to site, which wrangler rejects", async () => {
		const {result} = await saveOver(
			"wrangler.toml",
			`${BASE_TOML}\n[site]\nbucket = "./dist/public"\n`,
		);
		expect(result.wrote).toBe(false);
		expect(descriptions(result, "notice")[0]).toContain("Workers Sites");
	});

	test("no main or assets in a Pages config, which wrangler rejects", async () => {
		const {written} = await saveOver(
			"wrangler.toml",
			`name = "w"\npages_build_output_dir = "dist"\n`,
		);
		expect(TOML.parse(written)).toEqual({
			name: "w",
			pages_build_output_dir: "dist",
			compatibility_date: "2024-09-23",
			compatibility_flags: ["nodejs_compat"],
		});
	});
});

describe("findWranglerConfig", () => {
	test("tries json, then jsonc, then toml, like wrangler", async () => {
		const project = await tempProject({
			"wrangler.json": "{}",
			"wrangler.jsonc": "{}",
			"wrangler.toml": "",
		});
		try {
			for (const name of ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]) {
				expect(findWranglerConfig(project.dir)).toBe(join(project.dir, name));
				await FS.rm(join(project.dir, name));
			}
			expect(findWranglerConfig(project.dir)).toBe(null);
		} finally {
			await project.cleanup();
		}
	});

	test("a parent's wrangler.json beats the project's toml, but isn't edited", async () => {
		const parent = await tempProject({"wrangler.json": `{"name": "root"}`});
		try {
			const projectRoot = join(parent.dir, "app");
			await FS.mkdir(projectRoot);
			await FS.writeFile(join(projectRoot, "wrangler.toml"), BASE_TOML);
			const result = syncWranglerConfig({
				projectRoot,
				desired: desired(),
				save: true,
			});
			expect(result.path).toBe(join(parent.dir, "wrangler.json"));
			expect(result.wrote).toBe(false);
			expect(result.blocked).toContain("outside this project");
			expect(descriptions(result, "add")).toHaveLength(4);
			expect(await parent.read("wrangler.json")).toBe(`{"name": "root"}`);
		} finally {
			await parent.cleanup();
		}
	});
});

describe("buildCommand --save", () => {
	/** Run the real command inside a fixture and collect its log messages. */
	async function build(
		dir: string,
		options: Parameters<typeof buildCommand>[1],
	): Promise<string[]> {
		const messages: string[] = [];
		// eslint-disable-next-line no-restricted-properties -- the command builds into cwd
		const cwd = process.cwd();
		await configure({
			reset: true,
			sinks: {
				memory: (record) => {
					messages.push(record.message.join(""));
				},
			},
			loggers: [
				{category: ["logtape", "meta"], sinks: []},
				{category: ["shovel"], lowestLevel: "info", sinks: ["memory"]},
			],
		});
		process.chdir(dir);
		try {
			await buildCommand(join(dir, "src", "app.js"), options, {} as any);
		} finally {
			process.chdir(cwd);
			await reset();
		}
		return messages;
	}

	test(
		"completes the config once, then changes nothing",
		async () => {
			const fixture = await copyFixtureToTemp("cloudflare-assets");
			try {
				const path = join(fixture.dir, "wrangler.toml");
				const original = `name = "w"\nassets.binding = "ASSETS"\n\n[vars]\nmain = "x"\n`;
				await FS.writeFile(path, original);

				// Without --save the file is only reported on.
				const reported = await build(fixture.dir, {platform: "cloudflare"});
				expect(reported.join("\n")).toContain("(--save to apply)");
				expect(await FS.readFile(path, "utf8")).toBe(original);

				await build(fixture.dir, {platform: "cloudflare", save: true});
				const written = await FS.readFile(path, "utf8");
				expect(TOML.parse(written)).toEqual({
					name: "w",
					main: "dist/server/worker.js",
					compatibility_date: "2024-09-23",
					compatibility_flags: ["nodejs_compat"],
					assets: ASSETS,
					vars: {main: "x"},
				});

				const second = await build(fixture.dir, {
					platform: "cloudflare",
					save: true,
				});
				expect(second.join("\n")).not.toContain("wrangler");
				expect(await FS.readFile(path, "utf8")).toBe(written);
			} finally {
				await fixture.cleanup();
			}
		},
		30_000,
	);

	test(
		"is quiet about assets for a worker that has none",
		async () => {
			const fixture = await copyFixtureToTemp("cloudflare-basic");
			try {
				await FS.writeFile(join(fixture.dir, "wrangler.toml"), BASE_TOML);
				const messages = await build(fixture.dir, {platform: "cloudflare"});
				expect(messages.join("\n")).not.toContain("wrangler");
			} finally {
				await fixture.cleanup();
			}
		},
		30_000,
	);

	test(
		"says --save does nothing on another platform",
		async () => {
			const fixture = await copyFixtureToTemp("cloudflare-basic");
			try {
				const messages = await build(fixture.dir, {
					platform: "node",
					save: true,
				});
				expect(messages.join("\n")).toContain("--save only applies");
				expect(findWranglerConfig(fixture.dir)).toBe(null);
			} finally {
				await fixture.cleanup();
			}
		},
		30_000,
	);
});

describe("how static files are served", () => {
	const table = (extra: string) =>
		`${BASE_TOML}\n[assets]\ndirectory = "d"\nbinding = "ASSETS"\n${extra}`;

	test("a table already serving files gets notices, not edits", async () => {
		const {result} = await saveOver("wrangler.toml", table(""));
		expect(result.wrote).toBe(false);
		const [html, workerFirst] = descriptions(result, "notice");
		expect(html).toContain("index.html at /");
		expect(workerFirst).toContain("authentication does not apply");
	});

	test("run_worker_first is the user's choice once it is set", async () => {
		for (const value of ["true", "false", `["/private/*"]`]) {
			const {result} = await saveOver(
				"wrangler.toml",
				table(`html_handling = "none"\nrun_worker_first = ${value}\n`),
			);
			expect(result.actions).toEqual([]);
		}
	});
});

describe("writing the file", () => {
	const save = (dir: string) =>
		syncWranglerConfig({projectRoot: dir, desired: desired(), save: true});

	test("doesn't write through a link that leads out of the project", async () => {
		const outside = await tempProject({"shared.toml": `name = "shared"\n`});
		const project = await tempProject({});
		try {
			const link = join(project.dir, "wrangler.toml");
			await FS.symlink(join(outside.dir, "shared.toml"), link);
			const result = save(project.dir);
			expect(result.wrote).toBe(false);
			expect(result.blocked).toContain("outside this project");
			expect(await outside.read("shared.toml")).toBe(`name = "shared"\n`);

			await FS.rm(link);
			await FS.symlink(join(outside.dir, "missing.toml"), link);
			const dangling = save(project.dir);
			expect(dangling.wrote).toBe(false);
			expect(dangling.blocked).toContain("does not exist");
			expect(await FS.readdir(outside.dir)).toEqual(["shared.toml"]);
		} finally {
			await project.cleanup();
			await outside.cleanup();
		}
	});

	test("edits the target of a link inside the project, and keeps the link", async () => {
		const project = await tempProject({"real.toml": `name = "w"\n`});
		try {
			const link = join(project.dir, "wrangler.toml");
			await FS.symlink("real.toml", link);
			expect(save(project.dir).wrote).toBe(true);
			expect((await FS.lstat(link)).isSymbolicLink()).toBe(true);
			expect(await project.read("real.toml")).toContain("[assets]");
		} finally {
			await project.cleanup();
		}
	});

	test("replaces the file whole, keeping its mode and leaving nothing behind", async () => {
		const project = await tempProject({"wrangler.toml": `name = "w"\n`});
		try {
			const path = join(project.dir, "wrangler.toml");
			await FS.chmod(path, 0o600);
			const {ino} = await FS.stat(path);
			expect(save(project.dir).wrote).toBe(true);
			const after = await FS.stat(path);
			expect(after.mode & 0o777).toBe(0o600);
			expect(after.ino).not.toBe(ino);
			expect(await FS.readdir(project.dir)).toEqual(["wrangler.toml"]);
		} finally {
			await project.cleanup();
		}
	});
});
