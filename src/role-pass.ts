/**
 * The offline check of a full role pass.
 *
 * A member asks ~alter for a short signed pass stating their own role in a
 * collective, for a role the collective allows on a pass (the
 * `alter_confirm_caller_check` tool). The person they contact usually checks it by
 * typing its short code into ~alter. That online check also confirms the role
 * is still held, spends the pass, and warns when the collective's handle looks
 * like an older collective's.
 *
 * This module is the other route: it checks the FULL signed pass with the
 * published key set alone and asks ~alter nothing. It proves ~alter signed
 * this pass for this holder, collective and role within the last five
 * minutes, and that nothing changed since. It cannot see whether the role is
 * still held now, or whether the collective imitates an older one. Show its
 * answer as signed and recent, never as the online check's plain good.
 *
 * What is signed. The six fields `jti`, `holder_handle`, `member_tag`,
 * `collective_handle`, `role` and `resolved_at` are written out as canonical
 * JSON (RFC 8785) and hashed with SHA-256; the digest is `sha256:` plus the
 * hex. The signature is Ed25519 over the domain tag `alter-role-pass-v1:`
 * followed by the raw 32-byte digest, by the published key whose `kid`
 * matches `key_id`. A pass carries exactly those six fields plus `digest`,
 * `signature` and `key_id`, each one text, and nothing else.
 *
 * The single-use claim on `jti` runs last. A pass that fails any other check
 * never spends its identifier.
 */

import * as ed25519 from '@noble/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

import { ALTER_KEYS_URL, bareHandle, fetchKeySet, type AlterKeySet } from './acts-for-answer.js';
import { base64urlDecode } from './auth.js';
import { canonicalStringify } from './canonical.js';

/** The tag a role pass signature is made over, ahead of the raw digest. */
export const ROLE_PASS_DOMAIN_TAG = 'alter-role-pass-v1:';

/** The oldest pass accepted, in seconds. A caller may only shorten it. */
export const ROLE_PASS_MAX_AGE_SECONDS = 300;

const PAYLOAD_FIELDS = ['jti', 'holder_handle', 'member_tag', 'collective_handle', 'role', 'resolved_at'] as const;
const SEAL_FIELDS = ['digest', 'signature', 'key_id'] as const;
const CLOCK_SKEW_SECONDS = 60;
const MAX_TOKEN_CHARS = 4096;

export interface RolePass {
  jti: string;
  holder_handle: string;
  member_tag: string;
  collective_handle: string;
  role: string;
  resolved_at: string;
  digest: string;
  signature: string;
  key_id: string;
}

/** What the checking side expects the pass to be about. */
export interface RolePassExpectation {
  /** The ~handle of the person who contacted you. */
  holderHandle?: string;
  /** The collective they say they are from. */
  collectiveHandle?: string;
  /** The role they say they hold. Compared exactly. */
  role?: string;
}

export interface VerifyRolePassOptions {
  /** Check against this key set. When absent, the key set is fetched. */
  keySet?: AlterKeySet;
  /** Where to fetch the key set. Must be https. Defaults to {@link ALTER_KEYS_URL}. */
  keysUrl?: string;
  fetch?: typeof fetch;
  /** Refuse a pass naming anything else. Handles compare without the `~` and case. */
  expect?: RolePassExpectation;
  /** Oldest pass accepted. Capped at {@link ROLE_PASS_MAX_AGE_SECONDS}. */
  maxAgeSeconds?: number;
  /** The clock. Defaults to now. */
  now?: Date;
  /**
   * Claim the pass's `jti` for first use. Resolve `true` the first time and
   * `false` on any repeat. Without it, the caller is responsible for refusing
   * a replayed pass.
   */
  claimJti?: (jti: string, ttlSeconds: number) => Promise<boolean>;
}

export type RolePassRefusal =
  | 'malformed'
  | 'digest_mismatch'
  | 'key_set_unavailable'
  | 'unknown_key'
  | 'bad_signature'
  | 'not_what_was_asked'
  | 'stale'
  | 'replayed';

export type RolePassResult =
  | {
      ok: true;
      jti: string;
      holderHandle: string;
      collectiveHandle: string;
      role: string;
      resolvedAt: string;
      /** Always false: an offline check never reads live standing or lookalike collectives. */
      checkedOnline: false;
    }
  | { ok: false; reason: RolePassRefusal; detail: string };

const refuse = (reason: RolePassRefusal, detail: string): RolePassResult => ({ ok: false, reason, detail });

/**
 * The pass a value carries: the one-string form (base64url of the pass's
 * canonical JSON, no padding), the pass's own JSON text, or the pass object.
 * `null` for anything that is not exactly one pass.
 */
export function decodeRolePass(value: unknown): RolePass | null {
  let body: unknown = value;
  if (typeof value === 'string') {
    if (!value || value.length > MAX_TOKEN_CHARS) return null;
    try {
      const text = value.trimStart().startsWith('{')
        ? value
        : new TextDecoder('utf-8', { fatal: true }).decode(base64urlDecode(value));
      body = JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const names = Object.keys(b);
  const wanted = new Set<string>([...PAYLOAD_FIELDS, ...SEAL_FIELDS]);
  if (names.length !== wanted.size || !names.every((n) => wanted.has(n))) return null;
  for (const n of names) if (typeof b[n] !== 'string' || (b[n] as string).length === 0) return null;
  return b as unknown as RolePass;
}

/**
 * Check a full role pass offline.
 *
 * Resolves `{ ok: true }` only when the pass is exactly one pass, signed by a
 * published ~alter key and unaltered, about what was expected, at most five
 * minutes old, and (when `claimJti` is given) not used before. Never throws
 * for a bad pass; a refusal names its reason.
 */
export async function verifyRolePass(pass: unknown, opts: VerifyRolePassOptions = {}): Promise<RolePassResult> {
  const p = decodeRolePass(pass);
  if (p === null) return refuse('malformed', 'not exactly one role pass');

  // 1. The digest is over the six signed fields.
  const payload: Record<string, string> = {};
  for (const name of PAYLOAD_FIELDS) payload[name] = p[name];
  let canonical: string;
  try {
    canonical = canonicalStringify(payload);
  } catch (err) {
    return refuse('malformed', `pass cannot be canonicalised: ${(err as Error).message}`);
  }
  const rawDigest = sha256(new TextEncoder().encode(canonical));
  if (p.digest !== `sha256:${bytesToHex(rawDigest)}`) {
    return refuse('digest_mismatch', 'the pass was changed after it was signed');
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
    signature = hexToBytes(p.signature);
  } catch {
    return refuse('malformed', 'signature is not hex');
  }
  if (signature.length !== 64) return refuse('malformed', 'signature is not 64 bytes');
  const tag = new TextEncoder().encode(ROLE_PASS_DOMAIN_TAG);
  const message = new Uint8Array(tag.length + rawDigest.length);
  message.set(tag, 0);
  message.set(rawDigest, tag.length);
  let keyFound = false;
  let verified = false;
  for (const jwk of keySet.keys) {
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || jwk.kid !== p.key_id || typeof jwk.x !== 'string') continue;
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
  if (!keyFound) return refuse('unknown_key', `no published Ed25519 key with kid ${p.key_id}`);
  if (!verified) return refuse('bad_signature', 'the signature does not verify');

  // 3. It is about what the checking side expected.
  const want = opts.expect ?? {};
  if (want.holderHandle !== undefined && bareHandle(want.holderHandle) !== bareHandle(p.holder_handle)) {
    return refuse('not_what_was_asked', `pass is for ${p.holder_handle}, not ${want.holderHandle}`);
  }
  if (want.collectiveHandle !== undefined && bareHandle(want.collectiveHandle) !== bareHandle(p.collective_handle)) {
    return refuse('not_what_was_asked', `pass is from ${p.collective_handle}, not ${want.collectiveHandle}`);
  }
  if (want.role !== undefined && want.role !== p.role) {
    return refuse('not_what_was_asked', `pass names the role ${p.role}, not ${want.role}`);
  }

  // 4. It is fresh. The age can only be shortened.
  const now = (opts.now ?? new Date()).getTime();
  const resolvedAt = Date.parse(p.resolved_at);
  if (Number.isNaN(resolvedAt)) return refuse('malformed', 'resolved_at is not a date');
  const maxAge = Math.min(opts.maxAgeSeconds ?? ROLE_PASS_MAX_AGE_SECONDS, ROLE_PASS_MAX_AGE_SECONDS);
  if (resolvedAt > now + CLOCK_SKEW_SECONDS * 1000) return refuse('stale', 'the pass is dated in the future');
  if (now - resolvedAt > maxAge * 1000) return refuse('stale', `the pass is older than ${maxAge} seconds`);

  // 5. It has not been used before. This runs last. A refused pass spends nothing.
  if (opts.claimJti && !(await opts.claimJti(p.jti, Math.max(2 * ROLE_PASS_MAX_AGE_SECONDS, 600)))) {
    return refuse('replayed', 'this pass has already been used');
  }

  return {
    ok: true,
    jti: p.jti,
    holderHandle: p.holder_handle,
    collectiveHandle: p.collective_handle,
    role: p.role,
    resolvedAt: p.resolved_at,
    checkedOnline: false,
  };
}
