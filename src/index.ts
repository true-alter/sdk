/**
 * @truealter/sdk: ~alter Identity SDK
 *
 * Query the continuous identity field from any JavaScript/TypeScript
 * environment. Wraps the publicly advertised ~alter MCP tools at
 * `https://mcp.truealter.com/api/v1/mcp` (38 free L0 + 9 premium L1-L5 =
 * 47 total). The live counts are in `ADVERTISED_TOOL_COUNTS` (pricing.generated).
 * First-class TypeScript types, x402 micropayment support, and ES256
 * provenance verification.
 *
 * The ~alter endpoint discovery anchor is `truealter.com`: see
 * `discover()` for the cascade. The default MCP wire endpoint is
 * `https://mcp.truealter.com/api/v1/mcp`; the bare host
 * `https://mcp.truealter.com` is the branded discovery surface and
 * returns `405 Method Not Allowed` for JSON-RPC POSTs.
 */

// High-level client (most consumers start here)
export { AlterClient, DEFAULT_DOMAIN, DEFAULT_ENDPOINT } from './client.js';
export type { AlterClientOptions } from './client.js';

// Low-level transport
export {
  MCPClient,
  MCP_PROTOCOL_VERSION,
  type MCPCallOptions,
  type MCPCallToolResult,
  type MCPClientInfo,
  type MCPClientOptions,
  type MCPContentBlock,
  type MCPListToolsResult,
  type MCPSigningOptions,
  type MCPToolDefinition,
  type MCPToolSignatureMeta,
} from './mcp.js';

// ES256 per-invocation signing
export {
  canonicalArgsSha256,
  canonicalStringify,
  INVOCATION_CLOCK_SKEW_SECONDS,
  INVOCATION_DEFAULT_TTL_SECONDS,
  INVOCATION_MAX_TTL_SECONDS,
  loadPrivateKey,
  signInvocation,
  verifyInvocation,
  type InvocationClaims,
  type InvocationRefusal,
  type InvocationVerification,
  type P256PublicJwk,
  type SignInvocationOptions,
  type VerifyInvocationOptions,
} from './signing.js';

// Canonical JSON profile and the strict wire parser
export {
  CANONICAL_MAX_DEPTH,
  CANONICAL_MAX_SAFE_INTEGER,
  canonicalizeWireText,
  parseStrictWire,
} from './canonical.js';

// Discovery
export { clearDiscoveryCache, discover, type DiscoveryOptions, type DiscoveryResult } from './discovery.js';

// Auth & Ed25519
export {
  base64urlDecode,
  base64urlEncode,
  decodeDid,
  encodeDid,
  generateKeypair,
  keypairFromPrivateKey,
  sign,
  verify,
  type ApiKeyConfig,
  type Ed25519Keypair,
} from './auth.js';

// Provenance
export {
  DEFAULT_VERIFY_AT_ALLOWLIST,
  fetchPublicKeys,
  resolveVerifyAt,
  verifyProvenance,
  verifyToolSignatures,
  type JsonWebKey,
  type JwksDocument,
  type ProvenanceEnvelope,
  type ProvenancePayload,
  type ProvenanceVerification,
  type SignedToolDefinition,
  type ToolSignatureMap,
  type ToolSignatureResult,
  type VerifyProvenanceOptions,
  type VerifyToolSignaturesOptions,
} from './provenance.js';

// x402
export { parsePaymentHeader, X402Client, type X402ClientOptions, type X402Settlement, type X402Signer } from './x402.js';

// Errors
export {
  AlterAuthError,
  AlterCanonicalizationError,
  AlterDiscoveryError,
  AlterError,
  AlterInvalidResponse,
  AlterNetworkError,
  AlterPaymentRequired,
  AlterProvenanceError,
  AlterRateLimited,
  AlterTimeoutError,
  AlterToolError,
  type AlterErrorCode,
  type CanonicalRefusal,
  type PaymentEnvelope,
} from './errors.js';

// Server-side check for "Sign in with ~alter"
export {
  SIGN_IN_ISSUER,
  SIGN_IN_JWKS_URL,
  clearSignInKeyCache,
  verifySignIn,
  type SignInClaims,
  type SignInJwk,
  type SignInKeySet,
  type VerifySignInOptions,
} from './sign-in.js';

// Client version-floor preflight
export {
  BelowFloorError,
  CLIENT_CHANNEL,
  CLIENT_ID,
  KNOWN_FLOOR_PUBLIC_KEYS,
  MIN_VERSION_ENDPOINT,
  canonicalJson,
  checkMinVersion,
  compareSemver,
  computeKeyId,
  verifyFloorSignature,
  type ChannelFloor,
  type CheckMinVersionOptions,
  type ClientBelowFloorEnvelope,
  type FloorDocument,
  type PreflightResult,
} from './floor-preflight.js';

// Adapters (optional helpers for editor integrations)
export { generateClaudeConfig } from './adapters/claude-code.js';
export { generateCursorConfig } from './adapters/cursor.js';
export { generateClaudeDesktopConfig } from './adapters/claude-desktop.js';
export { generateGenericMcpConfig } from './adapters/generic-mcp.js';
export type { McpServerConfig } from './adapters/generic-mcp.js';
export type { ClaudeDesktopConfig, ClaudeDesktopServerConfig, GenerateClaudeDesktopOptions } from './adapters/claude-desktop.js';

// Wire: auto-install ~alter into detected MCP clients
export {
  wire,
  unwire,
  probeAll,
  probeClaudeCode,
  probeByDir,
  detectSyncedVolume,
  readWireState,
  writeWireState,
  sha256,
  ALL_CLIENTS,
  CLAUDE_CODE,
  CURSOR,
  CLAUDE_DESKTOP,
  VSCODE,
  OPENCLAW,
  type ClientId,
  type ClientPaths,
  type ProbeResult,
  type WireOptions,
  type WireReport,
  type UnwireReport,
  type WireState,
  type WireTarget,
  type WireTargetFile,
  type WireTargetCli,
} from './wire/index.js';

// Types: re-export everything from the generated types module
export * from './types.js';

// Generated pricing surface: single source of truth for tool counts + prices
export {
  ADVERTISED_TOOL_COUNTS,
  GENERATED_TOOL_PRICING,
  GENERATED_TOOL_TIERS,
  REVENUE_SPLIT,
  TIER_PRICES,
  toolPrice,
  toolTier,
} from './pricing.generated.js';

// alter_homepage: wire format (shipped as `homepage`
// because `alter_portfolio` is taken by the attestations tool)
export type {
  HomepageCallerVertical,
  HomepageField,
  HomepageFieldProvenance,
  HomepageInput,
  HomepageManifest,
  HomepageOutput,
} from './homepage.js';
export { HOMEPAGE_LIMITS } from './homepage.js';

// Theme packs
export type {
  GreetingRegister,
  Osc8AllowedScheme,
  PaletteFloorV1,
  PaletteText,
  PanelDensity,
  StatusLineDensity,
  StatusLineSlot,
  ThemeAssets,
  ThemeLockEntry,
  ThemeManifestV1,
  ThemeMeta,
  ThemeOpener,
  ThemePalette,
  ThemeRenderHints,
  ThemeShareInput,
  ThemeShareOutput,
  ThemeSigil,
  ThemeSignatureManifest,
  ThemeStatusLine,
  ThemesLockV1,
} from './themes.js';
export { OSC8_ALLOWED_SCHEMES, THEME_LIMITS } from './themes.js';

// Acts-for answers, checked at the receiving end
export {
  ACTS_FOR_ANSWER_DOMAIN_TAG,
  ALTER_KEYS_URL,
  memoryJtiClaim,
  verifyActsForAnswer,
  type ActsForAnswer,
  type ActsForAnswerResult,
  type ActsForExpectation,
  type ActsForRefusal,
  type AlterKeySet,
  type VerifyActsForAnswerOptions,
} from './acts-for-answer.js';

// Role passes, checked offline from the full signed pass
export {
  ROLE_PASS_DOMAIN_TAG,
  ROLE_PASS_MAX_AGE_SECONDS,
  decodeRolePass,
  verifyRolePass,
  type RolePass,
  type RolePassExpectation,
  type RolePassRefusal,
  type RolePassResult,
  type VerifyRolePassOptions,
} from './role-pass.js';

// Package metadata
export { SDK_NAME, SDK_VERSION } from './meta.js';
