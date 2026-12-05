// Types `import url from "./file" with {type: "asset", assetBase: "/assets/"}`
// as a URL string. Requires TypeScript 7.1+: older compilers reject this
// syntax, which is why this fixture is excluded from the repo's own typecheck
// and lint.
declare module "*" with {type: "asset"} {
	const url: string;
	export default url;
}
