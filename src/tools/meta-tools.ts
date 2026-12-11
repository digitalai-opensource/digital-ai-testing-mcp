import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getMyAccountInfo } from '../api/users.js';
import { resetClient, getActiveProfileName, getActiveUrl, addAdminProfileHint, addProfileHint } from '../api/client.js';
import { getDeploymentMode } from '../utils/deployment-mode.js';
import { setupCommand } from '../cli/clients.js';
import { getToolCatalog } from '../utils/tool-catalog.js';
import { debugStatusLine, feedbackWhere } from '../utils/remediation.js';
import { reportViewStatusLine } from '../utils/report-view.js';
import { reportFolderStatusLine } from '../utils/report-folder.js';
import { dataFolderStatusLine, explorationDir } from '../utils/data-dir.js';
import { choiceStorePath } from '../utils/framework-choice.js';
import { updateStateFile } from '../utils/update-check.js';

/** Where this server keeps maps, framework choices and the update-check state (MCP_DATA_DIR). */
const serverFilesLine = () => dataFolderStatusLine({ maps: explorationDir(), frameworks: choiceStorePath(), updateCheck: updateStateFile(), feedback: feedbackWhere() });
import { deprecatedSettingsLine, serverOptionsStatusLine } from '../utils/server-options.js';
import { getAccessInfo, resolveProfileAccess, primeAccessInfoFromAccount } from '../api/access-level.js';
import { describeLevel, isKnownNotCloudAdmin } from '../utils/access-level.js';
import { getServerVersion } from '../utils/version.js';
import { listProfiles, getProfileCredentials, profileCount, getStoreStatus, loneAccessKeyNote } from '../utils/profile-loader.js';
import { computeWorkflowReadiness, WORKFLOW_DEPS } from '../utils/tool-registry.js';
import { staleBuildRemedy } from '../utils/locality.js';
import { updateStatusLine } from '../utils/update-check.js';
import { managedStatusLine } from '../utils/managed-install.js';
import { exampleReportPrompts } from '../utils/report-recipes.js';

// Canonical list of every tool registered by this server.
// Update this when adding or removing tools so get_server_info stays accurate.
export const REGISTERED_TOOLS = [
  // Users
  'list_users', 'create_user', 'delete_user', 'get_my_account_info',
  'assign_user_to_projects', 'unassign_user_from_projects',
  'get_user_tags', 'set_user_tags',
  // Devices
  'list_devices', 'list_virtual_device_templates', 'get_device_detail', 'edit_device', 'release_device',
  'reboot_device', 'reset_device_usb', 'start_device_web_control',
  'open_mobile_studio', 'create_mobile_manual_test', 'download_ios_app_container',
  'get_ios_app_container_download_command',
  'get_device_tags', 'add_device_tag', 'remove_device_tag', 'remove_all_device_tags',
  'get_device_ca_certificates', 'device_maintenance', 'get_device_health_summary', 'find_unhealthy_devices',
  'find_available_device', 'release_orphaned_sessions',
  // Device Groups
  'list_device_groups', 'get_devices_in_group', 'get_projects_in_group',
  'create_device_group', 'edit_device_group', 'delete_device_group',
  'add_devices_to_group', 'remove_devices_from_group', 'assign_group_to_project',
  // Reservations
  'list_reservations', 'create_reservation', 'reserve_device_for_duration',
  'delete_reservation', 'check_device_availability_window',
  // Applications
  'list_applications', 'get_application_info', 'upload_application_file',
  'upload_application_from_url', 'get_application_upload_command', 'delete_application', 'update_application_plugins',
  'install_application', 'uninstall_application',
  'uninstall_application_by_package', 'uninstall_application_by_package_from_devices',
  'find_latest_application', 'extract_app_language_files', 'get_app_language_files_download_command',
  'bulk_install_to_group',
  // Repository
  'list_repository_files', 'get_repository_file_info', 'upload_repository_file',
  'get_repository_upload_command',
  'download_repository_file', 'get_repository_file_download_command', 'update_repository_file', 'delete_repository_file',
  // Browsers
  'list_available_browsers', 'start_selenium_session', 'start_manual_test_session',
  // Projects
  'list_projects', 'create_project', 'delete_project',
  'list_project_users', 'assign_user_to_project', 'remove_user_from_project',
  'get_project_tokens', 'set_project_tokens', 'get_project_settings',
  'update_project_settings', 'set_telephony_status',
  'get_project_notes', 'set_project_notes', 'get_project_devices',
  'get_automation_properties', 'assign_app_to_project',
  // Provisioning
  'list_provisioning_profiles', 'get_provisioning_profile',
  'upload_provisioning_profile', 'get_provisioning_profile_upload_command',
  'download_provisioning_profile', 'get_provisioning_profile_download_command',
  'delete_provisioning_profile',
  // Backup
  'create_backup',
  // Health
  'get_environment_summary', 'check_ios_readiness', 'get_agent_status',
  // Reporting
  'get_test_report', 'get_test_by_report_id', 'list_test_reports',
  'find_latest_test_for_name', 'get_grouped_test_reports',
  'get_project_test_summary', 'get_failure_rate_by_app_version',
  'get_distinct_test_key_values', 'delete_test_reports',
  'delete_test_reports_before_date', 'delete_test_reports_by_name', 'download_test_attachments', 'download_test_video',
  'get_test_attachments_download_command', 'get_test_log', 'summarize_test_failures',
  'list_test_attachments', 'list_active_test_executions', 'share_test_report', 'get_root_cause_analysis',
  // Test debugging (3.0) — diagnosis of a failed run, read-only
  'debug_test_failure',
  'verify_test_fix',
  // Test Views
  'list_test_views', 'search_test_views', 'get_test_view', 'get_test_view_summary',
  'create_test_view', 'update_test_view', 'delete_test_view',
  // Meta
  'get_server_info', 'check_connectivity', 'check_workflow_readiness',
  'list_environments', 'switch_environment', 'enable_toolset',
  // Workflows — POC lifecycle
  'create_poc', 'close_poc', 'delete_poc',
  // Workflows — General project lifecycle
  'setup_project', 'close_project_resources', 'teardown_project',
  // Boilerplate
  'get_test_boilerplate', 'get_web_test_boilerplate', 'validate_test_script', 'install_test_orchestrator_agent',
  // Agents (v2, Cloud Admin only)
  'list_agents', 'get_agent_devices',
  // Regions (v2, Cloud Admin only)
  'list_regions', 'get_region_topology',
  // NV Servers (v2, Cloud Admin only)
  'list_nv_servers', 'get_nv_server',
  // Sessions / License (Cloud Admin only); Storage (Cloud Admin = all projects, Project Admin = own project)
  'list_active_sessions', 'get_reporter_project_storage', 'get_license_info',
  // Project admin (v2, Project Admin or higher)
  'get_project_admin_settings',
  // Transactions / Performance reporting (all roles; project-scoped for project-level keys)
  'list_transactions', 'get_transaction', 'get_transaction_performance_summary',
  'get_performance_trend',
  // Aggregation / analytics
  'get_test_stability_report', 'get_cross_platform_divergence', 'get_daily_execution_trend',
  // Coverage analytics
  'get_device_coverage_summary', 'get_regional_test_coverage',
  // Infrastructure
  'get_license_utilization',
  // Remote debug
  'get_remote_debug_command',
  // Inspection sessions — mobile (WebDriver-based native inspection)
  'start_inspection_session', 'stop_inspection_session',
  'start_app_exploration', 'app_map_status', 'app_map_flows', 'app_map_compare',
  'take_inspection_screenshot', 'get_element_tree', 'find_elements',
  'tap_element', 'type_into_element', 'clear_element',
  'swipe_screen', 'launch_app', 'press_back', 'go_to_screen', 'check_locators',
  'long_press', 'double_tap', 'drag_and_drop', 'pinch_zoom', 'scroll_to_element',
  'press_key', 'hide_keyboard', 'app_control', 'device_control',
  'list_inspection_sessions', 'cleanup_inspection_sessions', 'mock_authentication', 'automotive_control', 'audio_control',
  'webview_context', 'get_device_log', 'session_capture', 'network_control', 'inject_camera_image',
  // Inspection sessions — web (Selenium Grid, browser inspection)
  'start_browser_inspection_session', 'stop_browser_inspection_session',
  'navigate_to', 'get_page_dom', 'browser_action', 'find_web_elements', 'get_browser_log',
  'list_browser_inspection_sessions', 'cleanup_browser_inspection_sessions',
  // Performance comparison (all roles; transaction-control is session-based)
  'compare_performance_transactions', 'assess_comparison_confounds',
  'detect_performance_outliers', 'performance_transaction_control',
  // Usage reports (v2, Cloud Admin only)
  'download_usage_report', 'get_usage_report_download_command', 'summarize_usage_report',
  'plan_test_report_prune', 'start_test_report_prune', 'get_test_report_prune_status', 'control_test_report_prune',
  // Test runs — Espresso / XCUITest / Maestro executed by the platform
  'execute_test_run', 'get_test_run_status', 'cancel_test_run', 'get_test_run_command', 'generate_maestro_flow',
  'execute_playwright_run',
  // Feedback reporting — both always listed; record_feedback_note records only while feedback reporting is on
  'set_feedback_reporting', 'record_feedback_note',
  // Reports — branded self-contained HTML from a compact spec (core)
  'render_report', 'create_report', 'create_test_summary_report', 'create_failure_analysis_report', 'create_device_health_report', 'create_usage_summary_report', 'create_test_inventory_report', 'create_test_breakdown_report', 'create_test_trend_report',
  'create_test_reliability_report', 'create_device_coverage_report', 'create_device_utilization_report', 'create_performance_overview_report', 'create_release_readiness_report', 'create_license_usage_report',
  'create_performance_comparison_report', 'create_language_coverage_report',
] as const;

export const TOOL_COUNT = REGISTERED_TOOLS.length;

// Short descriptions per tool module; counts come from the registrations themselves (src/utils/tool-catalog.ts).
const DOMAINS: Array<[module: string, label: string, note: string]> = [
  ['users', 'Users', 'list, create, delete, assign, tag'],
  ['devices', 'Devices', 'list, detail, control, tag, find available, release orphaned sessions, emulator/simulator templates'],
  ['device-groups', 'Device Groups', 'list, create, edit, delete, assign'],
  ['reservations', 'Reservations', 'list, create, reserve now, delete, availability window'],
  ['applications', 'Applications', 'list, upload, install, uninstall, bulk install, plugins, language files'],
  ['repository', 'File Repository', 'list, upload, download, update, delete'],
  ['provisioning-profiles', 'Provisioning', 'list, detail, upload, download, delete'],
  ['browsers', 'Browsers', 'list, Selenium session, manual session'],
  ['projects', 'Projects', 'list, create, delete, users, tokens, settings, admin settings'],
  ['backup', 'Backup', 'create'],
  ['health', 'Health & Platform', 'environment summary, devices that make tests fail, iOS readiness, agent status, active sessions, storage, license, utilization'],
  ['agents', 'Agents', 'list, devices (Cloud Admin)'],
  ['regions', 'Regions', 'list, topology (Cloud Admin)'],
  ['nv-servers', 'NV Servers', 'list, detail (Cloud Admin)'],
  ['reporting', 'Reporting', 'search, summaries, failures, root-cause analysis, stability, trends, logs, video, share links, delete'],
  ['test-views', 'Test Views', 'list, search, detail, summary, create, update, delete'],
  ['coverage', 'Coverage', 'device and regional coverage'],
  ['test-debug', 'Test Debugging', 'diagnose a failed Appium run: failure point, intent, history, verdict'],
  ['transactions', 'Transactions', 'list, detail, performance summary, trend (all roles)'],
  ['performance', 'Performance Comparison', 'compare, confounds, outliers, transaction control (all roles)'],
  ['usage-reports', 'Usage Reports', 'summarize, download, download command (Cloud Admin)'],
  ['report', 'Reports', 'ready-made HTML reports (tests, failures, devices, usage, performance) and a report of any data'],
  ['boilerplate', 'Boilerplate', 'Appium/Selenium test projects, Test Orchestrator agent, validate_test_script'],
  ['test-runs', 'Test Runs', 'Espresso/XCUITest/Maestro runs, status, cancel, command, Maestro flow generation'],
  ['inspection', 'Mobile Inspection', 'live sessions: element tree, find, tap, type, gestures, keys, app/device control, webview contexts, device log, HAR/log capture, network, camera injection, Android Auto / CarPlay, audio'],
  // Both were printed as raw module names ("exploration", "report") among the titled rows.
  ['exploration', 'App Exploration', 'map an app: explore, status, flows to test, compare two maps'],
  ['web-inspection', 'Browser Inspection', 'live browser sessions: DOM, find, navigate, actions, console and network log'],
  ['debug', 'Remote Debug', 'get_remote_debug_command'],
  ['workflows', 'Workflows', 'project setup / teardown (Cloud Admin)'],
  ['meta', 'Server', 'server info, connectivity, workflow readiness, environments'],
  ['toolsets', 'Toolsets', 'enable_toolset'],
  ['remediation', 'Feedback Reporting', 'set_feedback_reporting, record_feedback_note'],
];

/**
 * Tools this server actually registered (the live catalog), so feedback reporting counts record_feedback_note — the static
 * TOOL_COUNT excludes it, so get_server_info would show one tool fewer than the client lists.
 * Falls back to TOOL_COUNT before the catalog is set (unit tests that register modules directly).
 */
export function registeredToolCount(): number {
  const catalog = getToolCatalog();
  return catalog.size > 0 ? [...catalog.values()].reduce((n, tools) => n + tools.length, 0) : TOOL_COUNT;
}

export function capabilityLines(): string[] {
  const catalog = getToolCatalog();
  const known = new Set(DOMAINS.map(([m]) => m));
  const line = (label: string, note: string, n: number) => `  ${label.padEnd(22)} — ${note} (${n} tool${n === 1 ? '' : 's'})`;
  const lines = DOMAINS.filter(([m]) => (catalog.get(m)?.length ?? 0) > 0).map(([m, label, note]) => line(label, note, catalog.get(m)!.length));
  // A module added later without a description still shows up, with its tool names.
  for (const [m, tools] of catalog) if (!known.has(m) && tools.length) lines.push(line(m, tools.join(', '), tools.length));
  return lines;
}

/**
 * Example prompts after the FIRST successful connectivity check of this server run. Worded as an instruction to the
 * agent: a bare "Try asking:" list can be summarised away by a client and never reach the user.
 */
let examplesShown = false;
export function connectivityExamples(role: string | undefined): string[] {
  // Later calls say so in one line, so an agent does not spend calls looking for the list.
  if (examplesShown) return ['', 'Example prompts were shown on the first check_connectivity of this server run; get_server_info lists what the server can do.'];
  examplesShown = true;
  return [
    '',
    'Show the user these example prompts as a short list, word for word (they show what this server can do; shown once per session):',
    ...exampleReportPrompts(role).map((l) => `   ${l}`),
  ];
}
/** Tests only. */
export function resetConnectivityExamplesForTests(): void {
  examplesShown = false;
  mapsShown = undefined;
  mapsShownAt = 0;
}
/** Tests only: makes the last full get_server_info answer `ms` older. */
export function ageServerInfoForTests(ms: number): void {
  mapsShownAt -= ms;
}

/**
 * The capability table and the analytics map of get_server_info (about 5.5k of its 8k characters) are shown on the
 * first call of a server run, and again when they changed (a toolset loaded), when detail is "full", or when the last
 * full answer is more than half an hour old. Other calls carry one line: agents call get_server_info many times a
 * session (25 calls in one) and the maps never change between them.
 *
 * WHY the half hour: a client can keep one server process for every conversation, and the server cannot tell a new
 * conversation from the next call of the same one. A new conversation that got only the short answer had never been
 * given the table. Time since the last full answer is the stand-in for "new conversation".
 */
let mapsShown: string | undefined;
let mapsShownAt = 0;
export const FULL_INFO_AGAIN_MS = 30 * 60_000;

export function registerMetaTools(server: McpServer): void {
  // ─── get_server_info ───────────────────────────────────────────────────────

  server.tool(
    'get_server_info',
    'Returns the running server version (and, when a newer release exists, how to update to it), target API URL, registered tool count, and capability domains. Call this first to verify the running build matches the expected version — if tools are missing, update it: ' + staleBuildRemedy(),
    {
      detail: z.enum(['full']).optional().describe('"full": repeat the capability table and the analytics map. Without it they come in the first answer of a server run and again after 30 minutes; answers in between carry one line instead.'),
    },
    async ({ detail }) => {
      const name = process.env['MCP_SERVER_NAME'] ?? 'digital-ai-testing-mcp';
      const version = getServerVersion();
      const activeProfile = getActiveProfileName();
      const activeUrl = getActiveUrl();
      const requestTimeout = process.env['REQUEST_TIMEOUT_MS'] ?? '30000';
      const uploadTimeout = process.env['UPLOAD_TIMEOUT_MS'] ?? '120000';
      const envCount = profileCount();

      let projectLine = 'Project:          (unknown)';
      try {
        const me = await getMyAccountInfo();
        primeAccessInfoFromAccount(me); // one request serves both the project line and the access level below
        const mode = me.project.isAppiumOss ? 'Appium Server (OSS)' : 'Appium Grid';
        projectLine = `Project:          ${me.project.name} (ID: ${me.project.id}) — ${mode} — Role: ${me.role}`;
      } catch {
        // non-fatal — server info still useful without project details
      }

      const keyLabel = describeLevel(await getAccessInfo());
      // Where the active credential comes from — a store profile is otherwise indistinguishable here.
      const active = listProfiles().find((p) => p.name === activeProfile);
      const from = !active
        ? ''
        : active.source === 'store'
          ? ` · from the credential store (key in ${active.keyStore === 'os' ? 'the OS keychain' : 'the profiles file'})`
          : ' · from environment variables';
      const loneKey = loneAccessKeyNote(true);
      const envLine0 = envCount > 1
        ? `Active profile:   "${activeProfile}" — ${keyLabel}${from} (${envCount} profiles — use list_environments / switch_environment)`
        : `Active profile:   "${activeProfile}" — ${keyLabel}${from}`;
      const envLine = loneKey ? `${envLine0}
                  Note: ${loneKey}` : envLine0;

      const lines = [
        `Server:           ${name} v${version}`,
        ...[managedStatusLine(), updateStatusLine(), debugStatusLine(), reportViewStatusLine(), reportFolderStatusLine(), serverFilesLine(), serverOptionsStatusLine(), deprecatedSettingsLine()].filter((l): l is string => l !== null),
        `Target API:       ${activeUrl}`,
        envLine,
        projectLine,
        `Request timeout:  ${requestTimeout}ms`,
        `Upload timeout:   ${uploadTimeout}ms`,
        '',
        `Registered tools: ${registeredToolCount()} tools + 2 resources + 7 prompts`,
      ];
      const capabilities = capabilityLines();
      const sinceFull = Date.now() - mapsShownAt;
      const repeat = detail === 'full' || mapsShown !== capabilities.join('\n') || sinceFull > FULL_INFO_AGAIN_MS;
      mapsShown = capabilities.join('\n');
      if (repeat) mapsShownAt = Date.now();
      if (!repeat) {
        const minutes = Math.round(sinceFull / 60_000);
        const ago = minutes < 1 ? 'less than a minute ago' : `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
        lines.push(
          '',
          `The capability table and the analytics map were in the get_server_info answer ${ago} (unchanged since); detail: "full" repeats them.`,
          '',
          'If a tool you expect is missing, the running build is stale.',
          staleBuildRemedy(),
        );
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }
      lines.push(
        '',
        'Capability domains:',
        ...capabilities,
        '',
        '── High-value analytics (one or two calls each) ──',
        '  Functional quality:',
        '    • Overall pass rate (all-time) + top failing tests         →  get_project_test_summary',
        '    • Pass rate for a date window (sum the daily buckets)      →  get_daily_execution_trend',
        '    • Why tests fail, by error type                            →  summarize_test_failures',
        '    • Pass/fail breakdown by OS, app version, device model     →  get_grouped_test_reports',
        '    • Execution history + stability trend for a named test     →  get_test_stability_report',
        '    • Tests failing on Android but passing on iOS (or reverse) →  get_cross_platform_divergence',
        '    • All failures today / tests over N seconds duration       →  list_test_reports',
        '    • Step-level detail for a specific failure                 →  get_test_report',
        '    • Status distribution (Error vs Failed vs Incomplete)      →  get_grouped_test_reports',
        '    • Daily/weekly execution volume + pass rate trend          →  get_daily_execution_trend',
        '  Performance:',
        '    • CPU / memory / battery / Speed Index by app version      →  get_transaction_performance_summary',
        '    • Performance by device type, model, screen, or NV profile →  get_transaction_performance_summary',
        '    • Slowest transactions ranked by Speed Index               →  get_transaction_performance_summary',
        '    • CPU / memory time-series for a specific transaction      →  get_transaction',
        '    • Performance trend over time (day/week/month)             →  get_performance_trend',
        '  Coverage:',
        '    • OS values, models, manufacturers tested vs. in inventory →  get_device_coverage_summary',
        '    • Device farm layout and availability by region            →  get_regional_test_coverage',
        '    • App versions that have appeared in test history          →  get_failure_rate_by_app_version',
        '  Infrastructure:',
        '    • Device farm health (Available / Offline / Error counts)  →  get_device_health_summary',
        '    • Devices that make tests fail (pass elsewhere)            →  find_unhealthy_devices',
        '    • What is running right now                                →  list_active_test_executions',
        '    • Orphaned sessions (In Use > N hours)                     →  release_orphaned_sessions',
        '    • Agent health + device counts by region                   →  list_agents',
        '    • Region topology (NV servers, Selenium agents, signers)   →  get_region_topology',
        '    • License usage vs purchased limits                        →  get_license_utilization',
        '    • Per-project storage usage and quota proximity            →  get_reporter_project_storage',
        '    • Active browser/Selenium sessions by user and project     →  list_active_sessions',
        '  See docs/tools.md for every tool, its parameters and access requirements.',
        '',
        'If a tool you expect is missing, the running build is stale.',
        staleBuildRemedy(),
        'Then call check_connectivity to verify the backend is reachable.',
      );

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
  );

  // ─── check_connectivity ────────────────────────────────────────────────────

  server.tool(
    'check_connectivity',
    'Verifies that this MCP server can reach the Digital.ai backend API. Makes a single lightweight call to the account-info endpoint and reports success or the error. Use this immediately after confirming get_server_info to validate end-to-end connectivity.',
    {},
    async () => {
      // The ACTIVE profile's URL — process.env reflects the default profile only and ignores switch_environment.
      const baseUrl = getActiveUrl() || '(not set)';
      try {
        const info = await getMyAccountInfo();
        const lines = [
          `✅ Connectivity OK — ${baseUrl}`,
          `   Authenticated as: ${info.username} (${info.firstName} ${info.lastName})`,
          `   Role: ${info.role}`,
          `   Project context: ${info.project?.name ?? 'none'} (ID: ${info.project?.id ?? 'n/a'})`,
          ...[updateStatusLine(), debugStatusLine(), reportViewStatusLine()].filter((l): l is string => l !== null).map((l) => `   ${l.replace(/\s{2,}/, ' ')}`),
          ...connectivityExamples(info.role),
        ];
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (e) {
        return {
          content: [{ type: 'text', text: `❌ Connectivity FAILED — ${baseUrl}\n   Error: ${(e as Error).message}\n\n   Check: ${getDeploymentMode() === 'local' ? `the profile's URL and key, in a terminal: \`${setupCommand()} test\` (or \`… doctor\`)` : 'DIGITAL_AI_BASE_URL and DIGITAL_AI_ACCESS_KEY in the server\'s environment'}.` }],
          isError: true,
        };
      }
    }
  );

  // ─── check_workflow_readiness ──────────────────────────────────────────────

  server.tool(
    'check_workflow_readiness',
    'Returns a structured readiness report for the workflow tools (setup_project, close_project_resources, teardown_project, and any other workflow tools that are loaded). ' +
    'For each workflow, reports whether the tool itself is registered and whether every tool it depends on ' +
    '(read and write) is available in the current runtime. ' +
    'Call this first when diagnosing workflow execution failures — a stale build is the most common cause of missing tools. ' +
    'If any workflow shows ready: false, update: ' + staleBuildRemedy(),
    {},
    async () => {
      const readiness = computeWorkflowReadiness(server);
      const allReady = Object.values(readiness).every(s => s.ready);

      const structured = {
        allWorkflowsReady: allReady,
        registeredToolCount: Object.values(readiness)[0]?.registeredCount ?? 0,
        workflows: Object.fromEntries(
          Object.entries(readiness).map(([wf, s]) => [
            wf,
            {
              ready: s.ready,
              workflowToolPresent: s.workflowPresent,
              missingRead: s.missingRead,
              missingWrite: s.missingWrite,
              requiredRead: WORKFLOW_DEPS[wf]?.read ?? [],
              requiredWrite: WORKFLOW_DEPS[wf]?.write ?? [],
            },
          ])
        ),
      };

      const lines: string[] = [
        allReady
          ? `✅ All workflow tools ready (${structured.registeredToolCount} tools registered)`
          : `⚠️ One or more workflows have missing dependencies`,
        '',
      ];

      for (const [wf, s] of Object.entries(readiness)) {
        const icon = s.ready ? '✅' : '❌';
        lines.push(`${icon} ${wf}: ${s.ready ? 'ready' : 'NOT READY'}`);
        if (!s.workflowPresent) {
          lines.push(`     ⚠️ Workflow tool itself is not registered`);
        }
        if (s.missingRead.length > 0) {
          lines.push(`     Missing read tools : ${s.missingRead.join(', ')}`);
        }
        if (s.missingWrite.length > 0) {
          lines.push(`     Missing write tools: ${s.missingWrite.join(', ')}`);
        }
      }

      if (!allReady) {
        lines.push('');
        lines.push('To fix: docker build -t digital-ai-testing-mcp:latest . then restart the container.');
      }

      return { content: [{ type: 'text', text: JSON.stringify(structured) + '\n\n' + lines.join('\n') }] };
    }
  );

  // ─── list_environments ────────────────────────────────────────────────────

  server.tool(
    'list_environments',
    'List all named connection profiles configured in the environment. ' +
    'Each profile typically corresponds to either a specific project (Project Admin or Project User) or full platform access (Cloud Admin). ' +
    'Shows profile name, target URL, and the access level DETECTED FROM THE API for each (role + accessLevel) — key format is not a privilege indicator. API keys are never included in the response. ' +
    'Use this when the user asks which projects or environments are available. ' +
    'Use switch_environment to activate a different profile — that is how you change which project you are working with.',
    {},
    async () => {
      const active = getActiveProfileName();
      const profiles = await Promise.all(
        listProfiles().map(async (p) => {
          const info = await resolveProfileAccess(p.name);
          return { ...p, accessLevel: info.level, role: info.role ?? null };
        })
      );
      const lines = profiles.map(p => {
        const marker = p.name === active ? ' ← active' : '';
        const from = p.source === 'store' ? `, credential store, key in ${p.keyStore === 'os' ? 'the OS keychain' : 'the profiles file'}` : '';
        return `  ${p.name}${marker}: ${p.url} (${describeLevel({ level: p.accessLevel, role: p.role ?? undefined, source: 'role' })}${from})`;
      });
      // Store problems are listed so a profile that "should be there" is explained (never contains a key).
      const store = getStoreStatus();
      const storeLines: string[] = [];
      if (store.enabled && store.exists) {
        storeLines.push(`Credential store: ${store.path}`);
        if (store.error) storeLines.push(`  Not used: ${store.error}.`);
        for (const s of store.skipped) storeLines.push(`  Skipped ${s.name}: ${s.reason}.`);
        for (const n of store.shadowed) storeLines.push(`  ${n}: the environment variables define this name, so the store's entry is ignored.`);
      }
      const structured = {
        activeProfile: active,
        profiles: profiles.map(p => ({ ...p, active: p.name === active })),
        ...(store.enabled && store.exists
          ? { credentialStore: { path: store.path, error: store.error ?? null, skipped: store.skipped, shadowed: store.shadowed } }
          : {}),
      };
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(structured) + '\n\n' +
            `Configured profiles (${profiles.length}):\n` + lines.join('\n') +
            (storeLines.length > 0 ? '\n\n' + storeLines.join('\n') : '') +
            (profiles.length === 1 && !(store.enabled && store.exists)
              ? `\n\nNo named profiles found. To work with another project or role, ${addProfileHint('<name>', 'a named profile')}.`
              // Say how a profile is added, so an agent never tells the user to write a key into the store file by hand.
              : `\n\nTo add a profile (another server, project or role): ${addProfileHint('<name>', 'a named profile')}. Never write a key into the store file or the chat.`),
        }],
      };
    }
  );

  // ─── switch_environment ───────────────────────────────────────────────────

  server.tool(
    'switch_environment',
    'Switch the active API connection to a different named profile. ' +
    'Each profile holds a distinct set of credentials — typically either a project-scoped key (Project Admin or Project User) or a Cloud Admin key (full platform access); the level is detected from the API, not from the key format. ' +
    'TRIGGER PHRASES: "switch projects", "change project", "change project context", "use a different project", "access project X", "work on project X" — all of these mean the user wants to switch to the profile that holds the target project\'s key. ' +
    '"Switch to cloud admin", "switch to admin", "switch to full access" — these mean the user wants the Cloud Admin profile. ' +
    'Project-scoped credentials are single-project scoped: there is no API call to change project within a key — the only way to work with a different project is to switch to a profile that holds that project\'s credentials. ' +
    'Use list_environments first to show the user available profiles so they can pick the right one. ' +
    'All subsequent tool calls use the new profile\'s URL and credentials immediately — no restart required. ' +
    'Accepts either the exact profile name OR role-based aliases: "cloud admin" / "admin" / "full access" resolve to the Cloud Admin profile; "project" resolves to the only project-scoped profile (or lists options if multiple exist); "project admin" / "project user" consider only profiles detected at that role. ' +
    'An exact profile name always wins over an alias: if a profile is literally named "admin", "admin" selects it even when it is not Cloud Admin — use "cloud admin" to be sure.',
    {
      profileName: z
        .string()
        .describe('Profile name (case-insensitive), a PROJECT name (the profile whose key works on that project, e.g. "Mobile Team"), OR a role alias:"cloud admin", "admin", "full access" → first Cloud Admin profile; "project" → first/only project-level profile; "project admin" / "project user" → the profile detected at that role. Use list_environments to see available names.'),
    },
    async ({ profileName }) => {
      const profiles = listProfiles();
      let resolvedName = profileName;
      // Access levels resolved lazily — only needed for alias resolution / disambiguation.
      const levelsOf = () => Promise.all(profiles.map(async (p) => ({ ...p, info: await resolveProfileAccess(p.name) })));

      // Role-based fuzzy resolution — only when the exact name is not found.
      if (!getProfileCredentials(profileName)) {
        const lower = profileName.toLowerCase().trim();
        const isAdminAlias = ['cloud admin', 'cloudadmin', 'admin', 'full access', 'cloud'].includes(lower);
        const isProjectAlias = ['project', 'project key', 'project-level', 'project admin', 'project user'].includes(lower);

        if (isAdminAlias) {
          const adminProfiles = (await levelsOf()).filter(p => p.info.level === 'cloud-admin');
          if (adminProfiles.length === 1) {
            resolvedName = adminProfiles[0].name;
          } else if (adminProfiles.some((p) => p.name === getActiveProfileName())) {
            // Already on one of several Cloud Admin profiles: asking which one cost agents two calls each time.
            resolvedName = getActiveProfileName();
          } else if (adminProfiles.length > 1) {
            const names = adminProfiles.map(p => `"${p.name}"`).join(', ');
            return {
              content: [{ type: 'text' as const, text: `Multiple Cloud Admin profiles found: ${names}. Which one do you want to switch to?` }],
            };
          } else {
            return {
              content: [{ type: 'text' as const, text: `No Cloud Admin profile detected (access is detected from the API, whatever the key looks like). To ${addAdminProfileHint()}.` }],
            };
          }
        } else if (isProjectAlias) {
          // "project admin" / "project user" name a ROLE: narrow to the profiles detected at that level.
          // "project" and the other generic aliases keep every
          // project-scoped profile.
          const wantedLevel = /admin/.test(lower) ? 'project-admin' : /user/.test(lower) ? 'project-user' : null;
          const projectProfiles = (await levelsOf()).filter(p => isKnownNotCloudAdmin(p.info.level) && (!wantedLevel || p.info.level === wantedLevel));
          if (projectProfiles.length === 1) {
            resolvedName = projectProfiles[0].name;
          } else if (projectProfiles.length > 1) {
            const names = projectProfiles.map(p => `"${p.name}"`).join(', ');
            return {
              content: [{ type: 'text' as const, text: `Multiple project profiles found: ${names}. Which project do you want to switch to?` }],
            };
          } else if (wantedLevel) {
            const available = (await levelsOf()).map(p => `"${p.name}" (${describeLevel(p.info)})`).join(', ');
            return {
              content: [{ type: 'text' as const, text: `No ${wantedLevel === 'project-admin' ? 'Project Admin' : 'Project User'} profile detected. Available profiles: ${available}.` }],
            };
          } else {
            return {
              content: [{ type: 'text' as const, text: `No project-scoped profiles detected. To use a project key, ${addProfileHint('<project>_<role>', 'a project profile')}.` }],
            };
          }
        } else {
          // A PROJECT name: users often name the project rather than the profile. The detected project of each profile decides;
          // "profile" / "project" words are
          // ignored. One match switches; several are listed by role.
          // The name as written is tried first: a project's own name can hold one of those words ("Demo Project").
          const norm = (t: string) => t.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
          const strip = (t: string) => norm(t.toLowerCase().replace(/\b(my|the|profile|project|environment|env)\b/g, ''));
          const all = await levelsOf();
          const projectOf = (p: (typeof all)[number]) => p.info.projectName ?? '';
          const wanted = strip(lower);
          const exact = norm(lower) ? all.filter(p => norm(projectOf(p)) === norm(lower)) : [];
          const byProject = exact.length ? exact : wanted ? all.filter(p => norm(projectOf(p)) === wanted || strip(projectOf(p)) === wanted) : [];
          // The active profile already works on that project: stay on it rather than asking which one.
          const active = getActiveProfileName()?.toLowerCase();
          const current = byProject.find(p => p.name.toLowerCase() === active);
          if (current) {
            resolvedName = current.name;
          } else if (byProject.length === 1) {
            resolvedName = byProject[0].name;
          } else if (byProject.length > 1) {
            const names = byProject.map(p => `"${p.name}" (${describeLevel(p.info)})`).join(', ');
            return { content: [{ type: 'text' as const, text: `Several profiles work on project ${byProject[0].info.projectName}: ${names}. Which one?` }] };
          }
        }
        if (!getProfileCredentials(resolvedName)) {
          // Unrecognized name — return helpful disambiguation without isError
          const available = (await levelsOf()).map(p => `"${p.name}" (${describeLevel(p.info)}${p.info.projectName ? `, project ${p.info.projectName}` : ''})`).join(', ');
          return {
            content: [{ type: 'text' as const, text: `Profile "${profileName}" not found. Available profiles: ${available}.\n\nYou can also use aliases: "cloud admin" → Cloud Admin profile; "project" → project-scoped profile.` }],
          };
        }
      }

      const creds = getProfileCredentials(resolvedName);
      if (!creds) {
        const available = profiles.map(p => `"${p.name}"`).join(', ');
        return {
          content: [{
            type: 'text',
            text: `Profile "${resolvedName}" not found. Available profiles: ${available}.\n\nTo ${addProfileHint(profileName)}.`,
          }],
          isError: true,
        };
      }

      const previousProfile = getActiveProfileName();
      // Already on it: no reset, no re-verification ("Switched from X to X" would read as a change).
      if (previousProfile && previousProfile.toLowerCase() === resolvedName.toLowerCase()) {
        const current = await getAccessInfo();
        return {
          content: [{
            type: 'text',
            text: `Already on "${previousProfile}"${resolvedName.toLowerCase() !== profileName.toLowerCase() ? ` (resolved from "${profileName}")` : ''} — ${describeLevel(current)}. Nothing changed.`,
          }],
        };
      }
      resetClient(creds.url, creds.key, resolvedName.toLowerCase());

      // Verify the new connection works
      let verifyLine = '';
      try {
        const me = await getMyAccountInfo();
        primeAccessInfoFromAccount(me); // avoids a second my-account-info probe for the access line below
        verifyLine = `Connected as: ${me.username} — Project: ${me.project.name} (${me.project.isAppiumOss ? 'Appium Server' : 'Appium Grid'})`;
      } catch {
        verifyLine = '⚠️  Connection established but account verification failed — check that the key is valid for this environment.';
      }

      const activeProfile = profiles.find(p => p.name === resolvedName.toLowerCase());
      const accessInfo = await getAccessInfo();
      const accessLine = describeLevel(accessInfo);
      // A profile named like the Cloud Admin alias ("admin") is chosen by exact name — say so when it isn't Cloud Admin
      const aliasNote = ['admin', 'cloud', 'full access'].includes(profileName.toLowerCase().trim()) && isKnownNotCloudAdmin(accessInfo.level)
        ? `   ⚠️  "${profileName}" matched a profile by that exact name, which is not Cloud Admin. For the Cloud Admin profile use switch_environment("cloud admin").`
        : null;

      return {
        content: [{
          type: 'text',
          text: [
            `✅ Switched from "${previousProfile}" to "${resolvedName.toLowerCase()}"${resolvedName.toLowerCase() !== profileName.toLowerCase() ? ` (resolved from "${profileName}")` : ''}`,
            `   URL: ${activeProfile?.url ?? creds.url}`,
            `   Access: ${accessLine}`,
            `   ${verifyLine}`,
            ...(aliasNote ? [aliasNote] : []),
          ].join('\n'),
        }],
      };
    }
  );
}
