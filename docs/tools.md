# Tool Reference

The per-tool reference for the Digital.ai Testing MCP Server: all 237 tools, 3 resources and 6 prompts, in the order of the README's "Use it" sections. For installation, configuration and usage guides, see the [main README](../README.md); for the ready-made reports in depth, see [reports.md](reports.md).

## Table of Contents

- [Reading the tables](#reading-the-tables)
- [Devices and Apps](#devices-and-apps) — [Devices](#devices) · [Device Groups](#device-groups) · [Reservations](#reservations) · [Health & Diagnostics](#health--diagnostics) · [Applications](#applications) · [Repository](#repository) · [Provisioning Profiles](#provisioning-profiles)
- [Explore Apps and Browsers Live](#explore-apps-and-browsers-live) — [Mobile Inspection Sessions](#mobile-inspection-sessions) · [Web Inspection Sessions](#web-inspection-sessions) · [Remote Debug](#remote-debug)
- [Creating Tests](#creating-tests) — [Boilerplate Generation](#boilerplate-generation) · [Locators and waits](#locators-and-waits-in-generated-tests) · [Session options](#session-options-in-generated-tests) · [Moving from Appium Grid to Appium Server](#moving-a-test-from-appium-grid-to-appium-server) · [Toasts, splash activities, iOS web links](#android-toasts-splash-activities-and-ios-web-links) · [`digitalai:*` capabilities](#digitalai-capabilities-reference-digitalai)
- [Running Tests](#running-tests) — [Test Runs](#test-runs-espresso--xcuitest--maestro) · [Browsers](#browsers)
- [Results, Reports and Analysis](#results-reports-and-analysis) — [Reports](#reports) · [Reporting](#reporting) · [Test reporting schema](#test-reporting-schema) · [Test Views](#test-views) · [Coverage Analytics](#coverage-analytics) · [Transactions & Performance](#transactions--performance) · [Performance Comparison](#performance-comparison) · [Usage Reports](#usage-reports)
- [Projects, Users and Administration](#projects-users-and-administration) — [Projects](#projects) · [Workflows](#workflows) · [Users](#users) · [Agents](#agents) · [Regions](#regions) · [NV Servers](#nv-servers) · [Backup](#backup)
- [Server and Environment](#server-and-environment) — [Server, Environments & Toolsets](#server-environments--toolsets) · [Resources & Prompts](#resources--prompts)

## Reading the tables

- **Admin Required?** — *Cloud Admin* needs a Cloud Admin credential (the access level is read from the API, so either key format works); *Cloud Admin / Project Admin* works for those two roles; *Any* works for all three roles (Cloud Admin, Project Admin, Project User). See [Access Keys](../README.md#access-keys).
- **Filters / Sort** — parameters that list tools accept (most are applied after fetching). See [List Filters & Sorting](../README.md#list-filters--sorting).
- **Destructive tools** require `confirmDeletion: true`. See [Safety Guards](../README.md#safety-guards).
- **"Writes to the MCP server's filesystem", "use when the server is Docker/remote" and volume-mount notes** apply to the Docker install (Options B/C). With the [npm install](../README.md#option-a--install-via-npm-recommended) (Option A) the server runs on your own machine, so its filesystem *is* yours: use the direct `upload_*` / `download_*` tools with local paths, not the `*_upload_command` / `*_download_command` workarounds. See [limitation 15](limitations.md#15-local-file-io-runs-on-the-mcp-servers-filesystem-not-yours).

**Parameters are strict.** Every tool rejects a parameter it does not declare (`Unrecognized key: "search"`) instead of silently ignoring it, and the error lists the parameters the tool takes. Its published schema says `additionalProperties: false`, so a misspelled or invented parameter is an immediate error, never a confident answer to a different question. Tools also carry MCP annotations for clients that use them to decide what needs approval: `readOnlyHint` for `list_*` / `get_*` / `find_*` / … and the command generators (except `find_unhealthy_devices`, which can tag devices), and `destructiveHint` for `delete_*` / `release_*` / `cancel_*` / `uninstall_*` / `remove_*` / `unassign_*` / `cleanup_*`.

**Toolsets (`MCP_TOOLSETS`).** When the server runs with `MCP_TOOLSETS`, tools outside the selected toolsets load themselves on their first call (see `enable_toolset`). That first call runs nothing and is annotated read-only, except for the `create_*_report` tools, which load and run on their first call. How much each choice saves: README [Optimizing Token Consumption](../README.md#optimizing-token-consumption). Toolset → sections:
- `devices` — Devices, Device Groups, Reservations, Health & Diagnostics, Agents, Regions
- `apps` — Applications, Repository, Provisioning Profiles
- `inspection` — Mobile Inspection Sessions, Web Inspection Sessions, Remote Debug
- `authoring` — Boilerplate Generation, Test Runs
- `browsers` — Browsers
- `reporting` — Reporting, Test Views, Coverage Analytics
- `performance` — Transactions & Performance, Performance Comparison, NV Servers
- `admin` — Users, Projects, Backup, Usage Reports, Workflows
- Always loaded: Server, Environments & Toolsets, plus `validate_test_script`, `create_report` and `render_report`. The tools named after one ready-made report load with a toolset: the test reports with `reporting`, device health and coverage with `devices`, usage summary, device utilization and license usage with `admin`, performance overview with `performance`.

[↑ Back to top](#tool-reference)

## Devices and Apps

### Devices

Device tools accept a **flexible device identifier**: numeric device ID, serial number, UDID, or device name — the server resolves it to the backend ID automatically.

| Tool | What it does | Filters / Sort | Admin Required? |
|---|---|---|---|
| `list_devices` | List devices with status, OS, model, and agent. Idle emulator/simulator templates are not devices and never appear here. `statusCounts` counts every matching device by status, beyond the page shown | `query` (@-syntax), `os`, `region`, `model`; sortBy/sortOrder | Any |
| `list_virtual_device_templates` | List emulator/simulator templates (the portal's Virtual Devices page), each with a ready `deviceQuery`. Region/agent are not exposed by the platform — check a region by starting a session with `@region`. Templates that share a model (pixel_4 on Android 13/12/9) get `and @version='<osVersion>'` so each query picks one. A query that still matches another template (no OS version, or the same model and version) is flagged `ambiguousQuery: true` with a `queryNote`; so is a template whose name is part of another template's name (`contains(@name,…)` matches both) | `os`, `status`, `nameContains` | Any |
| `get_device_detail` | Full device profile including groups and status history | — | Cloud Admin |
| `edit_device` | Update device name, notes, or category | — | Cloud Admin |
| `find_available_device` | Find the first available device matching OS, tags, version or `category` (`PHONE`, `TABLET`, `WATCH`, `FOLDABLE` — platform 26.10+; a foldable is never returned for `PHONE`). `requireAudioLine` keeps only devices with an audio line (needed by `audio_control`); the result shows each device's audio line. Devices another team set aside (a tag or name like DoNotTake, DONTTAKE, OCCUPIED, Do Not Use, Reserved) are skipped and counted as `skippedDoNotUse`; they are returned only when nothing else is free, with a warning, or always with `includeDoNotUse: true`. Devices whose name starts with "acknowledged" (flagged by the lab's monitor as possibly faulty) are skipped the same way and counted as `skippedLabFlagged`; when only skipped devices are free, a set-aside device is picked before a flagged one, and a flagged pick carries `labFlagged: true` and its own warning. The answer gives the device's serial number (`serialNumber`), which pins it in a session or crawl query: `@serialnumber='<serialNumber>'` (also ready to copy as `pinQuery`). `applicationId` names the build you will install: when an earlier failed install showed which Android it needs, older devices are left out and `minOsNote` says so. | — | Any |
| `release_device` | Release a reserved or stuck device. Requires `confirmDeletion: true`. | — | Any |
| `release_orphaned_sessions` | Find and release devices stuck in "In Use" beyond a configurable time threshold. Previews without `confirmDeletion: true` (or with `dryRun: true`). A device with a test running right now (the platform's running-test list) is listed as busy and never released — back-to-back CI runs keep a device "In Use" for days. | — | Any |
| `reboot_device` | Remote reboot | — | Cloud Admin |
| `reset_device_usb` | Reset USB connection | — | Cloud Admin |
| `start_device_web_control` | Open a browser-based control session | — | Cloud Admin |
| `open_mobile_studio` | Open the platform's browser-based UI Inspector for a device — shows live element tree with resource IDs, XPaths, and accessibility IDs. **Primary tool for element locator discovery before writing test code.** | — | Any |
| `create_mobile_manual_test` | Create a structured manual test session | — | Any |
| `download_ios_app_container` | Download an iOS app data container (writes to the MCP server's filesystem) | — | Cloud Admin |
| `get_ios_app_container_download_command` | Generate a curl/PowerShell command to download the iOS app container to the user's local machine — use when the server is Docker/remote | — | Cloud Admin |
| `get_device_health_summary` | Device farm health overview: `available`, `reserved`, `offline`, `inUse` and `other` (Error, Unauthorized, Cleanup …) add up to the devices analysed; `byStatus` has every status. | — | Any |
| `find_unhealthy_devices` | Devices that are "Available" but making tests fail: per-device fail ratio over the last `lookbackHours` of reporter runs, the share the platform classified as device/environment/network/framework failures, top causes, and tests that fail on this device but pass on another (that flag needs `minRuns` runs AND 2+ failures). A fail ratio made almost only of application / assertion / script failures does not flag the device; a device that shows a signal but is not flagged carries `notFlaggedBecause`. `devicesTotal` and `truncated` say whether `maxResults` cut the list. Optional `tag` (e.g. `dirty`) previews; `tag` + `confirmTagging: true` tags the flagged devices | — | Any (tagging: Cloud Admin, Project Admin) |
| `get_device_tags` | List all tags on a device | — | Any |
| `add_device_tag` | Add a tag to a device | — | Cloud Admin / Project Admin |
| `remove_device_tag` | Remove a specific tag. Requires `confirmDeletion: true`. | — | Cloud Admin / Project Admin |
| `remove_all_device_tags` | Remove all tags. Requires `confirmDeletion: true`. | — | Cloud Admin / Project Admin |
| `get_device_ca_certificates` | List CA certificates on an Android device | — | Cloud Admin |
| `device_maintenance` | Changes to one device, each previewed until `confirmChange: true`. `install_ca_certificate` (Android): install a CA certificate (a proxy or TLS-test CA) from `certificatePath` or `certificatePem`; a file holding a private key is refused. The platform cannot remove one certificate on its own: its only removal takes away every user-installed certificate on the device. `disable_uiautomator` / `enable_uiautomator` (Android): lend UIAutomator to a tool outside the platform (an `adb uiautomator dump` over remote debug, Espresso); while it is lent, every automation session on the device fails to start, so give it back as soon as you are done. `start_cleanup`: run the platform's device cleanup now and watch the status for about 30 s. On a device with whitelist cleanup on, it removes the apps that are not on the whitelist; a project's own cleanup options (media folders, logs, language …) run when a session of that project ends | — | Cloud Admin |

**Device query syntax** (`list_devices` `query` parameter — server-side filtering). Session device queries are limited to 255 characters by the platform; `start_inspection_session` refuses a longer one (including its `region` clause) before calling it:

```
@os='android'            @os='iOS'          (case-insensitive)
@version='14.0'          @version>'13.0'    (decimal required; supports =, >, <, !=)
@category='PHONE'        @category='TABLET' (uppercase required; also 'WATCH', and 'FOLDABLE' since 26.10 — a foldable is never PHONE)
@region='US2'            @region='SG1'
@name='My Device'                           (exact display name)
@model='iPhone 12'       @modelName='Xiaomi Redmi Note 9 5G'
@serialNumber='4hlfov...'
@emulator='false'
```

Combine with `and`: `@os='android' and @category='PHONE' and @version>'13.0' and @region='US2'`

> **Fields not supported in device queries (do not use them):** `@manufacturer`, `@tag`, `@deviceName`, `@id`, `@udid`, `@status`, `@agentName`, `@location`, `@project`, `@group`. A query on them matches no device. Use the `os`, `region`, and `model` parameters on `list_devices`, or `manufacturer`, `tags`, `model`, and `preferRegions` on `find_available_device`, instead — those filter client-side and reliably work.

[↑ Back to top](#tool-reference)

### Device Groups

| Tool | What it does | Admin Required? |
|---|---|---|
| `list_device_groups` | List all device groups. Full detail (device counts, type) with Cloud Admin; simplified id/name list with project-level keys. | Any |
| `get_devices_in_group` | List devices in a group | Cloud Admin |
| `get_projects_in_group` | List projects with access to a group | Cloud Admin |
| `create_device_group` | Create a new device group | Cloud Admin |
| `edit_device_group` | Rename or toggle auto-accept | Cloud Admin |
| `delete_device_group` | Delete a group (devices are not deleted). Requires `confirmDeletion: true`. | Cloud Admin |
| `add_devices_to_group` | Add devices to a group | Cloud Admin |
| `remove_devices_from_group` | Remove devices from a group. Requires `confirmDeletion: true`. | Cloud Admin |
| `assign_group_to_project` | Grant a project access to a group | Cloud Admin |

[↑ Back to top](#tool-reference)

### Reservations

| Tool | What it does | Filters / Sort | Admin Required? |
|---|---|---|---|
| `list_reservations` | List current and upcoming reservations. Cloud Admins see all reservations; others see their own. | username, project (Cloud Admin only), deviceUid; sortBy/sortOrder | Any |
| `create_reservation` | Reserve one or more devices | — | Cloud Admin / Project Admin |
| `reserve_device_for_duration` | Reserve a device for N hours starting now (e.g. `0.5` = 30 min, `1.0` = 1 hour) | — | Any (reserving for another user via `userId` is Cloud Admin only) |
| `delete_reservation` | Cancel a reservation. Requires `confirmDeletion: true`. | — | Any (Cloud Admin: any reservation; Project Admin: its project's; User: own) |
| `check_device_availability_window` | Check a device's reservation schedule over a time window | — | Cloud Admin |

[↑ Back to top](#tool-reference)

### Health & Diagnostics

| Tool | What it does | Admin Required? |
|---|---|---|
| `get_environment_summary` | Farm snapshot: device counts by status and OS, total reservations, application repository totals | Any |
| `check_ios_readiness` | iOS device and provisioning profile readiness | Any |
| `get_agent_status` | Agent connectivity overview | Any |
| `list_active_sessions` | Currently active browser/Selenium sessions | Cloud Admin |
| `get_reporter_project_storage` | Per-project disk usage: current MB, quota, usage %, artifact counts, sorted by usage descending. Cloud Admin sees every project; a Project Admin sees only its own; a Project User gets an empty list. | Any (scope varies by role) |
| `get_license_info` | Platform license limits for devices and browser sessions | Cloud Admin |
| `get_license_utilization` | In-use counts vs. purchased limits. Device buckets add up to the total: `inUse`, `available`, `offline` (Offline only, as in `get_device_health_summary`) and `other` with `otherByStatus` (Error, Unauthorized and so on) | Cloud Admin |

[↑ Back to top](#tool-reference)

### Applications

| Tool | What it does | Filters / Sort | Admin Required? |
|---|---|---|---|
| `list_applications` | List all apps in the repository. `nameContains` matches the display name, package name, bundle identifier, unique name or internal name (so "acme" finds an app with the package `com.acme.shop` whatever its display name); each result carries its `identifier` (package or bundle id) | nameContains, osType (any casing), packageName, bundleIdentifier, uniqueName, fileType, isForSimulator; sortBy/sortOrder; allProjects (a project role's key sees one project, and the answer says so) | Any |
| `get_application_info` | Full app detail | — | Any |
| `find_latest_application` | Find the newest uploaded version by name, bundle ID, or package name. Returns `appCapabilityString` (e.g. `cloud:MyApp`) ready for the Appium `app` capability. | — | Any |
| `upload_application_file` | Upload APK/IPA/AAB from a local path (under Docker the path must be inside a mounted volume). Project-level keys upload to their assigned project; use `project` to target a specific project (Cloud Admin only). `camera: true` is what `inject_camera_image` needs and `touchId: true` what `mock_authentication` needs (Touch ID / Face ID on iOS, fingerprint on Android). A build the repository already holds under the same unique name keeps its earlier options: the answer says so, and a new `uniqueName` (or deleting the record first) makes them apply. | — | Any |
| `upload_application_from_url` | Upload from a direct-download URL. Project-level keys upload to their assigned project; use `project` to target a specific project (Cloud Admin only). `camera` and `touchId` as in `upload_application_file`, with the same note when the repository kept an earlier record's options. | — | Any |
| `get_application_upload_command` | Generate a ready-to-run curl or PowerShell command for uploading a binary directly from the user's local machine — the MCP is not the middleman. Use when volume-mounting Docker is impractical. Embeds the active access key; instruct the user to run immediately and discard. `camera` and `touchId` as in `upload_application_file`. | — | Any |
| `delete_application` | Delete an app from the repository. Requires `confirmDeletion: true`. | — | Cloud Admin |
| `update_application_plugins` | Update iOS plugin signing profiles | — | Cloud Admin |
| `install_application` | Install an app on one or more devices. The app must be assigned to a project containing the target device — call `assign_app_to_project` first if you get a 400 error. When the build needs a newer Android than the device has (`INSTALL_FAILED_OLDER_SDK`), the answer names both Android versions and says to pick a newer device (`find_available_device` `osVersion`) or an older build, instead of the generic advice. The server remembers that minimum for the build: a later install on one device that is too old is refused before the platform is called. The platform gets up to 120 s (180 s with `instrument`; `INSTALL_TIMEOUT_MS` changes it); after a timeout it may still be installing, so retry in a minute. An install that takes longer than about 50 s (`INSTALL_ANSWER_AFTER_MS`) answers "still running": call again with the same arguments to get the result. The repeat call joins the running install and starts no second one, and its answer says that the result belongs to the earlier call; a result nobody collects is kept for 10 minutes. A successful install of an Android build with a unique name says how a later session keeps that build (`app: "cloud:uniqueName=<name>"`). | — | Any |
| `uninstall_application` | Uninstall from one or more devices. Requires `confirmDeletion: true`. | — | Any |
| `uninstall_application_by_package` | Uninstall by package name on a single device. Requires `confirmDeletion: true`. | — | Any |
| `uninstall_application_by_package_from_devices` | Uninstall by package name across multiple devices. Requires `confirmDeletion: true`. | — | Any |
| `extract_app_language_files` | Download localization files from an app (writes to the MCP server's filesystem) | — | Any |
| `get_app_language_files_download_command` | Generate a curl/PowerShell command to download an app's language-file ZIP to the user's local machine — use when the server is Docker/remote | — | Any |
| `bulk_install_to_group` | Install on every device in a device group | — | Any |

> **Upload from URL:** Must be a direct-download link accessible from the Digital.ai server's network. Redirect URLs, auth-gated URLs, and unsupported file types return a 400 with a diagnostic message.

> **File uploads from Docker (Docker installs only):** The MCP server runs inside a container. Mount the directory containing your build artifacts as a volume (e.g. `-v /host/apps:/apps`) and reference the container path (e.g. `/apps/myapp.apk`). Alternatively, use `upload_application_from_url` for artifacts already on a network-accessible URL.

[↑ Back to top](#tool-reference)

### Repository

| Tool | What it does | Admin Required? |
|---|---|---|
| `list_repository_files` | List files in the repository. `uniqueName` / `projectName` / `projectId` / `nameContains` (part of the name) / `extension` (one or a list, e.g. `["jpg","jpeg","png"]` for camera images) filter after fetching. The list is cached for 30 s per credential and cleared when this server uploads, updates or deletes a file; a `uniqueName` that is not found is re-checked, and `refresh: true` skips the cache. | Any |
| `get_repository_file_info` | Get file details by ID | Any |
| `upload_repository_file` | Upload a file (reads from the MCP server's filesystem). The file's unique name (`cloud:<name>`) is its file name, or `uniqueName` when given; it cannot be changed later. The answer gives the name the platform stored. | Any |
| `get_repository_upload_command` | Generate a curl/PowerShell command to upload a file from the user's local machine — use when the server runs in Docker/remote and cannot read the local file | Any |
| `download_repository_file` | Download a file by ID (writes to the MCP server's filesystem; the target folder is created when it does not exist) | Any |
| `get_repository_file_download_command` | Generate a curl/PowerShell command to download a repository file to the user's local machine — use when the server is Docker/remote | Any |
| `update_repository_file` | Replace file content and/or description in place, keeping the ID and unique name. A new `uniqueName` is refused: upload under the new name and delete the old file. | Any |
| `delete_repository_file` | Delete a file. Requires `confirmDeletion: true`. | Any |

[↑ Back to top](#tool-reference)

### Provisioning Profiles

| Tool | What it does | Admin Required? |
|---|---|---|
| `list_provisioning_profiles` | List iOS signing profiles with expiry dates | Cloud Admin |
| `get_provisioning_profile` | Get profile details | Cloud Admin |
| `upload_provisioning_profile` | Upload P12 + mobileprovision (reads from the MCP server's filesystem) | Cloud Admin |
| `get_provisioning_profile_upload_command` | Generate a curl/PowerShell command to upload P12 + mobileprovision from the user's local machine — use when the server runs in Docker/remote | Cloud Admin |
| `download_provisioning_profile` | Download a profile (writes to the MCP server's filesystem) | Cloud Admin |
| `get_provisioning_profile_download_command` | Generate a curl/PowerShell command to download a profile to the user's local machine — use when the server is Docker/remote | Cloud Admin |
| `delete_provisioning_profile` | Delete a profile. Requires `confirmDeletion: true`. | Cloud Admin |

[↑ Back to top](#tool-reference)

## Explore Apps and Browsers Live

An inspection session opens a live connection to a real device or browser, so the AI can see the screen, interact with it and capture real element IDs before a test is written. README: [Explore Apps and Browsers Live](../README.md#explore-apps-and-browsers-live).

### Mobile Inspection Sessions

32 tools for AI-driven interactive mobile test building. An inspection session opens a live WebDriver connection to a real Android or iOS device (`platform: "ios"`), giving the AI agent full visibility into the current screen state and the ability to interact with elements — all without requiring a local Appium installation.

| Tool | What it does | Admin Required? |
|---|---|---|
| `start_inspection_session` | Reserve an Android or iOS (`platform: "ios"`) device and open a live WebDriver session. Pin a specific device with `device` (e.g. the one you installed the app on), or route with `deviceQuery` / `region`. Returns a session handle plus a watch-only `viewUrl` so the operator can follow the session in a browser. Device allocation takes 20–90 s. With `automotiveProjection` and no device or query, only Android 10+ devices are considered. Projection runs on phones only: a pinned `device` or a `deviceQuery` category other than PHONE (a foldable is `FOLDABLE`) is refused before anything is allocated. For an Android app session the response says when another app (a launcher) is in front instead of the requested app, and names `launch_app`. It also reports the starting `orientation`; a phone in LANDSCAPE gets an `orientationNote` (rotated phones misplace taps and typing). The platform's device category decides what counts as a phone — tablets, foldables and watches get no note; the device name is only a fallback when the record cannot be read. If a start fails after a device was allocated, the leftover report is deleted (or named, if your role may not delete reports). When the platform refuses an emulator/simulator query (no match, or a failed boot), the error points to `list_virtual_device_templates` instead of the real-device diagnostics. A build that needs a newer Android than the device has gets an error naming both versions, not the busy-pool advice; a bare `cloud:<package>` app installs the newest upload of that package, which the error also says. That requirement is remembered for the build, so a later start with the default device query asks only for phones that can take it (`startNotes` says so; a query of your own is never changed). `appReleaseVersion` / `appBuildVersion` select the build on an Appium Server project; on an Appium Grid project the server finds the build with that version and names it by its unique name, and a version no build has is refused before any device is taken. An iPhone too old for the session's Appium version gets an error naming both iOS versions and the query to use. When the Appium Grid opens on the phone's home screen (no package can be read there), the note says the app is not in front. An ExperiBank session that names no build skips the builds that are not the standard sample, as the demo test does (`startNotes` says which build it installs). | Any |
| `start_app_exploration` | **Beta.** Map YOUR app in the background: a session on a real device crawls it and builds a manifest of screens, the route to each, the navigation between them and locators verified on the app, so a boilerplate’s placeholder steps can be written from the real app. The first input is your app (repository `appId`, or package / bundle id with `appVersion`) and its OS. An app that is not in the repository but already on the phones (preinstalled like Google Maps or Apple Maps, or installed another way): `installedApp: true` with the package / bundle id; it is launched, never installed, its version is read from the phone (Android), and a phone without it stops the run with that reason. System permission dialogs are answered with the most temporary choice ("Only this time" / "Allow Once", else "Don't allow") and noted; on iOS Appium Server projects the system alerts the app does not draw itself (location, camera) are read from the platform too. iOS system pickers and sheets shown inside the app (photo library, camera, files, contacts, share sheet) are recorded on the control that opens them and closed, never mapped. A read-only run taps a lone "Continue" / "Get started" on a first-launch screen whose own text asks for nothing (no terms, privacy, sign-in, account, payment or permission). A route that began with a screen shown only once (a welcome, "What's New", a remembered login) is replayed from the screen the phone already shows. Before it starts the user answers one question for the session, `allowWritePaths`: no (default) = only navigation is tapped (tabs, menus, list rows, back); yes = buttons whose effect is unknown and write paths may be tapped too, but nothing is ever typed or submitted with data. Destructive actions (delete, remove, reset, sign out) are never tapped: they are listed for the user to confirm one by one. A row that holds a switch it cannot tap on its own (a settings row) is never tapped read-only: the row flips the switch. Rows of an option list (a group of like rows where some carry a selected mark, such as a preferred travel type) are listed as "selects an option" and never tapped read-only: a tap moves the selection. Controls that were not tapped for the same reason are listed once with "(+N similar)". **Change guard:** after following a route, the crawler reads the screen it came back to and compares it with how it was before; a switch that flipped, a control whose label gained or lost a state word ("Add" became an address, "Follow" became "Following") or a "Saved" / "Undo" message means the route changed the app's data. Such a route is recorded (`changedData`, `dataChanges`), listed first in the summary so the user can check the phone, and never followed or replayed again in a read-only run. Numbers that change by themselves (distances, times, counts) are not changes. **Long lists** are scrolled a page at a time (up to 8 pages): routes and controls below the fold are mapped with the page they were found on, reached again by scrolling, and generated tests scroll to them first. Rows of one list template are followed once when they lead to the same kind of screen (a list of products); when the second row leads somewhere else, the list is a menu and every row is followed; when three rows of a menu in a row stay on the screen (they change something in place), the rest are noted, not tapped. A screen's own buttons and tabs are followed before its long list is scrolled. **Web pages** stay on the app's sites: `allowedDomains` names the domains a crawl may follow (subdomains included, `["*"]` = any); by default, the site of the first web page the app shows. A link to another site is recorded, not followed. A login screen stops it unless a test login is named: `testLogin` = the name of a login saved with `setup app-login <name>` (user name in the profiles file, password in the OS keychain), or `loginUserEnv` / `loginPasswordEnv` = names of environment variables set in the server's entry in the AI client's configuration. The server reads the values and never returns them; the agent never asks for a password in the chat. After each tap the crawler waits until the screen stops changing (two equal reads, no loader) instead of a fixed pause, and the manifest records how long each screen took (`timing`), for the waits of generated tests. Budget: 40 screens / 30 minutes / 6 taps deep by default (`maxScreens` up to 200, `maxMinutes` up to 120, `maxDepth` up to 10); one device is held meanwhile. A large app can be mapped in chunks: a run that stops on its budget lists the routes it did not follow, and `resumeFrom: <jobId>` continues it (screens already mapped are kept, the build and the login are taken from the earlier run, the earlier run's phone is asked for first). Finished manifests are saved in the server's settings folder (`maps/` next to the credential store; `MCP_DATA_DIR` or `MCP_EXPLORATION_DIR` moves them; no login values in them), so a resume works after a restart. The repository build is installed exactly: a build assigned to another project is refused (the session's project can only install its own builds), and its release and build versions are sent with the session. A run that left routes behind ends "stopped short", with the routes in `frontier`, never "finished". To use a phone from `find_available_device`, pass `deviceQuery: "@serialnumber='<its serialNumber>'"`; while the session starts, the status says which phone it waits for, and a failed start names the query and the platform's message. Answers at once with a `jobId`. | Any |
| `app_map_flows` | The test flows a finished exploration suggests — log in, open each screen, fill and submit each form (needs your test data; drop-downs are listed with the options the exploration read), and each destructive action (only on your explicit request) — for you to choose. `accept: [ids]` records the flows YOU chose with the exploration (the agent never accepts on your behalf); test steps are then written only for them, from the verified locators. Once flows are accepted it also shows their runs: each flow's last result and the number of runs, found in the reporter by the report key the generated tests carry. `explorationFile` instead of `jobId`: a map saved with generated tests (`exploration/<jobId>.json`), on another machine or after the temp copy is gone; accepting flows writes the choice back to that file. `repair` records a repair the user approved after a test from the map failed: `changes` (a locator `check_locators` found for the same control, replaced everywhere the map uses the old one) or `movedTo` (the screen moved in a new build: it is found in the new build's map by its title, else by its checks and fields, never by the old tap, and only the route to it and to the screens behind it is replaced; the first call shows the old and new route and changes nothing). The flow keeps each repair with its report and verdict, and its test is then regenerated with the same use case and expected outcome. `view: "runs"` answers "how did the tests do" with only the accepted flows and their runs. The list gives each flow's id, title, kind, the data it needs and its drop-downs with their options; `detail: "full"` adds the steps with locators and the check. | Any |
| `app_map_compare` | Compares two explorations of the same app, typically an older build and a new one: screens added or gone, routes, controls whose locator changed, form fields and drop-down options, and which ACCEPTED flows of the older map are affected (their tests need a look before they fail). Each side is a `jobId` or a map file (`beforeFile` / `afterFile`). Notes when the two maps come from different phones or different write-path settings. An id the app makes anew on every run (a UUID, a long hex or digit run in it) is not a locator change: such pairs are counted (`generatedIdsIgnored`), not listed. Read-only. | Any |
| `app_map_status` | Progress of an exploration, or the finished manifest. Long lists are cut per screen, with how many were left out; a large map (about 20,000 characters and more) is given as one line per screen (title, how it is reached, counts, destructive controls not tapped), and the last screens are left out if needed (`screensMore`). E-mail addresses the app showed (an account screen titled with the signed-in address) are masked in every answer: `detail: "full"` returns the whole map with its texts masked and without the locators that hold an address, and `app_map_flows` and tests written from the map hold none either (a flow that needs a control found by such an address is not written). The server's own saved map keeps what was recorded, since a resume replays it. `cancel: true` stops it and releases the device. `waitSeconds` (up to 60) waits for the end of the run, or for a new screen once most of the wait has passed (80% of it, at most 48 s), so one call replaces many quick checks. An untapped control is listed with the map's own reason, and the login's own submit button is not listed as untapped. With `app` instead of `jobId`: the saved maps of that app, exactly one marked "use this" (never another project's build, and a map whose build is not known only when no other fits). Maps of the build the active key's project holds are listed in full (the newest ones); the others are counted per repository build and "build unknown" (`notListed`), and `detail: "full"` lists them all. `screen` (with `jobId`) returns one screen of a map in full, by title: an exact title (letter case ignored), else the only title that contains the text; several or none list the titles. Use it instead of `detail: "full"` on a large map. `notes` names the repository build this project holds. Explorations live in the server process. | Any |
| `stop_inspection_session` | **Saves the session's map.** A guided session records the screens the user goes through, the same kind of map an exploration makes: each tap on an element adds the route with the best locator of the tapped control (found on the screen, not the selector the agent used), a tap by coordinates adds only the screen reached, a login (a user name and a password field left by a tap) is recorded with its field locators so tests log in first, and a screen the user changed while away (a switch, a label like "Add" that became a value) marks the route they took as a write, which an automatic run never replays. Typed values are never kept, not even as a field's text. The answer names the map id: `app_map_flows` proposes test flows from it and `get_test_boilerplate mapId` writes tests. A session started from a map (`mapFrom`) saves a NEW map that names it, so a reproduction or a look never changes the map tests come from; a session with fewer than two taps on elements saves no map. `MCP_INSPECTION_MAP=off` turns recording off. Release the device and delete the probe report from the reporter (when your role may delete reports — see † below; otherwise the report is kept). `keepReport: true` preserves it — the platform-recorded session video is then retrievable via `download_test_attachments`. Always call this when done. A simulated location set with `device_control set_geolocation` is reset before the session closes, so the next user of the device gets its real location. | Any |
| `take_inspection_screenshot` | Capture a screenshot the AI sees as an image (not base64 text). Use it after each interaction to check the screen. Desktop browser sessions capture the session's own page: with log capture on, through WebDriver BiDi (page only); otherwise the session's window is brought to the front first and the platform's classic capture is used (window with its toolbar). | Any |
| `automotive_control` | Android Auto / CarPlay projection in an inspection session: `start`/`stop` projection, `screenshot` the head unit (CarPlay `cluster` display too), `tap` in head-unit coordinates, `dump` (CarPlay only). Prefer `start_inspection_session(automotiveProjection)` — mid-session start is not supported on every device. Projection needs a device attached to an Apple Silicon device host. Android Automotive OS emulators are not projection targets: use `deviceQuery "@os='android' and @emulator='true' and @model='automotive_1024p_landscape'"` (`@emulator='true'` is required) and the normal inspection tools. CarPlay (iOS): the first connection on a phone shows an iOS consent dialog ("Allow CarPlay with 'CarPlay Simulator' while phone is locked?") — `take_inspection_screenshot`, tap Allow, retry in a new session; the platform allows one `start` per session even after a failed one; a "deadline exceeded" error after that comes from the device host (report the device to your administrator). Not supported on Appium Grid projects. | Any |
| `audio_control` | Play audio into, or record audio from, the device in an inspection session: `play` a repository audio file into the device's audio input (`durationSeconds` plays, waits and stops), `stop_play`, `record_start` (captures the device's audio output into a new repository file), `record_stop` (returns the file; flags a header-only recording when the device played nothing). Needs a device with an audio line (`find_available_device(requireAudioLine: true)`). Appium Server projects only | Any |
| `get_element_tree` | Get the full UI hierarchy as a formatted element table. Shows resource-id, content-desc, text, and clickability for all elements on screen. Each listed element gets a **recommended locator** from the ladder (Android: resource-id → accessibility id → @text XPath; iOS: accessibility id → @label XPath), using a rung only when it is unique on the screen and flagging duplicates. An Android screen with text but no resource-ids gets a hint about Compose `testTagsAsResourceId`. After an action on a screen already read, `changedOnly: true` returns only the rows added (with their recommended locators) and removed since the session's previous tree or tap summary, or says nothing changed; with no earlier tree, or a screen that changed throughout, it returns the whole table. | Any |
| `find_elements` | Find elements by strategy — `xpath`, `id`, `accessibility id`, `class name`, or `-ios predicate string` (iOS on Appium Server projects only; the Appium Grid rejects it) — and return element IDs and attributes for tap/type. Attributes are fetched for the first `maxResults` matches (default 20); the rest are listed by ID only — narrow the selector rather than raising it. On the Appium Grid, which runs one command of a session at a time (about a second each), a broad selector (`//*`) takes 20–35 s: the find gets one try of up to 45 s (no retry) and the answer stays under about 55 s. On Android the attributes there come from one page-source read plus one read per match (a few when nested containers share their bounds), so about eight matches are detailed in the 12 s the details may take; the first match is always detailed, and the answer says when the time ended a longer list. `-android uiautomator` (Android, Appium Server) takes a UiSelector, e.g. `new UiSelector().resourceIdMatches(".*login")`, for partial or regex matches. Android toasts: put the text in the locator (`//android.widget.Toast[contains(@text,'…')]`) right after the action — see [toasts](#android-toasts-splash-activities-and-ios-web-links). An Android id the app sets itself (no `<package>:id/` prefix, e.g. a Compose testTag) is not matched by the `id` strategy on Appium Server; `find_elements`, `tap_element` and `type_into_element` then find it by `@resource-id` and say so, and `get_element_tree` recommends the xpath or UiSelector form for tests (`validate_test_script` warns on `id` with such an id). | Any |
| `tap_element` | Tap a UI element — target it directly with `strategy` + `selector` (one call), or pass an `elementId` from `find_elements`. `x` + `y` instead of an element tap a screen point (maps, canvases, games) — never use coordinates in a generated test when an element exists. `screenSummary: true` waits for the screen to settle and adds the screen reached to the answer: its title, its controls with a locator each (at most 25; a password field never shows its text) and how much changed since the previous read, which saves a `get_element_tree` call. | Any |
| `type_into_element` | Type text into an input field — target it with `strategy` + `selector` or an `elementId`. | Any |
| `clear_element` | Clear an input field before typing new content — target it with `strategy` + `selector` or an `elementId`. | Any |
| `swipe_screen` | Swipe/scroll by direction (`up`/`down`/`left`/`right`) or explicit coordinates. Scroll lists, open the app drawer, dismiss overlays. Auto-selects W3C actions or JWP touch per agent. | Any |
| `scroll_to_element` | Scroll until an element becomes visible. Appium Server Android: `mobile: scrollGesture` per step and its `canScrollMore` answer as the end-of-list signal (no page-source polling); Appium Server iOS with `accessibility id` / `-ios predicate string`: one native `mobile: scroll` first (targets the app under test only), then the swipe loop; Grid: swipe + page-source diff. Returns the element ID ready for tap/type. | Any |
| `long_press` | Press-and-hold an element or coordinate — context menus, hold-to-record buttons. | Any |
| `double_tap` | Double-tap an element or coordinate — image/map zoom, double-tap actions. | Any |
| `drag_and_drop` | Hold at a start point, drag to an end point, release — reorder lists, move sliders. | Any |
| `pinch_zoom` | Two-finger zoom in/out on maps and images. **Appium Server sessions only** — the Grid rejects multi-touch. | Any |
| `press_key` | Press a key: ENTER (submit forms/search), HOME, APP_SWITCH, volume, or a raw Android keycode; iOS supports HOME, VOLUME_UP, VOLUME_DOWN, POWER (POWER toggles the lock: locks an unlocked device, unlocks a locked one). `longPress: true` holds the key (Android, Appium Server — a long HOME opens the assistant). | Any |
| `hide_keyboard` | Hide the on-screen keyboard if open — safer than press_back when the keyboard covers an element. Checks again afterwards: a keyboard that stays up (an iOS number pad, a phone left in landscape) is reported as a warning with the next step, never as "hidden". | Any |
| `launch_app` | Launch an installed app — the equivalent of tapping its icon. Android: package + activity (from `get_application_info.mainActivity`; effectively required on Grid). iOS: bundle ID; `launchArguments` (Appium Server) relaunches it with process arguments, e.g. `["-AppleLanguages", "(de)"]` — the app is terminated first because a running app ignores them. | Any |
| `press_back` | Press the Android Back button — close dialogs, navigate back. On iOS, taps the navigation-bar button labelled Back, Close or Cancel (else the first navigation-bar button unless it is a logout, sign-out or delete), falling back to a left-edge back swipe when there is none. | Any |
| `go_to_screen` | In a guided session that has a map (started with `mapFrom`, or screens already visited): go to a mapped screen by replaying its stored route. The app is launched; when it shows its login (a user name and a password field), the saved test login named in `testLogin` is typed; each step is tapped, waiting up to about 10 s for its control and scrolling to steps found below the fold. A route the user took in a guided session replays even when its words sound like a write ("Bill Pay"); a route that changed data, a destructive, store or form-commit step is refused with why. A step that is not found is reported as "the app changed here". | Any |
| `check_locators` | Test debugging, on the phone: after `go_to_screen` took a session to the screen a failing step runs on, check the test's locators there. For each, how many elements it finds; for one that finds nothing, the real elements it most likely meant (the same label, an id that shares its words, a similar label), each with a locator to use instead. Give each locator's step label (what the step taps or reads): it is the strongest clue when an id was renamed. With `screen` (a screen of the session's map): whether the phone shows it, and the routes and fields added or gone and the controls whose locator changed. Read-only. `debug_test_failure` gives the exact calls (session with the failing build, `go_to_screen`, `check_locators`) when a reproduction can settle the verdict. | Any |
| `app_control` | App lifecycle: `terminate`, `clear_data` (reset to first launch), `query_state`, `deep_link` (jump straight to a screen), `background` (`seconds`, then back to the foreground), `is_installed`, `current` (foreground package + activity / bundle id), `install` (`appRef` = `cloud:<package or bundle>`, `cloud:uniqueName=<name>` … — installs a repository build mid-session on Appium Server, lifting the install-before-session rule there), `clear_web_cache` (`hybridClearCache`, Appium Server only), `version` (the installed version of the app on this phone: Android `dumpsys package`, iOS `mobile: listApps` on Appium Server, user and system apps, so Apple's own apps too). Grid limits: query_state/current are foreground-only (Android) or unavailable (iOS), deep_link best-effort; background / is_installed / install are Appium Server only. On iOS, `deep_link` with `packageName: "com.apple.mobilesafari"` opens a web URL straight in Safari; when naming the app fails, the link is opened again without it and the answer says iOS chose the app. Below iOS 16.4 the driver opens no URL at all (neither form): the answer says so and names the way round (Safari, or a newer iPhone). The driver accepts a deep link before anything opens, so the answer names the app in front afterwards (and says plainly when it is not the app asked for); check the screen before relying on it. `permissions` (Android, Appium Server): lists the app's requested / granted / denied runtime permissions; `permissionAction: grant|revoke` with `permissions` changes them first. Only permissions the app declares can change, and revoking one makes Android kill the app. | Any |
| `device_control` | Device-level actions: orientation get/set, clipboard get/set, geolocation set/reset (reset works on the Grid too), alerts (`get_alert` — text plus, on iOS, the button labels; `accept_alert` / `dismiss_alert`, on iOS with `buttonLabel` to press a specific button), file push/pull, `device_info` (one call: model, OS/API level, locale, time zone, battery, screen size and scale, system bars, lock state, light/dark appearance; battery carries `percent` and `stateName` next to the platform's raw 0–1 `level` and numeric `state`), `set_appearance` (`style` dark\|light — iOS appearance or Android night mode; the response reports what the device actually shows, since some Android phones ignore the switch), `accessibility_audit` (iOS: XCTest's built-in audit of the current screen — type and description per finding; Android: use `includeAxeScan`), `shell` (Android, Appium Server: an adb shell `command`, about 0.5 s each — `getprop`, `dumpsys <service>`, `settings get/list`, `pm list/path/dump`, `cmd package list`, `wm size/density`, `ls`, `cat`, `df`, `ps` run directly; anything else, or any command with shell operators, returns a preview until `confirmChange: true`, because cloud devices are shared; `logcat` and a bare `dumpsys` are refused with the better route; output capped at 20,000 characters). Grid limits: alerts, device_info, set_appearance, accessibility_audit and shell are Appium Server only. | Any |
| `mock_authentication` | Pre-stage a mock biometric answer (Touch ID / Face ID / fingerprint) for the next auth dialog — `reply`: `success` / `failed` / `cancel` / `clear` (remove the mock after the test); optional `delay` ms (minimum 1 — the platform rejects 0). Call it BEFORE the action that triggers the prompt. Requires an instrumented app (uploaded with instrument=true, or `digitalai:instrumentApp` on the session) — otherwise the platform answers "application is not instrumented"; does not work for system apps or third-party auth libraries. The build must have been uploaded with `touchId: true` (both platforms); the application record does not show that option, so the answer says what to do if the system prompt still appears. | Any |
| `webview_context` | Hybrid apps: `list` the WebDriver contexts (waits `waitMs` for a WEBVIEW to register — one exists only while a screen with debuggable web content is in front), `switch` into the first WEBVIEW (or `name`), `native` to return. Inside a webview `find_elements` takes `css selector` (and xpath over the HTML), `get_element_tree` returns the HTML, tap/type act on the web elements. Always switch back before native taps and before stopping. Appium Server; the Grid lists NATIVE_APP only. A release build usually exposes no webview (Android needs `WebView.setWebContentsDebuggingEnabled(true)`; iOS 16.4+ `WKWebView.isInspectable`). When a web view is on screen in the native tree but no WEBVIEW is listed, the response says so instead of "no web content". An iOS session started without `app` (app opened later with `launch_app`) asks for every app's webviews (`additionalWebviewBundleIds`, Appium Server projects). Chrome on Android exposes `WEBVIEW_chrome`; attaching can take about 25 s, and finds on heavy pages 20 s or more. | Any |
| `get_device_log` | Read the device log of the LIVE session — Android `logcat` (also `bugreport`, `server`), iOS `syslog` (also `crashlog`, `performance`, `safariConsole`, `safariNetwork`) — to diagnose a crash, ANR or permission denial without downloading the report. `contains` filters first (logs run to thousands of lines), `tail` cuts the end (default 200). Works on the Grid too (`logcat`). | Any |
| `session_capture` | Record part of a live session into the file repository: `har` (HTTP traffic, `startHarRecording` → `stopHarRecording`; the file is a ZIP holding `har.json`) or `device_log` (logcat/syslog for exactly the start→stop window). `stop` returns the repository file id and size for `download_repository_file`. With NV tunneling on for the device, the HAR holds no entries; such a result is flagged. Works on the Grid too. | Any |
| `network_control` | `get` / `set` wifi, mobile_data, airplane_mode or bluetooth (set is Android-only; the response is the read-back, which can lag a toggle), or `set_conditions` to apply an NV profile to the device's traffic without recording a transaction (`durationMs` 0 = until changed; needs an ONLINE tunneled NV server and a Project Admin or Cloud Admin key). | Any |
| `inject_camera_image` | Camera image injection: the next capture in the app returns the given `.jpg`/`.png` (`cloud:<repository uniqueName>` or an http(s) URL) — cheque deposit, document/QR scan, profile-photo flows. Requires an instrumented build (`instrument=true` at upload or `digitalai:instrumentApp`); the extension and scheme are validated before the call, and a URL the platform cannot fetch is reported as such. The build must also have been uploaded with `camera: true`: when the session started from a repository build whose record says `cameraSupport` false, the answer is a warning that the capture will be the real camera; when the build is not known, the answer says what to check. | Any |
| `list_inspection_sessions` | List all active inspection sessions in the current server process. | Any |
| `cleanup_inspection_sessions` | Delete all test reports created by abandoned inspection sessions (scoped to the project each session was created under). Requires `confirmDeletion: true`. | Cloud Admin † |

> † Cloud Admin can always delete. Project Admins and Project Users can delete only when the project's `allowUsersDeleteTests` setting is on (it is off by default). A Project Admin is refused up front when the setting is off, with a message asking a Cloud Admin to enable it; a Project User cannot read the setting, so the platform answers with its own 403. See [Limitations](limitations.md#16-deleting-test-reports-depends-on-a-per-project-setting).

**Typical workflow:**

```
list_applications(nameContains="MyApp")
# → show the user the found version (buildVersion / releaseVersion) and ask:
#   "Is this the build you want to test, or do you have a newer one?"
# → WAIT for confirmation before continuing
# → if not found or a newer build is needed:
get_application_upload_command(localFilePath, localPlatform)  → curl/PowerShell command for the user to run locally
# (share the command, wait for the user to confirm upload succeeded, re-run list_applications)

list_applications(nameContains="MyApp")             → confirmed appId
get_application_info(appId)                         → packageName + mainActivity
find_available_device(os="Android")                 → healthy device (region preference automatic)
install_application(appId, deviceId)                → BEFORE the session; install fails on reserved devices
start_inspection_session(region="US2")              → handle + viewUrl (share with the operator — watch-only)
launch_app(handle, packageName, mainActivity)       → foreground the app
take_inspection_screenshot(handle="A1B2C3D4")       → AI sees the current screen
get_element_tree(handle="A1B2C3D4")                 → discover element resource-ids
find_elements(handle="A1B2C3D4", strategy="id", selector="com.example:id/login")
scroll_to_element(...)                              → find content below the fold
tap_element / type_into_element / press_key(ENTER) / long_press / swipe_screen / press_back
take_inspection_screenshot(handle="A1B2C3D4")       → verify result
stop_inspection_session(handle="A1B2C3D4")          → release device + delete probe report
get_test_boilerplate(...)                           → generate the framework structure; write the steps from the discovered IDs
validate_test_script(...)                           → fails until every placeholder step is replaced
```

**Notes:**
- Android and iOS (`platform: "ios"`), on both Appium Grid (JWP) and Appium Server (W3C/OSS) projects — the session request carries both capability formats and each gesture/launch command auto-detects protocol and platform per session.
- iOS specifics: locate elements by `name`/`label`/`value` (`accessibility id`, `name`, or xpath like `//*[@label='...']`); launch apps by bundle ID (no activity); `press_back` taps the nav-bar back button; clear-app-data and Grid-device clipboard are unavailable.
- Session reports are created in the Digital.ai reporter automatically. `stop_inspection_session` deletes them. If the MCP server restarts before you call stop, run `cleanup_inspection_sessions` to delete orphaned reports.
- The session connects to `{BASE_URL}/wd/hub` — the same Grid endpoint used by all Appium tests.
- `viewUrl` in the start response is a read-only browser URL — share it with the user so they can watch the session live. Do NOT offer or open the debug URL (`/3`) — the device is already reserved by the WebDriver session and a second interactive connection will conflict and error. Do not share `cloudViewLink` (the Mobile Studio link) either — a second connection to the same device conflicts and errors.
- The `collaborative_test_creation` prompt packages this entire flow as a guided, narrated workflow.

[↑ Back to top](#tool-reference)

### Web Inspection Sessions

9 tools for AI-driven interactive browser test building via the Digital.ai Selenium Grid. A browser inspection session opens a live W3C WebDriver connection to a cloud browser (Chrome, Firefox, Microsoft Edge, Safari, or Opera), letting the AI agent navigate pages, extract the rendered DOM (including React/Angular/Vue Shadow DOM), verify element selectors, and generate browser-neutral Selenium test scripts.

**No live view URL.** Unlike mobile sessions, browser sessions have no passive viewer — `take_inspection_screenshot` relays the page state to the user at each step instead.

| Tool | What it does | Admin Required? |
|---|---|---|
| `start_browser_inspection_session` | Open a browser on the Digital.ai Selenium Grid. Prompts for browser choice if `inspectionBrowser` is omitted — always call `list_available_browsers` first. `inspectionBrowser` takes the names `list_available_browsers` returns — `chrome`, `firefox`, `MicrosoftEdge`, `safari`, `opera` — with case-insensitive aliases such as `Chrome` / `edge` normalised. Returns a session handle. Returns JSON by default (`handle`, `browserName`, `browserVersion`, `reportUrl`). `reportName` names the session's report. `acceptInsecureCerts: true` opens sites with a self-signed, expired or untrusted-CA certificate (the W3C capability; works on Chrome, Firefox, Edge and Safari; not confirmed on Opera). On `chrome`, `MicrosoftEdge`, `firefox` and `opera` the session also captures console messages, uncaught JavaScript errors and failed requests for `get_browser_log` (WebDriver BiDi; `captureBrowserLog: false` turns it off; `browserLog` in the result says whether it is on). Safari sessions have no capture. **Mobile web:** `mobilePlatform: "android"` opens Chrome on a cloud phone, `"ios"` opens Safari (`inspectionBrowser` not needed; optional `deviceQuery`, `region`). Allocating a phone takes about 25–55 s; the result adds `device`, `mobileStudioUrl` (live view) and `protocol`. Every browser tool works the same, on Appium Server and Appium Grid projects. No browser-log capture on phones, and `acceptInsecureCerts` has no effect on iOS Safari. Idle limit: a desktop browser session ends after 5 minutes without a command (platform limit); a phone session after `idleTimeoutSeconds` (default 300). The result's `idleTimeoutNote` says which. | Any |
| `stop_browser_inspection_session` | Close the browser and delete the probe report (when your role may delete reports — see † below; otherwise the report is kept). `keepReport: true` preserves the session video for retrieval via `download_test_attachments`. Always call when done. | Any |
| `navigate_to` | Navigate to a URL. Waits for `document.readyState === "complete"` (up to 30 s). A certificate warning (Firefox's `insecure certificate` error, or the "Privacy error" / "This Connection Is Not Private" page in Chrome, Edge and Safari) is reported as an error that points to `acceptInsecureCerts`. With browser log capture on, a page that itself answers an HTTP error (404, 500…) is reported as a warning naming the status; failed sub-resources are not. | Any |
| `get_page_dom` | Extract interactive elements from the rendered DOM on every page; when shadow roots are present (React/Angular/Vue, Web Components) the walker also descends into them, up to 3 levels deep (`hasShadowDom: true`). Returns element tags, IDs, names, data-testid, aria-label, role, text, and hrefs. Decorative SVG content and `aria-hidden` subtrees are skipped unless the element itself is actionable (role, onclick, or a focusable tabindex). `shadowMode: "never"` returns only the rendered HTML (fastest); `includeRawHtml: true` adds the full HTML. | Any |
| `browser_action` | Browser navigation: `back`, `forward`, `refresh`, or `get_current_url`. | Any |
| `find_web_elements` | Find elements by CSS selector, XPath, id, name, link text, partial link text, or tag name. CSS is the recommended strategy for web: `"#email"`, `"[data-testid='submit']"`, `"input[name='email']"`. Returns element IDs for use with `tap_element` / `type_into_element`, each with its `tag`, `id`, `class`, visible `text` and `bounds`. | Any |
| `get_browser_log` | What a browser session captured since it started or since the last `clear`: console messages, uncaught JavaScript errors (with script location), and failed requests (HTTP 4xx/5xx, fetch errors). Successful requests are counted, not listed. Filter with `kind` (`console` / `network` / `all`) and `errorsOnly`; `clear: true` empties the buffer after reading, so a call before an action shows only what that action caused. Keeps the newest 500 entries. Chrome, Edge, Firefox and Opera sessions; not Safari. | Any |
| `list_browser_inspection_sessions` | List all active browser inspection sessions in the current server process. | Any |
| `cleanup_browser_inspection_sessions` | Delete probe reports from abandoned browser sessions. Requires `confirmDeletion: true`. | Cloud Admin † |

> † Cloud Admin can always delete; Project Admins and Project Users only when the project's `allowUsersDeleteTests` setting is on. See the note under [Mobile Inspection Sessions](#mobile-inspection-sessions) and [limitation 16](limitations.md#16-deleting-test-reports-depends-on-a-per-project-setting).

> **Shared tools** — these mobile-inspection tools also work for browser session handles: `take_inspection_screenshot`, `tap_element`, `type_into_element`, `clear_element`, `scroll_to_element`, `find_elements` (prefer `find_web_elements` for the CSS-oriented description).

**Typical workflow:**

```
list_available_browsers()                            → show options; ask user which browser
start_browser_inspection_session(inspectionBrowser="Chrome")
                                                     → handle (NO live view URL)
navigate_to(handle, "https://our-app.com/login")
take_inspection_screenshot(handle)                   → relay to user: "does this look right?"
get_page_dom(handle)                                 → extract elements (shadow DOM auto-detected)
find_web_elements(handle, "css selector", "#email")  → verify selector returns a result
type_into_element(handle, elementId, "test@example.com")
take_inspection_screenshot(handle)                   → confirm before submitting
tap_element(handle, submitButtonId)
take_inspection_screenshot(handle)                   → confirm redirect
stop_browser_inspection_session(handle)
get_web_test_boilerplate(language="java-junit5", confirmedByUser=true)
                                                     → browser-neutral Selenium structure in the framework
                                                       the user chose; write the steps from the verified selectors
```

**Notes:**
- Generated test scripts are browser-neutral by default — `RemoteWebDriver` with `browserName` from a `BROWSER` environment variable. Pass `targetBrowser` to `get_web_test_boilerplate` for browser-specific code (ChromeOptions, FirefoxOptions, etc.).
- Shadow DOM detection is automatic (`shadowMode: "auto"`). When detected, the shadow DOM walker extracts elements from inside Web Components up to 3 levels deep. The generated script includes a `shadowQuery()` helper.
- The `collaborative_web_test_creation` prompt packages this entire flow as a guided, narrated workflow with mandatory screenshot checkpoints.

[↑ Back to top](#tool-reference)

### Remote Debug

| Tool | What it does | Admin Required? |
|---|---|---|
| `get_remote_debug_command` | Generate a ready-to-run `start-rdb.ps1` (Windows) or `start-rdb.sh` (macOS) script that connects a cloud Android or iOS device as if it were attached locally (ADB on Android, usbmuxd on iOS). The script holds no access key: it reads `DIGITAL_AI_ACCESS_KEY` from the terminal, else from a `.env` file beside it, else from the keychain entry `setup` saved for the active profile. On macOS, without `rdbPath`, the script finds rdb in `~/tools/rdb/SeeTestRemoteDebugging`, in `/Applications/SeeTestRemoteDebugging` (Digital.ai's Mac installer) or on PATH, and names `rdbPath` when it is in none of them. Install the app first — `install_application` fails while a device is reserved via rdb. Also useful for device diagnostics (ping, nslookup, dumpsys) before NV-dependent tests. With a project-level key, pass the device's serial or UDID as `serialNumber` (see note ¹). | Any¹ |

> ¹ Callable with any access level. With a project-level key, if rdb fails with `"validation error / Failed to reserve device"`, pass the device's real serial (Android) or UDID (iOS) yourself as `serialNumber` (read it from Mobile Studio or `list_devices`), or ask your Cloud Admin to generate the script. If you also hold a Cloud Admin profile: `switch_environment("cloud admin")` (or the profile's name) → `get_remote_debug_command` → switch back.

**rdb connects the cloud device as a locally attached ADB/USB device.** Once the tunnel is running, the device is visible to Android Studio, Xcode and command-line ADB — without any reconfiguration. This makes rdb useful for two distinct workflows:

**1. Test script development** — discover element selectors before writing code:

```
list_applications(nameContains="MyApp")
# → show the user the found version (buildVersion / releaseVersion) and ask:
#   "Is this the build you want to test, or do you have a newer one?"
# → WAIT for confirmation before continuing
# → if a newer build is needed:
get_application_upload_command(localFilePath, localPlatform)  # generate curl/PowerShell command for the user
# (share the command, wait for the user to confirm upload succeeded, re-run list_applications)

install_application(appId, deviceId)          # install while device is Available
get_remote_debug_command(serialNumber, ...)   # device is now reserved
adb shell am start -n <package>/<activity>    # launch the app
open_mobile_studio(...)                       # OR: use UI Inspector in the browser
adb shell uiautomator dump ...                # OR: dump element hierarchy via ADB
get_test_boilerplate(appId, region, ...)      # generate the framework structure; write the steps from the discovered IDs
```

> `install_application` fails while a device is reserved via rdb — install first, then connect.

**2. Device health diagnostics** — verify device state before committing to a test run:

```bash
adb shell ping -c 3 8.8.8.8                  # internet connectivity
adb shell nslookup google.com                # DNS resolution
adb shell dumpsys activity activities | grep topResumedActivity   # foreground activity
adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS  # dismiss overlays
```

Network checks are especially important before NV-dependent tests (`startPerformanceTransaction`): a device without working DNS can stop the app when network throttling starts, and the test then fails with `NoSuchElementException`.

> **Android 15 note:** `adb shell uiautomator dump` exits silently on Android 15+ Samsung devices. Use `open_mobile_studio` (the platform's UI Inspector) instead — it requires no local tooling and is unaffected by this OS restriction.

[↑ Back to top](#tool-reference)

## Creating Tests

README: [Creating Tests](../README.md#creating-tests).

### Boilerplate Generation

| Tool | What it does | Admin Required? |
|---|---|---|
| `get_test_boilerplate` | With `mapId` (tests from an app map): one test per flow you accepted, in the framework you chose, with steps from the locators the exploration verified (no placeholder): the login and form data come from environment variables named in the answer (`APP_TEST_USER`, `APP_TEST_PASSWORD`, `TEST_DATA_<FIELD>`; a drop-down keeps the value it shows unless its variable names an option, and a field whose caption says optional is typed only when its variable is set; a value that is not one of its options fails naming the field, the value and the options, and `.env.example` lists the options), each test starts from a fresh session, and every run carries the report key `digitalai:explorationRun` plus its flow (`explorationFlow`) so `app_map_flows` lists the results. The tests run on the build the exploration mapped (`digitalai:appReleaseVersion` / `appBuildVersion`), the reports are named after the app, and a form flow checks its result only against a text the user names in `TEST_EXPECT_<FLOW>` (never an amount, a balance, a date or a greeting with a name); until then the test says the result is not checked. The map itself is kept with the tests only on request (a map runs from tens to hundreds of KB): with `mapOutputDir` (the full path of the project folder) the server writes `exploration/<mapId>.json` there itself, so nothing needs copying; with `includeMap: true` alone it writes the file in its own data folder and names the path (a server in a Docker container cannot reach the project folder and sends the map in the answer). `explorationFile` instead of `mapId` regenerates or extends the tests from a map file, in the project or by its full path elsewhere. On Android, when the mapped build is known to need a newer Android version (learned from a failed install), the device query asks for that version or newer unless `osVersion` or `minOsVersion` is passed. Appium Server and Appium Grid projects (the Grid gets the Grid templates' clients). The access key decides the project a test runs in, so each Java, Python and Node.js test first checks that its session is in the kind of project it was written for (Appium Grid or Appium Server) and stops at once, naming `DIGITAL_AI_ACCESS_KEY`, when it is not. **Intent:** each test opens with its use case (what the user said the flow is for, recorded with `app_map_flows accept` + `purposes`; else one derived from the flow), where it starts and its expected outcome, in the language's own documentation place (Javadoc, docstring, JSDoc, Robot `[Documentation]`); every step carries a comment saying what it does and what should happen (`Tap "Bill Pay" -> expect: the Bill Pay screen`); and with reporting on, each phase (log in, go to, fill in, submit, check the result) is its own steps group in the platform report, so a failed run names the phase that broke. When an app change breaks a step, it is repaired from that intent. Otherwise: generate the framework structure of an Appium test project for your Android or iOS app (`java-junit5`, `java-testng`, `python`, `nodejs`, and `robot` — Robot Framework + AppiumLibrary, Appium Server projects only): build and dependency files, capabilities and session setup for Appium Server or Appium Grid, explicit waits, status reporting, credentials from `DIGITAL_AI_ACCESS_KEY`, parallel notes and optional page objects. The app's flow is a marked placeholder block with a fail guard; `validate_test_script` fails until it is filled with steps built from selectors captured in a live inspection. The result says `runnable: false` and `appUnderTest: {kind: customer \| unspecified \| demo}`. **Framework choice:** the user picks the language, once per project. A first call without `language` (or with one but without `confirmedByUser: true`) returns the project analysis (build files and test frameworks in the client's workspace folder when the server can read it, otherwise the cloud project) and a recommendation, with no code; where the client supports MCP elicitation the server asks the user directly with a choice form. Call again with `language` + `confirmedByUser: true`: the choice is saved per project (`test-frameworks.json` in the server's settings folder next to the credential store; `MCP_DATA_DIR` or `MCP_FRAMEWORK_CHOICE_DIR` moves it) and reused; a call that ends in an error and returns no files saves nothing. A different framework next to an existing one needs `newFramework: true`; when the project already has the chosen framework, no build file is returned (the build files come back as `referenceFiles`). `MCP_FRAMEWORK_CHOICE=trust-caller` uses the passed language without asking (CI and headless runs with no user). A choice form nobody answers is waited for once (`MCP_FORM_TIMEOUT_MS`, default 2 minutes), and the answer says so; that client (by name and version) is then not shown the form again for 7 days, and its calls answer at once with the recommendation and the reason, so the agent asks the user in chat. An answered form ends that. **The app:** `appId`, `packageName` (+ `mainActivity`) or `bundleIdentifier`. An app that cannot be found is an error, never a fallback to another app; with no app the structure has `<your app package …>` placeholders and a note to ask which app; a missing main activity becomes a `<your main activity …>` placeholder. **Demo:** `demo: true` (or naming the ExperiBank package, bundle id or app id) returns the runnable ExperiBank sample-app test, only for a user who wants to try the platform on that app. A few ExperiBank builds in the repository are not the standard sample (a custom build with other element ids, and iOS builds that close at Send Payment); the demo test skips them and installs the newest standard build, and the answer says which. Naming one of them (`appId`, or its versions) uses it. `confirmSelectorsVerified` is accepted for older callers and changes nothing. Optional capabilities: `appiumVersion` (Appium Server version; an unavailable one fails the session with the platform's list), `newSessionWaitTimeout` (seconds to wait for a free matching device, then fail with "No available device matching the query" instead of waiting indefinitely), `reportKeys` (custom report columns, e.g. a run id — find the runs later with a `list_test_reports` filter). `deviceCategory`: `PHONE` (default), `TABLET` or `FOLDABLE`. Session options (Appium Server projects): `appReset` (`reinstall` default / `keep-data`), `deviceLanguage` (e.g. `en_US`), `autoAcceptAlerts` (iOS, opt-in) and `platformOptions` (`releaseDevice`, `reservationDuration`, `devicePool`, `commandScreenshot`, `dontGoHomeOnQuit`) — see [Session options](#session-options-in-generated-tests). By default (`reportStatus`) the steps are wrapped so the platform report shows the real outcome — a failed assertion is reported Failed with its message (without it, the status reflects WebDriver errors only) — and grouped in a named steps group on both server modes. Selectors for the steps come from a live inspection, or from another verified source (rdb/UIAutomator dump, `open_mobile_studio` including its iOS Test Recorder, or authoritative app source). Options: `structure` (`flat` default, or `page-objects` — one class per screen with a per-platform locator chooser, Java on Appium Server and Node.js), `region`, `includePerformanceTransactions`, `includeAxeScan` (Deque Axe DevTools scan; pins Appium Server 2.16.2 — Axe is unavailable on ≥3.3.0), `automotiveProjection` (Appium Server projects; Android Auto / CarPlay projection and a head-unit screenshot step), `orchestration` (Test Orchestrator, default on for Java on Appium Server), `osVersion` (pins the deviceQuery to that one major OS version, e.g. `"15"` → `@version>='15.0' and @version<'16.0'`: for reproducing on a version), `minOsVersion` (that version or newer with no upper bound, e.g. `"15"` → `@version>='15.0'`: for an app that needs a minimum Android or iOS; not together with `osVersion`). With `appId` the test installs exactly that build (release and build version pinned); an app that is not in the repository is launched from the copy already on the phone (`appPackage` / `bundleId`, `noReset`). See [Creating Tests](../README.md#creating-tests). The generated files contain no access key: they read `DIGITAL_AI_ACCESS_KEY` and stop with a clear message if it is unset (`credentialSetup` in the result gives the shell, PowerShell and CI steps; a key-free `.env.example` is included). The same applies to `get_web_test_boilerplate`. | Any |
| `get_web_test_boilerplate` | Generate the framework structure of a Selenium WebDriver test for web browser automation (`java-junit5`, `java-testng`, `python`, `nodejs`, or `robot` — Robot Framework + SeleniumLibrary; no `shadowQuery()` helper and no Opera), in the framework the user chose: the same once-per-project choice as `get_test_boilerplate` (`language` + `confirmedByUser`, `newFramework`), with no default. The page's steps are placeholders, filled from selectors verified in a browser inspection session; the structure is always returned, with or without `url` (`confirmSelectorsVerified` changes nothing). The report is named from the test name and shows the real outcome (Passed / Failed with the error). Browser-neutral by default (reads `BROWSER` env var at runtime — `chrome` / `firefox` / `MicrosoftEdge` / `safari` / `opera` without code changes). Pass `targetBrowser` (same names; `edge` is accepted for `MicrosoftEdge`) for browser-specific setup (ChromeOptions etc.); the script then names that browser and no longer reads `BROWSER` (Robot: `robot --variable BROWSER:<name>` still overrides it). Pass `shadowDomSupport: "always"` to include a `shadowQuery()` helper for Web Components. Java and Python steps go through an explicit-wait `find()` helper (no implicit wait) and pin Selenium 4.51; TestNG opens one session per test method. Pass `acceptInsecureCerts: true` for a site with a self-signed, expired or untrusted-CA certificate (staging/dev); it adds the W3C capability in every language. `language: "playwright"` generates a Playwright Test project (`playwright.config.js`, a spec, `package.json` with @playwright/test 1.65.0) that drives Chrome or Edge on the Digital.ai Selenium agent (an **experimental** platform feature) — `npx playwright test` with no local browser; the config reads `DIGITAL_AI_ACCESS_KEY` (required), `DIGITAL_AI_CLOUD_URL` and `BROWSER`. The cloud report has one record per browser session and does not reflect each test's result; use the Playwright report for test outcomes. For firefox/webkit use `execute_playwright_run`. | Any |
| `install_test_orchestrator_agent` | Download the Digital.ai Test Orchestrator agent on demand, verify its SHA-256, and install it into a generated project at `lib/smart-agent.jar`. Under the npm install it writes the file directly; under Docker it returns a bash/PowerShell download command that verifies the file and deletes it on a mismatch. Source: the pinned sample-repository download, or `TEST_ORCHESTRATOR_JAR_URL` + `TEST_ORCHESTRATOR_JAR_SHA256` when configured. If the download fails, the response explains how to install it manually. See [Test Orchestrator](../README.md#test-orchestrator-default-for-java-on-appium-server). | Any |
| `validate_test_script` | Takes one script (`scriptContent`) or a whole project in one call (`files: [{ fileName, content }]`, one verdict per file plus an overall one). Delivery backstop that scans any test script (generated or hand-written) for unreplaced `<…>` placeholder selectors, CSS placeholder selectors (`#YOUR_SELECTOR`, `.your-class`, etc.), the scaffold fail-guard, a scaffold whose fail-guard was removed without any real step being written ("scaffold with no steps": the example comments are still there and no code line locates an element), placeholder credentials, known fabricated resource IDs, and ExperiBank sample-app code in a test of another app (high severity). Placeholders that appear only in comment lines are ignored, so a filled-in test that kept the example comments passes; ordinary code in a customer test (`raise NotImplementedError`, HTML markup inside strings) is not failed, and `home_container`, an id that is often made up but also exists in real apps, is only a warning. Returns `isError` with a `fail` verdict when any high-severity pattern is found — a non-functional test cannot be delivered as finished. It also **warns** (never blocks) on flakiness patterns: fixed sleeps, index-based XPath (`//tag[1]`, `(//tag)[2]`), a static or suite-level shared driver, implicit and explicit waits mixed, iOS `//*[@name=…]` XPath where `accessibility id` is the same match, and client APIs removed from the current Appium clients (`TouchAction`, `MobileBy`, `AndroidElement`, `desired_capabilities`… — correct only for Appium Grid projects pinned to java-client 7 / Appium-Python-Client 2.2). It also warns on **intent**: a test that does not state its use case and expected outcome (Javadoc / JSDoc / docstring / Robot `[Documentation]`, or a comment naming them), action steps in a test without a comment, and the scaffold's `Use case: <…>` lines left unfilled. | Any |

#### Locators and waits in generated tests

Every template routes each step through an explicit-wait helper — `find()` in Java/Python/Node, `Wait And Click` / `Wait And Input` in Robot — that polls up to 20 s for the element (visibility on Appium Server; presence on the Grid, whose JSON Wire sessions return raw element dicts). There is no implicit wait; adding one makes every miss wait both timeouts. Locator ladder, from the attributes `get_element_tree` / `find_elements` actually show:

| Platform | 1st | 2nd | Last | Never |
|---|---|---|---|---|
| Android | resource-id (`By.id`, `id=`) | accessibility id (= `content-desc`) | attribute XPath (`//*[@text='…']`) | positional XPath (`[1]`), sleeps |
| iOS | accessibility id (= the `name` attribute: identifier, else label — the same match as `//*[@name='…']` without the tree walk; `AppiumBy.accessibilityId`, `AppiumBy.ACCESSIBILITY_ID`, `$('~name')`, `accessibility_id=`; works on the Grid too) | `-ios predicate string` on type/label (Appium Server only; the Grid rejects it, as it does `-ios class chain`) | attribute XPath (`//*[@label='…']`) | positional XPath, sleeps |

An app without accessibility identifiers still has names on iOS (the label) and `text` / `content-desc` on Android — the ladder just lands lower. The Java Grid templates spell the strategy `MobileBy.AccessibilityId` (java-client 7.x); Appium Server templates use `AppiumBy`.

With `structure: "page-objects"` the helpers move into a base screen class (`screens/BaseScreen.java` in a `screens` package / `test/screenobjects/AppScreen.js`) that also chooses each locator per platform at runtime, so one screen class serves the Android and the iOS build; screens return the next screen and the test reads as the user flow. For a real app the screen class is a placeholder with `<…>` locators that `validate_test_script` flags until they are replaced from a live inspection.

#### Session options in generated tests

These options apply to Appium Server projects; on an Appium Grid project they are ignored with a note in `capabilityNotes`.

| Option | What it sets | What to know |
|---|---|---|
| `appReset: "reinstall"` (default) | the template's `app: cloud:…` capability | The platform uninstalls and reinstalls the app at **every** session start (with or without `noReset`), so every test starts with clean app data. `fullReset` is forced to false by the platform; there is no separate clear-data mode. |
| `appReset: "keep-data"` | drops the `app` capability; `appium:noReset: true` | Launches the app already installed on the device by package / bundle id, so a login or settings from the previous test survive. Install it on the pool first (`install_application`, or one `reinstall` run) — otherwise the start fails with "Activity name … doesn't exist or cannot be launched". |
| `deviceLanguage: "en_US"` | `appium:language` + `appium:locale` (Android `US`, iOS `en_US`) | iOS: the app under test runs in that language for this session only. **Android: the whole device changes and stays changed after the test** — pin the language you expect (usually `en_US`) so a phone someone left in another language doesn't break text locators, and pin it back after a localisation run. |
| `appLanguage: "fr_FR"` | `digitalai:appLanguage` = `fr-FR` (report column `appLanguage`); iOS adds `appium:language` + `appium:locale` | Runs the APP in that language while the device keeps its own. **Android 13 or later:** the test sets the app's own language through the shell (`cmd locale set-app-locales`), restarts the app, runs the steps and clears the setting in a `finally`; the device query asks for Android 13+ unless an OS version is given. Not with Robot Framework on Android, not with `deviceLanguage` on iOS. The language coverage report counts these runs at the app layer. |
| `autoAcceptAlerts: true` | `appium:autoAcceptAlerts` (iOS) | Opt-in: every native alert (permission prompts, JavaScript alerts) is accepted as it appears — it also hides alerts a test should check. Android templates already set `autoDismissAlerts` and `autoGrantPermissions`. |
| `platformOptions` | `digitalai:releaseDevice`, `reservationDuration` (minutes), `devicePool` (`shared` / `dedicated` / `any`), `commandScreenshot`, `dontGoHomeOnQuit` | All five are accepted and echoed back by the platform. `releaseDevice: false` keeps the shared device "In Use" by you after `quit()` for the next test in a sequence — end the sequence with a test that sets it `true`, or call `release_device`. |

#### Moving a test from Appium Grid to Appium Server

| Concern | Appium Grid (JSON Wire) | Appium Server (W3C) |
|---|---|---|
| iOS element type | `class` attribute | `type` attribute (`class` → 500) |
| iOS geometry | `bounds` attribute is empty — use `/location` + `/size` | `GET /element/{id}/rect`; coordinates in logical points, not pixels |
| Android attributes | `resource-id`, `content-desc`, `text`, `bounds` (hyphenated names) | the same names |
| Found elements | raw `{"ELEMENT": "…"}` dicts — no `is_displayed()` (presence waits) | W3C element references (visibility waits) |
| Locators | id, accessibility id, XPath, class name | adds `-ios predicate string`, `-ios class chain`, `-android uiautomator` (UiSelector: deprecated upstream and will eventually stop working; prefer XPath in new tests) |
| `mobile:` commands | refused ("missing 'client.' prefix") — only `seetest:client.*` and some legacy `/appium/device/*` routes | supported (`mobile: scrollGesture`, `pressKey`, `deepLink`, …) |
| 0-argument `seetest:client` commands | inline form only: `seetest:client.stopStepsGroup()` | either form |
| Alerts | every alert route answers 501 — tap the dialog's buttons | `/alert/accept`, `mobile: alert` |
| Session request | needs legacy `desiredCapabilities` (pinned clients: java-client 7.6.0, Appium-Python-Client 2.2.0, wdio 7.40) | W3C `capabilities`; current clients (java-client 11, Python client 6, wdio 9) |

#### Android toasts, splash activities and iOS web links

- **Toasts** — find `//android.widget.Toast[contains(@text,'<part of the message>')]` straight after the action that shows it. The text check must be in the locator: the toast element goes stale at once (reading its text afterwards fails), and the toast is gone within a few seconds.
- **Splash / intermediate activities** — when the app shows another activity before the one Appium waits for, add `appWaitActivity` (the real activity, a comma list, or `"*"`). A wrong value fails the session start with "The Appium server failed to respond" / "Could not forward request".
- **Opening a web URL on iOS** — `app_control deep_link` with `packageName: "com.apple.mobilesafari"` opens it straight in Safari, with no "Open in…?" prompt and no address-bar typing.

#### Digital.ai capabilities reference (`digitalai:*`)

All vendor capabilities carry the `digitalai:` prefix on Appium Server (W3C) sessions; Appium Grid also accepts the `experitest:` spelling (`experitest:accesskey`, `experitest:testName`). WebdriverIO projects may nest them as `'digitalai:options': { … }` (the first-party starter does); the generated configs use flat keys — both work.

| Capability | Type / values | Default | Set by | Notes |
|---|---|---|---|---|
| `accessKey` | string | — | every template, `start_inspection_session` | The credential; read from env in Robot templates. |
| `testName` | string | "Appium Test <date>" | every template (`testName` param) | Names the report. `digitalai:reportName` is **ignored** for Appium sessions. |
| `deviceQuery` | XPath-like string ≤ 255 chars | `@os='android' and @category='PHONE'` | every template, `region` param appends `@region` | Stricter query = longer wait; prefer `@os`/`@category`/`@region` over `@name`. `@serialnumber` pins one device. |
| `appiumVersion` | one of 1.22.3, 2.15.0, 2.16.2, 2.17.1, 2.18.0, 2.19.0, 3.1.2 (platform 26.1+), 3.3.0, 3.3.1, 3.4.2, 3.5.2, 3.8.0 (26.5+), 3.8.1 (26.9+; iOS 17+ only) | the platform's default | `appiumVersion` param, Axe scan pins 2.16.2 | An unavailable version fails the session immediately with the platform's list. 3.8.1 adds the iPhone Duo drivers but needs iOS 17 or later (on iOS 15/16 the start fails with `DeviceOSVersionTooLow`) and has no Deque Axe driver; use 3.8.0 there. Setting it on a Grid project runs that script on Appium Server. |
| `newSessionWaitTimeout` | seconds | 300 | `newSessionWaitTimeout` param; inspection sessions set it 15 s under their client timeout | Fail fast with "No available device matching the query" instead of waiting. |
| `instrumentApp` | boolean | false | not emitted yet | Required for `mock_authentication` (`setAuthenticationReply`), camera image injection (`simulateCapture`) and non-instrumented-app errors. |
| `releaseDevice` | boolean | true | `platformOptions` | `false` keeps the device reserved after `quit()` for the next session. |
| `devicePool` | `shared` / `dedicated` / `any` | — | `platformOptions` | Platform 26.7+; the reporter exposes the pool actually used as `device.pool.actual`. |
| `reservationDuration` | minutes | 240 (Grid docs) | `platformOptions`, test runs | Length of the reservation a session creates. |
| `newCommandTimeout` | seconds, 60–1800 | 300 | `start_inspection_session` and `start_browser_inspection_session` with `mobilePlatform` (`idleTimeoutSeconds`, or `MCP_SESSION_IDLE_TIMEOUT_SECONDS`) | Idle limit: the session ends and the device is freed after this long without a command. Without it the platform's own, shorter idle limit applies. Desktop browser sessions are not affected: they always end after 5 minutes idle. |
| `automotiveProjection` / `instrumentCluster` | `800x480` / `1280x720` / `1920x1080`; cluster content | — | `automotiveProjection` param, `start_inspection_session` | Android Auto / CarPlay projection for the whole session (Appium Server only). |
| `commandScreenshot`, `dontGoHomeOnQuit` | boolean | false | `platformOptions` | Screenshot before/after every command; leave the device on the app's last screen. |
| `report.disable`, `installOnlyForUpdate` (needs `appVersion` / `appReleaseVersion` / `appBuildVersion`, else the start fails), `otherApps`, `appiumPlugins`, `selfHealing`, `AudioReport`, `buildVersion` / `releaseVersion` | see platform docs "Supported Capabilities" | — | not emitted yet | Pass any of them through `reportKeys`-style custom caps is **not** possible (reserved names); add them to the generated capability block by hand. |
| `<anyCustomKey>` | string | — | `reportKeys` param | Becomes a report column usable as a `list_test_reports` filter (Grid and Server). |
| **Read back from the session capabilities** | | | | `digitalai:reportTestId`, `digitalai:reportUrl` (also unprefixed `reportUrl`), `digitalai:cloudViewLink` (Mobile Studio), `digitalai:cloudDeviceName`, `digitalai:publicModel`. |

**Overridden by the platform** (documented "Overridden Appium Capabilities"): `newCommandTimeout` is forced to 0, `fullReset` to false, `usePrebuiltWDA` to true, `wdaStartupRetries` to 0, and `chromedriverPort` / `wdaLocalPort` / `mjpegServerPort` are assigned dynamically. Even so, a `newCommandTimeout` sent in the session request does set the idle limit (on Appium Server and Appium Grid, Android and iOS), although Appium Server echoes it back as 0; see the `newCommandTimeout` row above. Session start usually takes under a minute; a cold app install takes longer (up to about 90 s on iOS).

[↑ Back to top](#tool-reference)

## Running Tests

README: [Running Tests](../README.md#running-tests).

### Test Runs (Espresso / XCUITest / Maestro)

The platform schedules, runs and reports these suites itself, with no local driver: Espresso, XCUITest and Maestro through the Test Run API, Playwright Test projects through the Execution Service. Results land in the Reporter tagged `test.run.id=<id>`.

| Tool | What it does | Admin Required? |
|---|---|---|
| `execute_test_run` | Start a run (async; returns `testRunId`). App by `cloudAppId` (numeric) / `appUrl` / `appPath`; tests by `testsPath` (Maestro: required .zip with `flows/`, Android only; Espresso: the androidTest .apk; XCUITest: the runner package) or, for Espresso/XCUITest only, `testsUrl` / `cloudTestAppId`. `deviceQueries` (required), `runningType` (`fastFeedback` default / `coverage`), `maxDevices`, `retry` (0–5), `runTags`. Espresso suites that use UiAutomator need `useUIAutomator: true`. Lenient on shape: `executionType`/`runningType` accept any casing, `deviceQueries` may be a JSON string or a single query string, and numeric fields accept numeric strings. | Any |
| `get_test_run_status` | State (Starting / Running / Finished / Cancelled) and passed / failed / skipped / running / queued counts (may briefly be unknown mid-run); `waitSeconds` (≤ 50) polls until finished. A Playwright run id (UUID) reads the Execution Service instead: state (QUEUED / RUNNING / FINISHED / CANCELED), browser counts and the queue reason, and once the run has finished, passed / failed / skipped from its Reporter records. A Playwright run can show RUNNING for several minutes before its first test (container start and npm install). `logsPath` saves its logs zip | Any |
| `cancel_test_run` | Cancel the remaining tests of a run — running tests stop; not-yet-run tests are reported as skipped. Requires `confirmDeletion: true` (omit it to preview). Also cancels a Playwright run (UUID id) | Any |
| `get_test_run_command` | curl / PowerShell command that starts the run from the user's machine (for Docker installs). `localPlatform` required; embeds the access key — run once and discard. The PowerShell form needs PowerShell 6.1 or later (`psNote` says so); the curl form runs in Git Bash, WSL, macOS and Linux. | Any |
| `generate_maestro_flow` | Build a Maestro flow (YAML) from structured steps (launchApp, tapOn, inputText, assertVisible, scrollUntilVisible, …) and optionally write the bundle .zip for `execute_test_run`. Returns no flow without a live Android inspection session or `confirmSelectorsVerified: true`; rejects placeholder selectors. `assertVisible` / `assertNotVisible` take `state` (`enabled`, `checked`, `focused`, `selected`, each true or false), e.g. a disabled button | Any |
| `execute_playwright_run` | Run a Playwright Test project on the cloud (Execution Service, Microsoft's Playwright image; chromium / firefox / webkit). `projectPath` = the project folder (zipped without node_modules, reports, .git and credential files) or a .zip; `imageVersion` defaults to the project's @playwright/test version; `browsers` required without a playwright.config.*. A .zip must hold the project at its top level (`playwright.config.*` and `package.json` in the zip root) — a zip that wraps it in one folder is refused, because the platform only reads the root. A .zip that contains credential files (`.env*`, private keys, `credentials.json`, `.npmrc`) is refused too; remove them or pass the folder, which leaves them out. Returns a UUID run id for `get_test_run_status` / `cancel_test_run`; each test lands in the Reporter under `test.run.id`. Needs a Cross Browser license: a run that stays QUEUED "Waiting for licenses" has no free capacity. | Any |

[↑ Back to top](#tool-reference)

### Browsers

| Tool | What it does | Admin Required? |
|---|---|---|
| `list_available_browsers` | List available browser/OS combinations | Any |
| `start_selenium_session` | Open a Selenium browser session. `browserName` as `list_available_browsers` returns it: `chrome`, `firefox`, `MicrosoftEdge`, `safari`, `opera` (case-insensitive aliases like `Chrome` / `edge` are normalised). | Any |
| `start_manual_test_session` | Create a structured browser test | Any |

[↑ Back to top](#tool-reference)

## Results, Reports and Analysis

README: [Results, Reports and Analysis](../README.md#results-reports-and-analysis).

### Reports

Seventeen tools build finished, Digital.ai-branded HTML reports: `create_report`, one tool per ready-made report (15), and `render_report` for a report of any data. **[reports.md](reports.md)** describes each report in full: what it contains, its options and the rules the reports follow. Each `create_*_report` tool is `create_report` with one recipe, under the name people ask for.

| Tool | What it does | Admin Required? |
|---|---|---|
| `create_report` | Builds a ready-made report from live data in one call: the server fetches the data, lays it out and writes a first "What it means" for every section. `recipe` picks the report: `test-summary`, `test-trend`, `test-breakdown`, `test-reliability`, `release-readiness`, `failure-analysis`, `test-inventory`, `device-health`, `device-coverage`, `device-utilization`, `license-usage`, `usage-summary`, `performance-overview` (one per tool below). Returns highlights and a `runId`; `runId` + `whatItMeans` replaces the interpretation without fetching again. | Any (usage summary, device utilization, license usage: Cloud Admin) |
| `render_report` | A report of any data: turns a compact outline (tabs, sections, KPI cards, bar/line/stacked charts with an optional shaded window or target line, period comparisons, part-to-whole bars, meters, heatmaps, daily calendars, status tiles, timelines, tables with status pills and sparklines, findings, and a "What it means" box per section) into one branded HTML file. The AI sends the structure, numbers and interpretation instead of writing HTML, so every report follows the same design. Styles, charts and the tab script are inline, so the file works offline and can be mailed or attached; the only external request is the font, which falls back to Arial. Chart orientation follows the data (dates → columns, long or many labels → rows). An outline that is nearly right is drawn anyway: a field name such as `labels` or `data` is read as the one the block takes, a key the outline format does not know is left out, and the answer lists both under "Check". Only an outline that leaves nothing to draw is refused, with the fields that block takes. Tabs can be linked with `#p-<tab>`. | Any |
| `create_test_summary_report` | Recipe `test-summary`: pass rate against the previous period, runs per day, pass rate over time with an optional goal line, results by platform, most frequent failures (run-specific parts of test names stripped), failure classification. Reads up to `maxRecords` runs (default 10,000) and says so when the range held more. Takes `days`, `projectName`, `passRateGoal`, `compare`, `maxRecords`, `background`, `title`, `outputPath` | Any |
| `create_failure_analysis_report` | Recipe `failure-analysis`: failures by classification and device, a device × day heatmap, the most common causes. Takes `days`, `projectName`, `maxRecords`, `background`, `title`, `outputPath` | Any |
| `create_test_trend_report` | Recipe `test-trend`: runs and pass rate per day (up to 31 days), week (up to 182) or month, over up to 365 days, with results by platform and failures by classification. Days, weeks and months are local (the server's time zone): the first run of each is found by its run id and each is the platform's own count, so the report is exact for any range, where a test summary reads at most 25,000 runs. Takes `days` (default 90), `projectName`, `passRateGoal`, `where`, `title`, `outputPath` | Any |
| `create_test_breakdown_report` | Recipe `test-breakdown`: results by one or two keys (`groupBy`: platform, device, model, OS version, manufacturer, framework, browser, browser version, user, test, classification, pool, or any report key such as a custom `digitalai:<key>` column). Runs, pass rate and failures per group, every group in a table, and with two keys a failure-rate grid. Exact counts from the platform for the range, however many runs it holds; a group with fewer than 20 verdicts is listed but not ranked. Takes `groupBy` (required), `days` (default 30) or `allDates`, `projectName`, `passRateGoal`, `where`, `exactCase`, `keysAsWritten`, `title`, `outputPath` | Any |
| `create_test_reliability_report` | Recipe `test-reliability`: every test of the period sorted into passes every time, fails every time, mixed results (passed and failed in the same period) and newly failing (passed every run of the period before, fails at least half now), with recovered tests and tests that stopped running. Counts per test from the platform for both periods, so every run is counted; test names that differ only in run ids are one test; a test is judged from 3 verdicts. Takes `days` (default 7, at most 31), `projectName`, `compare` (false: no earlier period), `where`, `title`, `outputPath` | Any |
| `create_release_readiness_report` | Recipe `release-readiness`: a go/no-go view of a period, or of one build with `where`. A verdict (Ready, Ready with risks, Not ready; none under 20 verdicts) from six checks the report states in full: pass rate at or above `passRateGoal` (default 95); no test that passed every run of the period before and fails at least half now; no test without a single pass; every platform with 20 or more verdicts at the goal; no test passing between 10% and 90% of its runs; under 5% of runs without a verdict. Then the tests that stand in the way, results by platform and failures by classification. The verdict is the outcome of the checks, not a decision. The period before is counted without the `where` scope (a new build has no earlier runs of its own). Takes `days` (default 7, at most 31), `projectName`, `passRateGoal`, `where`, `title`, `outputPath` | Any |
| `create_test_inventory_report` | Recipe `test-inventory`: every test report the key can see, all dates, counted by project, user and status, with pass rate per project, top users, reporter projects that have no cloud project, and a Storage tab (report storage per project against its quota, projects over quota). Uses the platform's own counts (nothing read run by run, nothing cut off): about 20 s even for millions of reports. Takes `projectName` (one project), `title`, `outputPath` | Any (a Cloud Admin key covers every project) |
| `create_device_health_report` | Recipe `device-health`: pool status, devices by OS, status tiles (worst first), devices offline for more than a day, devices failing far more often than the pool, and, when the pool spans more than one region or agent, offline devices by region and by agent, naming an agent whose every device is down. Takes `days`, `projectName`, `maxRecords`, `background`, `title`, `outputPath` | Any |
| `create_language_coverage_report` | Recipe `language-coverage`: whether each language gets the same testing as the baseline (English unless `baselineLanguage` names another). Languages come from the columns sessions record (`language` from `appium:language` on mobile sessions, `digitalai:language` on desktop browser sessions), merged by language code. Per language: runs, pass rate, tests, tests with an accessibility scan, performance transactions (joined to their run), the layer it was set at (Android: the device; iOS: the app; desktop: the browser) and a standing: At parity (every kind of testing the baseline has at 80% of its tests or more), Partial, or Gap (a kind never ran). Runs with no recorded language are shown apart, by their device's configured default language. Takes `days` (default 30), `allDates`, `projectName`, `baselineLanguage`, `where`, `exactCase`, `keysAsWritten`, `title`, `outputPath` | Any |
| `create_device_coverage_report` | Recipe `device-coverage`: what the tests of the range ran on, against the pool. Devices with and without a run (online ones first), runs and pass rate by OS version and by model, OS versions the pool has and no test ran on, how concentrated the runs are, the most used devices. Runs are one project's (the key's own, or `projectName`); the pool is every device the key sees. Takes `days` (default 30), `projectName`, `title`, `outputPath` | Any |
| `create_device_utilization_report` | Recipe `device-utilization`: reserved hours per device against the hours the pool had, from the aggregated Devices Usage report joined with the device list. Share of the pool's hours in use, devices by hours a day, demand by model, OS version and region, most used devices, devices never reserved. Every project unless `projectName` is given; about 12 s for 30 days. Takes `days` (default 30), `projectName`, `title`, `outputPath` | Cloud Admin |
| `create_license_usage_report` | Recipe `license-usage`: the peak number of sessions open at once per license type (dedicated devices, shared devices, browsers, virtual devices) against the licensed number, with the moment of each peak; peaks per day; what the licenses are used for (the platform's session types: mobile execution, browsers, manual testing, development, virtual devices); session hours by hour of the day (UTC); use by project. Computed from every session in the platform's License Usage report, so the peaks are exact for the range. Covers every project (licenses are shared by the instance). About 10 s for 7 days, 25 s for 30. Takes `days` (default 7, at most 31), `title`, `outputPath` | Cloud Admin |
| `create_usage_summary_report` | Recipe `usage-summary`. With `projectName`: reserved hours, active users, weekly hours with the recent window shaded, top users and devices, from the Device Reservations report for that project. Without it: an overview of every project (hours by project, device and platform; users and hours by user tag up to 31 days) from the aggregated Devices Usage and Users Usage reports, in about 30 s. Takes `projectName`, `days`, `recentDays`, `background`, `title`, `outputPath` | Cloud Admin |
| `create_performance_overview_report` | Recipe `performance-overview`: performance transactions of the range. Median Speed Index, duration, CPU and memory per transaction name (ranked from 3 runs), by network profile and platform, app versions of the most-run transaction measured on two or more versions, transactions per week or month, and what the data can support (runs without a Speed Index or telemetry, names with too few runs). Speed Index is labelled SI and never turned into a duration. One list call, usually under a second. Takes `days` (default 90) or `allDates`, `projectName`, `title`, `outputPath` | Any (a project key sees its own project) |
| `create_performance_comparison_report` | Recipe `performance-comparison`: two sets of performance transactions side by side. A verdict on Speed Index (lower, higher, about the same under 5%, no clear difference when the gap between the medians is inside the run-to-run spread, too few runs under 3 a side, or not like for like), Speed Index and the other metrics as trimmed mean, median and mean per side with the change, a like-for-like check, and every run with the outliers left out (MAD on Speed Index, sides of 4+ runs). What is compared: `comparisonAxis`, else the filters that differ, else the one factor that differs in the data; platform implies model, device and OS version, device implies model. Runs with a Speed Index of 0 or no CPU and memory count as not recorded. Built on the same compute as `compare_performance_transactions`. Takes `sides` (two, baseline first: `label` plus `transactionIds` or filters as in `compare_performance_transactions`; a misspelt filter is refused), `comparisonAxis`, `metrics`, `title`, `outputPath`. `create_report` names this tool for the recipe and does not take `sides` | Any (a project key sees its own project; ids resolve across projects) |

**Scope with `where`** (test breakdown, trend, reliability and release readiness). `where` counts only runs whose report column equals the value, for example `{"framework": "Appium Server"}` or `{"digitalai:build": "412"}`; the report names the scope. The value is matched whatever its letter case (`{"browser": "chrome"}` counts runs stored as "Chrome" and "chrome"); `exactCase: true` counts only the spelling written, and the report says so. Groups in a report are always shown with spellings merged. `keysAsWritten: true` sends the `groupBy` and `where` keys exactly as written, for a custom column named like one of the plain words. A report scoped to a `user` counts mobile and web (Selenium) runs together: web runs record their user in `digitalai:user`, which is counted as well.

**Where reports appear.** In a client that shows MCP Apps views (Claude Desktop) the report is drawn inline under the tool call, with Download and Full screen buttons. The report tools name the view `ui://digital-ai-testing/report-view.html`, and the result carries the report for it in `_meta`, which the model does not see. The file is saved as well: to `outputPath`; else the report folder (`MCP_REPORT_DIR`, else the folder set with `setup reports`); else a folder the client shares (MCP roots → `digital-ai-reports/`); else a temporary file the AI copies. An AI that cannot reach the file (Claude Desktop without a folder) asks the user to add a folder or to have the report written out (`fileName` + `attach: true`). `fileName` + `outputPath` writes a report delivered in the last hour to a path, such as a folder added to the conversation. See [Where reports appear and are saved](reports.md#where-reports-appear-and-are-saved).

**Long ranges.** Every request is estimated first: the reports that read runs (test summary, failure analysis, device health) measure one reporter page; a project's usage summary uses its exact reserved hours from Devices Usage plus eight sample days, with a range; the reports built from the platform's counts use a fixed figure from live timings, since they take seconds whatever the range. When the estimate is over `MCP_REPORT_SYNC_LIMIT_MS` (45 s), the answer gives the estimate, a range that fits and the background option instead of running. `background: true` starts a job (deadline about twice the estimate, 5–60 min) and answers at once; `jobId` shows progress and time left, and `jobId` + `cancel: true` stops it. When the job is done, the next result of any tool carries a "report ready" line, and `jobId` returns the report.

**Report pointer.** Data tools that return more than a handful of records add one line to their result that points to `render_report`, or to the report tool that covers that data. `MCP_REPORT_POINTER=false` removes it.

[↑ Back to top](#tool-reference)

### Reporting

Test statuses: the reporter has six — Passed, Failed, Error, Incomplete, Skipped, Healed. **Error** means the test ended abnormally (crash, infrastructure, session ended early); since platform 26.9 these are no longer reported as Incomplete. Every pass rate the summary tools report uses one definition: (Passed + Healed) / (Passed + Healed + Failed + Error). Incomplete and Skipped are excluded.

**`projectId` on reporting tools is the REPORTER project ID** — `project_id` on a report, or the `id` from `get_reporter_project_storage`. It differs from the cloud project ID that `get_server_info`, `check_connectivity` and `list_projects` show. The ID is turned into its project name before the call; an ID your credential cannot see is an error instead of an answer for the default project. Prefer `projectName`. `list_active_test_executions` is the exception: its `projectId` is the cloud ID.

| Tool | What it does | Admin Required? |
|---|---|---|
| `list_test_reports` | Search, filter, sort, and paginate test reports. Newest first (`start_time` descending) unless `sort` is given. A `user = <email>` filter returns mobile AND web reports: web (Selenium) reports keep the user in `digitalai:user`, so the tool runs the query on both keys and merges them (the note gives both counts). Filters include `status` (all six statuses), `test.framework` (exact values such as `Appium Server`, `Appium Grid`, `Selenium`, `Espresso`, `Maestro`, `Playwright`; list them with `get_distinct_test_key_values`), `test.run.id` (a run from `execute_test_run` / `execute_playwright_run`), `accessibility_report` (JSON boolean `true`/`false` — the string `"true"` is rejected; `true` = runs with an Axe accessibility scan), `rca.status` (e.g. `COMPLETED` for reports with a Root Cause Analysis), `user`, `device.os`; use `startDate`/`endDate` for date ranges. `keys` only needs custom keys — built-in columns (`name`, `status`, `start_time`, `duration`, …) are always returned and are dropped from the request (they cannot be combined with `searchValue`). See [Test reporting schema](#test-reporting-schema). `fields: "compact"` returns only test_id, uuid, name, status, start_time, duration and the requested keys (about half the size). Built-in filters answer in under a second; a filter on a custom key or `searchValue` can take 5–40 s on a large reporter. A `project_id` filter only matches inside the project the call is scoped to: for another project it returns nothing (the response then carries a `note`), so use the `projectId` or `projectName` parameter. | Any |
| `get_test_report` | Full test execution report by UUID (preferred), numeric test ID, or report URL. `sharingEnabled` says whether the report has a share link (also for a numeric id); a Failed or Error report with no recorded cause says where to look next (`causeNote`) | Any |
| `get_test_by_report_id` | Report by `report_api_id` (returned when starting a session) | Any |
| `find_latest_test_for_name` | Most recent run record for a test by name. The attachment columns of a list record can lag behind the report; when the record has attachments, `attachmentNote` says so and names `get_test_report` / `list_test_attachments` for the current numbers. | Any |
| `get_grouped_test_reports` | Pass/fail counts grouped by field (use `groupBy`, e.g. `["device.os"]`). The answer's `scope` says which projects the numbers cover: with no project it is the access key's OWN project only; `allProjects: true` runs the query for every reporter project and adds a `project` column. A grouping by `user` counts web (Selenium) reports under their own user. Supports `pivotBy` for per-status columns. `returnTotalCount: true` adds `totalRecords` (records across all groups; `count` is the number of groups). A `user = <email>` filter also counts web reports (through `digitalai:user`), summed per group. **Time range:** `days` (the last N days) or `startDate` / `endDate` (ISO 8601) limit the counts to runs of that range, exactly: the server finds the first run of the range by its id. With `allProjects` each project is bounded by its own run ids (they are counted per project), projects with no run in the range are not asked, and the answer says how many had runs (`projectsWithRunsInRange`). **Keys** for `groupBy` and for a filter's `property`: `device.os` ("platform"), `test.framework` ("framework"), `device.name` ("device"), `device.model` ("model"), `device.version` ("os version"), `device.manufacture` ("manufacturer"), `browserName` ("browser"), `browserVersion`, `user`, `name` ("test"), `errorCategory` ("classification"), `device.pool.actual` ("pool"), `date`, `status`, and any custom column such as `digitalai:build`. The plain word in brackets is accepted in place of the key, and the answer says how it was read (`keysReadAs`). Grouping by a key no run has a value for says so and lists the keys. **Letter case** is ignored by default. The platform stores each value in the spelling the client sent ("Chrome" and "chrome", "ANDROID" and "Android") and its own `=` matches one spelling only. Here an `=` filter on text counts every stored spelling of the value (the whole value, not what merely contains it), and group values that differ only in case are one row, shown in the spelling most runs have (the platform always as Android / iOS). When that changed the answer it says so: `filterMatched` lists the stored spellings a filter matched, `spellingsMerged` the group values that became one. `exactCase: true` matches and groups by the exact stored spelling. **Many groups:** at most 500 group rows are returned (`maxGroups`, up to 5,000). When there are more, the groups with the most runs are returned, `groupsCut` says how many groups and runs were left out, and `count` and `totalRecords` still cover every group. A grouping by test name reaches this quickly, because names often carry run ids: `create_test_breakdown_report` with `groupBy: ["test"]` counts such names as one test. **Custom columns named like a plain word:** if your tests add a column called `platform`, `os`, `device`, `model`, `os version`, `manufacturer`, `framework`, `browser`, `browser version`, `pool`, `classification`, `category`, `test`, `test name` or `day`, the plain word is read as the built-in key (`keysReadAs` shows it). `keysAsWritten: true` sends every key exactly as written, so the custom column is used. Rows come with the most runs first by default (by value when every group key is a day or a version); `sortBy: "value"` sorts by the group values, `"platform"` keeps the order the platform returns. **Large answers:** an answer is kept under 100,000 characters (`MCP_RESPONSE_BUDGET_CHARS`); when the rows asked for do not fit, the first ones that fit are returned and `sizeCut` says how many were left out. `outputPath` writes every group to a file instead (`.csv`, else JSON) and answers with where and how many. **Days:** `date` groups are UTC days. With a time range, a day the range covers only in part is listed in `partialDays` (with the hours it covers); leave it out of averages and comparisons. | Any |
| `get_test_stability_report` | Last N runs of a named test: pass rate, sparkline trend, and consecutive streak count | Any |
| `get_cross_platform_divergence` | Tests passing on one OS but failing on the other, with configurable minimum run count and divergence threshold | Any |
| `get_daily_execution_trend` | Execution counts and pass rates bucketed by day or week. Stops at `lookbackDays` or `maxRecords` (default 5,000; max 25,000), whichever comes first. When capped, `suggestedMaxRecords` / `fittingLookbackDays` are MEASURED from the newest-first record order (`suggestionBasis: "measured"`), not extrapolated from the newest days' rate. When the window starts part-way into its first day or week, that bucket is marked (`windowStartBucket`, `windowStartNote`): leave it out of averages and comparisons. | Any |
| `get_project_test_summary` | All-time counts for all six statuses (Passed, Failed, Error, Incomplete, Skipped, Healed) and the top failing/erroring tests in a time window. Includes a per-device-pool breakdown (`byDevicePool`: totals, pass rate, failed, error) for mobile automation on platform 26.7+. Pass rate = (Passed+Healed)/(Passed+Healed+Failed+Error). | Any |
| `summarize_test_failures` | "Why are my tests failing?" — buckets failed tests by error classification/category (or name) in one call (e.g. "44 failures: 42 element_not_found"). One list request reads the classification for every failure (200 in ~2 s, 1,000 in ~4 s); `maxReports` caps how many are analysed. | Any |
| `get_failure_rate_by_app_version` | Pass/fail breakdown grouped by app version, with a `failureRate` per version, the `scope` counted and `failureRateBasis` (which statuses count as a failure) | Any |
| `get_distinct_test_key_values` | Discover all distinct values recorded for a report metadata key. Without `keys` it answers with the main ones (platform, framework, browser, device pool), so "what can I filter by?" is one call. The same plain words are accepted as for `get_grouped_test_reports`, and a key that holds nothing is named together with the keys that exist. A value stored in more than one letter case is listed once; the stored spellings are under `rawValues`. `keysAsWritten: true` sends the keys exactly as written, for a custom column named like one of the plain words. | Any |
| `list_active_test_executions` | Currently-running test executions from the platform's live list of running test requests (name, project, device, user, start time, execution type, Appium version). Each entry carries `runningMinutes`; one that has been "Running" for more than 4 hours (the default test timeout) is marked `possiblyStale`, with a note, because a request can stay in the live list after its test has ended. Falls back to the reporter heuristic (Incomplete reports with no duration) when that list is unavailable; `source` says which | Any |
| `list_test_attachments` | Attachment metadata for a test by UUID or numeric ID | Any |
| `share_test_report` | Public, no-login link to a report (page, data, video); expires 14 days after the first share (sharing again returns the same link and does not extend it), revoked only by deleting the report. Requires `confirmPublicShare: true` (otherwise previews) | Any (project must allow sharing) |
| `get_root_cause_analysis` | Read the platform's AI Root Cause Analysis for a failed report: hypothesis, evidence log lines, status and attempts used, plus the reporter's error classification. Read-only; explains why an analysis cannot run (Appium tests only: Appium Server, and Appium Grid from platform 26.9; 3 failed attempts per test). Accepts `uuid` (preferred), `reportUrl` or `testId`. Find analysed reports with `list_test_reports` filter `rca.status = COMPLETED`. | Any |
| `debug_test_failure` | Diagnose one failed Appium run (Appium Server or Grid, Android or iOS) without a device: the failing command, its locator, tries and time, the phase it broke in and the last command that worked (from the report's step tree), the test's intent (the app map flow it was generated from, else the Use case / `-> expect:` lines of `scriptFiles`, else the report's phases), the same test's history by build and phone, other tests on the same phone, the phone's state now, the platform's locator heals (a heal that contradicts the step's intent is flagged) and its Root Cause Analysis when one exists. Answers a verdict (device or environment, app state or test data, app changed, possible app defect, test logic, unknown) with its evidence and the next step; proof level 0. Typed values in the steps are shown as their length only. Accepts `uuid`, `reportUrl` or `testName` (its newest failed run; when no run has that exact name, the one test name that contains it, letter case ignored, is used and named, and several such names are listed for the user to choose); `projectName`, `historyDays`. `failuresOf` instead ("after the app update half my tests fail"): the failed runs of a window (`sinceHours` or `since`, optionally one map's tests or names containing a text; at most 50, newest first) are each diagnosed and grouped by where they broke (the same phase and locator are one cause, whatever the test), each group with its verdict and one next step. A failure the step list cannot place (a sheet or dialog over the screen) is grouped as unknown. An Android run with no verdict and no Appium Server step tree (an Appium Grid run) is read from its device log too: a text field the test found but never typed into, still empty, while another field was typed into, is named as evidence (field ids only, never what was typed). | Any |
| `verify_test_fix` | Did the fix work? After a failed Appium test was repaired: the newest run of the same test (the same app-map flow) since the FAILED run, and whether it passed through the step that broke, from its step list (proof level 4), still fails, passed without proof (a Passed status alone, with no phases or status written by the test), or has not run yet. Read-only. The same check as `debug_test_failure verify`. | Any |
| `download_test_attachments` | Download test attachments as a ZIP file (writes to the MCP server's filesystem) | Any |
| `download_test_video` | Download only the session video (.mp4), whole or by byte range (`startByte`/`endByte`, `lastBytes`); `infoOnly: true` returns the size without downloading, and says so when the report has no recording (the platform answers with a web page, not a video). Accepts a UUID, numeric id or report URL. Writes to the MCP server's filesystem; requires `localPath` unless `infoOnly`. | Any |
| `get_test_attachments_download_command` | Generate a curl/PowerShell command to download the attachment ZIP (session video .mp4 + logs), or with `artifact: "video"` only the .mp4, to the user's local machine — use when the server is Docker/remote | Any |
| `get_test_log` | Retrieve log content (Appium/device/ws) from a test directly as text — no file download; ideal for diagnosing failures. Appium log lines are long, so use `contains` (matching lines plus `context` lines) before raising `maxLines`; with `contains`, `maxLines` counts matches and whole groups are kept, and the header says how many matches and lines are shown; output is capped at `maxChars` (default 40,000), keeping the end. With `contains`, a line longer than `maxLineChars` (default 300) is cut around the match and marked; `maxLineChars: 0` shows whole lines. If the requested `logType` is missing and the report has only one log, that log is returned and the header says so; browser (Selenium) reports have no logs | Any |
| `delete_test_reports` | Permanently delete test records by ID list. With `projectId`/`projectName` the preview reads each record from that project (the same ID is a different report in another project) | Cloud Admin † |
| `delete_test_reports_before_date` | Delete all test records started before a given date | Cloud Admin † |
| `delete_test_reports_by_name` | Find and delete test records matching an exact name or a name substring. The preview lists the newest matches first and states the exact total that `confirmDeletion: true` would delete | Cloud Admin † |
| `plan_test_report_prune` | Plans a clean-up of test reports by rules and saves the plan; deletes nothing. Counts are exact (reporter counts per project and calendar month) and include totals per project and per rule, the storage each project uses, an estimate of what is freed and example groups (which report ids are kept and deleted). See [Cleaning up test reports by rules](#cleaning-up-test-reports-by-rules) | Any (counts what the key sees) |
| `start_test_report_prune` | Deletes the reports a plan selects, as a background job. Needs `confirm: "DELETE <total> REPORTS"` (the plan states it); `maxDeletes`, `projects`, `chunkSize` (default 500, at most 1000), `pauseMs` (default 250). Calling it again with the same plan resumes from the checkpoint | Cloud Admin † |
| `get_test_report_prune_status` | A plan and its job: deleted, skipped (protected, gone, newer than the plan, holding a performance transaction), failed, rate, time left, recent errors, storage before and after. Without `planId`: the plans on this machine | Any |
| `control_test_report_prune` | Pause, resume or cancel a running clean-up job (also one running in a terminal); it stops after the chunk in flight | Any |

> † Cloud Admin can always delete; Project Admins and Project Users only when the project's `allowUsersDeleteTests` setting is on. See the note under [Mobile Inspection Sessions](#mobile-inspection-sessions) and [limitation 16](limitations.md#16-deleting-test-reports-depends-on-a-per-project-setting).

#### Cleaning up test reports by rules

For a reporter that holds years of runs, `plan_test_report_prune` and `start_test_report_prune` delete old reports by rules you set, keep a sample of each test, and never touch what you protect.

**How each report is decided**, in this order:

1. `protect`: conditions on any report column. A report that meets one is never deleted. Nothing is protected unless you list it. Examples: `{"key": "status", "value": "Healed"}`, `{"key": "rca.status", "op": "exists"}`, `{"key": "digitalai:release", "value": ["4.2", "4.3"]}`. Operators: `is` (default), `isNot`, `in`, `notIn`, `glob`, `regex`, `exists`, `missing`; letter case is ignored.
2. `keep`: report ids and test-name patterns that are kept (also from a `decisionsFile`, a JSON file `{"keep": {"ids": [...], "testNames": [...]}}`).
3. The first rule whose `match` holds (`project`, `user`, `testName` as glob or `/regex/` patterns, `status`, and `keys` conditions). A report that no rule matches is kept.
4. That rule: `action` `keepAll` or `deleteAll`; reports newer than `keepAllNewerThanDays` are kept; reports at least `deleteOlderThanDays` old are deleted (default 0: no age cut-off unless you set one); in between, `samplePerGroup` reports (default 10) are kept per group and the rest deleted. A group is `groupBy` (default project + test name + month; also day, week, year, user, status or any column). Run ids, dates and device serials are taken off test names first (`normalizeTestNames: false` turns that off). `keepAtLeast` keeps some reports of a status first (`{"Failed": 3}`); `sampleOrder` is `newest` (default), `oldest` or `spread`.

**Running it.** The plan is saved on the machine the server runs on (`prune/<planId>/` in the server's data folder, or `MCP_PRUNE_DIR`). The job:

- works one project and month at a time, reads that month's reports and applies the same rules; a month that now selects more reports than the plan counted is left untouched;
- before each chunk, reads the chunk's reports again and skips any that are now protected or already gone; reports created after the plan are never deleted;
- retries a busy or timed-out platform with backoff, re-checking which reports still exist, then tries smaller chunks; a report that holds a performance transaction cannot be deleted and is skipped; a permission refusal stops the job;
- writes every report it handles to `audit.csv` (report id, project, test name, month, status, rule, result, time) and each month's list to `units/`;
- saves a checkpoint after every chunk: `start_test_report_prune` with the same plan resumes after a pause, a cancel, `maxDeletes` or a restart.

Plans older than 72 hours are refused unless `allowStalePlan: true` (`MCP_PRUNE_PLAN_MAX_AGE_HOURS` changes the limit). One job runs per cloud at a time.

A job started by the tool runs inside the MCP server and stops when the client closes it. For a long clean-up, run the same plan in a terminal:

```
npx -y digital-ai-testing-mcp setup prune run <planId> --confirm "DELETE <total> REPORTS" [--max-deletes 1000] [--projects A,B]
npx -y digital-ai-testing-mcp setup prune status <planId>
npx -y digital-ai-testing-mcp setup prune pause|resume|cancel <planId>
```

Start with a small run (`maxDeletes: 1000` on one project), check the audit file and the status, then run the rest.

**A list of report ids from another tool** (`idsFile`). When another tool or script has already chosen the reports, give its list instead of rules:

```json
{
  "project": "Default",
  "cloud": "<host>",
  "rules": { "protect": [ … ], "rules": [ … ] },
  "reports": [ { "reportId": 123456, "decision": "delete", "rule": "older than a year" },
               { "reportId": 123999, "decision": "keep", "rule": "newest 10 of the group" } ]
}
```

(`{"project": "…", "ids": [ … ]}` is the short form: every id to delete.) The plan:

- reads every listed report; ids the project does not hold are named and left alone;
- applies `protect` (the list's and the call's): a protected report is never deleted, listed or not;
- when the list states its rules in the format above, runs them over every report of each month the list touches and compares each listed decision with its own. A difference is shown, and `start_test_report_prune` refuses until it is settled (or `acceptDisagreements: true`).

The job deletes exactly the listed reports. Before the first deletion it saves every report id in the id ranges it will work in; at the end it compares the reporter with that snapshot and reports the result: every listed report gone, no other report in those ranges gone, every `keep` entry (control) still there, and the audit file agreeing with the reporter. `get_test_report_prune_status` with `verify: true` (or `setup prune verify <planId>`) runs the comparison again.

#### Test reporting schema

Report fields use **snake_case** to match the API response:

| Field | Type | Description |
|---|---|---|
| `uuid` | string | Unique test execution identifier |
| `test_id` | number | Numeric reporter ID |
| `name` | string | Test name |
| `status` | string | `Passed`, `Failed`, `Incomplete`, `Skipped`, `Error`, `Healed` |
| `success` | boolean | True when status is Passed (false for Healed — filter on `status` when counting passes) |
| `start_time` | string | ISO 8601 execution start timestamp |
| `duration` | number \| null | Milliseconds (`null` for in-progress sessions) |
| `project_id` | number | Owning project |
| `has_attachment` | string | `"Y"` or `"N"` |

**Diagnostic fields — returned by `get_test_report` (single record); NOT present on `list_test_reports` records by default (`errorCategory` / `errorClassification` are returned on list records when requested in `keys`):**

| Field | Type | Description |
|---|---|---|
| `cause` | string | Human-readable failure cause (e.g. `"no such element - …"`) |
| `errorCategory` | string | Broad bucket (e.g. `assertion`) |
| `errorClassification` | string | Specific class (e.g. `element_not_found`) |
| `errorDetail` | string | Full error object including stack trace |
| `subTestCount` / `failedSubTestCount` | number | Sub-test totals for merged reports |

To diagnose one failure, list with `list_test_reports`, then call `get_test_report` for that test (the list view does not carry `cause` / `errorDetail`). To see why many tests failed, use `summarize_test_failures` — it reads the classification for every failure in one list request.

**Confirmed working filter properties:** `status`, `name` (with `contains` for substring match), `user` (email, exact match), `has_attachment`, `success` (boolean), `accessibility_report` (JSON boolean, not the string `"true"`), `test_id`, `project_id`, `device.os` (in `list_test_reports` case-sensitive: `"Android"` / `"iOS"`; `get_grouped_test_reports` and the report tools ignore letter case), `duration`, `attachment_count`, `attachments_size`, `status_code`, `rca.status`. Operators: `=`, `>`, `<`, `>=`, `<=`, `contains`.

**Not available as filters** (the reporter answers 401): `start_time`, `create_time`, `uuid`. Use the `startDate`/`endDate` parameters on `list_test_reports` for date-range filtering instead — these are applied client-side after fetching.

**Reporter ID types:**

| Identifier | Source | How to retrieve |
|---|---|---|
| `uuid` | List results, report URLs (`/reporter/video-report/<uuid>`) | `get_test_report(uuid: "...")` or `get_test_report(reportUrl: "...")` — preferred, globally unique |
| `test_id` | List results | `get_test_report(testId: N)` — unique only within a project; the same number can be a different test in another project |
| `report_api_id` | Returned by session-start tools | `get_test_by_report_id(reportApiId: "...")` — wait ~60 s after session close |

For worked examples (recent failures, date ranges, pass/fail by OS, root-cause analysis of a failure), see [Investigating failures](../README.md#investigating-failures) in the README.

[↑ Back to top](#tool-reference)

### Test Views

| Tool | What it does | Admin Required? |
|---|---|---|
| `list_test_views` | List all test view groups | Any |
| `search_test_views` | Search and paginate test view groups | Any |
| `get_test_view` | Get test view configuration detail | Any |
| `get_test_view_summary` | Counts for all six statuses for a view, with its saved filter applied | Any |
| `create_test_view` | Create a test view group; returns the new view (with its `id`) | Any |
| `update_test_view` | Rename or toggle dashboard visibility | Any |
| `delete_test_view` | Delete a test view group. Requires `confirmDeletion: true`; the confirmation names the view. | Any |

[↑ Back to top](#tool-reference)

### Coverage Analytics

| Tool | What it does | Admin Required? |
|---|---|---|
| `get_device_coverage_summary` | Compares farm inventory against test execution history — which OS versions, models, and manufacturers have been tested vs. available. Identifies gaps: `untestedModels` names the models in the farm with no test history (up to 50; `untestedModelCount` gives them all). | Any |
| `get_regional_test_coverage` | Infrastructure coverage by region: device counts, OS split, and availability rate per region. Offline and Error devices are counted apart (`offline`, `error`). | Any |

[↑ Back to top](#tool-reference)

### Transactions & Performance

Transactions are performance-instrumented segments of a test session. Developers mark start and end points in their app or test script; the platform records CPU, memory, battery, and network metrics for each interval. These tools support performance regression testing — compare metrics across app versions or identify slow operations.

> Works for all access levels — Cloud Admin sees all projects; project-level keys (Project Admin and Project User) see only their own project's transactions. Server-side filtering is not supported on the transaction API; all filters are applied client-side after fetching.

| Tool | What it does |
|---|---|
| `list_transactions` | List transactions filtered by app, version, transaction name, device OS, date range, duration threshold, or network profile. Sorted newest first. An answer is kept under 100,000 characters (`sizeCut` says how many were left out); `outputPath` writes every match to a file (`.csv`, else JSON). |
| `get_transaction` | Full detail for one transaction, including time-series CPU, memory, battery, and network samples |
| `get_transaction_performance_summary` | Aggregate avg/max/min CPU, memory, battery, duration, and Speed Index grouped by app version, transaction name, device model, device type, device screen, device name, or network profile. Sorted worst-first. Returns the top 20 groups (`topN`, up to 500) with `totalGroups`/`truncated`; `minCount` leaves out groups with fewer runs (counted in `groupsBelowMinCount`). |
| `get_performance_trend` | Metrics (Speed Index, CPU, memory, duration) bucketed by day/week/month over a configurable lookback window |

[↑ Back to top](#tool-reference)

### Performance Comparison

Four tools for structured performance regression analysis — compare Speed Index, CPU, memory, battery, and duration between two sets of conditions (app versions, device models, OS versions, regions, or network profiles). Works for all access levels — Cloud Admin sees all projects; project-level keys see only their own project's transactions.

> **Speed Index is a composite metric (SI), not wall-clock duration.** It measures the area above the visual-progress curve (lower = content visible sooner). Delta language like "−160 SI" does not mean "160ms faster." The compare tool labels it `SI` throughout and emits `metricSemantics.speedIndex.isCompositeMetric` in structured output.

| Tool | What it does | Admin Required? |
|---|---|---|
| `compare_performance_transactions` | Two-set comparison: trimmed-mean, median, and raw mean per side + delta and % change. MAD outliers excluded by default when a side has ≥4 samples. Pass `comparisonAxis` to embed a confound check. Speed Index is always at `metrics[0]`. | Any |
| `assess_comparison_confounds` | Verdict — **clean / caveated / confounded** — by flagging any dimension other than the declared axis (device model, OS, OS version, network profile, project, transaction name) that varies across or within sides, plus missing telemetry and sample imbalance. | Any |
| `detect_performance_outliers` | Robust median/MAD (Iglewicz–Hoaglin modified z-score, default k=3.5) outlier flagging on a single transaction set. Returns the kept set and recommended exclusions or re-runs. | Any |
| `performance_transaction_control` | Generate fresh transaction samples inside an active inspection session: `start` (activates the NV network profile) → run the flow → `end` (names the record). Records appear in the reporter ~1 min after `end`. An NV server must be ONLINE and tunnel-connected in the device region. Pass `forApplication` (package / bundle id) to sample CPU/memory/battery for one app instead of the whole device (`startPerformanceTransactionForApplication`; the start takes ~18 s). Platform facts: a transaction is capped at 5 minutes and cancelled when the session quits; `"NONE"` = no NV profile; no HAR is recorded under NV tunneling; a report that holds a transaction cannot be deleted afterwards (`stop_inspection_session` says so and the record stays). | Any |

[↑ Back to top](#tool-reference)

### Usage Reports

Three tools for platform usage-report CSVs — Cloud Admin only; other roles receive 403.

| Tool | What it does |
|---|---|
| `download_usage_report` | Downloads the CSV to the MCP server's own filesystem. Always reads the whole file: an unfiltered month of Device Reservations / Users Usage can be many megabytes and take minutes to transfer, so prefer a `projectId`/`userId` filter or a shorter range, one report at a time. Subject to `USAGE_REPORT_TIMEOUT_MS` (default 240 s). |
| `get_usage_report_download_command` | Generates a curl/PowerShell command so the CSV downloads straight to the user's machine — the preferred path for large exports, since it doesn't proxy the download through the MCP process. |
| `summarize_usage_report` | Fetches the CSV into memory and aggregates it by a column (e.g. session counts by username) — returns a compact JSON summary directly, **no file is written anywhere**. Use this for count/breakdown questions, and especially from a client whose filesystem is not the MCP server's own (a written file is frequently unreachable in that case; this tool has nothing for that boundary to break). `groupBy` is validated against the CSV's real header — an unmatched value errors with the actual column names, so there's no need to guess. Multi-section reports are handled automatically (the section containing `groupBy` is used). Optional `sumColumn` (numeric total per group) and `topN` (default 50; truncation is reported). Comma-separated tag and group cells (`User Tag`, `Device Tag`, `Device Group`) are split so a row counts in each value's group. **Speed:** when `groupBy`/`sumColumn` live in a report's first (summary) section — e.g. `Project` + `Total Reservation Time (hours)` — the tool stops reading at the end of that section and returns in seconds (`stoppedAfterFirstSection: true`), even for an unfiltered month; a per-row column (`Device Name`, `Username`, …) reads the whole CSV, which for an unfiltered month of Device Reservations can take minutes. Every result reports `fetchMs` and `csvBytes`. A fetch that outlives `USAGE_REPORT_TIMEOUT_MS` (default 240 s) is abandoned with an error that says how to narrow it. |

**Dates are whole UTC calendar days** — `startDate`/`endDate` are `"YYYY-MM-DD"` strings interpreted as `00:00:00.000 UTC` to `23:59:59.999 UTC`, regardless of the caller's or server's local timezone. Computing day boundaries in a local timezone instead of UTC shifts the window and can drop hours of data.

**Size guard:** an unfiltered request spanning more than 31 days is blocked with a message (not an error) instructing you to add a `projectId`/`userId` filter, shorten the range, or — only after the user explicitly agrees to a large export — pass `confirmLargeExport: true`. The agent must not confirm on the user's behalf. Unfiltered exports are large: a multi-month or full-year unfiltered pull can run into the hundreds of MB and take minutes. `License Usage` has no filter to narrow by, so its guard fires on date range alone.

**`projectId: 0` / `userId: 0` mean "All"** — same as omitting the parameter — and do NOT satisfy the size guard's narrowing requirement.

**Filter support varies by report type:** `projectId` works on every type except `License Usage`; `userId` works on `Device Reservations`, `Users Usage` and `Users Statistics` only. Passing an unsupported filter returns an error rather than being silently ignored.

**If the server runs in Docker or remotely**, `download_usage_report` writes to the server's own filesystem, which your client may not be able to reach. Use `summarize_usage_report` for counts and breakdowns, or `get_usage_report_download_command` to download the raw CSV straight to your machine. With the npm install the server's filesystem is your own and this doesn't apply.

#### Useful `groupBy` columns per report type

`summarize_usage_report` matches `groupBy` / `sumColumn` case-insensitively against any column in the report's real CSV header, not only `Username`:

| Report type | Other useful `groupBy` columns |
|---|---|
| `License Usage` | `Project`, `License type`, `Session type`, `Device Model`, `Device Manufacturer`, `Product`, `Device OS` |
| `Device Reservations` | `Project` (section 1); `Device Name`, `Username`, `Release Reason`, `Device OS`, `Reservation Host`, `Device Group`, `Device Tag`, `User Tag` (section 2 — one row per reservation; `summarize_usage_report` picks the section that has your column) |
| `Users Usage` | `Project` (section 1); `Username`, `User Tag` (section 2 — a user with several comma-separated tags counts in each tag's group) |
| `Devices Usage` | `Project`, `OS`, `OS Version`, `Device name` |
| `Browser Usage` | `Browser Name`, `Browser Platform`, `Project`, `Execution Type`, `Username` |
| `Users Statistics` | `User`, `Project`, `User Tag` |

**Caveat:** grouping by a near-unique column (`Device UDID`, `Session Start Timestamp`, any per-row ID) technically works but produces mostly-1-count buckets — not a useful summary. `groupBy` is best suited to columns with real repeated values, not identifiers. There's no hardcoded allowlist enforcing this; it's a judgment call left to the caller.

#### Report types: columns, purpose, and when to reach for each

`Device Reservations` and `Users Usage` are multi-section CSVs (a per-project summary, a blank line, then a detail table with its own header). Usage data is retained for 2 years (platform 25.9+); a range starting earlier comes back empty or partial, and the result says so.

| Report type | Columns | What it actually answers | Use it for | Don't use it for |
|---|---|---|---|---|
| `Device Reservations` | Two sections. **1:** `Project, Start Date, End Date, Total Reservation Time (hours), Tokens`. **2:** `Reservation Start/End Timestamp/Date/Hour, Reservation Duration, Reservation Host, Reservation Notes, Release Reason, Device ID/Name/UDID/OS/OS Version/Model/Manufacturer, User ID, Username, User's first/last name, User's email, Project, Tokens, User Tag, Device Tag, Device Group` (the last three 26.10+) | Section 1: device-reservation hours per project. Section 2: one row per reservation; tag and group cells can hold several comma-separated values. | Chargeback-by-project; per-device, per-user, per-device-group or release-reason reservation audits (`summarize_usage_report` groupBy `Device Name`, `Username`, `Device Group`, `Release Reason` — a reservation on a device in several groups counts in each) | Quick totals over long unfiltered ranges — section 2 lists every reservation |
| `Users Usage` | Two sections. **1:** same per-project summary as `Device Reservations`. **2:** `User ID, Username, User's first/last name, User's email, Project, Total Duration (in hours), Tokens, User Tag` | Reservation-hours per user per project, with the user's tags (26.2+; one cell can hold several comma-separated tags). A non-zero `userId` narrows it to one user. | Hours by user or by user tag (`summarize_usage_report` groupBy `Username` or `User Tag` — a user with several tags counts in each) | Per-reservation detail (use `Device Reservations` section 2) |
| `Devices Usage` | `Device ID, Device name, OS, OS Version, Project, Total duration (in hours)` | Per-device utilization — one row per physical/virtual device. | "Which devices are idle/underused", per-device utilization audits, device-pool right-sizing | Per-user or per-session detail (not present here) |
| `Browser Usage` | `Session Start Timestamp, Session Start Time, Session End Timestamp, Session End Time, Session Duration, Session Host, Browser Platform, Browser Name, Browser Version, Username, User Email, Project, Execution Type` | Per-Selenium/browser-session log — one row per session. | Browser/version distribution, session-host load, "who ran what browser session when", web-testing audit trail | Mobile device usage (use `Devices Usage`/`Device Reservations`) or license-seat accounting (use `License Usage`) |
| `Users Statistics` | `Time Logged, Time Logged Formatted, User, Project, Clicks, Swipe Distance, Keys Sent, Installs, Screens Sent, Screen Minutes, Screen Time Min (ms), Screen Time Max (ms), Screen Time Avg (ms), User Tag` | Per-interaction-event telemetry from interactive/manual sessions (clicks, gestures, screen streaming) — one row per logged event, not a rollup. | Manual-testing engagement/activity analysis, "how actively is user X interacting", auditing interactive session intensity | Aggregate reservation-time totals (use `Device Reservations`/`Users Usage`) or automated test-execution results (use `list_test_reports` / reporting tools, not this) |
| `License Usage` | `Session Start Timestamp, Session Start Date, Session Start Hour, Session End Timestamp, Session End Date, Session End Hour, Session Duration, Session Duration (in hours), User ID, Username, User's first/last name, User's email, Project, Session type, License type, Reservation Host, Device ID/Name/UDID/OS/OS Version/Model/Manufacturer, Product` | The most granular report — one row per license-consuming session, across every project (no project/user filter exists). | License-seat exhaustion analysis, per-product/per-license-type consumption, full session-level compliance audit trail | Anything a coarser report already answers — this is also the **largest and slowest** report, so reach for `Device Reservations` or `Devices Usage` first if they contain the field you actually need |

**Column sets are not perfectly fixed** — the optional `Tokens` column on `Device Reservations`/`Users Usage` is present for some projects and absent for others (likely those with token-based licensing configured). Parse the CSV's own header row rather than hardcoding a column list.

[↑ Back to top](#tool-reference)

## Projects, Users and Administration

README: [Managing Projects](../README.md#managing-projects).

### Projects

| Tool | What it does | Filters / Sort | Admin Required? |
|---|---|---|---|
| `list_projects` | List all projects | name filter; sortBy/sortOrder | Any |
| `create_project` | Create a project | — | Cloud Admin |
| `delete_project` | Delete a project. Requires `confirmDeletion: true`. | — | Cloud Admin |
| `list_project_users` | List users in a project | username, role; sortBy/sortOrder | Cloud Admin / Project Admin |
| `assign_user_to_project` | Add a user to a project with a role | — | Cloud Admin |
| `remove_user_from_project` | Remove a user from a project. Requires `confirmDeletion: true`. | — | Cloud Admin |
| `get_project_tokens` | Get token configuration | — | Cloud Admin |
| `set_project_tokens` | Update token mode | — | Cloud Admin |
| `get_project_settings` | Cleanup flags, queued-test / browser limits, automation memory, notes | — | Cloud Admin / Project Admin |
| `get_project_admin_settings` | Full project configuration via v2 API — 35+ fields in one call: per-type license limits, cleanup flags, reservation policies, feature flags, user/app counts | — | Cloud Admin / Project Admin |
| `update_project_settings` | Update cleanup, concurrency and limit settings, and the automation process memory (`maxAutomationMemoryMB`, 256–1024) | — | Cloud Admin |
| `set_telephony_status` | Enable/disable calls and SMS | — | Cloud Admin |
| `get_project_notes` | Get project notes | — | Any |
| `set_project_notes` | Set project notes | — | Cloud Admin / Project Admin |
| `get_project_devices` | List devices accessible to a project | — | Cloud Admin / Project Admin |
| `get_automation_properties` | Get Appium/automation properties | — | Any |
| `assign_app_to_project` | Make an app available to a project | — | Cloud Admin |

[↑ Back to top](#tool-reference)

### Workflows

Three guided workflows cover the life of a project: set it up, wind it down, delete it. Each one returns step-by-step instructions that the AI carries out with the individual tools; `teardown_project` shows a full inventory before any delete call. See [Managing Projects](../README.md#managing-projects) for the full walk-through.

| Tool | Purpose | Admin Required? |
|---|---|---|
| `setup_project` | Set up a project. First asks whether you want only a project record or a fully provisioned environment (device group, device allocation, users, app assignment), with an optional memo in the project notes and a choice of whether the devices are kept for this project alone. Pass your team's app (`appName`, `androidPackageName`, `iosBundleId`); with no app given, the ExperiBank sample app is assigned as a placeholder so the project does not start empty, and the plan says so (assign your own with `assign_app_to_project` once it is uploaded). | Cloud Admin |
| `close_project_resources` | Wind down a project: removes the project tag from its devices, returns them to the Default group and removes user access (accounts in no other project are deleted; users of other projects only lose access to this one). Keeps the project and device group. | Cloud Admin |
| `teardown_project` | Remove a project completely: the steps of `close_project_resources`, then the device group and the project are deleted. Requires `confirmDeletion: true`. | Cloud Admin |

[↑ Back to top](#tool-reference)

### Users

| Tool | What it does | Filters / Sort | Admin Required? |
|---|---|---|---|
| `list_users` | List the user accounts you can see — every user for a Cloud Admin, the project's own users for a Project Admin | firstName, lastName, email, authenticationType, isCloudAdmin, tag; sortBy/sortOrder | Cloud Admin / Project Admin (own project's users) |
| `create_user` | Create a new user account | — | Cloud Admin / Project Admin (creating an `Admin`-role user: Cloud Admin) |
| `delete_user` | Permanently delete a user account. Requires `confirmDeletion: true`. | — | Cloud Admin |
| `get_my_account_info` | Show the account tied to the active API key | — | Any |
| `assign_user_to_projects` | Grant user access to one or more projects | — | Cloud Admin |
| `unassign_user_from_projects` | Remove user from one or more projects. Requires `confirmDeletion: true`. | — | Cloud Admin |
| `get_user_tags` | List tags on a user | — | Cloud Admin / Project Admin (own project's users) |
| `set_user_tags` | Replace all tags on a user (max 10) | — | Cloud Admin |

[↑ Back to top](#tool-reference)

### Agents

> Requires Cloud Admin access.

| Tool | What it does |
|---|---|
| `list_agents` | List all host machines / test agents with OS, region, online device count (`devicesCount` excludes offline devices), and health status. Filterable by region and OS type. |
| `get_agent_devices` | List devices connected to a specific agent |

[↑ Back to top](#tool-reference)

### Regions

> Requires Cloud Admin access.

| Tool | What it does |
|---|---|
| `list_regions` | List all geographic regions (e.g. US1, UK1, SG1) with status |
| `get_region_topology` | Full infrastructure map of a region: NV servers, Selenium agents, signers, storages, reporters |

[↑ Back to top](#tool-reference)

### NV Servers

> Requires Cloud Admin access.

| Tool | What it does |
|---|---|
| `list_nv_servers` | List all Network Virtualization servers with status and tunneling connectivity. Filterable by region. |
| `get_nv_server` | Details for a specific NV server |

[↑ Back to top](#tool-reference)

### Backup

| Tool | What it does | Admin Required? |
|---|---|---|
| `create_backup` | Trigger a live system backup | Cloud Admin |

[↑ Back to top](#tool-reference)

## Server and Environment

### Server, Environments & Toolsets

Always loaded, even when `MCP_TOOLSETS` limits the other toolsets.

| Tool | What it does | Admin Required? |
|---|---|---|
| `get_server_info` | Server version (and how to update when a newer release exists), active profile, URL, tool count, and capability domains. The capability table and the analytics map come in the first answer of a server run and again when the last full answer is more than 30 minutes old; answers in between say so in one line, and `detail: "full"` repeats them | Any |
| `check_connectivity` | Verify the MCP server can reach the Digital.ai API | Any |
| `check_workflow_readiness` | Readiness report for all workflow tools — which dependency tools are present or missing. Call this first when diagnosing workflow failures. | Any |
| `list_environments` | List all named connection profiles — name, URL, and the access level detected from the API (role). Marks the active profile. Credentials are never exposed. | Any |
| `switch_environment` | Switch to a named profile instantly. Verifies the new connection and reports the connected user. All subsequent tool calls use the new credentials. Aliases: `"cloud admin"` / `"admin"` → the Cloud Admin profile, `"project"` → the project-scoped profile, `"project admin"` / `"project user"` → only the profiles detected at that role — but an exact profile name always wins (a profile named `admin` is chosen by `"admin"` even if it is not Cloud Admin; the response says so). | Any |
| `enable_toolset` | List toolsets and load them in full when the server runs with `MCP_TOOLSETS` (tools outside the loaded toolsets also load themselves on first call). The response lists a typed signature for every tool just loaded — `execute_test_run(executionType*: "ESPRESSO"\|"XCUITEST"\|"MAESTRO", deviceQueries*: string[], …)`, `*` = required — so a client that does not refresh tool definitions still has the exact parameter names and types; `confirm*` guard flags are marked as needing the user's explicit agreement | Any |
| `set_feedback_reporting` | Turns feedback reporting on or off for this run of the server, when the user asks for it. Lasts until the server restarts, then `MCP_FEEDBACK_REPORTING` applies again. The tool list does not change. Turning it on returns the feedback-reporting instructions, because the server instructions can't change after connect | Any |
| `record_feedback_note` | **(records only while feedback reporting is on — `MCP_FEEDBACK_REPORTING=true` or `set_feedback_reporting`; always listed)** Records an error, unclear guidance, user correction, giving up, a better path or an improvement idea as a structured note. Written to `mcp-feedback/<session>.md` in the client project (npm install) or returned for the AI to save there (Docker); redacted | Any |

> **403 guidance:** When a tool returns 403, the error message names the current profile and its detected access level and — if a profile already known to be Cloud Admin is configured — a ready-to-use `switch_environment(...)` call. The hint is omitted when the active key is already Cloud Admin.

[↑ Back to top](#tool-reference)

### Resources & Prompts

**Resources** — ambient context the AI can pull on demand:

| Resource URI | What it provides |
|---|---|
| `digital-ai://farm/status` | Live device farm status: counts by availability, OS, and agent health |
| `digital-ai://reporting/recent-failures` | The 20 most recent failed test executions in the active connection's reporter scope |
| `ui://digital-ai-testing/report-view.html` | The inline report view: clients that show MCP Apps views draw a finished report inside the conversation, with Download and Full screen buttons |

**Prompts** — invoked by name in prompt-aware clients. Clients without prompt support use the equivalent tool directly.

| Prompt | Equivalent Tool | What it does |
|---|---|---|
| `investigate_test_failures` | — | Step-by-step failure triage: summary → recent failures → OS/device breakdown, plus a message → cause → first action table built only from failure messages seen live |
| `device_farm_health_check` | — | Full farm health: device statuses → agent health → orphaned sessions |
| `prepare_test_run` | — | Pre-run readiness check: devices → app version → provisioning profile validity |
| `performance_comparison_report` | — | Plan and run a rigorous performance comparison (app versions, devices, OS versions, regions, network profiles): scrubs confounds, agrees sample size, requires explicit plan confirmation, runs the series with outlier-driven reruns, then reports the Speed Index delta (trimmed mean, median, raw mean) |
| `collaborative_test_creation` | — | Build a mobile test for the user's own app together with the operator: starts with the app and its version, then the framework choice (the user decides); Android and iOS (the platform comes from the app record), every mobile framework (Java JUnit 5 / TestNG, Python, WebdriverIO, Robot Framework) or a Maestro flow (Android); live inspection session with shared view URLs, element discovery, interactive verification, then the steps written into the framework structure. Never substitutes another app |
| `collaborative_web_test_creation` | — | Build a web test together with the operator, in the framework the user chooses (no default): browser inspection session, screenshot relay checkpoints, Shadow DOM element discovery, verified CSS selector capture, browser-neutral steps written into the framework structure |

[↑ Back to top](#tool-reference)
