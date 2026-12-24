import b9g from "@b9g/eslint-config";

export default [
	...b9g,
	{
		ignores: [
			"**/.wrangler/**",
			"examples/tfb/**",
			"packages/shovel-wpt/wpt/**",
			"packages/shovel-wpt/test/fixtures/**",
			"test/fixtures/asset-import-types/asset-imports.d.ts", // TypeScript 7.1+ syntax
		],
	},
	{
		languageOptions: {
			globals: {
				__dirname: "readonly",
				__filename: "readonly",
				global: "readonly",
			},
		},
		rules: {
			"no-restricted-properties": [
				"error",
				{
					object: "process",
					property: "env",
					message:
						"Do not use process.env directly. Use import.meta.env or loadConfig() instead.",
				},
				{
					object: "process",
					property: "cwd",
					message:
						"Do not use process.cwd(). Use findProjectRoot() from src/utils/project.ts instead.",
				},
			],
			"no-restricted-globals": [
				"error",
				{
					name: "__dirname",
					message:
						"Do not use __dirname. Use import.meta.url with URL/fileURLToPath instead.",
				},
				{
					name: "__filename",
					message: "Do not use __filename. Use import.meta.url instead.",
				},
				{
					name: "require",
					message: "Do not use require(). Use ES module imports instead.",
				},
			],
			"no-restricted-syntax": [
				"error",
				{
					selector: "ImportExpression[source.type!='Literal']",
					message:
						"Dynamic import with variable is not allowed. esbuild cannot analyze variable imports.",
				},
			],
		},
	},
	{
		files: ["**/*"],
		ignores: ["website/**", "packages/admin/**", "examples/**"],
		rules: {"crank/require-cleanup-for-timers": "off"},
	},
	{
		// The rule reads the "IDB" of IDBDatabase and its siblings as "Id" + "B"
		files: ["packages/indexeddb/**", "packages/shovel-wpt/src/**"],
		rules: {"acrocase/acrocase": "off"},
	},
	{
		// Its second line is also a shell command, where the space would matter
		files: ["bin/create.ts"],
		rules: {"@stylistic/spaced-comment": "off"},
	},
];
