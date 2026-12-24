/**
 * @b9g/oauth2 - Universal OAuth2 client with PKCE support
 *
 * Main export: OAuth2Client
 * Additional exports available from subpaths:
 * - PKCE utilities: import from "@b9g/oauth2/pkce"
 * - Provider presets: import from "@b9g/oauth2/providers"
 * - Router middleware: import from "@b9g/oauth2/middleware"
 */

import {getLogger} from "@logtape/logtape";

import {
	generateCodeChallenge,
	generateCodeVerifier,
	generateState,
} from "./pkce.js";

const logger = getLogger(["shovel", "oauth2"]);

// ============================================================================
// TYPES
// ============================================================================

export interface OAuth2Config {
	/** OAuth2 authorization endpoint */
	authorizationEndpoint: string;

	/** OAuth2 token endpoint */
	tokenEndpoint: string;

	/** Client ID */
	// eslint-disable-next-line acrocase/acrocase -- public API
	clientID: string;

	/** Client secret (optional for PKCE) */
	clientSecret?: string;

	/** Redirect URI */
	redirectURI: string;

	/** OAuth2 scopes */
	scopes?: string[];

	/** Additional authorization parameters */
	authorizationParams?: Record<string, string>;
}

export interface OAuth2Tokens {
	accessToken: string;
	refreshToken?: string;
	expiresIn?: number;
	tokenType?: string;
	scope?: string;
}

export interface OAuth2User {
	id: string;
	email?: string;
	name?: string;
	picture?: string;
	[key: string]: any;
}

// ============================================================================
// OAUTH2 CLIENT
// ============================================================================

const kConfig = Symbol("config");

export interface OAuth2Client {
	[kConfig]: OAuth2Config;
}

export class OAuth2Client {
	constructor(config: OAuth2Config) {
		this[kConfig] = config;
	}

	/**
	 * Start OAuth2 authorization flow with PKCE
	 * Returns authorization URL to redirect user to
	 */
	async startAuthorization(cookieStore: CookieStore): Promise<string> {
		// Generate PKCE parameters
		const codeVerifier = generateCodeVerifier();
		const codeChallenge = await generateCodeChallenge(codeVerifier);
		const state = generateState();

		// Store PKCE parameters in secure cookies
		await cookieStore.set({
			name: "oauth_verifier",
			value: codeVerifier,
			path: "/",
			sameSite: "lax",
			httpOnly: true,
			expires: Date.now() + 10 * 60 * 1000, // 10 minutes
		});

		await cookieStore.set({
			name: "oauth_state",
			value: state,
			path: "/",
			sameSite: "lax",
			httpOnly: true,
			expires: Date.now() + 10 * 60 * 1000, // 10 minutes
		});

		// Build authorization URL
		const authURL = new URL(this[kConfig].authorizationEndpoint);
		authURL.searchParams.set("client_id", this[kConfig].clientID);
		authURL.searchParams.set("redirect_uri", this[kConfig].redirectURI);
		authURL.searchParams.set("response_type", "code");
		authURL.searchParams.set("code_challenge", codeChallenge);
		authURL.searchParams.set("code_challenge_method", "S256");
		authURL.searchParams.set("state", state);

		if (this[kConfig].scopes && this[kConfig].scopes.length > 0) {
			authURL.searchParams.set("scope", this[kConfig].scopes.join(" "));
		}

		// Add additional authorization parameters
		if (this[kConfig].authorizationParams) {
			for (const [key, value] of Object.entries(
				this[kConfig].authorizationParams,
			)) {
				authURL.searchParams.set(key, value);
			}
		}

		return authURL.toString();
	}

	/**
	 * Handle OAuth2 callback and exchange code for tokens
	 */
	async handleCallback(
		request: Request,
		cookieStore: CookieStore,
	): Promise<OAuth2Tokens> {
		const url = new URL(request.url);
		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state");
		const error = url.searchParams.get("error");
		const errorDescription = url.searchParams.get("error_description");

		// Handle OAuth error
		if (error) {
			throw new Error(
				`OAuth2 error: ${error}${errorDescription ? ` - ${errorDescription}` : ""}`,
			);
		}

		// Validate code and state
		if (!code) {
			throw new Error("Missing authorization code");
		}

		if (!state) {
			throw new Error("Missing state parameter");
		}

		// Verify state matches
		const storedState = await cookieStore.get("oauth_state");
		if (!storedState || state !== storedState.value) {
			throw new Error("Invalid state parameter - possible CSRF attack");
		}

		// Get code verifier
		const storedVerifier = await cookieStore.get("oauth_verifier");
		if (!storedVerifier || !storedVerifier.value) {
			throw new Error("Missing code verifier - session expired");
		}

		// Exchange code for tokens
		const tokens = await exchangeCodeForTokens(
			this,
			code,
			storedVerifier.value,
		);

		// Clean up PKCE cookies
		await cookieStore.delete("oauth_verifier");
		await cookieStore.delete("oauth_state");

		return tokens;
	}

	/**
	 * Refresh access token using refresh token
	 */
	async refreshAccessToken(refreshToken: string): Promise<OAuth2Tokens> {
		const tokenParams = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: this[kConfig].clientID,
		});

		if (this[kConfig].clientSecret) {
			tokenParams.set("client_secret", this[kConfig].clientSecret);
		}

		const response = await fetch(this[kConfig].tokenEndpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: tokenParams.toString(),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(
				`Token refresh failed: ${response.status} ${response.statusText} - ${errorText}`,
			);
		}

		const data: Record<string, any> = await response.json();

		return {
			accessToken: data.access_token,
			refreshToken: data.refresh_token || refreshToken, // Some providers don't return new refresh token
			expiresIn: data.expires_in,
			tokenType: data.token_type,
			scope: data.scope,
		};
	}
}

/**
 * Exchange authorization code for tokens
 */
async function exchangeCodeForTokens(
	client: OAuth2Client,
	code: string,
	codeVerifier: string,
): Promise<OAuth2Tokens> {
	const tokenParams = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: client[kConfig].redirectURI,
		client_id: client[kConfig].clientID,
		code_verifier: codeVerifier,
	});

	// Add client secret if provided (confidential clients)
	if (client[kConfig].clientSecret) {
		tokenParams.set("client_secret", client[kConfig].clientSecret);
	}

	const response = await fetch(client[kConfig].tokenEndpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: tokenParams.toString(),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(
			`Token exchange failed: ${response.status} ${response.statusText} - ${errorText}`,
		);
	}

	const data: Record<string, any> = await response.json();

	return {
		accessToken: data.access_token,
		refreshToken: data.refresh_token,
		expiresIn: data.expires_in,
		tokenType: data.token_type,
		scope: data.scope,
	};
}

// ============================================================================
// SESSION HELPERS
// ============================================================================

export interface SessionOptions {
	/**
	 * Secret used to encrypt and authenticate the session cookie.
	 * Must be at least 32 characters; keep it out of source control.
	 */
	secret: string;

	/** Session cookie name (default: "session") */
	sessionCookieName?: string;
}

const SESSION_VERSION = "v1";
const MIN_SECRET_LENGTH = 32;
const sessionKeys = new Map<string, Promise<CryptoKey>>();

/**
 * Throw unless the options carry a usable session secret
 */
export function assertSessionSecret(
	options: {secret?: unknown} | undefined,
): void {
	const secret = options?.secret;
	if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
		throw new TypeError(
			`Session secret must be a string of at least ${MIN_SECRET_LENGTH} characters`,
		);
	}
}

/**
 * Derive (and cache) the AES-GCM key for a session secret
 */
function getSessionKey(secret: string): Promise<CryptoKey> {
	assertSessionSecret({secret});

	let key = sessionKeys.get(secret);
	if (!key) {
		key = (async () => {
			const material = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode(secret),
				"HKDF",
				false,
				["deriveKey"],
			);
			return crypto.subtle.deriveKey(
				{
					name: "HKDF",
					hash: "SHA-256",
					salt: new Uint8Array(0),
					info: new TextEncoder().encode("@b9g/oauth2 session"),
				},
				material,
				{name: "AES-GCM", length: 256},
				false,
				["encrypt", "decrypt"],
			);
		})();
		sessionKeys.set(secret, key);
	}

	return key;
}

function base64URLEncode(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}

	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function base64URLDecode(input: string): Uint8Array<ArrayBuffer> {
	const binary = atob(input.replace(/-/g, "+").replace(/_/g, "/"));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}

	return bytes;
}

/**
 * Encrypt tokens into a session cookie value.
 * AES-GCM authenticates the payload, and the cookie name is bound as
 * additional data so a value can't be moved between cookies.
 */
async function sealSession(
	tokens: OAuth2Tokens,
	expires: number,
	options: SessionOptions & {sessionCookieName: string},
): Promise<string> {
	const key = await getSessionKey(options.secret);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plaintext = new TextEncoder().encode(JSON.stringify({tokens, expires}));
	const ciphertext = await crypto.subtle.encrypt({
		name: "AES-GCM",
		iv,
		additionalData: new TextEncoder().encode(options.sessionCookieName),
	}, key, plaintext);

	return `${SESSION_VERSION}.${base64URLEncode(iv)}.${base64URLEncode(new Uint8Array(ciphertext))}`;
}

/**
 * Decrypt and validate a session cookie value.
 * Returns null for anything malformed, forged, or expired.
 */
async function unsealSession(
	value: string,
	options: SessionOptions & {sessionCookieName: string},
): Promise<OAuth2Tokens | null> {
	const key = await getSessionKey(options.secret);
	const [version, iv, ciphertext, ...rest] = value.split(".");
	if (version !== SESSION_VERSION || !iv || !ciphertext || rest.length) {
		return null;
	}

	let payload: any;
	try {
		const plaintext = await crypto.subtle.decrypt({
			name: "AES-GCM",
			iv: base64URLDecode(iv),
			additionalData: new TextEncoder().encode(options.sessionCookieName),
		}, key, base64URLDecode(ciphertext));
		payload = JSON.parse(new TextDecoder().decode(plaintext));
	} catch (error) {
		// Bad encoding, wrong key, or tampered ciphertext
		logger.debug("Rejected session cookie: {error}", {error});
		return null;
	}

	if (
		typeof payload?.expires !== "number" ||
		payload.expires <= Date.now() ||
		typeof payload.tokens?.accessToken !== "string"
	) {
		return null;
	}

	return payload.tokens as OAuth2Tokens;
}

/**
 * Helper to store tokens in an encrypted, HttpOnly session cookie.
 * The session expires with the access token (tokens.expiresIn) unless
 * maxAge is given, defaulting to one hour.
 */
export async function createSession(
	cookieStore: any,
	tokens: OAuth2Tokens,
	options: SessionOptions & {
		/** Session lifetime in seconds */
		maxAge?: number;
	},
): Promise<void> {
	assertSessionSecret(options);
	const sessionCookieName = options.sessionCookieName || "session";
	const maxAge = options.maxAge || tokens.expiresIn || 3600;
	const expires = Date.now() + maxAge * 1000;

	await cookieStore.set({
		name: sessionCookieName,
		value: await sealSession(tokens, expires, {...options, sessionCookieName}),
		path: "/",
		sameSite: "lax",
		httpOnly: true,
		secure: true,
		expires,
	});
}

/**
 * Helper to read tokens from the session cookie.
 * Returns null if the cookie is missing, forged, or expired.
 */
export async function getSession(
	cookieStore: any,
	options: SessionOptions,
): Promise<OAuth2Tokens | null> {
	// Validate the secret even when no cookie is present
	assertSessionSecret(options);
	const sessionCookieName = options.sessionCookieName || "session";
	const cookie = await cookieStore.get(sessionCookieName);
	if (!cookie || typeof cookie.value !== "string") {
		return null;
	}

	return unsealSession(cookie.value, {...options, sessionCookieName});
}

/**
 * Helper to clear session cookie
 */
export async function clearSession(
	cookieStore: any,
	options?: {sessionCookieName?: string},
): Promise<void> {
	const sessionCookieName = options?.sessionCookieName || "session";
	await cookieStore.delete(sessionCookieName);
}
