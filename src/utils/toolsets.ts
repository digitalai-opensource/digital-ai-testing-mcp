/**
 * Opt-in toolsets (MCP_TOOLSETS) — cut the context cost of 200 tool definitions WITHOUT weakening the guidance that
 * keeps agents using them correctly.
 *
 * Design constraint (the fidelity concern): many past misuse fixes live in tool descriptions, and descriptions
 * cross-reference each other densely ("install_application first", "then start_inspection_session", prompts that walk
 * five tools). A transitive closure over those references pulls most tools into ANY
 * single toolset, so "load only these tools" either saves nothing or leaves guidance pointing at tools that do not exist.
 *
 * So nothing is ever removed. Every tool stays registered under its real name:
 *  - tools in a selected toolset (and the core) keep their full description and parameters;
 *  - every other tool becomes a SELF-LOADING PLACEHOLDER: a one-line description, no parameters. Calling it loads its
 *    whole toolset on the spot (full definitions restored; clients that support tools/list_changed refresh) and returns
 *    the tool's FULL description and parameter guidance in the response, asking the agent to call it again — so the
 *    guidance arrives at the moment of use, before the real call runs.
 *  - Server instructions and prompts are unchanged; every name they mention exists.
 * Unset / "all" registers everything in full. In every mode, full tools get a strict input schema (unknown parameters
 * are rejected) and annotations from annotationsFor() — applied here, not in the tool modules.
 */
import { z } from 'zod';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { annotationsFor } from './tool-annotations.js';
import { toolUiMeta } from './report-view.js';

/** The declared kind of a parameter, looking through optional / default / nullable. Null for a pipe, a union or anything else. */
function baseKind(node: unknown, depth = 0): string | null {
  const def = (node as { _def?: Record<string, unknown> } | undefined)?._def;
  if (!def || depth > 6) return null;
  if (['optional', 'default', 'nullable', 'readonly', 'catch'].includes(def.type as string)) return baseKind(def.innerType, depth + 1);
  return typeof def.type === 'string' ? def.type : null;
}

const asNumber = (v: unknown) => (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v);
const asBoolean = (v: unknown) => (typeof v === 'string' && /^(true|false)$/i.test(v.trim()) ? v.trim().toLowerCase() === 'true' : v);
const asJson = (v: unknown) => {
  if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v;
  try { return JSON.parse(v) as unknown; } catch { return v; }
};

/**
 * A parameter declared as a number, a boolean, a list or an object also accepts the same value written as text ("1",
 * "true", '["platform"]'). A client that never reloads its tool list keeps a placeholder's definition, which has no
 * parameters and so no types: a client may then send days as "1", which would be refused with "expected number,
 * received string". Only an exact number, true/false or JSON text is read; anything else fails as before,
 * and a parameter declared as text is never touched. The published schema is unchanged (the wrapper is a preprocess).
 */
function lenient(node: unknown): unknown {
  const kind = baseKind(node);
  const read = kind === 'number' ? asNumber : kind === 'boolean' ? asBoolean : kind === 'array' || kind === 'object' || kind === 'record' ? asJson : null;
  return read ? z.preprocess(read, node as z.ZodType) : node;
}

/** The tool's zod shape as a STRICT object: unknown keys fail validation (and the JSON schema says additionalProperties: false). */
function strictShape(shape: Record<string, unknown>) {
  // An unknown parameter is answered with the parameters the tool does take. An agent whose client kept a placeholder's
  // definition has no schema to read: it guessed days, fromDate, startDate, since … on one tool, and each refusal said
  // only "Unrecognized key".
  const takes = () => Object.entries(shape).map(([key, node]) => {
    const optional = typeof (node as { isOptional?: () => boolean })?.isOptional === 'function' && (node as { isOptional: () => boolean }).isOptional();
    return `${key}${optional ? '' : '*'}: ${zodTypeLabel(node)}`;
  }).join(', ');
  return z.strictObject(Object.fromEntries(Object.entries(shape).map(([k, node]) => [k, lenient(node)])) as z.ZodRawShape, {
    error: (issue) => {
      if (issue.code !== 'unrecognized_keys') return undefined;
      const keys = (issue as unknown as { keys: string[] }).keys;
      return `Unrecognized key${keys.length === 1 ? '' : 's'}: ${keys.map((k) => `"${k}"`).join(', ')}. This tool takes (* = required): ${takes() || 'no parameters'}`;
    },
  });
}

export type RegisterFn = (server: McpServer) => void;

export interface CapturedTool { name: string; module: string; description: string; shape: Record<string, unknown>; callback: (...a: unknown[]) => unknown }
export interface CapturedOther { module: string; args: unknown[] }
export interface Captured { tools: CapturedTool[]; prompts: CapturedOther[]; resources: CapturedOther[] }

/** Run every register function against a recorder; nothing reaches a real server. */
export function captureRegistrations(modules: Array<[string, RegisterFn]>): Captured {
  const captured: Captured = { tools: [], prompts: [], resources: [] };
  for (const [module, register] of modules) {
    const recorder = {
      tool: (...args: unknown[]) => {
        // Every tool module uses server.tool(name, description, shape, callback).
        const [name, description, shape, callback] = args as [string, string, Record<string, unknown>, (...a: unknown[]) => unknown];
        if (typeof name !== 'string' || typeof description !== 'string' || typeof callback !== 'function') {
          throw new Error(`toolsets: unsupported server.tool signature in module ${module} (${String(name)})`);
        }
        captured.tools.push({ name, module, description, shape: shape ?? {}, callback });
      },
      prompt: (...args: unknown[]) => { captured.prompts.push({ module, args }); },
      resource: (...args: unknown[]) => { captured.resources.push({ module, args }); },
    };
    register(recorder as unknown as McpServer);
  }
  return captured;
}

/** User-facing toolsets → tool modules. Every tool module except the core belongs to exactly one toolset. */
export const TOOLSETS: Record<string, { modules: string[]; description: string }> = {
  devices: { modules: ['devices', 'device-groups', 'reservations', 'health', 'agents', 'regions'], description: 'devices, device groups, reservations, health, agents, regions, device health and coverage reports' },
  apps: { modules: ['applications', 'repository', 'provisioning-profiles'], description: 'application repository, file repository, provisioning profiles' },
  reporting: { modules: ['reporting', 'test-views', 'coverage', 'test-debug'], description: 'test reports, analytics, root-cause analysis, failed-test debugging, test views, coverage, the test report recipes' },
  performance: { modules: ['transactions', 'performance', 'nv-servers'], description: 'performance transactions and comparisons, NV servers, performance overview report' },
  inspection: { modules: ['inspection', 'web-inspection', 'debug', 'exploration'], description: 'live device and browser inspection sessions, app exploration, Android Auto/CarPlay, remote debug' },
  authoring: { modules: ['boilerplate', 'test-runs'], description: 'test boilerplate, Espresso/XCUITest/Maestro test runs' },
  browsers: { modules: ['browsers'], description: 'browser listing and Selenium sessions' },
  admin: { modules: ['users', 'projects', 'backup', 'usage-reports', 'workflows', 'report-retention'], description: 'users, projects, backups, usage reports, test report clean-up, usage, utilization and license reports, project setup workflows' },
};

/** Always loaded in full: connection/environment basics, toolset control, and the test-delivery backstop. */
export const CORE_MODULES = ['meta', 'toolsets', 'report'];
export const CORE_TOOLS = ['validate_test_script'];

/**
 * Tools of a core module that belong to a toolset all the same. The report module is core for create_report and
 * render_report: one call to create_report reaches every recipe, so reports work under any MCP_TOOLSETS setting. The
 * per-recipe entry points are named the way people ask and there are many of them: kept in the core they were 18,000
 * characters of every trimmed tool list, a fifth of a "core" one. As placeholders they stay
 * listed by name with the first sentence of their description, which is what an agent picks them by.
 */
export const TOOL_TOOLSETS: Record<string, string> = {
  create_test_summary_report: 'reporting', create_failure_analysis_report: 'reporting', create_test_inventory_report: 'reporting',
  create_test_breakdown_report: 'reporting', create_test_trend_report: 'reporting', create_test_reliability_report: 'reporting',
  create_release_readiness_report: 'reporting', create_language_coverage_report: 'reporting',
  create_device_health_report: 'devices', create_device_coverage_report: 'devices',
  create_usage_summary_report: 'admin', create_device_utilization_report: 'admin', create_license_usage_report: 'admin',
  create_performance_overview_report: 'performance',
  create_performance_comparison_report: 'performance',
};

export function toolsetOfModule(module: string): string | null {
  for (const [name, t] of Object.entries(TOOLSETS)) if (t.modules.includes(module)) return name;
  return null;
}

/** The toolset a tool loads with: its own assignment (TOOL_TOOLSETS), else its module's. Null for the core. */
export function toolsetOfTool(tool: { name: string; module: string }): string | null {
  return TOOL_TOOLSETS[tool.name] ?? toolsetOfModule(tool.module);
}

export interface Selection { all: boolean; toolsets: Set<string>; unknown: string[]; internal?: boolean }

/**
 * Digital.ai's own tools: the evaluation (POC) project workflow. A customer never
 * runs them, so they are not listed, not even as placeholders, and "all" does not include
 * them: they load only when MCP_TOOLSETS names "internal" (e.g. "all,internal").
 */
export const INTERNAL_TOOLS = ['create_poc', 'close_poc', 'delete_poc'];
export const INTERNAL_PROMPTS = ['create_poc'];

export function parseToolsetSelection(raw: string | undefined): Selection {
  const tokens = (raw ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const internal = tokens.includes('internal');
  const rest = tokens.filter((t) => t !== 'internal');
  if (rest.length === 0 || rest.includes('all')) return { all: true, toolsets: new Set(Object.keys(TOOLSETS)), unknown: [], internal };
  const toolsets = new Set<string>();
  const unknown: string[] = [];
  // "core" = only the always-loaded core in full (every other tool is a placeholder) — the maximum-savings setting.
  for (const t of rest) {
    if (t === 'core') continue;
    if (TOOLSETS[t]) toolsets.add(t);
    else unknown.push(t);
  }
  return { all: false, toolsets, unknown, internal };
}

/** "name (required): description" lines for a zod raw shape — the parameter guidance a placeholder hands back. */
export function describeShape(shape: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [key, node] of Object.entries(shape)) {
    let n = node as { description?: string; isOptional?: () => boolean; _def?: { innerType?: unknown } } | undefined;
    let description = n?.description;
    while (!description && n?._def?.innerType) { n = n._def.innerType as typeof n; description = n?.description; }
    const optional = typeof (node as { isOptional?: () => boolean })?.isOptional === 'function' && (node as { isOptional: () => boolean }).isOptional();
    // The type is part of the guidance: an agent that reads this in place of a schema otherwise guesses it (text for a number).
    lines.push(`- ${key}${optional ? '' : ' (required)'} <${zodTypeLabel(node)}>: ${description ?? ''}`.trimEnd());
  }
  return lines;
}

/**
 * `name(required*, optional, …)` — one line per tool. enable_toolset returns these for every tool it just loaded
 * because a client that does not honour tools/list_changed keeps the placeholder schema (no parameters) and the agent
 * then INVENTS parameter names (e.g. execute_test_run called with framework/testBundlePath/
 * applicationId instead of executionType/testsPath/cloudAppId).
 */
export function signatureOf(name: string, shape: Record<string, unknown>): string {
  const params = Object.entries(shape).map(([key, node]) => {
    const optional = typeof (node as { isOptional?: () => boolean })?.isOptional === 'function' && (node as { isOptional: () => boolean }).isOptional();
    // A bare name invites misuse of guard flags: with only the signature in view (no description) an agent set
    // confirmLargeExport: true on its first call. Keep the rule visible where the name is.
    const guard = /^confirm/i.test(key) ? ' [set only when the USER explicitly agreed]' : '';
    return `${key}${optional ? '' : '*'}: ${zodTypeLabel(node)}${guard}`;
  });
  return `${name}(${params.join(', ')})`;
}

/** Compact type for a zod (v4) node: `string`, `number`, `string[]`, `"a"|"b"`, … — unwrapping optional/default/preprocess. */
function zodTypeLabel(node: unknown, depth = 0): string {
  const def = (node as { _def?: Record<string, unknown> } | undefined)?._def;
  if (!def || depth > 6) return 'unknown';
  switch (def.type) {
    case 'optional': case 'default': case 'nullable': case 'readonly': case 'catch':
      return zodTypeLabel(def.innerType, depth + 1);
    case 'pipe': // z.preprocess(fn, schema): `out` is the real schema
      return zodTypeLabel(def.out ?? def.in, depth + 1);
    case 'array':
      return `${zodTypeLabel(def.element, depth + 1)}[]`;
    case 'enum':
      return Object.values(def.entries as Record<string, unknown>).map((v) => JSON.stringify(v)).join('|');
    case 'literal':
      return (def.values as unknown[]).map((v) => JSON.stringify(v)).join('|');
    case 'object':
    case 'record': // a map of names to values: "object" is the word an agent sends the right thing for
      return 'object';
    case 'union':
      return (def.options as unknown[]).map((o) => zodTypeLabel(o, depth + 1)).join('|');
    default:
      return typeof def.type === 'string' ? def.type : 'unknown';
  }
}

function firstSentence(text: string, max = 150): string {
  const s = text.replace(/\s+/g, ' ').trim();
  const end = s.search(/[.!?](\s|$)/);
  const one = end > 0 ? s.slice(0, end + 1) : s;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Kept short — it repeats for every unloaded tool. enable_toolset's description explains the mechanism in full. */
export function placeholderDescription(tool: CapturedTool, toolset: string): string {
  if (runsOnFirstCall(tool.name)) {
    const params = Object.entries(tool.shape).map(([key, node]) => `${key}: ${zodTypeLabel(node)}`).join(', ');
    return `[${toolset} toolset — loads on first call and runs] ${firstSentence(tool.description, 120)} Takes: ${params}.`;
  }
  return `[${toolset} toolset — loads on first call; that first call runs nothing and returns the full parameters] ${firstSentence(tool.description, 120)}`;
}

/**
 * The per-recipe report tools run on their FIRST call when its arguments are valid, instead of answering with guidance
 * and waiting for a second call. They are picked by name, their parameters are few and listed in the placeholder's own
 * text, they change nothing on the platform, and the guidance a placeholder exists to deliver (gates, ordering, destructive
 * steps) does not apply to them. Otherwise a client that keeps placeholder definitions needs three calls for one report: guidance, a
 * refused retry, then create_report. Every other placeholder keeps "the first call runs nothing".
 */
export function runsOnFirstCall(toolName: string): boolean {
  return toolName in TOOL_TOOLSETS || RUNS_ON_FIRST_CALL.has(toolName);
}

/**
 * Other tools that run on their first placeholder call, for the same reasons: read-only, picked by name, few parameters.
 * debug_test_failure runs on the first call under a trimmed list, like the report tools.
 */
export const RUNS_ON_FIRST_CALL = new Set(['debug_test_failure', 'verify_test_fix']);

export interface ToolsetController {
  /** Toolsets currently loaded in full (all toolsets when selection.all). */
  loaded(): string[];
  /** Load toolsets in full. Returns the tool names that changed from placeholder to full. */
  enable(toolsets: string[]): string[];
  /** Per-toolset summary for get_server_info / enable_toolset. */
  summary(): Array<{ toolset: string; description: string; loaded: boolean; tools: number }>;
  /** `name(param*, …)` signatures for the named tools (required params marked *), in the given order. */
  signatures(names: string[]): string[];
}

/** Optional callback wrapper (feedback reporting instruments every tool and placeholder through this). */
export type ToolWrapper = (name: string, callback: (...a: unknown[]) => unknown, placeholder: boolean) => (...a: unknown[]) => unknown;

/**
 * Register every captured tool (full or placeholder), then prompts and resources, onto the real server.
 * Placeholder-to-full restores use RegisteredTool.update(); enable() batches them into one notifications/tools/list_changed.
 */

export function registerWithToolsets(server: McpServer, captured: Captured, selection: Selection, wrap?: ToolWrapper): ToolsetController {
  const s = server as unknown as { tool: (...a: unknown[]) => RegisteredTool; prompt: (...a: unknown[]) => unknown; resource: (...a: unknown[]) => unknown };
  const loaded = new Set<string>(selection.toolsets);
  const handles = new Map<string, { tool: CapturedTool; handle: RegisteredTool; toolset: string | null }>();
  const isFull = (t: CapturedTool, toolset: string | null) =>
    selection.all || CORE_TOOLS.includes(t.name) || (CORE_MODULES.includes(t.module) && !TOOL_TOOLSETS[t.name]) || toolset == null || loaded.has(toolset);

  const controller: ToolsetController = {
    loaded: () => [...loaded].sort(),
    enable(toolsets) {
      const changed: string[] = [];
      // RegisteredTool.update() notifies the client once PER TOOL (one notification per tool in the toolset).
      // Silence it for the batch and send a single tools/list_changed at the end.
      const srv = server as unknown as { sendToolListChanged: () => void };
      const notify = srv.sendToolListChanged;
      srv.sendToolListChanged = () => {};
      try {
      for (const ts of toolsets) {
        if (!TOOLSETS[ts] || loaded.has(ts)) continue;
        loaded.add(ts);
        for (const { tool, handle, toolset } of handles.values()) {
          if (toolset !== ts || CORE_TOOLS.includes(tool.name)) continue;
          handle.update({ description: tool.description, annotations: annotationsFor(tool.name), callback: (wrap ? wrap(tool.name, tool.callback, false) : tool.callback) as never });
          // update() only accepts a raw shape for paramsSchema (it wraps it in a permissive object), so the strict
          // schema is assigned to RegisteredTool's public `inputSchema` field — the same field update() writes.
          handle.inputSchema = strictShape(tool.shape);
          changed.push(tool.name);
        }
      }
      } finally {
        srv.sendToolListChanged = notify;
      }
      if (changed.length) notify.call(server);
      return changed;
    },
    signatures(names) {
      return names.flatMap((n) => { const h = handles.get(n); return h ? [signatureOf(n, h.tool.shape)] : []; });
    },
    summary() {
      return Object.entries(TOOLSETS).map(([toolset, t]) => ({
        toolset,
        description: t.description,
        loaded: loaded.has(toolset),
        tools: captured.tools.filter((x) => toolsetOfTool(x) === toolset && (selection.internal || !INTERNAL_TOOLS.includes(x.name))).length,
      }));
    },
  };

  for (const tool of captured.tools) {
    if (INTERNAL_TOOLS.includes(tool.name) && !selection.internal) continue;
    const toolset = toolsetOfTool(tool);
    if (isFull(tool, toolset) || INTERNAL_TOOLS.includes(tool.name)) {
      const callback = wrap ? wrap(tool.name, tool.callback, false) : tool.callback;
      // Strict input: an unknown parameter is an error, never silently dropped. With the SDK's default (strip)
      // behaviour `list_applications({ search: "ExperiBank" })` returned the whole catalogue and the agent spent turns
      // wondering whether the filter had worked.
      // _meta: the report tools name the inline report view (MCP Apps); undefined for every other tool.
      const uiMeta = toolUiMeta(tool.name);
      const handle = server.registerTool(tool.name, { description: tool.description, inputSchema: strictShape(tool.shape), annotations: annotationsFor(tool.name), ...(uiMeta ? { _meta: uiMeta } : {}) }, callback as never);
      handles.set(tool.name, { tool, handle, toolset });
      continue;
    }
    const ts = toolset!;
    const direct = runsOnFirstCall(tool.name);
    const placeholder = async (args: unknown, extra: unknown) => {
      controller.enable([ts]);
      let refused = '';
      if (direct) {
        const parsed = strictShape(tool.shape).safeParse(args ?? {});
        // Valid arguments: this IS the call. It goes through the same wrapper as the loaded tool (notices, instrumentation).
        if (parsed.success) return (wrap ? wrap(tool.name, tool.callback, false) : tool.callback)(parsed.data, extra);
        refused = `These arguments cannot be used: ${parsed.error.issues.slice(0, 6).map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`).join('; ')}.`;
      }
      const guidance = [
        `The "${ts}" toolset (${TOOLSETS[ts].description}) was not loaded in this server; it is loaded now.`,
        `Nothing was executed. ${refused ? `${refused} ` : ''}Read ${tool.name}'s full guidance below, then call ${tool.name} again with its parameters.`,
        '',
        `${tool.name} — full description:`,
        tool.description,
        '',
        'Parameters:',
        ...describeShape(tool.shape),
      ].join('\n');
      return { content: [{ type: 'text' as const, text: guidance }] };
    };
    // A placeholder accepts ANY arguments (an agent may send the real parameters on its first call) and runs nothing.
    // A report tool's placeholder names the inline report view as the full tool does: a client that never reloads its
    // tool list (such as Claude Desktop) keeps this definition, and the real call that follows must still be drawn.
    // The guidance answer holds no report, and the view asks the client to take its empty frame away.
    const placeholderUi = toolUiMeta(tool.name);
    const handle = server.registerTool(
      tool.name,
      { description: placeholderDescription(tool, ts), inputSchema: z.looseObject({}), annotations: annotationsFor(tool.name, { placeholder: !direct }), ...(placeholderUi ? { _meta: placeholderUi } : {}) },
      (wrap ? wrap(tool.name, placeholder, true) : placeholder) as never,
    );
    handles.set(tool.name, { tool, handle, toolset });
  }
  for (const p of captured.prompts) {
    if (INTERNAL_PROMPTS.includes(String(p.args[0])) && !selection.internal) continue;
    s.prompt(...p.args);
  }
  for (const r of captured.resources) s.resource(...r.args);
  return controller;
}
