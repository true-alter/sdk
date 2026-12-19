/**
 * The receiving end of an acts-for answer.
 *
 * ~alter answers "may this ~handle act for that one, on this act, right now"
 * with a signed answer (the `query_acts_for` tool). Whoever relies on that
 * answer is the receiving end: a helpdesk tool, a payments screen, a person's
 * own app. It must not take the answer's word for itself, because the answer
 * may have reached it through the very party it is about. This module checks
 * it with the published key set alone, and asks ~alter nothing.
 *
 * What is signed. Every field of the answer except `digest`, `signature`,
 * `key_id` and `identity_log_id`. Those fields are written out as canonical
 * JSON (RFC 8785) and hashed with SHA-256; the digest is `sha256:` plus the
 * hex. The signature is Ed25519 over the domain tag `alter-acts-for-verdict-v2:`
 * followed by the raw 32-byte digest. The key is the Ed25519 entry in
 * `/.well-known/alter-keys.json` whose `kid` matches `key_id`, and a `kid` is
 * only accepted when it equals the first 8 hex digits of SHA-256 over that
 * key's raw bytes. A key set then cannot relabel one key as another.
 *
 * Rebuilding the signed fields from the answer itself, never from a fixed
 * list, means an answer carrying a signed field this version does not know
 * still verifies, and any field added or changed after signing fails.
 *
 * Checks run cheapest and least harmful first. The single-use claim on the
 * answer's `jti` runs last. An answer that fails any other check therefore
 * never spends its identifier.
 */

import * as ed25519 from '@noble/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
// Imported for its side effect too: auth.ts wires SHA-512 into @noble/ed25519.
import { base64urlDecode } from './auth.js';
import { canonicalStringify } from './canonical.js';

/** Prefix bound into every acts-for answer signature. */
export const ACTS_FOR_ANSWER_DOMAIN_TAG = 'alter-acts-for-verdict-v2:';

/** The answer version this module checks. Any other is refused. */
export const ACTS_FOR_ANSWER_VERSION = 2;

/** Where ~alter publishes the keys an answer is checked against. */
export const ALTER_KEYS_URL = 'https://api.truealter.com/.well-known/alter-keys.json';

/** Fields that carry the signature and are never themselves signed. */
const UNSIGNED_FIELDS: ReadonlySet<string> = new Set([
  'digest',
  'signature',
  'key_id',
  'identity_log_id',
  'ok',
  'content',
  '_meta',
]);

const DEFAULT_MAX_AGE_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 60;
const KEY_SET_TTL_MS = 5 * 60 * 1000;
const KEY_SET_MAX_BYTES = 64 * 1024;
const KEY_SET_CACHE_MAX = 16;

/** An acts-for answer as `query_acts_for` returns it. */
export interface ActsForAnswer {
  v: 2;
  question: 'class' | 'call';
  jti: string;
  agent_handle: string;
  principal_handle: string;
  resource_class: string | null;
  amount: string | null;
  currency: string | null;
  aud: string;
  nonce: string;
  presenter_proved: boolean;
  covered: boolean;
  valid_until: string | null;
  resolved_at: string;
  args_sha256?: string;
  acted_at?: string | null;
  digest: string;
  signature: string;
  key_id: string;
  identity_log_id?: string;
  [field: string]: unknown;
}

/** A published key set. Only Ed25519 entries are read; others are skipped. */
export interface AlterKeySet {
  keys: Array<Record<string, unknown>>;
}

/**
 * What the receiving end expects the answer to be about. Name exactly one
 * question: `resourceClass` (null allowed) for "may it act now", or
 * `argsSha256` for "did it make this one call".
 */
export interface ActsForExpectation {
  /** The ~handle that contacted you or asked to act. */
  agentHandle: string;
  /** The ~handle it claims to act for, such as a collective. */
  principalHandle: string;
  /** Who you are as ~alter knows you: your ~handle, or `client:<id>`. */
  audience: string;
  /** The fresh value you sent with your question. */
  nonce: string;
  /** The kind of act, as you named it. */
  resourceClass?: string | null;
  /** The value of the act, as you named it. Required when the answer carries one. */
  amount?: string;
  currency?: string;
  /** For a question about one call already made: that call's argument hash. */
  argsSha256?: string;
}

export interface VerifyActsForAnswerOptions {
  /** Check against this key set. When absent, the key set is fetched. */
  keySet?: AlterKeySet;
  /** Where to fetch the key set. Must be https. Defaults to {@link ALTER_KEYS_URL}. */
  keysUrl?: string;
  fetch?: typeof fetch;
  /** Refuse an answer naming anything else. Handles compare without the `~` and case. */
  expect: ActsForExpectation;
  /**
   * Accept an answer whose `presenter_proved` is false. Off by default: such
   * an answer says nothing about who handed it to you.
   */
  allowUnprovedPresenter?: boolean;
  /** Oldest answer accepted, from its `resolved_at`. Defaults to 300 seconds. */
  maxAgeSeconds?: number;
  /** The clock. Defaults to now. */
  now?: Date;
  /**
   * Claim the answer's `jti` for first use. Resolve `true` the first time and
   * `false` on any repeat. Without it, the caller is responsible for refusing
   * a replayed answer. {@link memoryJtiClaim} is a single-process store.
   */
  claimJti?: (jti: string, ttlSeconds: number) => Promise<boolean>;
}

export type ActsForRefusal =
  | 'malformed'
  | 'digest_mismatch'
  | 'key_set_unavailable'
  | 'unknown_key'
  | 'bad_signature'
  | 'expectation_incomplete'
  | 'not_what_was_asked'
  | 'presenter_unproved'
  | 'not_covered'
  | 'stale'
  | 'grant_ended'
  | 'replayed';

export type ActsForAnswerResult =
  | {
      ok: true;
      question: 'class' | 'call';
      jti: string;
      agentHandle: string;
      principalHandle: string;
      resourceClass: string | null;
      /** When the grant behind the answer ends, if it has an end. */
      validUntil: string | null;
      resolvedAt: string;
      /** For a question about one call already made: when it was made. */
      actedAt?: string | null;
    }
  | { ok: false; reason: ActsForRefusal; detail: string };

const refuse = (reason: ActsForRefusal, detail: string): ActsForAnswerResult => ({ ok: false, reason, detail });

const keySetCache = new Map<string, { fetched: number; keySet: AlterKeySet }>();

/** @internal Fetch and cache a published key set. Shared with the role pass check. */
export async function fetchKeySet(url: string, fetchImpl: typeof fetch): Promise<AlterKeySet> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error(`key set URL must be https: ${url}`);
  const cached = keySetCache.get(url);
  if (cached && Date.now() - cached.fetched < KEY_SET_TTL_MS) return cached.keySet;
  const resp = await fetchImpl(url, { headers: { accept: 'application/json' }, redirect: 'error' });
  if (!resp.ok) throw new Error(`key set fetch returned ${resp.status}`);
  const text = await resp.text();
  if (text.length > KEY_SET_MAX_BYTES) throw new Error('key set is larger than 64 KiB');
  const body = JSON.parse(text) as unknown;
  if (!body || typeof body !== 'object' || !Array.isArray((body as AlterKeySet).keys)) {
    throw new Error('key set has no keys array');
  }
  if (keySetCache.size >= KEY_SET_CACHE_MAX) keySetCache.delete(keySetCache.keys().next().value as string);
  keySetCache.set(url, { fetched: Date.now(), keySet: body as AlterKeySet });
  return body as AlterKeySet;
}

/** @internal A ~handle without its tilde, trimmed and lowercased. */
export function bareHandle(handle: string): string {
  return handle.trim().replace(/^~/, '').toLowerCase();
}

function parseInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/**
 * Check an acts-for answer at the receiving end.
 *
 * Resolves `{ ok: true }` only when the answer is signed by a published
 * ~alter key and unaltered, says yes, is about what was expected, is fresh,
 * its grant has not ended, and (when `claimJti` is given) has not been used
 * before. Never throws for a bad answer; a refusal names its reason.
 */
export async function verifyActsForAnswer(
  answer: unknown,
  opts: VerifyActsForAnswerOptions,
): Promise<ActsForAnswerResult> {
  const want = opts?.expect;
  if (
    !want ||
    !isString(want.agentHandle) ||
    !isString(want.principalHandle) ||
    !isString(want.audience) ||
    !isString(want.nonce)
  ) {
    return refuse('expectation_incomplete', 'expect needs agentHandle, principalHandle, audience and nonce');
  }
  const asksCall = want.argsSha256 !== undefined;
  if (asksCall === (want.resourceClass !== undefined)) {
    return refuse('expectation_incomplete', 'expect names exactly one of resourceClass and argsSha256');
  }
  if (asksCall && (want.amount !== undefined || want.currency !== undefined)) {
    return refuse('expectation_incomplete', 'a question about one call has no amount or currency');
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    return refuse('malformed', 'answer is not an object');
  }
  const a = answer as Record<string, unknown>;
  for (const field of [
    'jti',
    'agent_handle',
    'principal_handle',
    'resolved_at',
    'aud',
    'nonce',
    'digest',
    'signature',
    'key_id',
  ]) {
    if (!isString(a[field])) return refuse('malformed', `answer has no ${field}`);
  }
  if (typeof a.covered !== 'boolean') return refuse('malformed', 'answer has no covered');
  if (typeof a.presenter_proved !== 'boolean') return refuse('malformed', 'answer has no presenter_proved');

  // 1. The digest is over the answer's own signed fields.
  const signed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) if (!UNSIGNED_FIELDS.has(k)) signed[k] = v;
  let canonical: string;
  try {
    canonical = canonicalStringify(signed);
  } catch (err) {
    return refuse('malformed', `answer cannot be canonicalised: ${(err as Error).message}`);
  }
  const rawDigest = sha256(new TextEncoder().encode(canonical));
  if (a.digest !== `sha256:${bytesToHex(rawDigest)}`) {
    return refuse('digest_mismatch', 'the answer was changed after it was signed');
  }

  // 2. The signature is by a published key.
  let keySet: AlterKeySet;
  try {
    keySet = opts.keySet ?? (await fetchKeySet(opts.keysUrl ?? ALTER_KEYS_URL, opts.fetch ?? fetch));
  } catch (err) {
    return refuse('key_set_unavailable', (err as Error).message);
  }
  let signature: Uint8Array;
  try {
    signature = hexToBytes(a.signature as string);
  } catch {
    return refuse('malformed', 'signature is not hex');
  }
  if (signature.length !== 64) return refuse('malformed', 'signature is not 64 bytes');
  const tag = new TextEncoder().encode(ACTS_FOR_ANSWER_DOMAIN_TAG);
  const message = new Uint8Array(tag.length + rawDigest.length);
  message.set(tag, 0);
  message.set(rawDigest, tag.length);
  let keyFound = false;
  let verified = false;
  for (const jwk of keySet.keys) {
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || jwk.kid !== a.key_id || typeof jwk.x !== 'string') continue;
    let raw: Uint8Array;
    try {
      raw = base64urlDecode(jwk.x);
    } catch {
      continue;
    }
    if (raw.length !== 32 || bytesToHex(sha256(raw)).slice(0, 8) !== jwk.kid) continue;
    keyFound = true;
    try {
      if (await ed25519.verifyAsync(signature, message, raw)) {
        verified = true;
        break;
      }
    } catch {
      // A malformed point is a failed check, never a crash.
    }
  }
  if (!keyFound) return refuse('unknown_key', `no published Ed25519 key with kid ${String(a.key_id)}`);
  if (!verified) return refuse('bad_signature', 'the signature does not verify');

  // 3. It is this version, and about what the receiving end asked.
  if (a.v !== ACTS_FOR_ANSWER_VERSION) return refuse('malformed', `answer version is ${String(a.v)}, not 2`);
  if (bareHandle(want.agentHandle) !== bareHandle(a.agent_handle as string)) {
    return refuse('not_what_was_asked', `answer is about ${String(a.agent_handle)}, not ${want.agentHandle}`);
  }
  if (bareHandle(want.principalHandle) !== bareHandle(a.principal_handle as string)) {
    return refuse('not_what_was_asked', `answer is for ${String(a.principal_handle)}, not ${want.principalHandle}`);
  }
  if (a.aud !== want.audience) return refuse('not_what_was_asked', `answer was asked by ${String(a.aud)}`);
  if (a.nonce !== want.nonce) return refuse('not_what_was_asked', 'answer carries another nonce');
  if (asksCall) {
    if (a.question !== 'call' || a.args_sha256 !== want.argsSha256) {
      return refuse('not_what_was_asked', 'answer is not about that call');
    }
  } else {
    if (a.question !== 'class' || 'args_sha256' in a || 'acted_at' in a) {
      return refuse('not_what_was_asked', 'answer is about one call already made, not about acting now');
    }
    if (want.resourceClass !== (a.resource_class ?? null)) {
      return refuse(
        'not_what_was_asked',
        `answer is about ${String(a.resource_class)}, not ${String(want.resourceClass)}`,
      );
    }
    const amount = a.amount ?? null;
    const currency = a.currency ?? null;
    if ((amount !== null || currency !== null) && (want.amount === undefined || want.currency === undefined)) {
      return refuse('not_what_was_asked', 'answer is about a valued act; expect needs amount and currency');
    }
    if (want.amount !== undefined && want.amount !== amount) {
      return refuse('not_what_was_asked', `answer is about an amount of ${String(amount)}, not ${want.amount}`);
    }
    if (want.currency !== undefined && want.currency !== currency) {
      return refuse('not_what_was_asked', `answer is in ${String(currency)}, not ${want.currency}`);
    }
  }

  // 4. It says yes, and the agent itself presented it.
  if (a.covered !== true) return refuse('not_covered', 'the answer is no');
  if (a.presenter_proved !== true && opts.allowUnprovedPresenter !== true) {
    return refuse('presenter_unproved', 'the named agent did not present this answer to you');
  }

  // 5. It is fresh, and the grant behind it has not ended.
  const now = (opts.now ?? new Date()).getTime();
  const resolvedAt = parseInstant(a.resolved_at);
  if (resolvedAt === null) return refuse('malformed', 'resolved_at is not a date');
  const maxAge = opts.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (resolvedAt > now + CLOCK_SKEW_SECONDS * 1000) return refuse('stale', 'the answer is dated in the future');
  if (now - resolvedAt > maxAge * 1000) return refuse('stale', `the answer is older than ${maxAge} seconds`);
  let validUntil: number | null = null;
  if (a.valid_until !== null && a.valid_until !== undefined) {
    validUntil = parseInstant(a.valid_until);
    if (validUntil === null) return refuse('malformed', 'valid_until is not a date');
    if (validUntil <= now) return refuse('grant_ended', 'the grant behind the answer has ended');
  }

  // 6. It has not been used before. This runs last. A refused answer spends nothing.
  if (opts.claimJti) {
    const ttl = maxAge + CLOCK_SKEW_SECONDS;
    if (!(await opts.claimJti(a.jti as string, ttl))) return refuse('replayed', 'this answer has already been used');
  }

  const result: ActsForAnswerResult = {
    ok: true,
    question: a.question as 'class' | 'call',
    jti: a.jti as string,
    agentHandle: a.agent_handle as string,
    principalHandle: a.principal_handle as string,
    resourceClass: (a.resource_class as string | null | undefined) ?? null,
    validUntil: (a.valid_until as string | null | undefined) ?? null,
    resolvedAt: a.resolved_at as string,
  };
  if ('acted_at' in a) result.actedAt = (a.acted_at as string | null) ?? null;
  return result;
}

/**
 * A single-process `jti` store for {@link VerifyActsForAnswerOptions.claimJti}.
 * Enough for one server; a fleet of them needs a shared store (for example a
 * Redis `SET key 1 NX EX ttl`, which is what ~alter's own receiving side uses).
 */
export function memoryJtiClaim(): (jti: string, ttlSeconds: number) => Promise<boolean> {
  const seen = new Map<string, number>();
  return async (jti, ttlSeconds) => {
    const now = Date.now();
    for (const [k, until] of seen) if (until <= now) seen.delete(k);
    if (seen.has(jti)) return false;
    seen.set(jti, now + ttlSeconds * 1000);
    return true;
  };
}
