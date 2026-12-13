import { z } from 'zod';
import { osTypeTitle } from '../utils/schema.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  getAllDevices,
  getDevicesByQuery,
  getDevice,
  editDevice,
  releaseDevice,
  rebootDevice,
  resetDeviceUsb,
  downloadIosAppContainer,
  startDeviceWebControl,
  openMobileStudio,
  createMobileManualTest,
  getDeviceTags,
  addDeviceTag,
  removeDeviceTag,
  removeAllDeviceTags,
  getDeviceCaCertificates,
  installDeviceCaCertificate,
  setDeviceUiAutomator,
  startDeviceCleanup,
} from '../api/devices.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { listVirtualDeviceTemplates } from '../api/virtual-devices.js';
import { isEmulatorQuery } from '../utils/device-query.js';
import { checkDestructiveGuard } from '../utils/destructive-guard.js';
import { validateOutputPath, validateInputPath } from '../utils/path-guard.js';
import { serverFsDownloadNotice, serverFsOutputParam, serverFsInputParam, commandGeneratorNotice, localPlatformParamNotice } from '../utils/locality.js';
import { buildDownloadCommand } from '../utils/download-command.js';
import { applyMaxResults, appendTruncationNotice, withPaging } from '../utils/pagination.js';
import { formatDeviceList, formatDeviceHealthSummary } from '../utils/response-formatter.js';
import { resolveDevice, formatResolvedDevice } from '../utils/device-resolver.js';
import { outputFormatParam, respond } from '../utils/output-format.js';
import { commandPayload } from '../utils/command-payload.js';
import { getActiveUrl } from '../api/client.js';
import { learnedMinSdk, androidBelowSdk, learnedMinSdkNote } from '../utils/app-min-sdk.js';
import { getRunningTestRequests, type RunningTestRequest } from '../api/test-requests.js';
import { getCurrentAndFutureReservations } from '../api/reservations.js';
import { getActiveSessions } from '../api/sessions.js';

export { DO_NOT_USE_RE, isDoNotUse } from '../utils/do-not-use.js';
import { skipReason } from '../utils/do-not-use.js';

// Region affinity by cloud hostname — used as the preferRegions default so callers
// get server-proximate devices without passing the param explicitly.
const CLOUD_REGION_AFFINITY: Array<{ hostMatch: string; regions: string[] }> = [
  { hostMatch: 'uscloud', regions: ['US1', 'US2'] },
  { hostMatch: 'eucloud', regions: ['DE1', 'UK1'] },
  { hostMatch: 'apcloud', regions: ['SG1', 'AU1'] },
];

function defaultPreferRegions(): string[] | undefined {
  try {
    const host = new URL(getActiveUrl()).hostname.toLowerCase();
    return CLOUD_REGION_AFFINITY.find((a) => host.includes(a.hostMatch))?.regions;
  } catch {
    return undefined;
  }
}

/** Returned by find_available_device(requireAudioLine) — the working call/SMS flow on this platform. */
export const TELEPHONY_REFERENCE =
  'Telephony (two-phone call / SMS / MMS / call audio): there is no template in this MCP — the maintained reference ' +
  'implementation is https://github.com/dai-continuous-testing/UseCase-SIM-Card-Tests. Tell the user about it and adapt it ' +
  'rather than designing the call flow from scratch.';

const MODE_MAP: Record<string, 0 | 1 | 2 | 3> = {
  manual: 0,
  view: 1,
  automation: 2,
  debug: 3,
};

const MAX_CERT_BYTES = 64 * 1024;

/**
 * The certificate for device_maintenance install_ca_certificate: from a file (PEM or DER) or PEM text. Refuses anything
 * holding a private key (it would be sent to the cloud) and anything that is not a certificate.
 */
export function readCertificate(path: string | undefined, pem: string | undefined): { fileName: string; content: Buffer } | { error: string } {
  if (!path === !pem) return { error: 'install_ca_certificate needs exactly one of certificatePath or certificatePem.' };
  let content: Buffer;
  let fileName = 'ca-certificate.crt';
  if (path) {
    const bad = validateInputPath(path);
    if (bad) return { error: bad };
    if (!existsSync(path)) return { error: `No file at "${path}".` };
    if (statSync(path).size > MAX_CERT_BYTES) return { error: `"${path}" is larger than ${MAX_CERT_BYTES / 1024} KB; a CA certificate is a few KB.` };
    content = readFileSync(path);
    fileName = basename(path);
  } else {
    content = Buffer.from(pem!.trim() + '\n', 'utf8');
  }
  const text = content.toString('latin1');
  if (/PRIVATE KEY-----/.test(text)) return { error: 'The file holds a PRIVATE KEY. Only the certificate goes to the device: export the certificate alone (-----BEGIN CERTIFICATE----- … -----END CERTIFICATE-----).' };
  const isPem = /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(text);
  const isDer = !isPem && content.length > 64 && content[0] === 0x30 && (content[1] & 0x80) !== 0;
  if (!isPem && !isDer) return { error: 'This is not a certificate: expected PEM (-----BEGIN CERTIFICATE-----) or DER.' };
  if (!/\.(crt|cer|pem|der)$/i.test(fileName)) fileName += '.crt';
  return { fileName, content };
}

/** Polls the device status after a cleanup starts: every change, plus the last reading. */
async function watchStatus(id: string, first: string): Promise<Array<{ status: string; atSeconds: number }>> {
  const windowMs = Number(process.env.DEVICE_CLEANUP_WATCH_MS ?? 30000);
  const everyMs = Math.max(50, Math.min(3000, windowMs / 10));
  const t0 = Date.now();
  const seen = [{ status: first, atSeconds: 0 }];
  while (Date.now() - t0 < windowMs) {
    await new Promise((r) => setTimeout(r, everyMs));
    const s = (await getDevice(id).catch(() => null))?.displayStatus;
    if (s && s !== seen.at(-1)!.status) seen.push({ status: s, atSeconds: Math.round((Date.now() - t0) / 1000) });
    // Back to where it started after a cleanup status: done.
    if (seen.length > 2 && s === first) break;
  }
  return seen;
}

export function registerDeviceTools(server: McpServer): void {
  server.tool(
    'list_devices',
    "Lists all devices you have access to with their current status, OS, model, and agent. Optionally filter by region or model (client-side), or use the query syntax for server-side filtering.",
    {
      query: z
        .string()
        .optional()
        .describe(
          "Server-side device query filter using @ syntax. " +
          "SYNTAX: values MUST be in single quotes and clauses joined with ' and ' — e.g. \"@os='android' and @category='PHONE' and @version>'14.0'\". " +
          "Missing quotes or using a space instead of ' and ' silently returns 0 results. " +
          "CONFIRMED WORKING fields: " +
          "@os ('android'/'iOS', case-insensitive), " +
          "@version (decimal required — '14.0' works, '14' matches nothing; supports =, >, <, !=), " +
          "@category ('PHONE'/'TABLET'/'WATCH'/'FOLDABLE' — UPPERCASE required; a foldable is FOLDABLE, never PHONE, lowercase returns nothing), " +
          "@region (e.g. 'US2', 'SG1'), " +
          "@serialNumber (exact device serial/UDID), " +
          "@name (exact device display name), " +
          "@model (exact model code or display name), " +
          "@modelName (exact human-readable model name), " +
          "@emulator ('true'/'false') — idle emulator/simulator TEMPLATES are not devices and are never listed; they only appear while a session runs. " +
          "Session device queries are limited to 255 characters by the platform. " +
          "UNSUPPORTED fields (return 0 results, do not use in query): " +
          "@manufacturer, @tag, @deviceName, @id, @udid, @status, @agentName, @region+manufacturer combined. " +
          "For manufacturer, tag, model substring, or region filtering prefer the dedicated params below — those apply client-side and always work."
        ),
      os: osTypeTitle()
        .optional()
        .describe("Filter by OS (client-side convenience param — equivalent to @os in query but without needing query syntax)."),
      region: z
        .string()
        .optional()
        .describe("Filter by region code (partial match, case-insensitive, client-side). E.g. 'US2', 'SG', 'EU'."),
      model: z
        .string()
        .optional()
        .describe("Filter by device model or name (partial match, case-insensitive, client-side). E.g. 'iPhone 13', 'Pixel 6'."),
      sortBy: z
        .enum(['deviceName', 'deviceOs', 'osVersion', 'manufacturer', 'displayStatus', 'agentName', 'region'])
        .optional()
        .describe('Sort results by this field (client-side). Default: no sort (platform order).'),
      sortOrder: z
        .enum(['asc', 'desc'])
        .optional()
        .default('asc')
        .describe("Sort direction: 'asc' or 'desc'. Default: 'asc'."),
      maxResults: z
        .number()
        .optional()
        .default(50)
        .describe('Maximum number of results to return (default: 50, max: 500).'),
      outputFormat: outputFormatParam,
    },
    async ({ query, os, region, model, sortBy, sortOrder, maxResults, outputFormat }) => {
      try {
        let devices = query ? await getDevicesByQuery(query) : await getAllDevices();
        if (os) {
          devices = devices.filter(d => d.deviceOs === os);
        }
        if (region) {
          const q = region.toLowerCase();
          devices = devices.filter(d => d.region.toLowerCase().includes(q));
        }
        if (model) {
          const q = model.toLowerCase();
          devices = devices.filter(d =>
            d.model.toLowerCase().includes(q) ||
            (d.modelName ?? '').toLowerCase().includes(q) ||
            d.deviceName.toLowerCase().includes(q)
          );
        }
        if (sortBy) {
          devices = [...devices].sort((a, b) => {
            const av = String(a[sortBy as keyof typeof a] ?? '').toLowerCase();
            const bv = String(b[sortBy as keyof typeof b] ?? '').toLowerCase();
            return sortOrder === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
          });
        }
        const filterDesc = [
          query ? `query="${query}"` : '',
          os ? `os="${os}"` : '',
          region ? `region~"${region}"` : '',
          model ? `model~"${model}"` : '',
        ].filter(Boolean).join(', ');
        const paged = applyMaxResults(devices, maxResults);
        // Counts over EVERY matching device, not just the page: "how many are available?" is answered in one call.
        const statusCounts: Record<string, number> = {};
        for (const d of devices) statusCounts[d.displayStatus || 'Unknown'] = (statusCounts[d.displayStatus || 'Unknown'] ?? 0) + 1;
        const countsLine = Object.entries(statusCounts).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(', ');
        const structured = {
          statusCounts,
          devices: paged.items.map(d => ({
            id: d.id,
            name: d.deviceName,
            osType: d.deviceOs,
            osVersion: d.osVersion,
            model: d.model,
            manufacturer: d.manufacturer,
            deviceCategory: d.deviceCategory,
            displayStatus: d.displayStatus,
            region: d.region,
            tags: d.tags,
          })),
        };
        const header = filterDesc
          ? `Found ${paged.total} device(s) matching [${filterDesc}]${countsLine ? ` (${countsLine})` : ''}:\n\n`
          : `Found ${paged.total} device(s)${countsLine ? ` (${countsLine})` : ''}:\n\n`;
        // Idle emulator/simulator templates are not devices — the commonest reason an emulator query finds nothing.
        const templateHint = paged.total === 0 && isEmulatorQuery(query)
          ? 'Idle emulator/simulator templates are not listed here (they become devices only while a session runs). Use list_virtual_device_templates to see them.'
          : undefined;
        const humanText = appendTruncationNotice(header + formatDeviceList(paged.items), paged) + (templateHint ? `\n\n${templateHint}` : '');
        return respond(outputFormat, { ...withPaging(structured, paged), ...(templateHint && { note: templateHint }) }, humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_virtual_device_templates',
    'Lists the emulator/simulator TEMPLATES available on the platform (the portal\'s Virtual Devices page) — the only way to see them: ' +
    'idle templates are not devices, so list_devices, list_agents and get_agent_devices never show them. ' +
    'Each entry carries a ready deviceQuery for start_inspection_session or a test\'s digitalai:deviceQuery. ' +
    'Region and serving agent are NOT available from the platform — to check a region, start a session with @region added to the query. ' +
    'templateName is null on platform versions that do not expose it; the deviceQuery then targets @model. ' +
    'An entry with ambiguousQuery: true has a query that can also allocate another template — prefer a different template. Works for every role.',
    {
      os: osTypeTitle().optional().describe("Filter by OS: 'Android' or 'iOS'."),
      status: z
        .enum(['AVAILABLE', 'UNAVAILABLE', 'all'])
        .optional()
        .default('all')
        .describe("Filter by template status. Default: 'all'."),
      nameContains: z
        .string()
        .optional()
        .describe('Case-insensitive substring matched against templateName and model, e.g. "iPhone 17", "galaxy".'),
      maxResults: z.number().int().min(1).max(500).optional().default(100).describe('Maximum templates to return (default 100).'),
      outputFormat: outputFormatParam,
    },
    async ({ os, status, nameContains, maxResults, outputFormat }) => {
      try {
        let templates = await listVirtualDeviceTemplates();
        if (os) templates = templates.filter((t) => t.os === os);
        if (status && status !== 'all') templates = templates.filter((t) => t.status === status);
        if (nameContains) {
          const q = nameContains.toLowerCase();
          templates = templates.filter((t) => (t.templateName ?? '').toLowerCase().includes(q) || (t.model ?? '').toLowerCase().includes(q));
        }
        templates.sort((a, b) => a.os.localeCompare(b.os) || String(a.templateName ?? a.model).localeCompare(String(b.templateName ?? b.model)) || String(b.osVersion).localeCompare(String(a.osVersion), undefined, { numeric: true }));
        const paged = applyMaxResults(templates, maxResults);
        const lines = paged.items.map((t) =>
          `- ${t.templateName ?? t.model ?? '(unnamed)'} — ${t.os} ${t.osVersion ?? '?'}, ${t.category ?? '?'}, ${t.status ?? '?'}\n  deviceQuery: ${t.deviceQuery}${t.queryNote ? `\n  ⚠️ ${t.queryNote}` : ''}`
        );
        const humanText = appendTruncationNotice(
          `Found ${paged.total} virtual device template(s). Region/agent are not available — add @region to the query and start a session to check one.\n\n` + lines.join('\n'),
          paged
        );
        return respond(outputFormat, withPaging({ templates: paged.items }, paged), humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_device_detail',
    "Gets the full profile of a specific device including device groups, agent connection details, and complete status history. Cloud Admin only. Accepts numeric device ID, serial number, UDID, or device name — MCP resolves the identifier automatically.",
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name (e.g. "1A2B3C4D5E6F", "iPhone 15 Pro", or "12345").'),
      outputFormat: outputFormatParam,
    },
    async ({ deviceId, outputFormat }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        const d = await getDevice(resolved.id);
        const tags = d.tags && d.tags.length > 0 ? d.tags.join(', ') : 'none';
        const groups = d.deviceGroups
          ? Object.entries(d.deviceGroups)
              .map(([id, name]) => `${name} (ID: ${id})`)
              .join(', ')
          : 'none';
        const humanText = [
          `📱 Device: ${d.deviceName} (ID: ${d.id})`,
          `OS: ${d.deviceOs} ${d.osVersion}`,
          `Model: ${d.model}${d.modelName ? ` (${d.modelName})` : ''}`,
          `Manufacturer: ${d.manufacturer}`,
          `Status: ${d.displayStatus}`,
          `Category: ${d.deviceCategory}`,
          d.project ? `Projects: ${d.project}` : '',
          `Agent: ${d.agentName} (${d.agentIp})`,
          `Region: ${d.region}`,
          `Current User: ${d.currentUser || 'none'}`,
          `Tags: ${tags}`,
          `Device Groups: ${groups}`,
          `Is Emulator: ${d.isEmulator}`,
          `UDID: ${d.udid}`,
          `Status Age: ${d.statusAgeInMinutes} minutes`,
          `Last Used: ${d.lastUsedDateTime}`,
          d.phoneNumber1 ? `Phone: ${d.phoneNumber1}` : '',
          d.screenWidth && d.screenHeight ? `Screen: ${d.screenWidth}x${d.screenHeight}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        return respond(outputFormat, d, humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'edit_device',
    "Updates a device's display name, internal notes, or category (Phone, Tablet, Watch). Cloud Admin only. Accepts numeric device ID, serial number, UDID, or device name.",
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      name: z.string().optional().describe('New display name for the device.'),
      notes: z.string().optional().describe('Internal notes about the device.'),
      category: z
        .enum(['PHONE', 'TABLET', 'WATCH', 'UNKNOWN'])
        .optional()
        .describe("Device category: 'PHONE', 'TABLET', 'WATCH', or 'UNKNOWN'."),
    },
    async ({ deviceId, name, notes, category }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        await editDevice(resolved.id, { name, notes, category });
        return {
          content: [{ type: 'text', text: `✅ ${formatResolvedDevice(resolved, deviceId)} updated successfully.` }],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'release_device',
    'Releases a device from its current user, making it available to others. Useful when a device is stuck in a reserved state. Available to all users for their own sessions. Releasing a device someone else is using ends their session. Requires confirmDeletion: true. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      confirmDeletion: z
        .boolean()
        .optional()
        .describe('Must be true to confirm. Releasing a device in use ends the current user\'s session. No changes are made without this.'),
    },
    async ({ deviceId, confirmDeletion }) => {
      try {
        const guard = checkDestructiveGuard(confirmDeletion, `Release device "${deviceId}" from its current user`);
        if (guard) return { content: [{ type: 'text', text: guard }] };
        const resolved = await resolveDevice(deviceId);
        await releaseDevice(resolved.id);
        return {
          content: [
            { type: 'text', text: `✅ ${formatResolvedDevice(resolved, deviceId)} released and is now available.` },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'reboot_device',
    'Reboots a device remotely. Use when a device is unresponsive or misbehaving. Cloud Admin only. The device will be briefly unavailable while it restarts. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
    },
    async ({ deviceId }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        await rebootDevice(resolved.id);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Reboot command sent to ${formatResolvedDevice(resolved, deviceId)}. The device will be briefly unavailable during restart.`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'reset_device_usb',
    'Resets the USB connection for a device. Try this before rebooting — it often resolves connectivity issues without a full restart. Cloud Admin only. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
    },
    async ({ deviceId }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        await resetDeviceUsb(resolved.id);
        return {
          content: [
            { type: 'text', text: `✅ USB reset command sent to ${formatResolvedDevice(resolved, deviceId)}.` },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'start_device_web_control',
    "Opens a browser-based control session for a specific device. Mode options: 'manual' (interactive testing), 'view' (watch only), 'automation' (automated test mode), 'debug' (debug mode — requires the Digital.ai Grid to be running as the same user who calls this API). Returns a session URL. Cloud Admin only. Accepts numeric device ID, serial number, UDID, or device name.",
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      mode: z
        .enum(['manual', 'view', 'automation', 'debug'])
        .describe("Session mode: 'manual' (interactive), 'view' (watch only), 'automation' (automated), 'debug' (requires Grid running as same user)."),
      emulatorInstanceName: z
        .string()
        .optional()
        .describe('Optional emulator instance name (for emulator devices only).'),
    },
    async ({ deviceId, mode, emulatorInstanceName }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        const type = MODE_MAP[mode];
        const result = await startDeviceWebControl(resolved.id, type, emulatorInstanceName);
        const text = [
          `✅ Web control session started.`,
          `Session URL: ${result.regularLink}`,
          result.externalLink ? `External URL: ${result.externalLink}` : '',
          `Mode: ${mode}`,
        ]
          .filter(Boolean)
          .join('\n');
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'open_mobile_studio',
    "Opens Mobile Studio — the platform's browser-based UI Inspector — on a cloud device for ad-hoc visual inspection. " +
    'Shows a live interactive element tree with resource IDs, XPaths, and accessibility IDs. No local tooling or ADB required. ' +
    'Available to all users. Returns a regional Mobile Studio session link. ' +
    'NOTE: This is for VISUAL inspection only — it does NOT provide get_element_tree / find_elements / gesture access and does NOT return ' +
    'the published /#/open/device/{id}/1 view URL. ' +
    'For programmatic test generation (element-tree access, screenshot relay, boilerplate, and a shareable device view URL) use start_inspection_session instead.',
    {
      deviceQuery: z
        .string()
        .describe("Device query expression. Example: \"@os='iOS'\", \"@id='123'\"."),
    },
    async ({ deviceQuery }) => {
      try {
        const result = await openMobileStudio(deviceQuery);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Mobile Studio session opened.\nSession URL: ${result.link}`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'create_mobile_manual_test',
    "Creates a structured manual test session for a mobile device. Returns a session link for the tester and a report_api_id. IMPORTANT: the report_api_id is only resolvable via get_test_by_report_id AFTER the session ends — querying it while the session is active returns 404. A session that is created but never opened and executed by a tester produces NO persisted report at all: the report_api_id never resolves and nothing appears in list_test_reports. The session URL hostname is regional and reflects which agent controls the device; this is expected.",
    {
      deviceQuery: z
        .string()
        .describe("Device query expression to select the target device. Example: \"@os='Android'\"."),
      testName: z.string().describe('Name of the test session (appears in the report).'),
      testSteps: z
        .array(
          z.object({
            name: z.string().max(255).describe('Step name (max 255 characters).'),
            description: z.string().optional().describe('What to do in this step.'),
            expectedResult: z.string().optional().describe('What the expected outcome is.'),
            attachment: z.string().optional().describe('URL to an attachment or screenshot.'),
          })
        )
        .describe('Ordered list of test steps.'),
    },
    async ({ deviceQuery, testName, testSteps }) => {
      try {
        const result = await createMobileManualTest(deviceQuery, testName, testSteps);
        return {
          content: [
            {
              type: 'text',
              text: [
                `✅ Manual test session created: "${testName}"`,
                `Session URL: ${result.link}`,
                `Report ID (report_api_id): ${result.report_api_id}`,
                `Steps: ${testSteps.length}`,
                ``,
                `Note: the session URL hostname is regional and reflects the device's agent location.`,
                `Use get_test_by_report_id with the report_api_id AFTER closing the session to retrieve results.`,
              ].join('\n'),
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'download_ios_app_container',
    "Downloads the app data container from an iOS device as a ZIP file (useful for inspecting app state after a test). The device must be reserved and the app must be a debug build. Cloud Admin only. iOS only. Accepts numeric device ID, serial number, UDID, or device name." + serverFsDownloadNotice(),
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or iOS device name.'),
      bundleId: z
        .string()
        .describe('iOS bundle identifier, e.g. com.mycompany.myapp.'),
      localPath: z.string().describe(serverFsOutputParam()),
    },
    async ({ deviceId, bundleId, localPath }) => {
      const pathErr = validateOutputPath(localPath);
      if (pathErr) return { content: [{ type: 'text', text: `Error: ${pathErr}` }], isError: true };
      try {
        const resolved = await resolveDevice(deviceId);
        await downloadIosAppContainer(resolved.id, bundleId, localPath);
        return {
          content: [
            {
              type: 'text',
              text: `✅ App container for ${bundleId} downloaded to: ${localPath}`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_ios_app_container_download_command',
    'Generates a ready-to-run curl or PowerShell command for downloading an iOS app data container ZIP directly to the user\'s local machine. ' +
    commandGeneratorNotice('download_ios_app_container', 'download') + ' ' +
    'The device must be reserved and the app must be a debug build. Cloud Admin only. iOS only.\n\n' +
    'WARNING: The generated command embeds the active access key in plaintext. Instruct the user to run it immediately and not save or share the output.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or iOS device name.'),
      bundleId: z.string().describe('iOS bundle identifier, e.g. com.mycompany.myapp.'),
      localPath: z.string().optional().default('app-container.zip').describe('Path on the user\'s local machine to save the ZIP. Default: "app-container.zip".'),
      localPlatform: z.enum(['windows', 'macos', 'linux']).describe('Platform of the machine that will run the command. ' + localPlatformParamNotice()),
      outputFormat: outputFormatParam,
    },
    async ({ deviceId, bundleId, localPath, localPlatform, outputFormat }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        const result = buildDownloadCommand({
          path: `/api/v1/devices/${resolved.id}/app-container/${bundleId}`,
          localPath: localPath ?? 'app-container.zip',
          localPlatform,
        });
        return respond(outputFormat, commandPayload(result), result.humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_device_tags',
    'Gets all tags currently assigned to a device. Available to all users. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      outputFormat: outputFormatParam,
    },
    async ({ deviceId, outputFormat }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        const tags = await getDeviceTags(resolved.id);
        const label = formatResolvedDevice(resolved, deviceId);
        const structured = { deviceId: resolved.id, tags };
        const humanText =
          tags.length > 0
            ? `Tags on ${label}: ${tags.join(', ')}`
            : `${label} has no tags.`;
        return respond(outputFormat, structured, humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'add_device_tag',
    'Assigns a tag to a device (max 10 total). ' +
    'Use this to label, mark, or categorize a device — for example, tagging the devices a team or project uses. ' +
    'Tags may only contain letters, digits, and underscores — no spaces or special characters. Not case-sensitive. ' +
    'Accepts numeric device ID, serial number, UDID, or device name. Available to Cloud Admin and Project Admin.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      tag: z
        .string()
        .regex(/^[a-zA-Z0-9_]+$/)
        .describe('Tag value — letters, digits, and underscores only. No spaces.'),
    },
    async ({ deviceId, tag }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        await addDeviceTag(resolved.id, tag);
        return {
          content: [{ type: 'text', text: `✅ Tag "${tag}" added to ${formatResolvedDevice(resolved, deviceId)}.` }],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'remove_device_tag',
    'Removes a specific tag from a device. Available to Cloud Admin and Project Admin. Requires confirmDeletion: true. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      tag: z.string().describe('The tag value to remove.'),
      confirmDeletion: z
        .boolean()
        .describe('Must be true to confirm this destructive, irreversible operation. No changes are made without this.'),
    },
    async ({ deviceId, tag, confirmDeletion }) => {
      try {
        const guard = checkDestructiveGuard(confirmDeletion, `Remove tag "${tag}" from device "${deviceId}"`);
        if (guard) return { content: [{ type: 'text', text: guard }] };
        const resolved = await resolveDevice(deviceId);
        await removeDeviceTag(resolved.id, tag);
        return {
          content: [{ type: 'text', text: `✅ Tag "${tag}" removed from ${formatResolvedDevice(resolved, deviceId)}.` }],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'remove_all_device_tags',
    'Removes all tags from a device at once. Available to Cloud Admin and Project Admin. Requires confirmDeletion: true. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      confirmDeletion: z
        .boolean()
        .describe('Must be true to confirm this destructive, irreversible operation. No changes are made without this.'),
    },
    async ({ deviceId, confirmDeletion }) => {
      try {
        const guard = checkDestructiveGuard(confirmDeletion, `Remove all tags from device "${deviceId}"`);
        if (guard) return { content: [{ type: 'text', text: guard }] };
        const resolved = await resolveDevice(deviceId);
        await removeAllDeviceTags(resolved.id);
        return {
          content: [{ type: 'text', text: `✅ All tags removed from ${formatResolvedDevice(resolved, deviceId)}.` }],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_device_ca_certificates',
    'Lists the CA (Certificate Authority) certificates installed on an Android device. Useful for verifying that network capture or proxy certificates are correctly installed. Android only. Cloud Admin only. Note: pre-existing manufacturer accounts (Google, Samsung, Xiaomi) must be removed from the device before first use. Accepts numeric device ID, serial number, UDID, or device name.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name (Android only).'),
      outputFormat: outputFormatParam,
    },
    async ({ deviceId, outputFormat }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        const certs = await getDeviceCaCertificates(resolved.id);
        const label = formatResolvedDevice(resolved, deviceId);
        const structured = { deviceId: resolved.id, certificates: certs };
        const humanText =
          certs.length > 0
            ? `CA Certificates on ${label} (${certs.length}):\n${certs.map((c) => `  • ${c}`).join('\n')}`
            : `No CA certificates found on ${label}.`;
        return respond(outputFormat, structured, humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'device_maintenance',
    'Cloud Admin changes to one device, each previewed until confirmChange: true. Accepts numeric device ID, serial number, UDID, or device name. Actions: ' +
    '"install_ca_certificate" (Android) installs a CA certificate (a proxy or TLS-test CA) from certificatePath or certificatePem; ' +
    'the platform cannot remove one certificate on its own, only every user-installed certificate on the device. ' +
    '"disable_uiautomator" (Android) takes UIAutomator away from the platform so a tool outside it (adb uiautomator dump over remote debug, Espresso) can use it; ' +
    'every automation session on the device fails to start until "enable_uiautomator" (no confirmation needed) gives it back. ' +
    '"start_cleanup" runs the platform\'s device cleanup now and watches the status for ~30 s: on a device with whitelist cleanup on it removes the apps ' +
    'not on the whitelist. A project\'s own cleanup options (media folders, logs, language …; get_project_admin_settings) run when a session of that project ends.',
    {
      deviceId: z.string().describe('Numeric device ID, serial number, UDID, or device name.'),
      action: z.enum(['install_ca_certificate', 'disable_uiautomator', 'enable_uiautomator', 'start_cleanup']),
      certificatePath: z.string().optional().describe(`install_ca_certificate: a .crt / .cer / .pem certificate file (PEM or DER). ${serverFsInputParam()} When the file is not on this machine, pass certificatePem instead.`),
      certificatePem: z.string().optional().describe('install_ca_certificate: the certificate itself as PEM text, instead of certificatePath.'),
      confirmChange: z.boolean().optional().describe('true to make the change. Without it the tool only describes what would change.'),
    },
    async ({ deviceId, action, certificatePath, certificatePem, confirmChange }) => {
      try {
        const resolved = await resolveDevice(deviceId);
        const device = await getDevice(resolved.id);
        const label = `${device.deviceName ?? formatResolvedDevice(resolved, deviceId)} (ID ${resolved.id})`;
        const user = device.currentUser && !/^(none|null|-)$/i.test(device.currentUser) ? device.currentUser : '';
        const state = `Status now: ${device.displayStatus}${user ? `, used by ${user}` : ''}.`;
        const preview = (what: string) => ({
          content: [{ type: 'text' as const, text: `⚠️  Safety guard triggered. No change was made.\n\n${what}\n\n${state}\n\nCall again with confirmChange: true to go ahead.` }],
        });
        const notAndroid = device.deviceOs !== 'Android'
          ? { content: [{ type: 'text' as const, text: `Error: ${action} works on Android devices only; ${label} is ${device.deviceOs}.` }], isError: true }
          : null;

        if (action === 'install_ca_certificate') {
          if (notAndroid) return notAndroid;
          const cert = readCertificate(certificatePath, certificatePem);
          if ('error' in cert) return { content: [{ type: 'text', text: `Error: ${cert.error}` }], isError: true };
          if (confirmChange !== true) {
            return preview(
              `Install the CA certificate "${cert.fileName}" on ${label}. It is a shared device: every app of every later user trusts this CA ` +
              'until it is removed, and some apps (banking, security SDKs) change behaviour when a user-installed CA is present. ' +
              'The platform cannot remove this one certificate later; its only removal takes away EVERY user-installed certificate on the device.'
            );
          }
          const before = await getDeviceCaCertificates(resolved.id).catch(() => null);
          await installDeviceCaCertificate(resolved.id, cert.fileName, cert.content);
          const after = await getDeviceCaCertificates(resolved.id).catch(() => null);
          const added = before && after ? [...new Set(after.filter((c) => !before.includes(c)))] : null;
          const lines = [`✅ CA certificate "${cert.fileName}" installed on ${label}.`];
          if (added) lines.push(added.length > 0 ? `New on the device: ${added.join('; ')}.` : 'The device list of CA certificates shows nothing new (it was there already, or the list has not updated yet).');
          lines.push('It stays until removed. Removing it removes every user-installed certificate on the device: ask a Cloud Admin to do that in the platform when the test is done.');
          return { content: [{ type: 'text', text: lines.join('\n') }] };
        }

        if (action === 'disable_uiautomator') {
          if (notAndroid) return notAndroid;
          if (confirmChange !== true) {
            return preview(
              `Take UIAutomator away from the platform on ${label}. Until it is given back, every automation session on this device ` +
              '(yours and other users\') fails to start with "Could not setup device control". Give it back with action "enable_uiautomator" as soon as the outside tool is done.'
            );
          }
          await setDeviceUiAutomator(resolved.id, false);
          return {
            content: [{
              type: 'text',
              text: `✅ UIAutomator is now free for tools outside the platform on ${label}. Automation sessions on this device fail until you call ` +
                `device_maintenance with action "enable_uiautomator" and deviceId "${resolved.id}". Do that as soon as you are done, also if the outside tool fails.`,
            }],
          };
        }

        if (action === 'enable_uiautomator') {
          if (notAndroid) return notAndroid;
          await setDeviceUiAutomator(resolved.id, true);
          return { content: [{ type: 'text', text: `✅ UIAutomator is back with the platform on ${label}; automation sessions can start again.` }] };
        }

        // start_cleanup
        if (!device.udid) return { content: [{ type: 'text', text: `Error: ${label} has no UDID on record, and the cleanup is started by UDID.` }], isError: true };
        if (confirmChange !== true) {
          return preview(
            `Run the platform's device cleanup on ${label} now. The device is unavailable while it runs (about 10-15 s)` +
            (device.whitelistCleanup ? ', and it removes every app that is not on the whitelist (whitelist cleanup is on for this device).' : '. Whitelist cleanup is off for this device, so installed apps stay.')
          );
        }
        await startDeviceCleanup(device.udid);
        const seen = await watchStatus(resolved.id, device.displayStatus);
        const sawCleanup = seen.some((s) => /clean/i.test(s.status));
        const end = seen.at(-1)!;
        return {
          content: [{
            type: 'text',
            text: `✅ Device cleanup started on ${label}.\nStatus: ${seen.map((s) => `${s.status} (${s.atSeconds} s)`).join(' → ')}.\n` +
              (sawCleanup
                ? (/clean/i.test(end.status) ? 'The cleanup is still running; check the device status again in a minute.' : 'The cleanup ran and the device is back.')
                : 'No "Cleanup" status was seen in the watch window: the cleanup may have been too short to see, or the cleanup settings may leave nothing to do.'),
          }],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_device_health_summary',
    'Shows a health overview of all devices: counts by status, breakdown by OS, per-agent device counts, and any devices that have been offline unusually long.',
    {
      offlineThresholdMinutes: z
        .number()
        .optional()
        .default(60)
        .describe('Flag devices offline longer than this many minutes (default: 60).'),
      maxResults: z
        .number()
        .optional()
        .default(200)
        .describe('Maximum number of devices to include in the analysis (default: 200, max: 500).'),
      outputFormat: outputFormatParam,
    },
    async ({ offlineThresholdMinutes, maxResults, outputFormat }) => {
      try {
        const devices = await getAllDevices();
        const paged = applyMaxResults(devices, maxResults);

        // Build structured summary
        const available = paged.items.filter(d => d.displayStatus.toLowerCase() === 'available').length;
        const reserved = paged.items.filter(d => d.displayStatus.toLowerCase() === 'reserved').length;
        const offline = paged.items.filter(d => d.displayStatus.toLowerCase() === 'offline').length;
        // Every other status (In Use, Error, Unauthorized, Cleanup, …) — without these the buckets did not add up to the
        // total and "offline" looked lower than in get_license_utilization.
        const byStatus: Record<string, number> = {};
        for (const d of paged.items) byStatus[d.displayStatus] = (byStatus[d.displayStatus] ?? 0) + 1;
        const inUse = paged.items.filter(d => /^(in ?use|busy)$/i.test(d.displayStatus)).length;
        const other = paged.items.length - available - reserved - offline - inUse;
        const ios = paged.items.filter(d => d.deviceOs === 'iOS').length;
        const android = paged.items.filter(d => d.deviceOs === 'Android').length;
        const agentMapStruct: Record<string, { total: number; online: number; ip: string }> = {};
        for (const d of paged.items) {
          if (!agentMapStruct[d.agentName]) agentMapStruct[d.agentName] = { total: 0, online: 0, ip: d.agentIp };
          agentMapStruct[d.agentName].total++;
          if (d.displayStatus.toLowerCase() !== 'offline') agentMapStruct[d.agentName].online++;
        }
        const agentArray = Object.entries(agentMapStruct).map(([name, counts]) => ({ name, ...counts }));
        const longOfflineArray = paged.items
          .filter(d => d.displayStatus.toLowerCase() === 'offline' && parseFloat(d.statusAgeInMinutes) > offlineThresholdMinutes)
          .map(d => ({ id: d.id, name: d.deviceName, offlineMinutes: parseFloat(d.statusAgeInMinutes) }));
        const structured = {
          total: paged.total,
          analyzed: paged.returned,
          truncated: paged.truncated,
          available, reserved, offline, inUse, other, byStatus, ios, android,
          agents: agentArray,
          longOffline: longOfflineArray,
        };

        const humanSummary = formatDeviceHealthSummary(paged.items, offlineThresholdMinutes);
        const humanText = appendTruncationNotice(humanSummary, paged);
        return respond(outputFormat, withPaging(structured, paged), humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ─── find_available_device ────────────────────────────────────────────────

  server.tool(
    'find_available_device',
    'Find the first available device matching capability criteria (OS, version, manufacturer, tags, model). ' +
    'Filtering by os and category is applied server-side for speed; manufacturer, tags, model, and osVersion are ' +
    'applied client-side (the device query does not support @manufacturer and @tag). ' +
    'Returns the device immediately if one is free, or reports how many matching devices exist and their current statuses if none are available. ' +
    'IMPORTANT: Call this tool before generating any digitalai:deviceQuery capability strings — use the osVersion AND region values ' +
    'from the RESPONSE (not the parameters you passed) when calling get_test_boilerplate. ' +
    'The osVersion parameter is a minimum filter (≥), so the returned device may be running a higher version than requested. ' +
    'Region preference defaults automatically from the active cloud URL (uscloud → US1/US2, eucloud → DE1/UK1, ' +
    'apcloud → SG1/AU1) to avoid cross-region session latency; pass preferRegions explicitly to override, ' +
    'or preferRegions: [] to disable the default and search all regions equally.',
    {
      os: osTypeTitle()
        .optional()
        .describe('Target operating system. Applied server-side.'),
      osVersion: z
        .string()
        .optional()
        .describe(
          'Minimum OS version filter (≥), e.g. "14.0". Applied client-side. ' +
          'The returned device may be running a HIGHER version than requested — always read osVersion from the ' +
          'response and use that exact value (e.g. "14.0") in your digitalai:deviceQuery @version field. ' +
          'Do not use the value you passed as the parameter.'
        ),
      manufacturer: z
        .string()
        .optional()
        .describe('Device manufacturer, e.g. "Apple" or "samsung" (case-insensitive, client-side filter).'),
      model: z
        .string()
        .optional()
        .describe('Device model substring matched against deviceName and modelName (case-insensitive, client-side). E.g. "iPhone 14", "Pixel 6".'),
      tags: z
        .array(z.string())
        .optional()
        .describe('All listed tags must be present on the device (case-insensitive, client-side filter).'),
      category: z
        .enum(['PHONE', 'TABLET', 'WATCH', 'FOLDABLE'])
        .optional()
        .describe('Device form factor. Applied server-side. FOLDABLE (platform 26.10+) is a category of its own — a foldable is not returned for PHONE.'),
      preferRegions: z
        .array(z.string())
        .optional()
        .describe(
          'Region codes in preference order (e.g. ["US1","US2"]). The tool returns the first ' +
          'available device in the highest-priority region that has one, falling back to any available device if ' +
          'none of the preferred regions have a healthy device. DEFAULT: derived from the active cloud URL ' +
          '(uscloud → ["US1","US2"]; eucloud → ["DE1","UK1"]; apcloud → ["SG1","AU1"]). ' +
          'Pass [] to disable the default and treat all regions equally. ' +
          'The response includes regionPreferenceApplied to confirm which case applied.'
        ),
      requireAudioLine: z
        .boolean()
        .optional()
        .describe('Only devices with a configured audio line (device bluetooth state PAIRED) — required for audio_control play/record; other devices fail with "Audio line is not configured". For two-phone call / SMS tests, start from https://github.com/dai-continuous-testing/UseCase-SIM-Card-Tests.'),
      applicationId: z
        .number()
        .optional()
        .describe('The build you will install: when an earlier failed install showed which Android it needs, older devices are left out.'),
      includeDoNotUse: z
        .boolean()
        .optional()
        .describe('Devices whose tags or name mark them do-not-use ("DoNotTake", "DONTTAKE", "Do Not Use", "Reserved"…) are skipped by default — another team has set them aside. So are devices whose name starts with "acknowledged" (flagged by the lab\'s monitor as possibly faulty). They are returned only when no other device matches (with a warning), or always when this is true.'),
      outputFormat: outputFormatParam,
    },
    async ({ os, osVersion, manufacturer, model, tags, category, preferRegions, requireAudioLine, includeDoNotUse, applicationId, outputFormat }) => {
      try {
        // No explicit preference → derive from the active cloud URL. An explicit [] opts out.
        const effectiveRegions = preferRegions ?? defaultPreferRegions();
        const regionsDefaulted = !preferRegions && !!effectiveRegions;
        // @os and @category are filtered server-side.
        // @manufacturer and @tag are not supported by the device query, so they are filtered client-side.
        const clauses: string[] = [];
        if (os) clauses.push(`@os='${os}'`);
        if (category) clauses.push(`@category='${category}'`);

        const query = clauses.join(' and ');
        const devices = query ? await getDevicesByQuery(query) : await getAllDevices();

        // What a failed install of this build showed: a device below it would only fail the same way again.
        // The requirement is an Android build's: it applies with os "Android" and with no os given (the advice after a
        // failed install names applicationId alone), where everything that is not Android is left out too.
        const learned = applicationId != null && os !== 'iOS' ? learnedMinSdk(getActiveUrl(), applicationId) : undefined;
        const minOsNote = learned ? `Older devices were left out${os ? '' : ' (and devices that are not Android)'}: ${learnedMinSdkNote(learned)}.` : undefined;

        // Apply all remaining filters client-side (manufacturer, tags, model, osVersion).
        const filtered = devices.filter((d) => {
          if (os && d.deviceOs !== os) return false;
          if (learned && (!/android/i.test(d.deviceOs ?? '') || androidBelowSdk(d.osVersion, learned.sdk))) return false;
          if (osVersion && parseFloat(d.osVersion) < parseFloat(osVersion)) return false;
          if (manufacturer && d.manufacturer.toLowerCase() !== manufacturer.toLowerCase()) return false;
          if (tags && !tags.every(t => d.tags.map(dt => dt.toLowerCase()).includes(t.toLowerCase()))) return false;
          if (model && !d.deviceName.toLowerCase().includes(model.toLowerCase()) &&
              !(d.modelName ?? '').toLowerCase().includes(model.toLowerCase())) return false;
          if (requireAudioLine && d.bluetooth?.state !== 'PAIRED') return false;
          return true;
        });

        if (filtered.length === 0) {
          return respond(outputFormat, { found: false, matchingCount: 0, ...(minOsNote ? { minOsNote } : {}), ...(requireAudioLine ? { telephonyReference: TELEPHONY_REFERENCE } : {}) }, 'No devices match the specified criteria.' + (minOsNote ? ` ${minOsNote}` : '') + (requireAudioLine ? `\n${TELEPHONY_REFERENCE}` : ''));
        }

        const allAvailable = filtered.filter(
          (d) => d.displayStatus.toLowerCase() === 'available'
        );
        const usable = includeDoNotUse ? allAvailable : allAvailable.filter((d) => !skipReason(d));
        const skippedLabFlagged = includeDoNotUse ? 0 : allAvailable.filter((d) => skipReason(d) === 'lab-flagged').length;
        const skippedDoNotUse = allAvailable.length - usable.length - skippedLabFlagged;
        // Fall back to skipped devices only when nothing else is free — and say so. A device the lab monitor flagged
        // comes after one another team set aside: the first is likely to fail, the second only needs its owner's OK.
        const onlyDoNotUseLeft = usable.length === 0 && allAvailable.length > 0;
        const setAsideOnly = allAvailable.filter((d) => skipReason(d) !== 'lab-flagged');
        const available = onlyDoNotUseLeft ? (setAsideOnly.length > 0 ? setAsideOnly : allAvailable) : usable;

        if (available.length > 0) {
          // Apply region preference: pick first available device in the highest-priority region.
          let d = available[0];
          let regionPreferenceApplied = false;
          let preferredRegionUsed: string | null = null;
          if (effectiveRegions && effectiveRegions.length > 0) {
            for (const preferredRegion of effectiveRegions) {
              const inRegion = available.filter(dev => dev.region === preferredRegion);
              if (inRegion.length > 0) {
                d = inRegion[0];
                regionPreferenceApplied = true;
                preferredRegionUsed = preferredRegion;
                break;
              }
            }
          }

          const pickedReason = onlyDoNotUseLeft ? skipReason(d) : undefined;
          const fallbackWarning = pickedReason === 'lab-flagged'
            ? `Only skipped devices are free — this one's name starts with "acknowledged": the lab's monitor flagged it as possibly faulty. A failure on it may be the device's, not the app's.`
            : pickedReason === 'do-not-use'
              ? 'Only devices marked do-not-use (tag or name) are free — this one was set aside by another team. Confirm with its owner before using it.'
              : undefined;
          // iPhones carry their serial in iosUdid (udid can be empty there), as debug-tools and the health tools read it.
          const serial = /ios/i.test(d.deviceOs ?? '') ? (d.iosUdid || d.udid) : d.udid;
          const structured = {
            found: true,
            device: {
              id: d.id,
              // The serial (UDID): a crawl or session pins this phone with "@serialnumber='<serialNumber>'" (not its id).
              serialNumber: serial,
              // The human text says how to pin the phone; the JSON answer gave the serial only.
              ...(serial ? { pinQuery: `@serialnumber='${serial}'` } : {}),
              name: d.deviceName,
              osType: d.deviceOs,
              osVersion: d.osVersion,
              model: d.model,
              manufacturer: d.manufacturer,
              region: d.region,
              agentName: d.agentName,
              tags: d.tags,
              audioLine: d.bluetooth?.state === 'PAIRED' ? d.bluetooth.adapterName : null,
            },
            alternativesAvailable: available.length - 1,
            ...(minOsNote ? { minOsNote } : {}),
            ...(skippedDoNotUse > 0 && !onlyDoNotUseLeft ? { skippedDoNotUse } : {}),
            ...(skippedLabFlagged > 0 && !onlyDoNotUseLeft ? { skippedLabFlagged } : {}),
            ...(fallbackWarning ? { doNotUseWarning: fallbackWarning } : {}),
            ...(pickedReason === 'lab-flagged' ? { labFlagged: true } : {}),
            regionPreferenceApplied,
            preferredRegionUsed,
            preferRegionsDefaulted: regionsDefaulted,
            // A pointer in the RESULT, not just the description, so agents planning call tests start from the reference project.
            ...(requireAudioLine ? { telephonyReference: TELEPHONY_REFERENCE } : {}),
          };
          const regionNote = effectiveRegions && effectiveRegions.length > 0 && !regionPreferenceApplied
            ? `\n⚠️  None of the preferred regions (${effectiveRegions.join(', ')}${regionsDefaulted ? ', cloud default' : ''}) had available devices — returned device is from region: ${d.region}`
            : '';
          const humanText = [
            `✅ Available device found:`,
            `  Name:         ${d.deviceName} (ID: ${d.id})`,
            ...(serial ? [`  Serial:       ${serial} (pin it with deviceQuery "@serialnumber='${serial}'")`] : []),
            `  OS:           ${d.deviceOs} ${d.osVersion}`,
            `  Model:        ${d.model}${d.modelName ? ` (${d.modelName})` : ''}`,
            `  Manufacturer: ${d.manufacturer}`,
            `  Region:       ${d.region}`,
            `  Agent:        ${d.agentName}`,
            `  Tags:         ${d.tags.length > 0 ? d.tags.join(', ') : 'none'}`,
            `  Audio line:   ${d.bluetooth?.state === 'PAIRED' ? `${d.bluetooth.adapterName} (audio_control ready)` : 'none'}`,
            available.length > 1 ? `\n${available.length - 1} other matching device(s) also available.` : '',
            requireAudioLine ? `\n${TELEPHONY_REFERENCE}` : '',
            minOsNote ?? '',
            skippedDoNotUse > 0 && !onlyDoNotUseLeft ? `${skippedDoNotUse} available device(s) marked do-not-use (tag or name) were skipped — pass includeDoNotUse: true to consider them.` : '',
            skippedLabFlagged > 0 && !onlyDoNotUseLeft ? `${skippedLabFlagged} available device(s) whose name starts with "acknowledged" (flagged by the lab's monitor as possibly faulty) were skipped — pass includeDoNotUse: true to consider them.` : '',
            fallbackWarning ? `⚠️  ${fallbackWarning}` : '',
            regionNote,
          ].filter(Boolean).join('\n');
          return respond(outputFormat, structured, humanText);
        }

        // None available — report status breakdown
        const statusCounts: Record<string, number> = {};
        for (const d of filtered) {
          const s = d.displayStatus || 'Unknown';
          statusCounts[s] = (statusCounts[s] ?? 0) + 1;
        }
        const breakdown = Object.entries(statusCounts)
          .map(([s, n]) => `  ${s}: ${n}`)
          .join('\n');
        return respond(
          outputFormat,
          { found: false, matchingCount: filtered.length, statusBreakdown: statusCounts, ...(minOsNote ? { minOsNote } : {}), ...(requireAudioLine ? { telephonyReference: TELEPHONY_REFERENCE } : {}) },
          `No available devices match the criteria. ${filtered.length} matching device(s) found:\n${breakdown}` + (minOsNote ? `\n${minOsNote}` : '') + (requireAudioLine ? `\n${TELEPHONY_REFERENCE}` : '')
        );
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ─── release_orphaned_sessions ────────────────────────────────────────────

  server.tool(
    'release_orphaned_sessions',
    'Find and release devices that have been in an "In Use" state longer than the specified threshold. Useful for clearing sessions orphaned by crashed test runners or forgotten manual sessions. ' +
    'Devices with a test running right now (the platform\'s running-test list) are shown as busy and never released — back-to-back CI runs keep a device "In Use" for days. ' +
    'Requires confirmDeletion: true to actually release; omit it to preview what would be released.',
    {
      maxAgeHours: z
        .number()
        .min(0.5)
        .default(4)
        .describe('Release devices that have been in use longer than this many hours. Default: 4 hours.'),
      confirmDeletion: z
        .boolean()
        .optional()
        .describe('Must be true to actually release the devices. Omit to preview without making changes.'),
      dryRun: z
        .boolean()
        .optional()
        .describe('Alias for omitting confirmDeletion — explicitly show what would be released without releasing.'),
      outputFormat: outputFormatParam,
    },
    async ({ maxAgeHours, confirmDeletion, dryRun, outputFormat }) => {
      try {
        const devices = await getAllDevices();
        const thresholdMinutes = maxAgeHours * 60;

        const longInUse = devices.filter((d) => {
          const status = d.displayStatus.toLowerCase();
          const isInUse = status === 'in use' || status === 'inuse' || status === 'busy';
          const age = parseFloat(d.statusAgeInMinutes);
          return isInUse && !isNaN(age) && age >= thresholdMinutes;
        });

        // Back-to-back CI keeps a device's "In Use" status
        // age growing. The platform's running-test list is the truth: those devices are busy, not
        // orphaned, and are never released. The list is scoped to what the caller may see, so a miss is not proof.
        // Matched by device ID (the running record's deviceId is the device record's id), then
        // by serial/UDID, and by name only for a record that carries neither (names are not unique on every farm).
        let runningRequests: RunningTestRequest[] | null = null;
        let runningCheckError: string | undefined;
        if (longInUse.length > 0) {
          try {
            runningRequests = await getRunningTestRequests();
          } catch (e) {
            runningCheckError = (e as Error).message;
          }
        }
        const testStart = new Map<string, string | null>(); // device id → start of the test running on it
        if (runningRequests) {
          for (const d of longInUse) {
            const r = runningRequests.find((req) =>
              req.deviceId != null ? String(req.deviceId) === String(d.id)
                : req.deviceUid ? req.deviceUid === d.udid
                  : req.deviceName != null && req.deviceName === d.deviceName);
            if (r) testStart.set(String(d.id), r.startedAt ?? r.createdAt);
          }
        }
        // A person can hold a device with no test running: a reservation that covers now, or a live manual / web session
        // of the user who holds it. Neither is an orphan (a device offered for release was in use by hand).
        const heldBy = new Map<string, string>(); // device id → why it is held
        let holdCheckError: string | undefined;
        if (longInUse.length > 0) {
          const now = Date.now();
          const [reservations, sessions] = await Promise.all([
            getCurrentAndFutureReservations().catch(() => null),
            getActiveSessions().catch(() => null),
          ]);
          for (const d of longInUse) {
            const res = reservations?.find((r) => (String(r.deviceID) === String(d.id) || (!!d.udid && r.deviceUid === d.udid))
              && Date.parse(r.reservationStart) <= now && now < Date.parse(r.reservationEnd));
            if (res) { heldBy.set(String(d.id), `reserved by ${res.username} until ${res.reservationEnd}`); continue; }
            const live = d.currentUser ? sessions?.find((s) => s.username === d.currentUser && now - Number(s.lastAliveTime) < 10 * 60_000) : undefined;
            if (live) heldBy.set(String(d.id), `${d.currentUser} has a live ${live.productName || 'manual'} session`);
          }
          if (!reservations || !sessions) holdCheckError = `${!reservations ? 'current reservations' : ''}${!reservations && !sessions ? ' and ' : ''}${!sessions ? 'live manual sessions (Cloud Admin only)' : ''}`;
        }
        const isBusy = (d: { id: string }) => testStart.has(String(d.id)) || heldBy.has(String(d.id));
        const busy = longInUse.filter(isBusy);
        const orphaned = longInUse.filter((d) => !isBusy(d));
        const busyStructured = busy.map((d) => ({ id: d.id, name: d.deviceName, testStartedAt: testStart.get(String(d.id)) ?? null, ...(heldBy.has(String(d.id)) ? { heldBy: heldBy.get(String(d.id)) } : {}) }));
        const busyText = busy.length
          ? '\n\nBusy, NOT orphaned — a test is running on them, they are reserved now, or their user has a live manual session (never released):\n' +
            busy.map((d) => `  • ${d.deviceName} (ID: ${d.id}) — in use ${(parseFloat(d.statusAgeInMinutes) / 60).toFixed(1)}h, ${testStart.has(String(d.id)) ? `current test started ${testStart.get(String(d.id)) ?? 'recently'}` : heldBy.get(String(d.id))}`).join('\n')
          : '';
        const checkWarning = runningCheckError
          ? `\n\n⚠️ Could not read the running-test list (${runningCheckError}) — a device below may be running a test. Check list_active_test_executions before confirming.`
          : '';
        const holdWarning = holdCheckError
          ? `\n\n⚠️ Could not read ${holdCheckError}: a device below may be reserved or used by hand right now. Check list_reservations and list_active_sessions before confirming.`
          : '';

        if (orphaned.length === 0) {
          return respond(
            outputFormat,
            { orphaned: 0, busy: busyStructured, thresholdHours: maxAgeHours, released: 0 },
            `No orphaned sessions found (threshold: ${maxAgeHours}h).${busy.length ? '' : ' All in-use devices are within the time limit.'}${busyText}`
          );
        }

        const preview = orphaned
          .map((d) => {
            const hours = (parseFloat(d.statusAgeInMinutes) / 60).toFixed(1);
            return `  • ${d.deviceName} (ID: ${d.id}) — in use for ${hours}h by ${d.currentUser || 'unknown'}`;
          })
          .join('\n');

        const guard = checkDestructiveGuard(
          dryRun ? false : confirmDeletion,
          `Release ${orphaned.length} orphaned device session(s) held for >${maxAgeHours}h`
        );
        if (guard) {
          return {
            content: [{ type: 'text', text: `${guard}${dryRun ? '\n\n(dryRun is set: to release, call again WITHOUT dryRun and with confirmDeletion: true.)' : ''}\n\nDevices that would be released:\n${preview}${busyText}${checkWarning}${holdWarning}` }],
          };
        }

        const results: string[] = [];
        const releaseResults: Array<{ id: string; name: string; status: string; error?: string }> = [];
        for (const d of orphaned) {
          try {
            await releaseDevice(d.id);
            results.push(`  ✅ Released: ${d.deviceName} (ID: ${d.id})`);
            releaseResults.push({ id: d.id, name: d.deviceName, status: 'released' });
          } catch (err) {
            results.push(`  ❌ Failed:   ${d.deviceName} (ID: ${d.id}) — ${(err as Error).message}`);
            releaseResults.push({ id: d.id, name: d.deviceName, status: 'failed', error: (err as Error).message });
          }
        }

        const structured = {
          released: releaseResults.filter(r => r.status === 'released').length,
          results: releaseResults,
          busy: busyStructured,
          ...(runningCheckError ? { runningCheckError } : {}),
        };
        const releasedCount = structured.released;
        const failedCount = releaseResults.length - releasedCount;
        const humanText = `Released ${releasedCount} of ${orphaned.length} orphaned session(s)${failedCount ? ` (${failedCount} failed)` : ''}:\n${results.join('\n')}${busyText}${checkWarning}`;
        return respond(outputFormat, structured, humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );
}
