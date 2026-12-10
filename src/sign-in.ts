/**
 * Server-side check for "Sign in with ~alter".
 *
 * The paste-in sign-in script hands a page an ID token it has only read, not
 * verified. A site that acts on a sign-in (starts a session, writes a record)
 * passes the token here first. `verifySignIn` checks the RS256 signature
 * against the keys ~alter publishes, then the issuer, audience, expiry, issue
 * time and nonce, and returns the claims only when every check holds.
 *
 * The issuer and the key address are fixed in this file and cannot be set by a
 * caller. WebCrypto only; no dependency. Every failure throws: a token is
 * accepted only by returning.
 */

import { base64urlDecode } from './auth.js';
import { AlterAuthError, AlterNetworkError } from './errors.js';

/** The issuer every ~alter ID token carries. Fixed, not configurable. */
export const SIGN_IN_ISSUER = 'https://truealter.com';

/** Where ~alter publishes the keys its ID tokens are signed with. */
export const SIGN_IN_JWKS_URL = 'https://api.truealter.com/api/v1/oauth/.well-known/jwks.json';

const KEY_TTL_MS = 10 * 60 * 1000;
const KEY_MAX_BYTES = 64 * 1024;
const TOKEN_MAX_BYTES = 16 * 1024;
const IAT_SKEW_SECONDS = 60;
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

/** One RSA public key as ~alter publishes it. */
export interface SignInJwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  [extra: string]: unknown;
}

export interface SignInKeySet {
  keys: SignInJwk[];
}

export interface VerifySignInOptions {
  /** The client id the site was given. Required. */
  clientId: string;
  /**
   * The nonce the sign-in was started with. When given, the token must carry it.
   * The site's server should pass it whenever it has one. The paste-in script
   * (v2.js) sends the value the site's server set on its tag as `data-nonce`,
   * and makes its own when the tag sets none.
   */
  nonce?: string;
  /** The time to check against, in milliseconds or as a Date. Defaults to now. For tests. */
  now?: number | Date;
  /** A key set to use instead of fetching one. For tests and offline use. */
  jwks?: SignInKeySet;
  /** A fetch to use for the key set. For tests. */
  fetch?: typeof fetch;
}

/** The claims of a token that passed every check. */
export interface SignInClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  iat: number;
  nonce?: string;
  azp?: string;
  [claim: string]: unknown;
}

const REFETCH_PER_KID_MS = 60 * 1000;
const REFETCH_FLOOR_MS = 10 * 1000;
const KID_MEMORY_MAX = 64;

interface KeyStore {
  cache: { fetched: number; keys: SignInKeySet } | null;
  /** When each unknown kid last caused a refetch. */
  kidTried: Map<string, number>;
  /** The key fetch on the wire now, shared by every check that needs one. */
  inflight: Promise<SignInKeySet> | null;
  /** When the latest fetch STARTED. The ten-second floor runs from here, not from when it ends. */
  started: number;
}

const freshStore = (): KeyStore => ({
  cache: null,
  kidTried: new Map(),
  inflight: null,
  started: Number.NEGATIVE_INFINITY,
});

/** The store the real network fetch writes. A fetch a caller supplies gets its own, never this one. */
let shared: KeyStore = freshStore();
let supplied = new WeakMap<object, KeyStore>();

function storeFor(fetchImpl: typeof fetch | undefined): KeyStore {
  if (!fetchImpl) return shared;
  let s = supplied.get(fetchImpl);
  if (!s) {
    s = freshStore();
    supplied.set(fetchImpl, s);
  }
  return s;
}

/** Drop the keys held in memory. For tests. */
export function clearSignInKeyCache(): void {
  shared = freshStore();
  supplied = new WeakMap();
}

function refuse(why: string): never {
  throw new AlterAuthError(`sign-in token refused: ${why}`, 401);
}

function json(segment: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64urlDecode(segment)));
  } catch {
    return refuse(`${what} is not valid`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse(`${what} is not an object`);
  return value as Record<string, unknown>;
}

async function fetchKeys(fetchImpl: typeof fetch): Promise<SignInKeySet> {
  let resp: Response;
  try {
    resp = await fetchImpl(SIGN_IN_JWKS_URL, { headers: { Accept: 'application/json' }, redirect: 'manual' });
  } catch (err) {
    throw new AlterNetworkError(`could not fetch ~alter's sign-in keys: ${(err as Error).message}`, err);
  }
  if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
    return refuse('the key address answered with a redirect');
  }
  if (!resp.ok) throw new AlterNetworkError(`~alter's sign-in keys -> HTTP ${resp.status}`);
  const length = Number.parseInt(resp.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(length) && length > KEY_MAX_BYTES) return refuse('the key set is too large');
  const body = await resp.text();
  if (body.length > KEY_MAX_BYTES) return refuse('the key set is too large');
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return refuse('the key set is not valid JSON');
  }
  const keys = (doc as SignInKeySet | null)?.keys;
  if (!Array.isArray(keys)) return refuse('the key set has no keys');
  return { keys };
}

function pick(set: SignInKeySet, kid: string): SignInJwk | undefined {
  return set.keys.find(
    (k) =>
      k &&
      k.kid === kid &&
      k.kty === 'RSA' &&
      (k.alg === undefined || k.alg === 'RS256') &&
      (k.use === undefined || k.use === 'sig'),
  );
}

async function keyFor(kid: string, opts: VerifySignInOptions, nowMs: number): Promise<SignInJwk> {
  if (opts.jwks) {
    const own = pick(opts.jwks, kid);
    return own ?? refuse('no published key matches the token');
  }
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const store = storeFor(opts.fetch);
  const load = (): Promise<SignInKeySet> => {
    // Concurrent callers share the one fetch on the wire. The floor is claimed
    // the moment it starts: a burst of unknown kids cannot each begin one.
    if (store.inflight) return store.inflight;
    store.started = nowMs;
    const pending = fetchKeys(fetchImpl).then((keys) => {
      store.cache = { fetched: nowMs, keys };
      return keys;
    });
    const clear = (): void => {
      if (store.inflight === pending) store.inflight = null;
    };
    pending.then(clear, clear);
    store.inflight = pending;
    return pending;
  };
  if (!store.cache || nowMs - store.cache.fetched >= KEY_TTL_MS || nowMs < store.cache.fetched) {
    const keys = await load();
    return pick(keys, kid) ?? refuse('no published key matches the token');
  }
  let found = pick(store.cache.keys, kid);
  if (!found) {
    if (store.inflight) {
      // A fetch is already on its way: wait for it rather than start another.
      found = pick(await store.inflight, kid);
    } else {
      // An unknown kid may be a key rotated in since the last fetch: look once more,
      // but a token with a made-up kid must not turn this into a fetch per request.
      // One refetch per kid per minute, and one fetch of any kind per ten seconds.
      const last = store.kidTried.get(kid);
      const kidOk = last === undefined || nowMs - last >= REFETCH_PER_KID_MS || nowMs < last;
      const floorOk = nowMs - store.started >= REFETCH_FLOOR_MS;
      if (kidOk && floorOk) {
        if (store.kidTried.size >= KID_MEMORY_MAX) store.kidTried.clear();
        store.kidTried.set(kid, nowMs);
        found = pick(await load(), kid);
      }
    }
  }
  return found ?? refuse('no published key matches the token');
}

/**
 * Check an ID token from "Sign in with ~alter" and return its claims.
 *
 * Throws `AlterAuthError` for a token that fails any check, and
 * `AlterNetworkError` when the published keys cannot be fetched. Never returns
 * for a token it has not fully verified.
 */
export async function verifySignIn(idToken: string, options: VerifySignInOptions): Promise<SignInClaims> {
  if (!options || typeof options.clientId !== 'string' || options.clientId === '') {
    return refuse('no client id was given');
  }
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > TOKEN_MAX_BYTES) {
    return refuse('the token is missing or too large');
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) return refuse('the token is malformed');
  const [headSeg, bodySeg, sigSeg] = parts as [string, string, string];
  if (headSeg === '' || bodySeg === '') return refuse('the token is malformed');
  if (sigSeg === '') return refuse('the token is unsigned');

  const header = json(headSeg, 'the header');
  if (header.alg !== 'RS256') return refuse('the signing algorithm is not RS256');
  if (header.typ !== undefined && header.typ !== 'JWT') return refuse('the token type is not JWT');
  if (typeof header.kid !== 'string' || header.kid === '') return refuse('the token names no key');

  const nowRaw = options.now;
  const nowMs = nowRaw instanceof Date ? nowRaw.getTime() : typeof nowRaw === 'number' ? nowRaw : Date.now();
  const jwk = await keyFor(header.kid, options, nowMs);

  let valid = false;
  try {
    const key = await globalThis.crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true } as JsonWebKey,
      RS256,
      false,
      ['verify'],
    );
    valid = await globalThis.crypto.subtle.verify(
      RS256.name,
      key,
      base64urlDecode(sigSeg) as BufferSource,
      new TextEncoder().encode(`${headSeg}.${bodySeg}`),
    );
  } catch {
    return refuse('the signature could not be checked');
  }
  if (!valid) return refuse('the signature does not match');

  const claims = json(bodySeg, 'the payload');
  if (claims.iss !== SIGN_IN_ISSUER) return refuse('the issuer is not ~alter');

  const aud = claims.aud;
  if (Array.isArray(aud)) {
    if (!aud.includes(options.clientId)) return refuse('the token is for another site');
    if (aud.length > 1 && claims.azp !== options.clientId) return refuse('the token was issued to another site');
  } else if (aud !== options.clientId) {
    return refuse('the token is for another site');
  }
  if (claims.azp !== undefined && claims.azp !== options.clientId) return refuse('the token was issued to another site');

  // Only a sign-in ID token passes. The same key and issuer also sign access
  // tokens (scope, cnf) and one-shot site action passes (act), none of which
  // are a sign-in; an ID token from the code flow carries at_hash.
  if (claims.cnf !== undefined || claims.act !== undefined || claims.scope !== undefined) {
    return refuse('the token is not a sign-in token');
  }
  if (typeof claims.at_hash !== 'string' || claims.at_hash === '') return refuse('the token is not a sign-in token');

  const nowS = nowMs / 1000;
  if (typeof claims.exp !== 'number' || !(claims.exp > nowS)) return refuse('the token has expired');
  if (typeof claims.iat !== 'number' || claims.iat > nowS + IAT_SKEW_SECONDS) {
    return refuse('the token was issued in the future');
  }
  if (options.nonce !== undefined && claims.nonce !== options.nonce) return refuse('the nonce does not match');
  if (typeof claims.sub !== 'string' || claims.sub === '') return refuse('the token names no subject');

  return claims as SignInClaims;
}
