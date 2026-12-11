import { z } from 'zod';
import { caseInsensitiveEnum } from '../utils/schema.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getDevicesByQuery, getDevice } from '../api/devices.js';
import { getActiveUrl, getActiveProfileName } from '../api/client.js';
import { listProfiles } from '../utils/profile-loader.js';
import { keychainAccount, KEYCHAIN_SERVICE } from '../utils/credential-store.js';
import { getAccessInfo } from '../api/access-level.js';
import { isKnownNotCloudAdmin, type AccessInfo } from '../utils/access-level.js';
import { outputFormatParam, respond } from '../utils/output-format.js';
import type { Device } from '../types/digital-ai.js';
import { getDeploymentMode } from '../utils/deployment-mode.js';

function resolveSerial(d: Device): string {
  return d.deviceOs === 'iOS' ? (d.iosUdid || d.udid) : d.udid;
}

function deviceLabel(d: Device): string {
  return `${d.deviceName} (${d.deviceOs} ${d.osVersion})`;
}

/** Short role name for inline use — `describeLevel` carries its own parentheses and a v2-403 remark that is noise here. */
function shortLevelLabel(info: AccessInfo): string {
  switch (info.level) {
    case 'cloud-admin': return 'Cloud Admin';
    case 'project-admin': return 'Project Admin';
    case 'project-user': return 'Project User';
    case 'project-limited': return 'project-level (limited)';
    default: return info.role ?? 'unknown';
  }
}

/**
 * Warn when rdb is likely to reject the serial: the active role is KNOWN to be below Cloud Admin (the
 * device lookup may then return an internal ID), or the serial already looks like one. The role comes
 * from the API — never the key format — and an `unknown` level does not warn on its own.
 */
export function remoteDebugAuthWarning(
  info: AccessInfo,
  serial: string,
): { authWarning: string | null; warningLines: string[] } {
  const belowCloudAdmin = isKnownNotCloudAdmin(info.level);
  const serialLooksLikeInternalId = /^\d+$/.test(serial);
  if (!belowCloudAdmin && !serialLooksLikeInternalId) return { authWarning: null, warningLines: [] };

  const reasons: string[] = [];
  if (belowCloudAdmin) {
    reasons.push(`Not running as Cloud Admin (detected: ${shortLevelLabel(info)}) — the device serial may be an internal ID.`);
  }
  if (serialLooksLikeInternalId) {
    reasons.push(`"${serial}" looks like an internal device ID, not an ADB/UDID serial — rdb will likely reject it.`);
  }
  const fix = 'Fix: switch_environment("cloud admin") → re-run get_remote_debug_command → switch back.';
  return {
    authWarning: `${reasons.join(' ')} ${fix}`,
    warningLines: [
      '⚠️  AUTH WARNING: rdb serial resolution requires Cloud Admin credentials.',
      ...reasons.map(r => `   ${r}`),
      `   ${fix}`,
    ],
  };
}

/** The rdb download link answers 401 or the sign-in page unless the browser is signed in. */
export const RDB_DOWNLOAD_NOTE =
  'Open this link in a browser that is signed in to Digital.ai Testing: without a session it answers 401 or the sign-in ' +
  'page (so curl or wget get no installer). The user downloads it; you cannot fetch it.';

export function registerDebugTools(server: McpServer): void {
  server.tool(
    'get_remote_debug_command',
    'Use this when you want to interact with a cloud device as if it were physically connected to your machine — ' +
    'for manual exploration, UI inspection, locator discovery, or step-through debugging against a published app. ' +
    'Common entry points: "I want to manually test on a real device", "build a test script on a live device", ' +
    '"find the XPath or element ID for a control in my app", "inspect a running app", ' +
    '"test against a published app without a test script yet", "debug without owning hardware".\n\n' +
    'rdb creates a secure tunnel that makes the cloud device available to ADB (Android) or usbmuxd (iOS) on localhost. ' +
    'Once running, the cloud device appears as a locally connected device — Android Studio, Xcode, ' +
    'Appium, and command-line ADB all see it without reconfiguration. ' +
    'The MCP server constructs a ready-to-run script file; the user runs it locally. The script holds NO access key: ' +
    'it reads DIGITAL_AI_ACCESS_KEY from the terminal, else .env beside it, else the keychain entry setup saved, so calling this tool exposes no key.\n\n' +
    'IMPORTANT — sequence before connecting rdb:\n' +
    '  0. list_applications + version check — call list_applications to find the app; show the user the version found (buildVersion / releaseVersion) and ask "Is this the build you want to test, or do you have a newer one?" WAIT for the answer. If not found or a newer build is wanted: ask for local file path and OS, call get_application_upload_command, share the command, and WAIT for upload confirmation before re-checking list_applications. Do not advance until the user has confirmed the version.\n' +
    '  1. install_application — install the app while the device is still available.\n' +
    '     install_application FAILS while a device is reserved via rdb.\n' +
    '  2. get_remote_debug_command — connect rdb (device is now reserved)\n' +
    '  3. adb shell am start -n <package>/<activity> — launch the app\n' +
    '  4. Inspect UI elements (see below)\n' +
    '  5. get_test_boilerplate — generate test script with discovered element IDs\n\n' +
    'UI element ID extraction — two paths:\n' +
    '  Primary (UIAutomator dump):\n' +
    '    adb shell uiautomator dump /data/local/tmp/ui.xml\n' +
    '    adb pull /data/local/tmp/ui.xml\n' +
    '    Parse the XML for resource-id attributes.\n' +
    '  Fallback (if dump exits silently with no output, as can happen on some Samsung devices, for example on Android 15 and later):\n' +
    '    adb shell pm path <package>    # APK path on device\n' +
    '    adb pull <apk-path> app.apk\n' +
    '    aapt dump xmltree app.apk res/layout/activity_login.xml   # element hex IDs\n' +
    '    aapt dump resources app.apk | grep ":id/"   # hex IDs to names\n' +
    '    (aapt is in %LOCALAPPDATA%/Android/Sdk/build-tools/<version>/ on Windows,\n' +
    '    ~/Library/Android/sdk/build-tools/<version>/ on Mac)\n' +
    '  Android Studio Layout Inspector: use Tools → Layout Inspector directly\n' +
    '    (does not require an Android app module in the project).\n' +
    '    If the device is not detected after rdb connects, restart ADB:\n' +
    '    adb kill-server && adb start-server\n\n' +
    'Device diagnostics: once connected, ADB can also check the device\'s network, DNS and foreground app before a test run ' +
    '(the answer lists the commands); do it before NV-dependent tests.\n\n' +
    'AUTH NOTE: rdb serial number resolution requires Cloud Admin credentials. If the active profile is a\n' +
    '  project-level role (Project Admin or User), device serial lookup may fall back to the internal numeric device ID,\n' +
    '  which rdb rejects ("validation error / Failed to reserve device"). If this happens, switch to your\n' +
    '  Cloud Admin profile first: switch_environment("cloud admin") → get_remote_debug_command → switch back.\n' +
    '  ("cloud admin" is a role alias resolved from the API — the profile literally named "default" may be a project key.)\n\n' +
    'Discovery → codification workflow:\n' +
    '  Use rdb to connect and discover element selectors, then call get_test_boilerplate\n' +
    '  with those identifiers to generate a reusable script. The rdb connection can stay\n' +
    '  open while you iterate — validating each selector — then close it and trigger the\n' +
    '  final script via RemoteWebDriver without any debug session.\n\n' +
    'For returning users who already have rdb installed, pass rdb_path to skip the download/extract guide.',
    {
      serialNumber: z.string().optional().describe(
        'Device serial number (ADB serial for Android, UDID for iOS) or internal device ID from find_available_device. ' +
        'If omitted, an available device is selected automatically using devicePlatform/osVersion filters.'
      ),
      localPlatform: z.enum(['windows', 'macos']).describe(
        'Platform of the machine where the user will run the rdb script. ' +
        (getDeploymentMode() === 'local'
          ? 'This server runs on your own machine, so pick to match your own OS. '
          : 'Required — cannot be inferred because the MCP server runs in Docker. ') +
        'Determines the download URL, script format (.ps1 vs .sh), and binary name.'
      ),
      devicePlatform: caseInsensitiveEnum(['android', 'ios']).optional().describe(
        'OS filter used when auto-selecting a device (serialNumber not provided). Ignored if serialNumber is given.'
      ),
      osVersion: z.string().optional().describe(
        'Minimum OS version filter when auto-selecting, e.g. "14.0". Ignored if serialNumber is given.'
      ),
      rdbPath: z.string().optional().describe(
        'Absolute path to the directory containing the rdb binary — the folder rdb extracts to ' +
        '(e.g. C:/tools/rdb/SeeTestRemoteDebugging on Windows, ~/tools/rdb/SeeTestRemoteDebugging on macOS). ' +
        'Without it the macOS script also looks in /Applications/SeeTestRemoteDebugging (Digital.ai\'s Mac installer) and on PATH. ' +
        'If provided, the download/extract guide is skipped. Use this for returning users who already have rdb installed.'
      ),
      outputFormat: outputFormatParam,
    },
    async ({ serialNumber, localPlatform, devicePlatform, osVersion, rdbPath, outputFormat }) => {
      try {
        // The script never holds the key: this answer reaches the AI conversation, so a key in it would land there.
        // It reads DIGITAL_AI_ACCESS_KEY from the environment, then from .env, and stops when neither has it.
        const baseUrl = getActiveUrl();
        const noKey = `Set DIGITAL_AI_ACCESS_KEY first (the access key of a Cloud Admin profile for ${baseUrl}), ` +
          'or put DIGITAL_AI_ACCESS_KEY=<key> in .env next to this script.';
        // Setup keeps keys in the OS keychain by default, so most users have neither the variable nor a .env: the script
        // then reads the active profile's keychain entry itself (only its name is in the script, never the key).
        const active = getActiveProfileName();
        const inKeychain = listProfiles().some((p) => p.name === active && p.source === 'store' && p.keyStore === 'os');
        const account = inKeychain ? keychainAccount(active) : undefined;
        const q = (s: string) => s.replace(/'/g, "''");
        const sh = (s: string) => s.replace(/'/g, `'\\''`);

        // ── Resolve device ──────────────────────────────────────────────────
        let serial: string;
        let label: string;

        if (serialNumber) {
          // Look up device details for the confirmation header. Best-effort — if lookup
          // fails we still produce the script with just the serial as the label.
          let resolved: Device | null = null;
          try {
            const bySerial = await getDevicesByQuery(`@serialNumber='${serialNumber}'`);
            if (bySerial.length > 0) {
              resolved = bySerial[0];
            } else {
              // Caller may have passed the internal device ID from find_available_device
              resolved = await getDevice(serialNumber);
            }
          } catch {
            // Device lookup is best-effort; proceed with serial-only label
          }

          if (resolved) {
            const actualSerial = resolveSerial(resolved);
            serial = actualSerial || serialNumber;
            label = deviceLabel(resolved);
          } else {
            serial = serialNumber;
            label = `Serial: ${serialNumber}`;
          }
        } else {
          // Auto-select an available device matching the requested criteria
          const clauses: string[] = [];
          if (devicePlatform === 'android') clauses.push(`@os='android'`);
          else if (devicePlatform === 'ios') clauses.push(`@os='iOS'`);
          clauses.push(`@category='PHONE'`);

          const devices = await getDevicesByQuery(clauses.join(' and '));
          const candidates = devices.filter((d) => {
            if (d.displayStatus !== 'Available') return false;
            if (osVersion && parseFloat(d.osVersion) < parseFloat(osVersion)) return false;
            return true;
          });

          if (candidates.length === 0) {
            const osLabel = devicePlatform ? ` ${devicePlatform}` : '';
            const versionLabel = osVersion ? ` ${osVersion}+` : '';
            return {
              content: [{
                type: 'text' as const,
                text: `No available${osLabel}${versionLabel} devices found. Run list_devices to see current availability.`,
              }],
              isError: true,
            };
          }

          const d = candidates[0];
          serial = resolveSerial(d);
          label = deviceLabel(d);
        }

        // ── Build script ────────────────────────────────────────────────────
        const isWindows = localPlatform === 'windows';
        const scriptFilename = isWindows ? 'start-rdb.ps1' : 'start-rdb.sh';
        const downloadUrl = `${baseUrl}/download-rdb/?exist=&os=${isWindows ? 'win' : 'mac'}`;

        // Path to the rdb binary inside the script (uses shell variable expansion, not %VAR%)
        const scriptBinaryPath = rdbPath
          ? (isWindows ? `${rdbPath}\\rdb.exe` : `${rdbPath}/rdb`)
          : (isWindows
            ? '$env:USERPROFILE\\tools\\rdb\\SeeTestRemoteDebugging\\rdb.exe'
            : '$HOME/tools/rdb/SeeTestRemoteDebugging/rdb');

        let scriptContent: string;
        if (isWindows) {
          scriptContent = [
            '# start-rdb.ps1 — Digital.ai Remote Debug Bridge',
            '# Generated by digital-ai-testing MCP',
            `# Reads DIGITAL_AI_ACCESS_KEY from the environment, else from .env next to this script${account ? `, else from the profile "${active}" in Windows Credential Manager` : ''}. It holds no key.`,
            '$key = $env:DIGITAL_AI_ACCESS_KEY',
            '$envFile = Join-Path $PSScriptRoot ".env"',
            'if (-not $key -and (Test-Path $envFile)) {',
            '    $line = Get-Content $envFile | Where-Object { $_ -match "^DIGITAL_AI_ACCESS_KEY=" } | Select-Object -First 1',
            '    if ($line) { $key = ($line -split "=", 2)[1].Trim() }',
            '}',
            ...(account ? [
              '# The key setup saved for this profile (Credential Manager, Generic Credentials; stored as UTF-16).',
              'if (-not $key) {',
              'Add-Type -TypeDefinition @"',
              'using System; using System.Runtime.InteropServices;',
              'public static class DaiRdbCred {',
              '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct C { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int BlobSize; public IntPtr Blob; public int Persist; public int AttrCount; public IntPtr Attrs; public string Alias; public string User; }',
              '  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredRead(string t, int type, int f, out IntPtr p);',
              '  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);',
              '  public static string Read(string t) { IntPtr p; if (!CredRead(t, 1, 0, out p)) return null; try { var c = (C)Marshal.PtrToStructure(p, typeof(C)); return Marshal.PtrToStringUni(c.Blob, c.BlobSize / 2); } finally { CredFree(p); } }',
              '}',
              '"@',
              `    $key = [DaiRdbCred]::Read('${q(`${account}.${KEYCHAIN_SERVICE}`)}')`,
              '}',
            ] : []),
            `if (-not $key) { Write-Error "${noKey}"; exit 1 }`,
            `& "${scriptBinaryPath}" start-remote-debug \``,
            `    --url ${baseUrl} \``,
            '    --access-key $key `',
            `    --serial-number ${serial}`,
          ].join('\n');
        } else {
          scriptContent = [
            '#!/bin/bash',
            '# start-rdb.sh — Digital.ai Remote Debug Bridge',
            '# Generated by digital-ai-testing MCP',
            `# Reads DIGITAL_AI_ACCESS_KEY from the environment, else from .env next to this script${account ? `, else from the profile "${active}" in the macOS keychain` : ''}. It holds no key.`,
            'KEY="${DIGITAL_AI_ACCESS_KEY:-}"',
            'ENV_FILE="$(dirname "$0")/.env"',
            'if [ -z "$KEY" ] && [ -f "$ENV_FILE" ]; then',
            '    KEY=$(grep "^DIGITAL_AI_ACCESS_KEY=" "$ENV_FILE" | head -1 | cut -d\'=\' -f2-)',
            'fi',
            ...(account ? [
              '# The key setup saved for this profile. macOS may ask once whether "security" may use it: Allow.',
              'if [ -z "$KEY" ] && command -v security >/dev/null 2>&1; then',
              `    KEY=$(security find-generic-password -s '${sh(KEYCHAIN_SERVICE)}' -a '${sh(account)}' -w 2>/dev/null)`,
              'fi',
            ] : []),
            `if [ -z "$KEY" ]; then echo "${noKey}" >&2; exit 1; fi`,
            ...(rdbPath ? [`RDB="${scriptBinaryPath}"`] : [
              "# rdb from the zip (~/tools/rdb), from Digital.ai's Mac installer (/Applications), else from PATH.",
              'RDB=""',
              'for c in "$HOME/tools/rdb/SeeTestRemoteDebugging/rdb" "/Applications/SeeTestRemoteDebugging/rdb"; do',
              '    if [ -x "$c" ]; then RDB="$c"; break; fi',
              'done',
              'if [ -z "$RDB" ]; then RDB=$(command -v rdb 2>/dev/null); fi',
              'if [ -z "$RDB" ]; then echo "rdb was not found in ~/tools/rdb/SeeTestRemoteDebugging, /Applications/SeeTestRemoteDebugging or on PATH. Ask for the script again with rdbPath set to the folder that holds rdb." >&2; exit 1; fi',
            ]),
            '"$RDB" start-remote-debug \\',
            `    --url ${baseUrl} \\`,
            '    --access-key "$KEY" \\',
            `    --serial-number ${serial}`,
          ].join('\n');
        }

        // ── Build human output ──────────────────────────────────────────────
        const { authWarning, warningLines } = remoteDebugAuthWarning(await getAccessInfo(), serial);

        const keyLine = account
          ? `The script holds no access key: it reads DIGITAL_AI_ACCESS_KEY from that terminal or .env next to it, else the key setup saved for the profile "${active}" in the OS keychain${isWindows ? '' : ' (macOS may ask once to allow "security": Allow)'}. Never ask for the key in the chat and never write it into the script.`
          : 'The script holds no access key: the user sets DIGITAL_AI_ACCESS_KEY in that terminal (or in .env next to ' +
            'the script) before running it. Never ask for the key in the chat and never write it into the script.';
        const lines: string[] = [];
        lines.push(`Remote debug session ready for: ${label}`);
        lines.push(`Serial: ${serial}`);
        lines.push('');
        if (warningLines.length > 0) lines.push(...warningLines, '');

        if (rdbPath) {
          // Compact output — returning user already has rdb
          lines.push(`Script: ${scriptFilename}`);
          lines.push('');
          lines.push('```');
          lines.push(scriptContent);
          lines.push('```');
          lines.push('');
          lines.push(keyLine);
          lines.push(`Write the above to ${scriptFilename} in your project root, then run:`);
          lines.push(isWindows ? `  .\\${scriptFilename}` : `  chmod +x ${scriptFilename} && ./${scriptFilename}`);
          lines.push('');
          lines.push('Keep the terminal open for the duration of your session.');
          lines.push('Press Ctrl+C to terminate the session and release the device.');
        } else {
          // Full first-time setup guide
          lines.push(`─── Pre-flight: Is rdb already installed? ${'─'.repeat(23)}`);
          lines.push('');
          lines.push('If you have local shell access, run this check now:');
          lines.push('');
          if (isWindows) {
            lines.push('  # 1. Check PATH first (fastest — works regardless of install location)');
            lines.push('  Get-Command rdb -ErrorAction SilentlyContinue | Select-Object Source');
            lines.push('');
            lines.push('  # 2. Check the recommended install location (no recursion)');
            lines.push('  Test-Path "$env:USERPROFILE\\tools\\rdb\\SeeTestRemoteDebugging\\rdb.exe"');
            lines.push('');
            lines.push('  # 3. Check the project root (for teams that vendor the binary)');
            lines.push('  Test-Path ".\\rdb.exe"');
          } else {
            lines.push('  which rdb 2>/dev/null || find ~/tools /Applications/SeeTestRemoteDebugging /usr/local/bin -name "rdb" 2>/dev/null | head -3');
          }
          lines.push('');
          lines.push('If you do not have local shell access, ask the user:');
          lines.push('  "Do you already have rdb installed? If yes, what\'s the full path to the folder');
          lines.push('   containing the rdb binary (e.g. the folder that contains rdb.exe or ./rdb)?"');
          lines.push('');
          lines.push('→ If rdb is found: call get_remote_debug_command again with rdb_path=<result>.');
          lines.push('  The full setup guide will be skipped — output will be the script only.');
          lines.push('→ If all checks return nothing: proceed immediately to the download instructions below.');
          lines.push('  Do not search further — if rdb is not in PATH, the recommended location, or the project root,');
          lines.push('  it is not installed.');
          lines.push('');

          lines.push(`─── Step 1: Download rdb ${'─'.repeat(38)}`);
          lines.push(downloadUrl);
          lines.push(RDB_DOWNLOAD_NOTE);
          lines.push('');

          lines.push(`─── Step 2: Extract ${'─'.repeat(43)}`);
          if (isWindows) {
            lines.push('Suggested location: C:\\Users\\<your-username>\\tools\\rdb\\');
            lines.push('After extracting, you should have: C:\\Users\\<your-username>\\tools\\rdb\\SeeTestRemoteDebugging\\');
            lines.push('  (SeeTestRemoteDebugging is the Digital.ai Remote Debug Bridge folder — the name is set by the installer)');
            lines.push('');
            lines.push('Or create the directory with PowerShell:');
            lines.push('  New-Item -ItemType Directory -Force "$env:USERPROFILE\\tools\\rdb"');
          } else {
            lines.push('Suggested location: ~/tools/rdb/');
            lines.push('After extracting, you should have: ~/tools/rdb/SeeTestRemoteDebugging/');
            lines.push('  (SeeTestRemoteDebugging is the Digital.ai Remote Debug Bridge folder — the name is set by the installer)');
            lines.push('If you used Digital.ai\'s Mac installer instead, rdb is in /Applications/SeeTestRemoteDebugging: the script finds it there too.');
          }
          lines.push('');

          lines.push(`─── Step 3: Run the remote debug session ${'─'.repeat(22)}`);
          lines.push(`A ready-to-run script has been prepared: ${scriptFilename}`);
          lines.push('');
          lines.push('```');
          lines.push(scriptContent);
          lines.push('```');
          lines.push('');
          lines.push(keyLine);
          lines.push(`Write the above to ${scriptFilename} in your project root, then open a terminal there and run:`);
          lines.push(isWindows ? `  .\\${scriptFilename}` : `  chmod +x ${scriptFilename} && ./${scriptFilename}`);
          lines.push('');
          lines.push('Keep the terminal open for the duration of your session.');
          lines.push('Press Ctrl+C to terminate the session and release the device.');
          lines.push('');

          lines.push(`─── Optional: Add rdb to PATH (run once) ${'─'.repeat(22)}`);
          if (isWindows) {
            lines.push('[Environment]::SetEnvironmentVariable("Path", $env:Path + ";$env:USERPROFILE\\tools\\rdb\\SeeTestRemoteDebugging", "User")');
            lines.push('# Restart your terminal for PATH to take effect.');
          } else {
            lines.push(`echo 'export PATH="$HOME/tools/rdb/SeeTestRemoteDebugging:$PATH"' >> ~/.zshrc && source ~/.zshrc`);
            lines.push('# After this, you can run rdb from anywhere.');
          }
          lines.push('');

          lines.push(`─── Once running ${'─'.repeat(46)}`);
          lines.push('The device will appear as a locally connected ADB device.');
          lines.push('Android Studio, Xcode, and Appium will detect it automatically.');
          lines.push('If Android Studio does not detect the device, run: adb kill-server && adb start-server');
        }
        lines.push('');
        lines.push(`─── Device diagnostics (Android) ${'─'.repeat(30)}`);
        lines.push('  adb shell ping -c 3 8.8.8.8              # internet connectivity');
        lines.push('  adb shell nslookup google.com            # DNS resolution');
        lines.push('  adb shell dumpsys activity activities | grep topResumedActivity   # foreground activity');
        lines.push('  adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS  # dismiss blocking overlays');
        lines.push('Check the network before NV-dependent tests (startPerformanceTransaction): an app on a device without');
        lines.push('working DNS can fail as soon as NV throttling starts.');

        return respond(outputFormat, {
          device: { label, serial },
          localPlatform,
          downloadUrl: rdbPath ? null : downloadUrl,
          ...(rdbPath ? {} : { downloadNote: RDB_DOWNLOAD_NOTE }),
          scriptFilename,
          scriptContent,
          setupRequired: !rdbPath,
          authWarning,
        }, lines.join('\n'));

      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: 'text' as const, text: `Failed to build remote debug command: ${msg}` }],
          isError: true,
        };
      }
    }
  );
}
