/**
 * Reader for the `_mcp.<domain>` Discovery Record.
 *
 * Follows draft-morrison-mcp-dns-discovery-11 sections 5.1 to 5.7. Pure and
 * synchronous: it takes the TXT RDATA a resolver returned (each RDATA as its
 * list of character-strings) and, for the SVCB form, the ServiceMode targets,
 * and returns the usable endpoints in the order a client should try them.
 */

export type McpTransport = 'streamable-http' | 'sse' | 'stdio-url';

const TRANSPORTS: readonly string[] = ['streamable-http', 'sse', 'stdio-url'];

export interface McpEndpoint {
  /** The https URL to connect to. */
  url: string;
  transport: McpTransport;
  /** `txtvers` for a Discovery Record, `legacy` for a v=mcp1 record (5.7). */
  form: 'discovery' | 'legacy';
  priority: number;
  /** Ed25519 key the endpoint should present, when the record carries one. */
  pk?: string;
  epoch?: number;
  fields: Record<string, string>;
}

export interface SvcbTarget {
  priority: number;
  /** TargetName without or with its trailing dot; "." names the owner. */
  target: string;
}

export interface McpRecordResult {
  endpoints: McpEndpoint[];
  /** Why the client proceeds to the HTTPS fallback, when it does. */
  fallbackReason?: string;
}

const NONNEG_INT = /^(0|[1-9][0-9]*)$/;

function splitPair(s: string): [string, string] | null {
  const i = s.indexOf('=');
  if (i <= 0) return null;
  return [s.slice(0, i).toLowerCase(), s.slice(i + 1)];
}

/** One Discovery Record: one key=value pair per character-string (5.2, 5.6). */
function pairsOfDiscoveryRecord(strings: string[]): Record<string, string> | null {
  if (strings[0] !== 'txtvers=1') return null; // 5.3.1: skip anything else
  const out: Record<string, string> = {};
  for (const s of strings) {
    const pair = splitPair(s);
    if (!pair) continue; // a string with no key is not a field
    // A key appearing twice: the first is used (5.2, RFC 6763 6.4).
    if (!(pair[0] in out)) out[pair[0]] = pair[1];
  }
  return out;
}

/** A v=mcp1 record: strings concatenated, then `;`-delimited fields (5.7). */
function pairsOfLegacyRecord(strings: string[]): Record<string, string> | null {
  const joined = strings.join('');
  if (!joined.startsWith('v=mcp1')) return null;
  const out: Record<string, string> = {};
  for (const part of joined.split(';').slice(1)) {
    const pair = splitPair(part.trim());
    if (pair && !(pair[0] in out)) out[pair[0]] = pair[1];
  }
  return out;
}

function validHttpsUrl(value: string): URL | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
  return u;
}

/**
 * Steps A and B of 5.3.6. Returns the transport, or null where the record
 * is skipped (unknown family, or unrecognised transport value).
 */
function readTransport(fields: Record<string, string>): McpTransport | null {
  const proto = fields['proto'];
  const transport = fields['transport'];
  // Step A: the family.
  const protoIsTransport = proto !== undefined && TRANSPORTS.includes(proto);
  if (proto !== undefined && proto !== 'mcp' && !protoIsTransport) return null;
  // Step B: the transport.
  if (transport !== undefined) {
    return TRANSPORTS.includes(transport) ? (transport as McpTransport) : null;
  }
  if (protoIsTransport) return proto as McpTransport;
  return 'streamable-http';
}

/** Fields whose value is malformed make the record malformed (5.2): discard. */
function fieldsAreWellFormed(fields: Record<string, string>): boolean {
  for (const k of ['priority', 'epoch', 'ttl']) {
    if (k in fields && !NONNEG_INT.test(fields[k])) return false;
  }
  if ('pk' in fields && !/^[a-z0-9-]+:[A-Za-z0-9_-]+$/.test(fields['pk'])) return false;
  return true;
}

function toEndpoint(
  fields: Record<string, string>,
  url: string,
  form: McpEndpoint['form'],
  priority: number,
): McpEndpoint | null {
  const transport = readTransport(fields);
  if (!transport) return null;
  const ep: McpEndpoint = { url, transport, form, priority, fields };
  if (fields['pk']) ep.pk = fields['pk'];
  if (fields['epoch'] !== undefined) ep.epoch = Number(fields['epoch']);
  return ep;
}

/**
 * Read the `_mcp` answer for a domain.
 *
 * @param txt   TXT RDATA, each as its character-strings, never concatenated
 *              except for a v=mcp1 record (5.6, 5.7).
 * @param svcb  ServiceMode records at the same owner name, when the caller
 *              queried SVCB (5.1). Omit where SVCB was not queried.
 */
export function readMcpRecords(txt: string[][], svcb: SvcbTarget[] = []): McpRecordResult {
  const discovery: Record<string, string>[] = [];
  const legacy: Record<string, string>[] = [];
  for (const strings of txt) {
    if (strings.length === 0) continue;
    if (strings[0].startsWith('v=mcp1')) {
      const f = pairsOfLegacyRecord(strings);
      if (f) legacy.push(f);
      continue;
    }
    // 5.3.1: a record whose first string is not txtvers=1 is skipped. A
    // record that does not begin txtvers= at all is not a Discovery Record.
    if (!strings[0].startsWith('txtvers=')) continue;
    const f = pairsOfDiscoveryRecord(strings);
    if (f) discovery.push(f);
  }

  const serviceMode = svcb.filter((s) => s.priority > 0 && s.target !== '.' && s.target !== '');

  // SVCB form (5.1): exactly one Discovery Record, built from target + path.
  if (serviceMode.length > 0 && discovery.length > 0) {
    if (discovery.length > 1) {
      return { endpoints: [], fallbackReason: 'more than one Discovery Record beside SVCB' };
    }
    const fields = discovery[0];
    const path = fields['path'];
    if (!fieldsAreWellFormed(fields) || !path || !path.startsWith('/')) return { endpoints: [] };
    const endpoints: McpEndpoint[] = [];
    for (const s of [...serviceMode].sort((a, b) => a.priority - b.priority)) {
      const url = validHttpsUrl(`https://${s.target.replace(/\.$/, '')}${path}`);
      if (!url) continue;
      // url and priority in the record are ignored in this form.
      const ep = toEndpoint(fields, url.toString(), 'discovery', s.priority);
      if (ep) endpoints.push(ep);
    }
    return { endpoints };
  }

  // TXT-only form (5.1): skip a record with no usable url, sort by priority.
  const candidates: { fields: Record<string, string>; form: McpEndpoint['form'] }[] = [
    ...discovery.map((fields) => ({ fields, form: 'discovery' as const })),
  ];
  // 5.7: v=mcp1 is read only where no Discovery Record exists.
  if (discovery.length === 0) {
    candidates.push(...legacy.map((fields) => ({ fields, form: 'legacy' as const })));
  }
  const endpoints: McpEndpoint[] = [];
  for (const { fields, form } of candidates) {
    if (!fieldsAreWellFormed(fields)) continue;
    const raw = fields['url'];
    if (!raw) continue;
    const url = validHttpsUrl(raw);
    if (!url) continue; // a malformed defined field discards the record (5.2)
    const priority = fields['priority'] !== undefined ? Number(fields['priority']) : 10;
    const ep = toEndpoint(fields, url.toString(), form, priority);
    if (ep) endpoints.push(ep);
  }
  endpoints.sort((a, b) => a.priority - b.priority);
  return { endpoints };
}
