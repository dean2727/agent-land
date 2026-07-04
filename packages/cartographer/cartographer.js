// Cartographer — the mapping engine. Two pure functions:
//   classifyTool(taxonomy, {name, mcp_server, description}) → domain key
//   buildPassport(taxonomy, manifest) → { archetype, districts, equipment, tool_domains }
// Resolution order (docs/architecture.md §3):
//   exact tool name > glob > mcp server identity > description keywords > default.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMcpToolName } from '../protocol/alp.js';

export function loadTaxonomy() {
  const path = fileURLToPath(new URL('./taxonomy.json', import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8'));
}

function globToRegExp(glob) {
  return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
}

export function classifyTool(taxonomy, tool) {
  let name = tool.name ?? '';
  let server = tool.mcp_server ?? null;
  const parsed = parseMcpToolName(name);
  if (parsed) {
    server = server ?? parsed.server;
    name = parsed.tool;
  }
  const desc = (tool.description ?? '').toLowerCase();
  const serverNorm = server ? server.toLowerCase().replace(/[^a-z0-9]+/g, '_') : null;

  const pass = (kind) => {
    for (const rule of taxonomy.rules) {
      const m = rule.match;
      if (kind === 'exact' && m.tool_name?.some((t) => t.toLowerCase() === name.toLowerCase())) return rule.domain;
      if (kind === 'glob' && m.tool_name_glob?.some((g) => globToRegExp(g).test(name))) return rule.domain;
      if (kind === 'server' && serverNorm && m.mcp_server?.some((s) => serverNorm.includes(s.replace(/[^a-z0-9]+/g, '_')))) return rule.domain;
      if (kind === 'keywords' && desc && m.description_keywords?.some((k) => desc.includes(k))) return rule.domain;
    }
    return null;
  };

  // MCP server identity outranks name globs for MCP tools: the server tells us
  // what the integration *is*; the tool name only tells us the verb.
  const order = server ? ['exact', 'server', 'glob', 'keywords'] : ['exact', 'glob', 'keywords'];
  for (const kind of order) {
    const domain = pass(kind);
    if (domain) return domain;
  }
  return taxonomy.default;
}

const ARCHETYPE_KEYWORDS = [
  ['smith',       ['code', 'coding', 'build', 'ship', 'engineer', 'develop', 'release']],
  ['scholar',     ['research', 'retriev', 'summar', 'analy', 'read', 'investigate']],
  ['innkeeper',   ['support', 'concierge', 'conversation', 'assist', 'help desk', 'customer']],
  ['watchkeeper', ['monitor', 'on-call', 'oncall', 'alert', 'ops', 'incident', 'watch']],
  ['alchemist',   ['data', 'pipeline', 'etl', 'metric', 'dashboard']],
  ['clockwright', ['schedul', 'cron', 'automat', 'recurring']],
  ['foreman',     ['orchestrat', 'manager', 'coordinat', 'dispatch', 'fleet']],
];

export function inferArchetype(role) {
  const r = (role ?? '').toLowerCase();
  for (const [archetype, keywords] of ARCHETYPE_KEYWORDS) {
    if (keywords.some((k) => r.includes(k))) return archetype;
  }
  return 'traveler'; // conservative: when unsure, never wrong
}

export function buildPassport(taxonomy, manifest) {
  const toolDomains = {}; // "server::name" or name → domain
  const districts = new Set(['town_square']); // every citizen may stand before humans
  const equipment = [];

  const allTools = [
    ...(manifest.harness?.tools ?? []).map((t) => (typeof t === 'string' ? { name: t } : t)),
    ...(manifest.harness?.mcp_servers ?? []).flatMap((s) =>
      (s.tools?.length ? s.tools : ['*']).map((t) => ({ name: t === '*' ? s.name : t, mcp_server: s.name }))
    ),
  ];

  for (const tool of allTools) {
    const domain = classifyTool(taxonomy, tool);
    const key = tool.mcp_server ? `${tool.mcp_server}::${tool.name}` : tool.name;
    toolDomains[key] = domain;
    const d = taxonomy.domains[domain];
    districts.add(d.district);
    if (d.equipment && !equipment.includes(d.equipment)) equipment.push(d.equipment);
  }

  return {
    taxonomy_version: taxonomy.version,
    archetype: manifest.archetype_hint ?? inferArchetype(manifest.role),
    districts: [...districts],
    equipment: equipment.slice(0, 4), // max 4 visible items (docs/world-design.md)
    mcp_ships: (manifest.harness?.mcp_servers ?? []).map((s) => s.name),
    tool_domains: toolDomains,
  };
}

export function districtForTool(taxonomy, toolName, mcpServer = null) {
  const domain = classifyTool(taxonomy, { name: toolName, mcp_server: mcpServer });
  return { domain, ...taxonomy.domains[domain] };
}
