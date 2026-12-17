#!/usr/bin/env node

/**
 * Subconscious CLI — log in, then launch coding agents on your hosted models.
 *
 *   subc login | update-key | logout | whoami | upgrade — manage your API key
 *   subc <agent> [...args]            — launch or configure a coding agent
 *
 * Auth lives in ./auth.js, the agent launcher + registry in ./agents.js.
 */

import fs from 'node:fs/promises';
import {
  agentCommandName,
  agentList,
  isAgentHelpRequest,
  isHeadlessRequest,
  parseAgentAction,
  resolveAgent,
  runAgent,
} from './agents.js';
import {
  getApiKey,
  loginCommand,
  logoutCommand,
  updateApiKeyCommand,
  whoamiCommand,
} from './auth.js';
import { renderBanner } from './branding.js';
import { c } from './colors.js';
import { feedbackCommand, printFeedbackHelp } from './feedback.js';
import {
  harnessManifestCommand,
  printHarnessManifestHelp,
} from './harness-manifest.js';
import { headlessPromptIndex } from './headless-args.js';
import { resolveModelCatalog } from './models.js';
import { ensureSystemCa, refuseUnsupportedSystemCa } from './network.js';
import {
  configCommand,
  DEFAULT_PROFILE,
  loadProfile,
  modelsCommand,
  SUPPORTED_MODELS as PACKAGED_MODELS,
  printConfigHelp,
  RUNBOOK_DEFAULTS,
  resolvedModelSetting,
  systemCaEnabledFor,
  updatePlatformUrlCommand,
  updateUrlCommand,
  validateProfileName,
} from './profiles.js';
import { sessionsCommand } from './sessions.js';
import { printT3Help, t3Command } from './t3.js';
import { runTui } from './tui.js';
import { fetchLatestVersion, showUpdateNotice } from './update-check.js';
import { upgradeCommand } from './upgrade.js';
import { printUsageHelp, usageCommand } from './usage.js';

function isHelpArg(arg) {
  return arg === 'help' || arg === '-h' || arg === '--help';
}

// Commands that never make a network request.
const OFFLINE_COMMANDS = new Set([
  '--help',
  '-h',
  'help',
  'config',
  'update-key',
  'logout',
  'setup',
  'settings',
  'cursor',
]);

function needsNetwork(args) {
  // subc t3 status and uninstall must work offline.
  if (args[0] === 't3') return args[1] === 'install';
  return !OFFLINE_COMMANDS.has(args[0]) && !isHelpArg(args[1]);
}

function printHelp() {
  const agents = agentList()
    .map(
      ({ name, alias, action }) =>
        `    ${c.cyan}${alias.padEnd(13)}${c.reset}${c.dim}${action} ${name}${c.reset}`,
    )
    .join('\n');

  console.log(`${renderBanner()}

  ${c.bold}Usage${c.reset}
    ${c.cyan}subc${c.reset} <command> [...args]
    ${c.cyan}subc${c.reset} <command> help

  ${c.bold}Auth${c.reset}
    ${c.cyan}login${c.reset}        Authenticate and save your API key
    ${c.cyan}update-key${c.reset}   Replace the selected profile's API key
    ${c.cyan}update-url${c.reset}   Update the active profile's gateway URL automatically
    ${c.cyan}update-platform-url${c.reset}  Update the active profile's platform URL
    ${c.cyan}logout${c.reset}       Remove saved credentials
    ${c.cyan}whoami${c.reset}       Show current authentication status
    ${c.cyan}usage${c.reset}        Show billing, quota, and model usage
    ${c.cyan}feedback${c.reset}     Send feedback or get help from support
    ${c.cyan}upgrade${c.reset}      Upgrade this CLI to the latest version

  ${c.bold}Profiles${c.reset}
    ${c.cyan}config${c.reset}       List profiles, or show/edit one with ${c.dim}-p${c.reset}
    ${c.cyan}models${c.reset}       List available Subconscious models

  ${c.bold}Sessions${c.reset}
    ${c.cyan}sessions${c.reset}     Browse and resume local coding sessions across harnesses

  ${c.bold}Coding agents${c.reset}
${agents}
    ${c.cyan}harness-manifest${c.reset}  Print how each agent is installed and launched (JSON)

  ${c.bold}Hosts${c.reset}
    ${c.cyan}t3${c.reset}           Add Codex, Claude Code, and OpenCode providers to T3 Code (macOS, Linux)

  ${c.bold}Options${c.reset}
    ${c.dim}--model <id>${c.reset}   Model to use (profile MODEL, or first live catalog model if UNSET)
    ${c.dim}-p, --profile${c.reset}  Select a profile (default: default)
    ${c.dim}-h, --help${c.reset}     Show this help
    ${c.dim}-v, --version${c.reset}  Show version

  ${c.bold}Examples${c.reset}
    ${c.dim}$${c.reset} subc login
    ${c.dim}$${c.reset} subc upgrade
    ${c.dim}$${c.reset} subc upgrade --latest
    ${c.dim}$${c.reset} subc config
    ${c.dim}$${c.reset} subc config help
    ${c.dim}$${c.reset} subc -p staging config
    ${c.dim}$${c.reset} subc config edit vim
    ${c.dim}$${c.reset} subc sessions
    ${c.dim}$${c.reset} subc sessions resume claude:SESSION_ID --harness codex
    ${c.dim}$${c.reset} subc usage
    ${c.dim}$${c.reset} subc usage --json
    ${c.dim}$${c.reset} subc feedback --subject "Bug" --message "Playground won't load"
    ${c.dim}$${c.reset} subc claude
    ${c.dim}$${c.reset} subc claude help
    ${c.dim}$${c.reset} subc copilot install
    ${c.dim}$${c.reset} subc copilot uninstall
    ${c.dim}$${c.reset} subc pi install
    ${c.dim}$${c.reset} subc harness-manifest --json
    ${c.dim}$${c.reset} subc codex headless "fix the failing test"
    ${c.dim}$${c.reset} subc -p staging codex

  ${c.bold}Network${c.reset}
    Behind a proxy or a TLS-inspecting firewall? Run ${c.cyan}subc login help${c.reset}.

  ${c.dim}Need a hand? Run ${c.reset}${c.cyan}subc <command> help${c.reset}${c.dim} for command-specific usage,${c.reset}
  ${c.dim}or read the docs at ${c.reset}${c.cyan}https://docs.subconscious.dev${c.reset}${c.dim}.${c.reset}
`);
}

const COMMAND_HELP = {
  login: `
Usage:
  subc login
  subc -p NAME login
  subc login help

Authenticate and save an API key to the selected profile.
Opens a browser to a one-time login link. If the browser does not open, use the URL printed in the terminal.
To sign in without a browser, copy an API key from the dashboard and run subc update-key <your-api-key>.

Behind a proxy or firewall:
  If login fails with ENOTFOUND, ECONNREFUSED or a timeout, the network may require a proxy.
  Set HTTPS_PROXY=http://host:port (or http://user:pass@host:port) and retry.
  NO_PROXY=host1,.example.com lists hosts to reach directly, not through the proxy.
  If the error names a certificate (SELF_SIGNED_CERT_IN_CHAIN, UNABLE_TO_VERIFY_LEAF_SIGNATURE),
  the proxy re-signs TLS traffic. Ask IT for its root certificate, then either:
    export NODE_EXTRA_CA_CERTS=/path/to/corporate-root-ca.pem
    or set SYSTEM_CA=on in the profile (subc config edit) to trust the OS certificate store. Needs Node 22.15 or newer.
  If nothing works, subc update-key <your-api-key> saves a key without any network request.
`,
  logout: `
Usage:
  subc logout
  subc -p NAME logout
  subc logout help

Revoke the selected profile's login key on Subconscious, then remove the saved
key. Keys not created by subc login stay active. Non-secret settings are kept.
`,
  whoami: `
Usage:
  subc whoami
  subc -p NAME whoami
  subc whoami help

Show the current authentication status for the selected profile.
`,
  upgrade: `
Usage:
  subc upgrade
  subc upgrade --latest
  subc upgrade help

Upgrade subconscious-cli to the latest published version, the same way it
was installed: npm (or pnpm, yarn, bun), or the curl installer.

  subc upgrade           Prompt "Do you want to upgrade?" then install @latest
  subc upgrade --latest  Skip the prompt and install @latest
`,
  'update-key': `
Usage:
  subc update-key <api-key>
  subc -p NAME update-key <api-key>
  subc update-key help

Replace the selected profile's shared API key.
`,
  'update-url': `
Usage:
  subc update-url <gateway-url>
  subc update-url help

Update the active profile's gateway URL.
`,
  'update-platform-url': `
Usage:
  subc update-platform-url <platform-url>
  subc update-platform-url help

Update the active profile's platform URL for login, whoami, and usage.
`,
  usage: `
Usage:
  subc usage
  subc -p NAME usage
  subc usage --json
  subc usage help

Show billing mode, daily token allowance, credit balance, and per-model usage.
`,
  feedback: `
Usage:
  subc feedback
  subc feedback -s "..." -m "..."
  subc feedback help

Send a message to the Subconscious support team.
`,
  models: `
Usage:
  subc models
  subc models help

List available Subconscious models. The default is the profile MODEL,
or the first live catalog model if MODEL is UNSET.
`,
  sessions: `
Usage:
  subc sessions
  subc sessions resume <session-key>
  subc sessions resume <session-key> --harness <claude|codex|opencode|pi>
  subc sessions help

List locally stored sessions from supported coding harnesses. Resuming with the
original harness uses its native session. Choosing another harness starts a new
session with a bounded, text-only handoff from the source conversation.
`,
};

function printRetiredSetup(args = []) {
  const maybeAgent = resolveAgent(args[0]);
  const command = maybeAgent ? agentCommandName(maybeAgent) : 'copilot';
  console.error(`
  ${c.red}subc setup is no longer used.${c.reset} Use the agent command instead:

    ${c.cyan}subc ${command} install${c.reset}
    ${c.cyan}subc ${command} uninstall${c.reset}
    ${c.cyan}subc ${command} help${c.reset}
`);
}

function printRetiredSettings() {
  console.error(`
  ${c.red}subc settings is no longer used.${c.reset} Use:

    ${c.cyan}subc config${c.reset}                 List profiles
    ${c.cyan}subc -p NAME config${c.reset}         Show a profile
    ${c.cyan}subc -p NAME config edit${c.reset}    Open the profile env file
    ${c.cyan}subc config help${c.reset}
`);
}

function printRetiredCursor() {
  console.error(`
  ${c.red}subc no longer supports Cursor.${c.reset} Support ended in October 2026.

  To remove hooks that an earlier subc installed, open ~/.cursor/hooks.json
  and delete the subconscious-hook entries under beforeSubmitPrompt and
  preCompact. Then delete these files:

    ~/.cursor/hooks/subconscious-hook.sh
    ~/.cursor/subconscious-hooks.env

  On Windows, the files are under %USERPROFILE%\\.cursor instead:

    %USERPROFILE%\\.cursor\\hooks.json
    %USERPROFILE%\\.cursor\\hooks\\subconscious-hook.cjs
    %USERPROFILE%\\.cursor\\subconscious-windows.json
`);
}

const authCommands = {
  login: loginCommand,
  'update-key': updateApiKeyCommand,
  logout: logoutCommand,
  whoami: whoamiCommand,
};

/**
 * Position of the headless prompt in the full argv, or -1. It is decided on
 * the words left once profile flags are removed, which is what the agent
 * launcher sees, so both agree on whether the run is headless.
 */
function headlessPromptPosition(argv) {
  const kept = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const afterCommand = kept.slice(1).map((index) => argv[index]);
    if (
      kept.length > 0 &&
      headlessPromptIndex(afterCommand) === afterCommand.length
    ) {
      return i;
    }
    if (arg === '--') return -1;
    if (arg === '--profile' || arg === '-p') {
      i++;
      continue;
    }
    if (arg.startsWith('--profile=')) continue;
    kept.push(i);
  }
  return -1;
}

function extractProfile(argv) {
  let profileName = process.env.SUBC_PROFILE?.trim() || DEFAULT_PROFILE;
  let profileExplicit = false;
  const args = [];
  // The headless prompt is opaque, even when it looks like --profile.
  const promptIndex = headlessPromptPosition(argv);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (i === promptIndex) {
      args.push(arg);
      continue;
    }
    if (arg === '--') {
      args.push(...argv.slice(i));
      break;
    }
    if (arg === '--profile' || arg === '-p') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a profile name`);
      profileName = value;
      profileExplicit = true;
      continue;
    }
    if (arg.startsWith('--profile=')) {
      profileName = arg.slice('--profile='.length);
      profileExplicit = true;
      continue;
    }
    args.push(arg);
  }
  validateProfileName(profileName);
  return { args, profileName, profileExplicit };
}

function isAgentLaunchRequest(agent, agentArgs) {
  if (!agent || isHeadlessRequest(agent, agentArgs)) return false;
  if (isAgentHelpRequest(agentArgs)) return false;
  try {
    return parseAgentAction(agent, agentArgs).action === 'launch';
  } catch {
    return false;
  }
}

function requireNamedProfile(profile) {
  if (profile.name !== DEFAULT_PROFILE && !profile.exists) {
    throw new Error(
      `Profile '${profile.name}' does not exist. Create it with ` +
        `subc -p ${profile.name} config --api-key KEY`,
    );
  }
}

async function main() {
  let parsed = extractProfile(process.argv.slice(2));
  let { args, profileName, profileExplicit } = parsed;
  let command = args[0];

  // Version output must be fast and reliable even when npm or the gateway is
  // unavailable, so handle it before the automatic update check.
  if (command === '--version' || command === '-v') {
    const pkgPath = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf-8'));
    console.log(pkg.version);
    return;
  }

  // Machine-readable output: skip the update check so nothing else reaches
  // stdout and no npm request is made.
  if (command === 'harness-manifest') {
    if (isHelpArg(args[1])) {
      printHarnessManifestHelp();
      return;
    }
    harnessManifestCommand(args.slice(1));
    return;
  }

  // Trust the OS certificate store before any request when the profile opts in.
  // Node reads --use-system-ca at startup, so this re-execs once. Commands that
  // make no request skip it, so help and config edit still work on old Node.
  if (needsNetwork(args)) {
    const profile = await loadProfile(profileName);
    const systemCaEnabled = systemCaEnabledFor(profile);
    if (refuseUnsupportedSystemCa(systemCaEnabled, profile.path)) return;
    if (systemCaEnabled && (await ensureSystemCa())) return;
  }

  // T3 Code is a host, not an agent. It skips the update check, so status
  // and uninstall make no request and install output stays predictable.
  if (command === 't3') {
    process.exitCode = await t3Command(args.slice(1), { profileName });
    return;
  }

  const launchTui =
    !command &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    process.env.TERM !== 'dumb';

  // Headless runs are scripted: no npm request and no update prompt.
  const commandAgent = resolveAgent(command);
  const headless = Boolean(
    commandAgent && isHeadlessRequest(commandAgent, args.slice(1)),
  );
  const agentLaunch = isAgentLaunchRequest(commandAgent, args.slice(1));

  // Explicit commands can wait on npm. The TUI opens immediately and prompts
  // only after a newer version is found, and an agent launch keeps the update
  // check off the critical path: its registry request starts with launch
  // preparation and never delays or prompts ahead of the agent.
  if (!launchTui && !headless && !agentLaunch) {
    const update = await showUpdateNotice();
    if (update?.action === 'updated' || update?.action === 'cancel') return;
  }

  if (launchTui) {
    let disableUpdateCheck = false;
    for (;;) {
      const selection = await runTui({ profileName, disableUpdateCheck });
      if (selection?.updatePrompt) {
        const update = await showUpdateNotice({
          currentVersion: selection.installedVersion,
          latestVersion: selection.latestVersion,
        });
        if (update?.action === 'updated' || update?.action === 'cancel') return;
        disableUpdateCheck = true;
        continue;
      }
      if (!selection?.args?.length) return;
      if (selection.baseUrl?.trim()) {
        process.env.SUBCONSCIOUS_BASE_URL = selection.baseUrl.trim();
      }
      parsed = extractProfile(selection.args);
      ({ args, profileName, profileExplicit } = parsed);
      command = args[0];
      break;
    }
  }

  if (
    !command ||
    command === '--help' ||
    command === '-h' ||
    (command === 'help' && !args[1])
  ) {
    printHelp();
    return;
  }

  if (command === 'help') {
    if (!args[1] || isHelpArg(args[1])) {
      printHelp();
      return;
    }
    if (args[1] === 'cursor') {
      printRetiredCursor();
      process.exitCode = 1;
      return;
    }
    if (args[1] === 't3') {
      printT3Help();
      return;
    }
    const agent = resolveAgent(args[1]);
    if (!agent) throw new Error(`Unknown coding agent: ${args[1]}`);
    const profile = await loadProfile(profileName);
    await runAgent(agent, ['help'], { profile });
    return;
  }

  if (command === 'setup') {
    if (args[1] === 'cursor') printRetiredCursor();
    else printRetiredSetup(args.slice(1));
    process.exitCode = 1;
    return;
  }

  if (command === 'settings') {
    printRetiredSettings();
    process.exitCode = 1;
    return;
  }

  if (command === 'cursor') {
    printRetiredCursor();
    process.exitCode = 1;
    return;
  }

  const authHandler = authCommands[command];
  if (authHandler) {
    if (isHelpArg(args[1])) {
      console.log(COMMAND_HELP[command]);
      return;
    }
    const profile = await loadProfile(profileName);
    await authHandler(args.slice(1), { profile, profileName });
    return;
  }

  if (command === 'config') {
    if (isHelpArg(args[1])) {
      printConfigHelp();
      return;
    }
    await configCommand(args.slice(1), profileName, { profileExplicit });
    return;
  }

  if (command === 'models') {
    if (isHelpArg(args[1])) {
      console.log(COMMAND_HELP.models);
      return;
    }
    const profile = await loadProfile(profileName);
    const auth = await getApiKey(profile);
    const selectedModel = resolvedModelSetting(
      process.env.SUBCONSCIOUS_MODEL || profile.values.MODEL,
    );
    const baseUrl =
      process.env.SUBCONSCIOUS_BASE_URL?.trim() ||
      profile.values.GATEWAY_URL?.trim() ||
      RUNBOOK_DEFAULTS.GATEWAY_URL;
    const catalog = await resolveModelCatalog({
      baseUrl,
      apiKey: auth?.key,
      selectedModel,
      fallbackModels: PACKAGED_MODELS,
    });
    modelsCommand(catalog.models, {
      selectedModel,
      entries: catalog.entries,
      error: catalog.error,
      source: catalog.source,
      hasApiKey: Boolean(auth?.key),
    });
    return;
  }

  if (command === 'sessions') {
    if (isHelpArg(args[1])) {
      console.log(COMMAND_HELP.sessions);
      return;
    }
    const profile = await loadProfile(profileName);
    requireNamedProfile(profile);
    await sessionsCommand(args.slice(1), { profile });
    return;
  }

  if (command === 'upgrade') {
    if (isHelpArg(args[1])) {
      console.log(COMMAND_HELP.upgrade);
      return;
    }
    await upgradeCommand(args.slice(1));
    return;
  }

  if (command === 'update-url') {
    if (isHelpArg(args[1])) {
      console.log(COMMAND_HELP['update-url']);
      return;
    }
    await updateUrlCommand(args.slice(1), { profileName });
    return;
  }

  if (command === 'update-platform-url') {
    if (isHelpArg(args[1])) {
      console.log(COMMAND_HELP['update-platform-url']);
      return;
    }
    await updatePlatformUrlCommand(args.slice(1), { profileName });
    return;
  }

  if (command === 'usage') {
    if (isHelpArg(args[1])) {
      printUsageHelp();
      return;
    }
    const profile = await loadProfile(profileName);
    await usageCommand(args.slice(1), { profile, profileName });
    return;
  }

  if (command === 'feedback') {
    if (isHelpArg(args[1])) {
      printFeedbackHelp();
      return;
    }
    const profile = await loadProfile(profileName);
    await feedbackCommand(args.slice(1), { profile, profileName });
    return;
  }

  const agent = resolveAgent(command);
  if (agent) {
    const agentArgs = args.slice(1);
    const launchRequest = isAgentLaunchRequest(agent, agentArgs);
    const updateController = new AbortController();
    const updateCheckDisabled =
      process.env.SUBC_DISABLE_UPDATE_CHECK?.trim() === '1';
    // Start the registry request alongside launch preparation so a slow
    // registry never delays the agent. A result that has already arrived
    // before launch gets its notice; otherwise the request is abandoned when
    // the launch returns.
    const updateCheckPromise =
      launchRequest && !updateCheckDisabled
        ? fetchLatestVersion({ signal: updateController.signal }).catch(
            () => null,
          )
        : null;
    try {
      const profile = await loadProfile(profileName);
      if (!isAgentHelpRequest(agentArgs)) {
        const action = parseAgentAction(agent, agentArgs);
        if (action.action !== 'status' && action.action !== 'uninstall') {
          requireNamedProfile(profile);
        }
      }
      if (updateCheckPromise) {
        const latestVersion = await Promise.race([
          updateCheckPromise,
          new Promise((resolve) => setImmediate(() => resolve(null))),
        ]);
        if (latestVersion) {
          await showUpdateNotice({ latestVersion, interactive: false });
        }
      }
      await runAgent(agent, agentArgs, { profile });
    } finally {
      if (launchRequest) updateController.abort();
    }
    return;
  }

  console.error(`\n  ${c.red}Unknown command: ${command}${c.reset}`);
  printHelp();
  process.exit(1);
}

main().catch((error) => {
  console.error(`${c.red}${error.message}${c.reset}`);
  process.exit(1);
});
