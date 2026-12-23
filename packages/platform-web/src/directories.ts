/**
 * Read-only access to the build's static assets, as a directory.
 *
 * The generated entry registers the asset manifest, which says what files
 * exist, and stores the files in a cache when the worker is installed. The
 * assets() middleware reads them with self.directories.open("public").
 */

import {getAssetsManifest, type AssetManifest} from "@b9g/assets/manifest";
import {validateName} from "@b9g/filesystem";
import {readAsset} from "./internal/asset-cache.js";

type DirectoryIndex = Map<string, Map<string, "file" | "directory">>;

const indexes = new WeakMap<AssetManifest, DirectoryIndex>();

/** Directory path, with a trailing slash, to the names and kinds in it */
function getIndex(): DirectoryIndex {
	const manifest = getAssetsManifest();
	if (!manifest) return new Map();
	let index = indexes.get(manifest);
	if (index) return index;

	index = new Map();
	for (const entry of Object.values(manifest.assets ?? {})) {
		if (!entry?.url?.startsWith("/") || entry.url.startsWith("//")) continue;
		const names = entry.url.split("/").filter(Boolean);
		let path = "/";
		for (const [i, name] of names.entries()) {
			let children = index.get(path);
			if (!children) index.set(path, (children = new Map()));
			// A name that is both a file and a directory is a directory
			if (i < names.length - 1) {
				children.set(name, "directory");
			} else if (!children.has(name)) {
				children.set(name, "file");
			}
			path += name + "/";
		}
	}
	indexes.set(manifest, index);
	return index;
}

function notFound(name: string): DOMException {
	return new DOMException(
		`A requested file or directory could not be found: ${name}`,
		"NotFoundError",
	);
}

function readOnly(): DOMException {
	return new DOMException("Static assets are read-only", "NotAllowedError");
}

/** A static asset */
export class WebCacheFileHandle implements FileSystemFileHandle {
	readonly kind: "file";
	readonly name: string;
	/** @internal URL path of the asset */
	readonly path: string;

	constructor(path: string, name: string) {
		this.kind = "file";
		this.path = path;
		this.name = name;
	}

	async getFile(): Promise<File> {
		const response = await readAsset(this.path);
		if (!response) throw notFound(this.name);
		const modified = Date.parse(response.headers.get("last-modified") ?? "");
		return new File([await response.blob()], this.name, {
			type: response.headers.get("content-type") || "application/octet-stream",
			...(Number.isNaN(modified) ? {} : {lastModified: modified}),
		});
	}

	async createWritable(
		_options?: FileSystemCreateWritableOptions,
	): Promise<FileSystemWritableFileStream> {
		throw readOnly();
	}

	async createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle> {
		throw new DOMException("Sync access not supported", "NotSupportedError");
	}

	async isSameEntry(other: FileSystemHandle): Promise<boolean> {
		return other instanceof WebCacheFileHandle && other.path === this.path;
	}
}

/** A directory of static assets */
export class WebCacheDirectoryHandle implements FileSystemDirectoryHandle {
	readonly kind: "directory";
	readonly name: string;
	/** @internal URL path of the directory, with a trailing slash */
	readonly path: string;

	constructor(path = "/") {
		const names = path.split("/").filter(Boolean);
		this.kind = "directory";
		this.name = names.at(-1) ?? "";
		this.path = names.length > 0 ? `/${names.join("/")}/` : "/";
	}

	#getKind(name: string, create?: boolean): "file" | "directory" {
		validateName(name);
		const kind = getIndex().get(this.path)?.get(name);
		if (!kind) throw create ? readOnly() : notFound(name);
		return kind;
	}

	async getFileHandle(
		name: string,
		options?: FileSystemGetFileOptions,
	): Promise<FileSystemFileHandle> {
		if (this.#getKind(name, options?.create) !== "file") {
			throw new DOMException(`Not a file: ${name}`, "TypeMismatchError");
		}
		return new WebCacheFileHandle(this.path + name, name);
	}

	async getDirectoryHandle(
		name: string,
		options?: FileSystemGetDirectoryOptions,
	): Promise<FileSystemDirectoryHandle> {
		if (this.#getKind(name, options?.create) !== "directory") {
			throw new DOMException(`Not a directory: ${name}`, "TypeMismatchError");
		}
		return new WebCacheDirectoryHandle(this.path + name);
	}

	async removeEntry(
		_name: string,
		_options?: FileSystemRemoveOptions,
	): Promise<void> {
		throw readOnly();
	}

	async resolve(
		possibleDescendant: FileSystemHandle,
	): Promise<string[] | null> {
		if (
			!(possibleDescendant instanceof WebCacheFileHandle) &&
			!(possibleDescendant instanceof WebCacheDirectoryHandle)
		) {
			return null;
		}
		const {path} = possibleDescendant;
		return path.startsWith(this.path)
			? path.slice(this.path.length).split("/").filter(Boolean)
			: null;
	}

	async *entries(): AsyncIterableIterator<
		[string, FileSystemFileHandle | FileSystemDirectoryHandle]
	> {
		for (const [name, kind] of getIndex().get(this.path) ?? []) {
			yield [
				name,
				kind === "file"
					? new WebCacheFileHandle(this.path + name, name)
					: new WebCacheDirectoryHandle(this.path + name),
			];
		}
	}

	async *keys(): AsyncIterableIterator<string> {
		for await (const [name] of this.entries()) yield name;
	}

	async *values(): AsyncIterableIterator<
		FileSystemFileHandle | FileSystemDirectoryHandle
	> {
		for await (const [, handle] of this.entries()) yield handle;
	}

	[Symbol.asyncIterator](): AsyncIterableIterator<
		[string, FileSystemFileHandle | FileSystemDirectoryHandle]
	> {
		return this.entries();
	}

	async isSameEntry(other: FileSystemHandle): Promise<boolean> {
		return other instanceof WebCacheDirectoryHandle && other.path === this.path;
	}
}

/**
 * The class that shovel.json names for a directory. `path` selects a
 * subdirectory of the assets.
 */
export class WebCacheDirectory extends WebCacheDirectoryHandle {
	constructor(_name: string, options: {path?: string} = {}) {
		super(options.path);
	}
}

export default WebCacheDirectory;
