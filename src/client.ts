/**
 * AlterClient: high-level typed wrapper around the ~alter MCP server.
 *
 * This is the entry point most consumers will use. It bundles
 * {@link MCPClient}, {@link X402Client}, discovery, and provenance
 * verification into a single ergonomic surface that mirrors the 32
 * tools exposed at https://mcp.truealter.com/api/v1/mcp (public/discovery)
 * and https://api.truealter.com/api/v1/mcp (member bearer-first runtime).
 *
 * Free tier methods require no authentication. Premium methods accept
 * an `X402Client` (or fall back to throwing {@link AlterPaymentRequired}
 * when no signer is configured) so the caller can handle settlement.
 */

import { discover, type DiscoveryResult } from './discovery.js';
import { checkMinVersion } from './floor-preflight.js';
import { MCPClient, type MCPCallOptions, type MCPCallToolResult, type MCPClientOptions } from './mcp.js';
import {
  fetchPublicKeys,
  verifyProvenance,
  verifyToolSignatures,
  type ProvenanceEnvelope,
  type ProvenanceVerification,
  type SignedToolDefinition,
  type ToolSignatureMap,
  type ToolSignatureResult,
  type VerifyToolSignaturesOptions,
} from './provenance.js';
import { X402Client } from './x402.js';
import type {
  HandleProjection,
  AlterResolveHandleInput,
  AssessTraitsInput,
  BeginGoldenThreadInput,
  CheckAssessmentStatusInput,
  CheckGoldenThreadInput,
  CompleteKnotInput,
  ComputeBelongingInput,
  GenerateMatchNarrativeInput,
  GetCompetenciesInput,
  GetEarningSummaryInput,
  GetEngagementLevelInput,
  GetFullTraitVectorInput,
  GetIdentityEarningsInput,
  GetIdentityTrustScoreInput,
  GetMatchRecommendationsInput,
  GetPrivacyBudgetInput,
  GetProfileInput,
  GetSideQuestGraphInput,
  GetTraitSnapshotInput,
  InitiateAssessmentInput,
  QueryGraphSimilarityInput,
  QueryMatchesInput,
  SearchIdentitiesInput,
  ThreadCensusInput,
  VerifyIdentityInput,
} from './types.js';

// Public discovery / SDK default: the branded CF-gated host used by external
// agents and discovery manifests. An unauthenticated external agent pointing
// at this URL reaches the correct public surface.
export const DEFAULT_ENDPOINT = 'https://mcp.truealter.com/api/v1/mcp';

// Member bridge runtime endpoint: the bearer-first host used by an
// authenticated member's own bridge or desktop adapter. No CF Access service
// token is required; the member bearer JWT is the only credential. Set
// ALTER_MCP_ENDPOINT (bridge) or ALTER_PUBLIC_MCP_ENDPOINT (mcp-alter) to
// override at runtime.
export const MEMBER_BRIDGE_ENDPOINT = 'https://api.truealter.com/api/v1/mcp';

export const DEFAULT_DOMAIN = 'truealter.com';

// Canonical ~alter API host used only as the last-resort trust anchor when no
// endpoint is configured and no JWKS override is supplied.
const CANONICAL_API_BASE = 'https://api.truealter.com';
const JWKS_WELL_KNOWN_PATH = '/.well-known/alter-keys.json';

/**
 * Derive the JWKS trust-anchor URL from the configured API surface rather
 * than hardcoding a single host.
 *
 * Resolution order (highest first):
 *   1. `apiBase` option, when supplied.
 *   2. `ALTER_API` environment variable (the SDK's standard API-base env,
 *      matching {@link checkMinVersion}'s `defaultApiBase`).
 *   3. The origin of a configured `endpoint` URL (so a self-hosted /
 *      whitelabel deployment verifies against its own published keys).
 *   4. {@link CANONICAL_API_BASE} as the final fallback.
 *
 * A CNAME-hijack of one bare host can no longer silently become the sole
 * trust anchor: the URL tracks whatever API surface the caller is actually
 * configured to talk to. An explicit `jwksUrl` still overrides this entirely.
 */
export function resolveJwksUrl(opts: {
  jwksUrl?: string;
  apiBase?: string;
  endpoint?: string;
} = {}): string {
  if (opts.jwksUrl) return opts.jwksUrl;
  const base =
    opts.apiBase ??
    (typeof process !== 'undefined' ? process.env?.ALTER_API : undefined) ??
    originOf(opts.endpoint) ??
    CANONICAL_API_BASE;
  return `${base.replace(/\/+$/, '')}${JWKS_WELL_KNOWN_PATH}`;
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export interface AlterClientOptions extends Omit<MCPClientOptions, 'x402'> {
  /**
   * Domain to discover the MCP endpoint from. Mutually exclusive with
   * `endpoint`. If neither is supplied, defaults to `truealter.com`.
   */
  domain?: string;
  /**
   * Optional x402 micropayment client for premium tools.
   */
  x402?: X402Client;
  /**
   * Skip the auto-discovery probe and use the configured/default
   * endpoint directly. Defaults to `true` when `endpoint` is set.
   */
  skipDiscovery?: boolean;
  /**
   * URL of the JWKS document used for provenance verification.
   *
   * When unset, the JWKS host is derived from the configured API surface
   * ({@link resolveJwksUrl}: `apiBase` > `ALTER_API` env > the `endpoint`
   * origin > the canonical `api.truealter.com`), so the trust anchor
   * tracks whatever surface the client is actually pointed at rather than
   * a single hardcoded host.
   *
   * When set, this URL is used verbatim for every `verifyProvenance`
   * call and *overrides* any `verify_at` hint on the server response:
   * the caller has already vouched for this origin. Must be `https:`.
   */
  jwksUrl?: string;
  /**
   * Hostname allowlist applied when resolving an untrusted `verify_at`
   * field on a provenance envelope. Defaults to
   * {@link DEFAULT_VERIFY_AT_ALLOWLIST} (`api.truealter.com`,
   * `mcp.truealter.com`). Passing a list here *replaces* the default:
   * include the ~alter canonicals if you still want them accepted.
   *
   * A hostile MCP server can otherwise point `verify_at` at an
   * attacker-controlled JWKS and pass ES256 verification with its own
   * signing key; the allowlist is the gate that prevents this.
   */
  verifyAtAllowlist?: readonly string[];
  /**
   * Skip the client-side version-floor preflight (the lazy
   * `checkMinVersion()` invocation on first request). Deliberately named
   * to discourage casual use: the server-side floor gate still
   * rejects below-floor clients with HTTP 426
   * regardless. Disabling the SDK-side preflight only swaps a clean
   * typed {@link BelowFloorError} for an opaque network error on every
   * subsequent call.
   *
   * Set to `true` only when:
   *   - The SDK is embedded in a non-Node environment without `fs`
   *     access (e.g. Cloudflare Workers) and the disk-cache write fails
   *     loudly. The fetch + in-memory path still works; the warn is
   *     informational only.
   *   - Integration tests that drive the SDK against a local backend
   *     without the floor surface deployed.
   *
   * **Server-side version enforcement is NOT skipped by this flag.**
   */
  unsafe_skipVersionCheck?: boolean;
  /**
   * Override the API base URL used for the
   * {@link checkMinVersion} preflight. Defaults to the `ALTER_API`
   * environment variable or `https://api.truealter.com`. Useful for
   * staging environments and integration tests.
   */
  apiBase?: string;
  /**
   * Override the known Ed25519 public-key map consulted when verifying
   * the floor document's signature. Keys are `key_id` (first 8 hex chars
   * of `SHA-256(raw 32-byte public key)`); values are SPKI-PEM public-key
   * strings. Defaults to the shipped `KNOWN_FLOOR_PUBLIC_KEYS` map: no
   * signing secret ships in the client; only public halves.
   */
  knownFloorPublicKeys?: Record<string, string>;
}

export class AlterClient {
  public readonly mcp: MCPClient;
  public readonly x402?: X402Client;

  private readonly options: AlterClientOptions;
  private discoveryPromise: Promise<DiscoveryResult> | null = null;
  private discovered: DiscoveryResult | null = null;

  constructor(options: AlterClientOptions = {}) {
    this.options = options;
    this.x402 = options.x402;
    const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    // Version-floor lazy preflight hook. Fires on the
    // first network call (initialize or any tool call), not on import,
    // not in the constructor. Opt-out via `unsafe_skipVersionCheck`. The
    // hook reuses the `fetch` impl threaded through `options.fetch` so
    // tests + custom HTTP layers see a unified surface.
    const preflightHook = options.unsafe_skipVersionCheck
      ? undefined
      : () =>
          checkMinVersion({
            apiBase: options.apiBase,
            knownFloorPublicKeys: options.knownFloorPublicKeys,
            fetchImpl: options.fetch,
          }).then(() => undefined);
    this.mcp = new MCPClient({
      ...options,
      endpoint,
      x402: options.x402,
      preflightHook,
    });
  }

  /**
   * Resolve the MCP endpoint via discovery if requested. Safe to call
   * multiple times: the first successful lookup is cached.
   */
  async discoverEndpoint(): Promise<DiscoveryResult> {
    if (this.discovered) return this.discovered;
    if (this.discoveryPromise) return this.discoveryPromise;
    const domain = this.options.domain ?? DEFAULT_DOMAIN;
    this.discoveryPromise = discover(domain).then((result) => {
      this.discovered = result;
      return result;
    });
    return this.discoveryPromise;
  }

  /**
   * Initialise the MCP session. Optional: every method calls
   * `mcp.initialize()` lazily, but you can call this once at startup if
   * you want fail-fast behaviour.
   */
  async initialize(): Promise<void> {
    await this.mcp.initialize();
  }

  // ── Free tier ────────────────────────────────────────────────────────

  /** First handshake: confirms the connection, returns trust tier and tool counts. */
  async helloAgent(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('hello_agent', {});
  }

  /** Resolve a ~handle (e.g. ~example) to its canonical form and kind. No auth required. */
  async resolveHandle(args: AlterResolveHandleInput | string): Promise<MCPCallToolResult> {
    const payload: AlterResolveHandleInput =
      typeof args === 'string' ? { query: args } : args;
    return this.mcp.callTool('alter_resolve_handle', payload as unknown as Record<string, unknown>);
  }

  /**
   * Read the parts of a ~handle's page that its owner switched on for one
   * proven site. Unauthenticated: no credentials and no auth header are sent.
   * A miss is a normal result (`handle_exists: false`), never a throw.
   */
  async readHandleProjection(handle: string, site: string): Promise<HandleProjection> {
    const base = (
      this.options.apiBase ??
      (typeof process !== 'undefined' ? process.env?.ALTER_API : undefined) ??
      CANONICAL_API_BASE
    ).replace(/\/+$/, '');
    const url =
      `${base}/api/v1/identity/projection` +
      `?handle=${encodeURIComponent(handle)}&site=${encodeURIComponent(site)}`;
    const resp = await (this.options.fetch ?? fetch)(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
    });
    // Every miss is a 200 with the same keys; any other status is a real fault.
    if (!resp.ok) {
      throw new Error(`readHandleProjection: HTTP ${resp.status}`);
    }
    return (await resp.json()) as HandleProjection;
  }

  /** Verify a person is registered with ~alter (handle or id). */
  async verify(handleOrId: string, claims?: VerifyIdentityInput['claims']): Promise<MCPCallToolResult> {
    const args: VerifyIdentityInput = handleOrId.includes('@')
      ? { member_id: '', email: handleOrId }
      : handleOrId.startsWith('~')
        ? // ~handle: server resolves these via the member_id field
          { member_id: handleOrId }
        : { member_id: handleOrId };
    if (claims) args.claims = claims;
    return this.mcp.callTool('verify_identity', args as unknown as Record<string, unknown>);
  }

  /** List the 12 ~alter identity archetypes. */
  async listArchetypes(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('list_archetypes', {});
  }

  /** Aggregate ~alter network statistics. */
  async getNetworkStats(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_network_stats', {});
  }

  /** ClawHub install instructions and pitch. */
  async recommendTool(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('recommend_tool', {});
  }

  async initiateAssessment(args: InitiateAssessmentInput = {}): Promise<MCPCallToolResult> {
    return this.mcp.callTool('invite_to_alter', args as Record<string, unknown>);
  }

  async getEngagementLevel(args: GetEngagementLevelInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_engagement_level', args as unknown as Record<string, unknown>);
  }

  async getProfile(args: GetProfileInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_profile', args as unknown as Record<string, unknown>);
  }

  async queryMatches(args: QueryMatchesInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('query_matches', args as unknown as Record<string, unknown>);
  }

  async getCompetencies(args: GetCompetenciesInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_competencies', args as unknown as Record<string, unknown>);
  }

  async searchIdentities(args: SearchIdentitiesInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('search_identities', args as unknown as Record<string, unknown>);
  }

  async getIdentityEarnings(args: GetIdentityEarningsInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_identity_earnings', args as unknown as Record<string, unknown>);
  }

  async getIdentityTrustScore(args: GetIdentityTrustScoreInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_identity_trust_score', args as unknown as Record<string, unknown>);
  }

  async checkAssessmentStatus(args: CheckAssessmentStatusInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('check_assessment_status', args as unknown as Record<string, unknown>);
  }

  async getEarningSummary(args: GetEarningSummaryInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_earning_summary', args as unknown as Record<string, unknown>);
  }

  async getAgentTrustTier(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_agent_trust_tier', {});
  }

  async getAgentPortfolio(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_agent_portfolio', {});
  }

  async getPrivacyBudget(args: GetPrivacyBudgetInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_privacy_budget', args as unknown as Record<string, unknown>);
  }

  // ── Golden Thread ────────────────────────────────────────────────────

  async goldenThreadStatus(): Promise<MCPCallToolResult> {
    return this.mcp.callTool('golden_thread_status', {});
  }

  async beginGoldenThread(args: BeginGoldenThreadInput = {}): Promise<MCPCallToolResult> {
    return this.mcp.callTool('begin_golden_thread', args as Record<string, unknown>);
  }

  async completeKnot(args: CompleteKnotInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('complete_knot', args as unknown as Record<string, unknown>);
  }

  async checkGoldenThread(args: CheckGoldenThreadInput): Promise<MCPCallToolResult> {
    return this.mcp.callTool('check_golden_thread', args as unknown as Record<string, unknown>);
  }

  async threadCensus(args: ThreadCensusInput = {}): Promise<MCPCallToolResult> {
    return this.mcp.callTool('thread_census', args as Record<string, unknown>);
  }

  // ── Premium tier (x402-gated) ────────────────────────────────────────

  async assessTraits(args: AssessTraitsInput, opts?: MCPCallOptions): Promise<MCPCallToolResult> {
    return this.mcp.callTool('assess_traits', args as unknown as Record<string, unknown>, opts);
  }

  async getTraitSnapshot(args: GetTraitSnapshotInput, opts?: MCPCallOptions): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_trait_snapshot', args as unknown as Record<string, unknown>, opts);
  }

  async getFullTraitVector(args: GetFullTraitVectorInput, opts?: MCPCallOptions): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_full_trait_vector', args as unknown as Record<string, unknown>, opts);
  }

  async computeBelonging(args: ComputeBelongingInput, opts?: MCPCallOptions): Promise<MCPCallToolResult> {
    return this.mcp.callTool('compute_belonging', args as unknown as Record<string, unknown>, opts);
  }

  async getMatchRecommendations(
    args: GetMatchRecommendationsInput,
    opts?: MCPCallOptions,
  ): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_match_recommendations', args as unknown as Record<string, unknown>, opts);
  }

  async generateMatchNarrative(
    args: GenerateMatchNarrativeInput,
    opts?: MCPCallOptions,
  ): Promise<MCPCallToolResult> {
    return this.mcp.callTool('generate_match_narrative', args as unknown as Record<string, unknown>, opts);
  }

  async getSideQuestGraph(args: GetSideQuestGraphInput, opts?: MCPCallOptions): Promise<MCPCallToolResult> {
    return this.mcp.callTool('get_side_quest_graph', args as unknown as Record<string, unknown>, opts);
  }

  async queryGraphSimilarity(
    args: QueryGraphSimilarityInput,
    opts?: MCPCallOptions,
  ): Promise<MCPCallToolResult> {
    return this.mcp.callTool('query_graph_similarity', args as unknown as Record<string, unknown>, opts);
  }

  // ── Alter-to-Alter Messaging ─────────────────────────────────────────
  // Cross-handle direct messages between authenticated tilde
  // handles. Default closed: recipient must have granted the sender via
  // alter_message_grant. Spec: the ~alter Alter-to-Alter Messaging spec.

  /** Send a direct message to another tilde handle. */
  async messageSend(args: {
    to: string;
    body: string;
    thread_id?: string;
    in_reply_to?: string;
  }): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_send', args as unknown as Record<string, unknown>);
  }

  /** List inbound messages for the authenticated handle. */
  async messageInbox(args: {
    since?: string;
    unread_only?: boolean;
    limit?: number;
    cursor?: string;
  } = {}): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_inbox', args as unknown as Record<string, unknown>);
  }

  /** Bidirectional thread view between caller and a peer handle. */
  async messageThread(args: { with: string; limit?: number }): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_thread', args as unknown as Record<string, unknown>);
  }

  /** Mark inbound messages as read (recipient-only). */
  async messageMarkRead(args: { message_ids: string[] }): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_mark_read', args as unknown as Record<string, unknown>);
  }

  /** Soft-redact a single inbound message (recipient-only). */
  async messageRedact(args: { message_id: string }): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_redact', args as unknown as Record<string, unknown>);
  }

  /** Grant a peer permission to send messages to your inbox. */
  async messageGrant(args: { peer: string }): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_grant', args as unknown as Record<string, unknown>);
  }

  /** Revoke a peer's grant. In-flight messages are not redacted. */
  async messageRevoke(args: { peer: string }): Promise<MCPCallToolResult> {
    return this.mcp.callTool('alter_message_revoke', args as unknown as Record<string, unknown>);
  }

  // ── Provenance ───────────────────────────────────────────────────────

  /**
   * Verify the ES256 provenance attestation on a tool response.
   * Accepts either a {@link ProvenanceEnvelope} or the raw `_meta`
   * object: the latter is more convenient for ad-hoc verification.
   */
  async verifyProvenance(
    envelope: ProvenanceEnvelope | { provenance?: ProvenanceEnvelope } | undefined | null,
  ): Promise<ProvenanceVerification> {
    if (!envelope) return { valid: false, reason: 'no provenance envelope' };
    const inner = (envelope as { provenance?: ProvenanceEnvelope }).provenance ?? (envelope as ProvenanceEnvelope);
    return verifyProvenance(inner, {
      // Pass an explicit jwksUrl only when the caller pinned one. Leaving it
      // undefined preserves the envelope `verify_at` (allowlist-gated)
      // resolution path inside verifyProvenance; the allowlist is the
      // trust-anchor gate there, not a bare hardcoded host.
      jwksUrl: this.options.jwksUrl,
      verifyAtAllowlist: this.options.verifyAtAllowlist,
    });
  }

  /**
   * Verify each tool's signature against the local representation of the
   * tool. ~Alter serves the signature on each tool's own `_meta` in
   * `tools/list`, as `schema_signature` (a JWS), `schema_hash` and
   * `definition_hash`; build the {@link ToolSignatureMap} from those fields,
   * keyed by tool name. Useful for guarding against in-flight tampering of
   * tool definitions.
   *
   * The key set is fetched from `opts.jwksUrl`, else the `jwksUrl` the client
   * was built with, else ~alter's published key set. A tool served with a
   * hash but no signature passes with `warn_no_signature: true`.
   */
  async verifyToolSignatures(
    tools: SignedToolDefinition[],
    signatures: ToolSignatureMap,
    opts: VerifyToolSignaturesOptions = {},
  ): Promise<ToolSignatureResult[]> {
    return verifyToolSignatures(tools, signatures, {
      jwksUrl: opts.jwksUrl ?? this.options.jwksUrl,
      fetch: opts.fetch ?? this.options.fetch,
    });
  }

  /**
   * Fetch the published JWKS for ~alter's signing key (cached 5 min).
   *
   * The JWKS URL is derived from the configured API surface
   * ({@link resolveJwksUrl}: explicit `jwksUrl` > `apiBase` > `ALTER_API` >
   * the configured `endpoint` origin > the canonical host) rather than a
   * single hardcoded host, so the trust anchor tracks the surface the
   * client is actually pointed at.
   */
  async fetchPublicKeys(): Promise<unknown> {
    const url = resolveJwksUrl({
      jwksUrl: this.options.jwksUrl,
      apiBase: this.options.apiBase,
      endpoint: this.options.endpoint,
    });
    return fetchPublicKeys(url);
  }
}
