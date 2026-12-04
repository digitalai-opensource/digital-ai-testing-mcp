# Upgrading to 3.0

3.0 is about your own app: map it, generate tests from the map, and find out why a test failed. This page lists what is
new and what changes for you if you used 2.x.

## What is new

**Map your app.** The server can learn your app's screens and how to reach each one, in two ways:

- **Automatic:** `start_app_exploration` explores the app on a real device in the background. It taps navigation only by
  default; buttons that could change data are tapped only if you allow it for that run, and destructive actions (delete,
  sign out) never. A login is read from a test login you save once with `setup app-login <name>`, never from the chat.
- **Guided:** an inspection session (`start_inspection_session`) records a map as you go through the app with the AI.

App Exploration is a beta capability in 3.0. Automatic exploration and the tests written from a map work on Android and
iOS, on Appium Server and Appium Grid projects; how many screens a run maps, and how long it takes, depends on the app.
The safety rules do not depend on the label: a run taps only navigation unless you allow more for that run, types nothing
but a test login you saved, never submits a form, and never taps a destructive action. Tell us what it maps well and what
it misses.

Both kinds of map work the same way afterwards. `app_map_status` lists your maps per app and build, `app_map_flows`
proposes test flows from a map for you to accept, and `app_map_compare` shows what changed between two builds, including
which of your accepted flows are affected. `go_to_screen` takes an inspection session straight to a mapped screen.

**Tests from a map.** `get_test_boilerplate` with `mapId` writes one test per flow you accepted, in the framework you
chose. Every step uses a locator verified on your app. Each test states its use case, where it starts and the outcome
that means it passed, and every step carries a comment with its expected result, so a test that breaks after an app
change can be repaired from its intent rather than guessed at.

**Find out why a test failed.** `debug_test_failure` reads a failed run's report (its step list, the test's intent, the
same test's history across builds and phones, and the phone's state) and gives a verdict with its evidence: the device or
environment, the app's state or test data, a change in the app, a possible app defect, or the test itself. Typed text,
such as passwords, is never shown in its answer.

**Repair it, and confirm the fix.** When the app changed, `check_locators` checks the test's locators on a phone with the
new build and names the nearest real control for each one that is gone. You approve the change, `app_map_flows repair`
records it in the map (a renamed control, or a screen that moved to another place in the app), and the test is generated
again with its use case and expected outcome unchanged. `verify_test_fix` then tells you whether the repaired test passed
through the step that broke, not only whether its status is Passed.

**Many failures at once.** After an app update, `debug_test_failure` with `failuresOf` diagnoses every failed run of a
period (yours only with `mine: true`) and groups them by where they broke, so one cause is fixed once.

**Steady tests on real phones.** Tests from a map tap a first-launch screen (a welcome or a tour) only when the app shows
it, and on Android they close a sheet the app shows over a screen on first use before going on.

A guided session started from a map saves what it saw as a new map, so the map your tests come from changes only when
you approve a repair; a session with fewer than two taps saves no map.

**One folder for the server's files.** `MCP_DATA_DIR` keeps the server's own files in one folder: maps, the framework
each project chose, feedback notes and the update-check state. `MCP_REPORTS_IN_DATA_DIR=true` saves finished reports
there too. Under Docker, mounting that one folder keeps all of them across container restarts.

## What changes for you

| Area | 2.x | 3.0 | What to do |
|---|---|---|---|
| Test boilerplate | Returned a runnable test for the ExperiBank sample app | Returns the framework structure for **your** app, with the app's steps as marked placeholders (or real steps from a map with `mapId`). The ExperiBank test comes back only when you ask for it (`demo: true`) | Use `mapId`, or let the AI inspect your app first. Ask for `demo: true` only to try the platform on the sample app |
| Test framework | The AI could pick one | You choose it once per project; the server recommends one from your project and remembers your answer | Answer the question once. In CI with nobody to ask, set `MCP_FRAMEWORK_CHOICE=trust-caller` |
| `confirmSelectorsVerified` | Unlocked generated code | Accepted and ignored | Nothing; you can remove it |
| Debug mode | `MCP_DEBUG_MODE`, `set_debug_mode`, `record_remediation_note`, files in `remediation/` of your project | **Feedback reporting**: `MCP_FEEDBACK_REPORTING`, `set_feedback_reporting`, `record_feedback_note`. Files go to `feedback/<project>/` in the server's data folder; nothing is written into your projects | Nothing breaks: `MCP_DEBUG_MODE` is still read. `setup doctor --migrate` replaces it. Update scripts that call the old tool names |
| Where maps and settings live | — | The server's settings folder (`%APPDATA%\digital-ai-testing` on Windows, `~/.config/digital-ai-testing` on macOS and Linux), or `MCP_DATA_DIR` | Set `MCP_DATA_DIR` if you want them elsewhere |
| Reports | Saved to `MCP_REPORT_DIR` or the folder set with `setup reports` | Saved in the data folder's `reports/`: `setup options data-dir "<folder>"` and `setup options reports-in-data-dir on`. `setup reports <folder>` no longer sets a folder; it answers with these two commands | Nothing breaks: the old report folder is still read. `setup doctor --migrate` replaces it |
| Docker | Maps were kept only by mounting a maps folder (`MCP_EXPLORATION_DIR`) | Mount one folder for everything: `-v <folder>:/data -e MCP_DATA_DIR=/data` | Optional; `MCP_EXPLORATION_DIR` is still read |
| Server updates | Each client start ran npx | `setup clients add` installs a local copy that starts in about a second and updates itself on its channel (releases or betas), or stays on one version with `--pin` | Run `npx -y digital-ai-testing-mcp@latest setup clients add` once (optional) |

## Moving your settings

Some settings from before 3.0 have a replacement: `MCP_DEBUG_MODE` (and the stored option `debug`) became
`feedback-reporting`, and the folders `MCP_REMEDIATION_DIR`, `MCP_FEEDBACK_DIR`, `MCP_EXPLORATION_DIR`,
`MCP_FRAMEWORK_CHOICE_DIR`, `MCP_REPORT_DIR` and the report folder set with `setup reports <folder>` became one data
folder (`data-dir`, with `reports-in-data-dir` on for reports). They are still read, so nothing breaks.

- **See what you have:** `setup doctor` lists every setting from before 3.0 it finds, in this terminal, in the server's
  entry of each AI client it detects, or in the profiles file, with its replacement. `get_server_info` names the ones
  the running server was started with.
- **Replace them:** `setup doctor --migrate` (also `setup migrate`). It shows a plan and asks before it changes
  anything (outside a terminal, pass `--yes`). Then it:
  - stores the values as options (`feedback-reporting` from `MCP_DEBUG_MODE`; a stored `debug` is renamed);
  - sets the data folder, asking for one when none is set (or pass `--data-dir <folder>`). It suggests the old report
    folder if you had one, so a folder you added to Claude Desktop keeps holding your reports in its `reports/`
    subfolder; otherwise the settings folder. When a report folder is replaced, `reports-in-data-dir` is turned on;
  - moves the server's own files (maps, feedback notes, `test-frameworks.json`, reports) from the old folders into the
    data folder. Only the server's files are moved, never your other files, and nothing is overwritten: a file that
    already exists in the data folder stays where it was, and the answer names it;
  - removes the old variables from the server's entry in each AI client it detects, keeping a backup of the file
    (`<file>.digital-ai-testing.bak`); for Claude Code it uses Claude Code's own `claude mcp` commands;
  - names any variable set in your terminal, shell profile or `.env` file, which you remove yourself.

  Restart your AI clients afterwards.

Every active setting can now be kept with `setup options` instead of in each client's configuration; see
[the setup command](../README.md#the-setup-command).

## How to upgrade

- **npx entries (`digital-ai-testing-mcp@latest`):** restart your AI client; it starts 3.0.
- **A local copy made by `setup clients add` with a 3.0 beta:** it installs 3.0 at its next daily check if it follows
  releases, and tells you to restart the client. A copy that follows betas moves to the next beta instead; switch it with
  `setup update-policy latest`.
- **A pinned version or a global install:** change the version to `3.0.0`, or `npm install -g digital-ai-testing-mcp@latest`.
- **Docker:** the next start pulls `latest` (`--pull=always`); otherwise `docker pull ghcr.io/digitalai-opensource/digital-ai-testing-mcp:latest`.

Ask the AI to call `get_server_info` to confirm the version. It also shows where the server keeps its files.
