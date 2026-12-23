import {test, expect, describe} from "bun:test";
import * as ESBuild from "esbuild";
import WebPlatform from "../src/index.js";
import * as platform from "../src/platform.js";
import packageJSON from "../package.json" with {type: "json"};

describe("web platform", () => {
	test("the class and the module agree", () => {
		const instance = new WebPlatform();
		expect(instance.name).toBe("web");
		expect(platform.name).toBe("web");
		expect(instance.getEntryPoints("./app.js", "production")).toEqual(
			platform.getEntryPoints("./app.js", "production"),
		);
		expect(instance.getESBuildConfig()).toEqual(platform.getESBuildConfig());
		expect(instance.getDefaults()).toEqual(platform.getDefaults());
	});

	test("the entry loads the app synchronously", () => {
		const {worker} = platform.getEntryPoints('./a"b.js', "production");
		expect(worker).toContain('require("./a\\"b.js")');
		expect(worker).toContain("development: false");
		expect(worker).not.toMatch(/\bawait\b/);
		expect(platform.getEntryPoints("./app.js", "development").worker).toContain(
			"development: true",
		);
	});

	test("the entry only imports what the project can resolve", () => {
		const {worker} = platform.getEntryPoints("./app.js", "production");
		const imports = [...worker.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
		expect(imports.sort()).toEqual([
			"@b9g/platform-web/runtime",
			"shovel:assets",
			"shovel:config",
		]);
	});

	test("esbuild accepts the define values", async () => {
		const {define, format} = platform.getESBuildConfig();
		const {code} = await ESBuild.transform(
			"console.log(process.env.PORT, import.meta.env.X)",
			{define, format},
		);
		expect(code).not.toContain("process.env");
		expect(code).not.toContain("import.meta");
	});

	test("every module the build refers to is exported", () => {
		const {caches, directories} = platform.getDefaults();
		const modules = [
			...Object.values(caches!).map((c) => c.module),
			...Object.values(directories!).map((d) => d.module),
			...Object.values(platform.getESBuildConfig().alias!),
			"@b9g/platform-web/runtime",
			"@b9g/platform-web/platform",
		];
		for (const module of modules) {
			const path = module.replace("@b9g/platform-web", ".");
			expect(Object.keys(packageJSON.exports)).toContain(path);
		}
	});
});
