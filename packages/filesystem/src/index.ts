import mime from "mime";

// ============================================================================
// CORE TYPES
// ============================================================================

/**
 * Configuration for filesystem adapters
 */
export interface FileSystemConfig {
	/** Human readable name for this filesystem */
	name?: string;

	/** Platform-specific configuration */
	[key: string]: any;
}

/**
 * Permission descriptor for File System Access API
 */
export interface FileSystemPermissionDescriptor {
	mode?: "read" | "readwrite";
}

// ============================================================================
// BACKEND INTERFACE
// ============================================================================

/**
 * Storage backend interface that abstracts filesystem operations
 * across different storage types (memory, local disk, S3, R2, etc.)
 */
export interface FileSystemBackend {
	/**
	 * Check if entry exists and return its type
	 * @param path Path to the entry
	 * @returns Entry info if exists, null if not found
	 */
	stat(path: string): Promise<{kind: "file" | "directory"} | null>;

	/**
	 * Read file content and metadata
	 * @param path Path to the file
	 * @returns File content and metadata
	 * @throws NotFoundError if file doesn't exist
	 */
	readFile(path: string): Promise<{content: Uint8Array; lastModified?: number}>;

	/**
	 * Write file content
	 * @param path Path to the file
	 * @param data File content as Uint8Array
	 * @throws Error if write fails
	 */
	writeFile(path: string, data: Uint8Array): Promise<void>;

	/**
	 * List directory entries
	 * @param path Path to the directory
	 * @returns Array of entry info (name + type)
	 * @throws NotFoundError if directory doesn't exist
	 */
	listDir(
		path: string,
	): Promise<Array<{name: string; kind: "file" | "directory"}>>;

	/**
	 * Create directory (optional - some backends may not support this)
	 * @param path Path to the directory to create
	 * @throws NotSupportedError if backend doesn't support directory creation
	 */
	createDir?(path: string): Promise<void>;

	/**
	 * Remove entry (optional - some backends may not support this)
	 * @param path Path to the entry to remove
	 * @param recursive Whether to remove directories recursively
	 * @throws NotSupportedError if backend doesn't support removal
	 */
	remove?(path: string, recursive?: boolean): Promise<void>;
}

// ============================================================================
// SHARED HANDLE IMPLEMENTATIONS
// ============================================================================

/**
 * Custom FileSystemWritableFileStream implementation
 * Provides the File System Access API write interface
 */
class ShovelWritableFileStream
	extends WritableStream
	implements FileSystemWritableFileStream {
	constructor(backend: FileSystemBackend, path: string) {
		const chunks: Uint8Array[] = [];
		super({
			write: (chunk: Uint8Array | string) => {
				// Convert string to Uint8Array if needed
				const bytes = typeof chunk === "string"
					? new TextEncoder().encode(chunk)
					: chunk;
				chunks.push(bytes);
				return Promise.resolve();
			},
			close: async () => {
				// Concatenate all chunks
				const totalLength = chunks.reduce(
					(sum, chunk) => sum + chunk.length,
					0,
				);
				const content = new Uint8Array(totalLength);
				let offset = 0;
				for (const chunk of chunks) {
					content.set(chunk, offset);
					offset += chunk.length;
				}

				// Write to backend
				await backend.writeFile(path, content);
			},
			abort: () => {
				chunks.length = 0;
				return Promise.resolve();
			},
		});
	}

	// File System Access API write method
	async write(data: FileSystemWriteChunkType): Promise<void> {
		const writer = this.getWriter();
		try {
			if (typeof data === "string") {
				await writer.write(new TextEncoder().encode(data));
			} else if (data instanceof Uint8Array) {
				await writer.write(data);
			} else if (data instanceof ArrayBuffer) {
				await writer.write(new Uint8Array(data));
			} else if (data instanceof Blob) {
				// Handle Blob by reading its contents
				const buffer = await data.arrayBuffer();
				await writer.write(new Uint8Array(buffer));
			} else if (ArrayBuffer.isView(data)) {
				// Handle other TypedArray views (Int8Array, Float32Array, etc.)
				await writer.write(
					new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
				);
			} else if (typeof data === "object" && data !== null && "type" in data) {
				// Handle WriteParams object { type: 'write', data: ... }
				const params = data as {type: string; data?: unknown};
				if (params.type === "write" && params.data !== undefined) {
					// Recursively handle the data
					await this.write(params.data as FileSystemWriteChunkType);
					return; // Skip releasing lock, already done in recursive call
				}
				throw new DOMException("Invalid write params", "NotSupportedError");
			} else {
				throw new DOMException(
					"Invalid data type for write",
					"NotSupportedError",
				);
			}
		} finally {
			writer.releaseLock();
		}
	}

	// File System Access API seek method
	async seek(_position: number): Promise<void> {
		// Seeking not implemented in this simple version
		throw new DOMException("Seek operation not supported", "NotSupportedError");
	}

	// File System Access API truncate method
	async truncate(_size: number): Promise<void> {
		// Truncating not implemented in this simple version
		throw new DOMException(
			"Truncate operation not supported",
			"NotSupportedError",
		);
	}
}

// ============================================================================
// DIRECTORY STORAGE
// ============================================================================

/**
 * Validates that a name is actually a name and not a path
 * The File System Access API only accepts names, not paths
 * WPT expects TypeError for invalid names
 */
export function validateName(name: string): void {
	if (!name || name.trim() === "") {
		throw new TypeError("Name cannot be empty");
	}

	if (name.includes("/") || name.includes("\\")) {
		throw new TypeError("Name cannot contain path separators");
	}

	if (name === "." || name === "..") {
		throw new TypeError("Name cannot be '.' or '..'");
	}

	// Additional platform-specific invalid characters could be checked here
	// Windows: < > : " | ? * and control characters
	// But for simplicity, we'll focus on path traversal prevention
}

const kBackend = Symbol("backend");

export interface ShovelHandle {
	[kBackend]: FileSystemBackend;
}

/**
 * Shared FileSystemHandle base implementation
 * Provides common functionality for both file and directory handles
 */
export abstract class ShovelHandle implements FileSystemHandle {
	abstract readonly kind: "file" | "directory";
	readonly path: string;

	constructor(backend: FileSystemBackend, path: string) {
		this[kBackend] = backend;
		this.path = path;
	}

	// Use getter so subclasses can override
	get name(): string {
		return this.path.split("/").filter(Boolean).pop() || "root";
	}

	get backend(): FileSystemBackend {
		return this[kBackend];
	}

	async isSameEntry(other: FileSystemHandle): Promise<boolean> {
		if (other.kind !== this.kind) return false;
		if (!(other instanceof ShovelHandle)) return false;
		return this.path === other.path;
	}

	async queryPermission(
		_descriptor?: FileSystemPermissionDescriptor,
	): Promise<PermissionState> {
		// For our server-side implementations, permissions are always granted
		// In a browser environment, this would check actual permissions
		// In future, this could delegate to backend for access control based on mode

		// Server-side backends typically have full access
		// In future: could check backend capabilities (e.g., read-only storage)
		return "granted";
	}

	async requestPermission(
		_descriptor?: FileSystemPermissionDescriptor,
	): Promise<PermissionState> {
		// For our server-side implementations, permissions are always granted
		// In a browser environment, this would prompt the user if needed
		// In future, this could delegate to backend for access control

		// Server-side backends don't need user prompts
		// In future: could implement access control logic
		return "granted";
	}

	/**
	 * Validates that a name is actually a name and not a path
	 * The File System Access API only accepts names, not paths
	 * WPT expects TypeError for invalid names
	 */
	validateName(name: string): void {
		validateName(name);
	}
}

/**
 * Shared FileSystemFileHandle implementation that works with any backend
 * Uses non-standard constructor that takes backend + path
 */
export class ShovelFileHandle
	extends ShovelHandle
	implements FileSystemFileHandle {
	readonly kind: "file";

	constructor(backend: FileSystemBackend, path: string) {
		super(backend, path);
		this.kind = "file";
	}

	async getFile(): Promise<File> {
		try {
			const {content, lastModified} = await this.backend.readFile(this.path);

			// Extract filename and infer MIME type
			const filename = this.name;
			const mimeType = getMIMEType(filename);

			// Use slice() to ensure we have a copy with ArrayBuffer backing
			// This resolves type conflicts between lib.dom and lib.webworker
			const buffer = content.slice().buffer;

			return new File(
				[buffer],
				filename,
				{type: mimeType, lastModified: lastModified ?? Date.now()},
			);
		} catch (error) {
			throw new DOMException(`File not found: ${this.path}`, "NotFoundError");
		}
	}

	async createWritable(): Promise<FileSystemWritableFileStream> {
		return new ShovelWritableFileStream(this.backend, this.path);
	}

	async createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle> {
		throw new DOMException(
			"Synchronous access handles are not supported",
			"InvalidStateError",
		);
	}
}

function getMIMEType(filename: string): string {
	return mime.getType(filename) || "application/octet-stream";
}

/**
 * Shared FileSystemDirectoryHandle implementation that works with any backend
 * Uses non-standard constructor that takes backend + path
 */
export class ShovelDirectoryHandle
	extends ShovelHandle
	implements FileSystemDirectoryHandle {
	readonly kind: "directory";

	constructor(backend: FileSystemBackend, path: string) {
		super(backend, path);
		this.kind = "directory";
	}

	async getFileHandle(
		name: string,
		options?: {create?: boolean},
	): Promise<FileSystemFileHandle> {
		this.validateName(name);
		const filePath = joinPath(this.path, name);
		const stat = await this.backend.stat(filePath);

		if (!stat && options?.create) {
			// Create empty file
			await this.backend.writeFile(filePath, new Uint8Array(0));
		} else if (!stat) {
			throw new DOMException("File not found", "NotFoundError");
		} else if (stat.kind !== "file") {
			throw new DOMException(
				"Path exists but is not a file",
				"TypeMismatchError",
			);
		}

		return new ShovelFileHandle(this.backend, filePath);
	}

	async getDirectoryHandle(
		name: string,
		options?: {create?: boolean},
	): Promise<FileSystemDirectoryHandle> {
		this.validateName(name);
		const dirPath = joinPath(this.path, name);
		const stat = await this.backend.stat(dirPath);

		if (!stat && options?.create) {
			// Create directory if backend supports it
			if (this.backend.createDir) {
				await this.backend.createDir(dirPath);
			}
		} else if (!stat) {
			throw new DOMException("Directory not found", "NotFoundError");
		} else if (stat.kind !== "directory") {
			throw new DOMException(
				"Path exists but is not a directory",
				"TypeMismatchError",
			);
		}

		return new ShovelDirectoryHandle(this.backend, dirPath);
	}

	async removeEntry(
		name: string,
		options?: {recursive?: boolean},
	): Promise<void> {
		this.validateName(name);

		if (!this.backend.remove) {
			throw new DOMException(
				"Remove operation not supported by this backend",
				"NotSupportedError",
			);
		}

		const entryPath = joinPath(this.path, name);
		const stat = await this.backend.stat(entryPath);

		if (!stat) {
			throw new DOMException("Entry not found", "NotFoundError");
		}

		await this.backend.remove(entryPath, options?.recursive);
	}

	async resolve(
		possibleDescendant: FileSystemHandle,
	): Promise<string[] | null> {
		if (!(
			possibleDescendant instanceof ShovelDirectoryHandle ||
				possibleDescendant instanceof ShovelFileHandle
		)) {
			return null;
		}

		// Type narrowed to ShovelHandle after instanceof check
		const shovelHandle = possibleDescendant as ShovelHandle;
		const descendantPath = shovelHandle.path;
		if (!descendantPath.startsWith(this.path)) {
			return null;
		}

		// Return path components relative to this directory
		const relativePath = descendantPath.slice(this.path.length);
		return relativePath.split("/").filter(Boolean);
	}

	async *entries(): AsyncIterableIterator<[
		string,
		FileSystemFileHandle | FileSystemDirectoryHandle,
	]> {
		try {
			const entries = await this.backend.listDir(this.path);

			for (const entry of entries) {
				const entryPath = joinPath(this.path, entry.name);
				if (entry.kind === "file") {
					yield [entry.name, new ShovelFileHandle(this.backend, entryPath)];
				} else {
					yield [
						entry.name,
						new ShovelDirectoryHandle(this.backend, entryPath),
					];
				}
			}
		} catch (error) {
			// If directory doesn't exist or can't be read, yield nothing
			return;
		}
	}

	async *keys(): AsyncIterableIterator<string> {
		for await (const [name] of this.entries()) {
			yield name;
		}
	}

	async *values(): AsyncIterableIterator<
		FileSystemFileHandle | FileSystemDirectoryHandle
	> {
		for await (const [, handle] of this.entries()) {
			yield handle;
		}
	}

	[Symbol.asyncIterator](): AsyncIterableIterator<[
		string,
		FileSystemFileHandle | FileSystemDirectoryHandle,
	]> {
		return this.entries();
	}
}

function joinPath(base: string, name: string): string {
	// Simple path joining - could be enhanced based on backend needs
	if (base === "/" || base === "") {
		return `/${name}`;
	}
	return `${base}/${name}`;
}

/**
 * Directory storage interface - parallels CacheStorage for filesystem access
 */
export interface DirectoryStorage {
	/**
	 * Open a named directory - returns FileSystemDirectoryHandle (root)
	 * Well-known names: 'static', 'tmp'
	 */
	open(name: string): Promise<FileSystemDirectoryHandle>;

	/**
	 * Check if a named directory exists
	 */
	has(name: string): Promise<boolean>;

	/**
	 * Delete a named directory and all its contents
	 */
	delete(name: string): Promise<boolean>;

	/**
	 * List all available directory names
	 */
	keys(): Promise<string[]>;
}

/**
 * Factory function type for creating directories
 * @param name Directory name to create
 * @returns FileSystemDirectoryHandle instance
 */
export type DirectoryFactory = (name: string) => FileSystemDirectoryHandle |
	Promise<FileSystemDirectoryHandle>;

const kInstances = Symbol("instances");
const kFactory = Symbol("factory");

export interface CustomDirectoryStorage {
	[kInstances]: Map<string, FileSystemDirectoryHandle>;
	[kFactory]: DirectoryFactory;
}

/**
 * Custom directory storage with factory-based directory creation
 *
 * Provides a registry of named directories (FileSystemDirectoryHandle instances)
 * with lazy instantiation and singleton behavior per directory name.
 *
 * Mirrors the CustomCacheStorage pattern for consistency across the platform.
 */
export class CustomDirectoryStorage {
	/**
	 * @param factory Function that creates directory instances by name
	 */
	constructor(factory: DirectoryFactory) {
		this[kInstances] = new Map<string, FileSystemDirectoryHandle>();
		this[kFactory] = factory;
	}

	/**
	 * Open a named directory - creates if it doesn't exist
	 *
	 * @param name Directory name (e.g., 'tmp', 'dist', 'uploads')
	 * @returns FileSystemDirectoryHandle for the directory
	 */
	async open(name: string): Promise<FileSystemDirectoryHandle> {
		// Return existing instance if already opened
		const existing = this[kInstances].get(name);
		if (existing) {
			return existing;
		}

		// Create new instance using factory
		const dir = await this[kFactory](name);
		this[kInstances].set(name, dir);
		return dir;
	}

	/**
	 * Check if a named directory exists
	 *
	 * @param name Directory name to check
	 * @returns true if directory has been opened
	 */
	async has(name: string): Promise<boolean> {
		return this[kInstances].has(name);
	}

	/**
	 * Delete a named directory
	 *
	 * @param name Directory name to delete
	 * @returns true if directory was deleted, false if it didn't exist
	 */
	async delete(name: string): Promise<boolean> {
		const instance = this[kInstances].get(name);
		if (instance) {
			this[kInstances].delete(name);
			return true;
		}
		return false;
	}

	/**
	 * List all opened directory names
	 *
	 * @returns Array of directory names
	 */
	async keys(): Promise<string[]> {
		return Array.from(this[kInstances].keys());
	}

	/**
	 * Get statistics about opened directories (non-standard utility method)
	 *
	 * @returns Object with directory statistics
	 */
	getStats(): {openInstances: number; directoryNames: string[]} {
		return {
			openInstances: this[kInstances].size,
			directoryNames: Array.from(this[kInstances].keys()),
		};
	}
}
