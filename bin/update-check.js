import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { LOGO_ART_SMALL_LINES } from './branding.js';
import { c, colorEnabled } from './colors.js';
import { proxyAwareFetch } from './network.js';
import { configDir } from './profiles.js';
import { spawnWindows } from './windows/process.js';

export const PACKAGE_NAME = 'subconscious-cli';
export const UPDATE_CHECK_TIMEOUT_MS = 1500;
export const UPDATE_CHECK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const INSTALL_SCRIPT_URL =
  'https://raw.githubusercontent.com/subconscious-systems/subconscious/main/scripts/install.sh';

const UPDATE_ACTIONS = ['Update now', 'Skip for now'];
const UPDATE_LOGO = LOGO_ART_SMALL_LINES;

function shellQuote(value) {
  const text = String(value);
  return /^[-/@A-Za-z0-9._:]+$/.test(text)
    ? text
    : `'${text.replaceAll("'", `'"'"'`)}'`;
}

/** The record scripts/install.sh leaves in the package it installed. */
function readCurlInstall(packageDir) {
  try {
    const record = JSON.parse(
      readFileSync(path.join(packageDir, '.subc-install.json'), 'utf-8'),
    );
    return record?.method === 'curl' && typeof record.bin_dir === 'string'
      ? record
      : null;
  } catch {
    return null;
  }
}

export function detectInstallTarget(
  here = fileURLToPath(import.meta.url),
  platform = process.platform,
) {
  const packageDir = path.resolve(path.dirname(here), '..');
  const curl = platform !== 'win32' && readCurlInstall(packageDir);
  if (curl) {
    // Rerun the installer into the same directories it used before.
    const display = `curl -fsSL ${INSTALL_SCRIPT_URL} | SUBC_INSTALL_DIR=${shellQuote(packageDir)} SUBC_BIN_DIR=${shellQuote(curl.bin_dir)} bash`;
    return {
      command: 'bash',
      args: ['-c', `set -o pipefail; ${display}`],
      display,
    };
  }
  const normalized = here.replace(/\\/g, '/');
  if (normalized.includes('/.pnpm/') || normalized.includes('/pnpm/global/')) {
    return {
      command: 'pnpm',
      args: ['add', '-g', `${PACKAGE_NAME}@latest`],
      display: `pnpm add -g ${PACKAGE_NAME}@latest`,
    };
  }
  if (normalized.includes('/.yarn/') || normalized.includes('/yarn/global/')) {
    return {
      command: 'yarn',
      args: ['global', 'add', `${PACKAGE_NAME}@latest`],
      display: `yarn global add ${PACKAGE_NAME}@latest`,
    };
  }
  if (normalized.includes('/.bun/install/global/')) {
    return {
      command: 'bun',
      args: ['add', '-g', `${PACKAGE_NAME}@latest`],
      display: `bun add -g ${PACKAGE_NAME}@latest`,
    };
  }

  const marker = `/lib/node_modules/${PACKAGE_NAME}/`;
  let prefix = normalized.includes(marker)
    ? normalized.slice(0, normalized.indexOf(marker))
    : '';
  if (!prefix && platform === 'win32') {
    const windowsMarker = `/node_modules/${PACKAGE_NAME}/`;
    if (normalized.includes(windowsMarker)) {
      prefix = normalized.slice(0, normalized.indexOf(windowsMarker));
    }
  }
  const args = ['install', '-g'];
  if (prefix) args.push('--prefix', prefix);
  args.push(`${PACKAGE_NAME}@latest`);
  return {
    command: 'npm',
    args,
    display: ['npm', ...args]
      .map(
        platform === 'win32'
          ? (value) =>
              /^[-/@A-Za-z0-9._:]+$/.test(value) ? value : `"${value}"`
          : shellQuote,
      )
      .join(' '),
    prefix,
  };
}

function parseVersion(version) {
  const match = String(version)
    .trim()
    .match(
      /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
    );
  if (!match) return null;
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4]?.split('.') || [],
  };
}

export function isVersion(version) {
  return parseVersion(version) !== null;
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;

  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    if (a[index] === undefined) return -1;
    if (b[index] === undefined) return 1;
    if (a[index] === b[index]) continue;

    const aNumber = /^\d+$/.test(a[index]) ? Number(a[index]) : null;
    const bNumber = /^\d+$/.test(b[index]) ? Number(b[index]) : null;
    if (aNumber !== null && bNumber !== null)
      return Math.sign(aNumber - bNumber);
    if (aNumber !== null) return -1;
    if (bNumber !== null) return 1;
    return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a, b) {
  const parsedA = parseVersion(a);
  const parsedB = parseVersion(b);
  if (!parsedA || !parsedB) return 0;

  for (let index = 0; index < parsedA.core.length; index++) {
    if (parsedA.core[index] !== parsedB.core[index]) {
      return Math.sign(parsedA.core[index] - parsedB.core[index]);
    }
  }
  return comparePrerelease(parsedA.prerelease, parsedB.prerelease);
}

export async function currentVersion() {
  const pkg = JSON.parse(
    await fs.readFile(new URL('../package.json', import.meta.url), 'utf-8'),
  );
  return pkg.version;
}

/** Where the latest-version lookup is cached, inside the subc config dir. */
export function updateCacheFile(dir = configDir()) {
  return path.join(dir, 'update-check.json');
}

async function readCachedLatestVersion(file, ttlMs) {
  try {
    const cached = JSON.parse(await fs.readFile(file, 'utf-8'));
    const version = isVersion(cached?.version) ? cached.version : null;
    const checkedAt = Number(cached?.checkedAt);
    if (!version || !Number.isFinite(checkedAt)) return null;
    return Date.now() - checkedAt < ttlMs ? version : null;
  } catch {
    return null;
  }
}

async function writeCachedLatestVersion(file, version) {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      `${JSON.stringify({ version, checkedAt: Date.now() })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Best-effort: a read-only config dir must not break the update check.
  }
}

/**
 * The latest published version, from the per-user cache while it is fresh,
 * else from the npm registry — which then refreshes the cache. The check
 * runs before every launch, so one registry round trip a day keeps its
 * wait off most launches without delaying a notice by more than that.
 */
export async function cachedLatestVersion(options = {}) {
  const file = options.cacheFile ?? updateCacheFile();
  const ttlMs = options.ttlMs ?? UPDATE_CHECK_CACHE_TTL_MS;
  const cached = await readCachedLatestVersion(file, ttlMs);
  if (cached) return cached;
  const version = await fetchLatestVersion(options);
  await writeCachedLatestVersion(file, version);
  return version;
}

export async function fetchLatestVersion(options = {}) {
  const fetchImpl = options.fetchImpl || proxyAwareFetch;
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const signal = options.signal;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  const onAbort = () => controller.abort();
  if (signal?.aborted) {
    const error = new Error('Update check was cancelled');
    error.name = 'AbortError';
    clearTimeout(timeout);
    throw error;
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const aborted = new Promise((_, reject) => {
      const fail = () => {
        const error = new Error(
          signal?.aborted
            ? 'Update check was cancelled'
            : 'Update check timed out',
        );
        error.name = 'AbortError';
        reject(error);
      };
      controller.signal.addEventListener('abort', fail, { once: true });
    });
    const response = await Promise.race([
      fetchImpl(`https://registry.npmjs.org/${PACKAGE_NAME}/latest`, {
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
        cache: 'no-store',
        signal: controller.signal,
      }),
      aborted,
    ]);
    if (!response.ok) throw new Error(`npm returned HTTP ${response.status}`);
    const payload = await response.json();
    if (!parseVersion(payload?.version))
      throw new Error('npm returned an invalid version');
    return payload.version;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    clearTimeout(timeout);
  }
}

export function renderUpdateNotice(installedVersion, latestVersion) {
  const logoWidth = Math.max(...UPDATE_LOGO.map((line) => line.length));
  const textWidth = 24;
  const gap = '  ';
  const innerWidth = logoWidth + gap.length + textWidth + 2;
  const border = `${c.orange}╭${'─'.repeat(innerWidth)}╮${c.reset}`;
  const bottom = `${c.orange}╰${'─'.repeat(innerWidth)}╯${c.reset}`;
  // Match SC's splash composition by bottom-aligning the copy beside the
  // eight-row logo, with a two-cell gutter between the two columns.
  const text = [
    { raw: '', value: '' },
    { raw: '', value: '' },
    { raw: '', value: '' },
    {
      raw: 'Subconscious CLI',
      value: `${c.orange}${c.bold}Subconscious CLI${c.reset}`,
    },
    { raw: 'Update available', value: `${c.bold}Update available${c.reset}` },
    { raw: '', value: '' },
    {
      raw: `${installedVersion}  →  ${latestVersion}`,
      value: `${c.dim}${installedVersion}${c.reset}  ${c.orange}→${c.reset}  ${c.orange}${c.bold}${latestVersion}${c.reset}`,
    },
    { raw: '', value: '' },
  ];
  const row = (logo, copy) => {
    const logoPadding = ' '.repeat(logoWidth - logo.length);
    const textPadding = ' '.repeat(textWidth - copy.raw.length);
    return `${c.orange}│${c.reset} ${c.orange}${logo}${logoPadding}${c.reset}${gap}${copy.value}${textPadding} ${c.orange}│${c.reset}`;
  };

  return [
    `  ${border}`,
    ...UPDATE_LOGO.map((logo, index) => `  ${row(logo, text[index])}`),
    `  ${bottom}`,
  ].join('\n');
}

export function renderUpdateOptions(selectedIndex = 0, versions = {}) {
  const installCommand =
    versions.installCommand || detectInstallTarget().display;
  const descriptions = [
    `Runs \`${installCommand}\``,
    versions.installedVersion
      ? `Continue this command with version ${versions.installedVersion}`
      : 'Continue this command without updating',
  ];

  return UPDATE_ACTIONS.map((label, index) => {
    const active = index === selectedIndex;
    const pointer = active ? `${c.orange}›${c.reset}` : ' ';
    const activeStyle = colorEnabled ? `${c.bgOrange}${c.black}` : c.inverse;
    const option = active
      ? `${activeStyle}${c.bold} ${label} ${c.reset}`
      : ` ${label} `;
    const descriptionStyle = active ? c.orangeSoft : c.dim;
    return `  ${pointer} ${option}\n      ${descriptionStyle}${descriptions[index]}${c.reset}`;
  }).join('\n');
}

export function moveUpdateSelection(selectedIndex, keyName) {
  if (keyName === 'up') {
    return (selectedIndex - 1 + UPDATE_ACTIONS.length) % UPDATE_ACTIONS.length;
  }
  if (keyName === 'down') return (selectedIndex + 1) % UPDATE_ACTIONS.length;
  return selectedIndex;
}

export async function selectUpdateAction(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stderr;
  const initiallyRaw = input.isRaw === true;
  let selectedIndex = options.selectedIndex ?? 0;
  const instructions = `  ${c.dim}Use ${c.orange}↑/↓${c.reset}${c.dim} to select  •  ${c.orange}Enter${c.reset}${c.dim} to confirm${c.reset}`;
  const render = () =>
    `${renderUpdateOptions(selectedIndex, {
      installedVersion: options.installedVersion,
      latestVersion: options.latestVersion,
      installCommand: options.installCommand,
    })}\n\n${instructions}`;
  const renderedLineCount = render().split('\n').length;

  readline.emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  output.write(`\x1b[?25l${render()}`);

  return new Promise((resolve) => {
    const finish = (action) => {
      input.off('keypress', onKeypress);
      if (!initiallyRaw) input.setRawMode(false);
      input.pause();
      output.write('\n\x1b[?25h');
      resolve(action);
    };

    const onKeypress = (_character, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        process.exitCode = 130;
        finish('cancel');
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        finish(selectedIndex === 0 ? 'update' : 'skip');
        return;
      }

      const nextIndex = moveUpdateSelection(selectedIndex, key.name);
      if (nextIndex === selectedIndex) return;
      selectedIndex = nextIndex;
      output.write(`\r\x1b[${renderedLineCount - 1}A\x1b[0J${render()}`);
    };

    input.on('keypress', onKeypress);
  });
}

export async function installLatest(options = {}) {
  const spawnImpl =
    options.spawnImpl || (process.platform === 'win32' ? spawnWindows : spawn);
  const target = options.target || detectInstallTarget();
  return new Promise((resolve) => {
    const child = spawnImpl(target.command, target.args, {
      stdio: 'inherit',
    });
    child.on('error', () => resolve(false));
    child.on('exit', async (code) => {
      if (code !== 0) {
        resolve(false);
        return;
      }
      if (!options.expectedVersion) {
        resolve(true);
        return;
      }
      try {
        const readVersion = options.readVersion || currentVersion;
        const actualVersion = await readVersion();
        resolve(compareVersions(actualVersion, options.expectedVersion) >= 0);
      } catch {
        resolve(false);
      }
    });
  });
}

export async function showUpdateNotice(options = {}) {
  const disabled =
    options.disabled ?? process.env.SUBC_DISABLE_UPDATE_CHECK?.trim() === '1';
  if (disabled) return null;

  try {
    const installedVersion = options.currentVersion || (await currentVersion());
    const latestVersion =
      options.latestVersion ||
      (await cachedLatestVersion({
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        cacheFile: options.updateCacheFile,
        ttlMs: options.updateCacheTtlMs,
      }));
    if (compareVersions(latestVersion, installedVersion) <= 0) return null;

    const notice = renderUpdateNotice(installedVersion, latestVersion);
    const write = options.write || ((text) => process.stderr.write(text));
    write(`\n${notice}\n\n`);

    const interactive =
      options.interactive ??
      (process.stdin.isTTY === true && process.stderr.isTTY === true);
    if (!interactive)
      return { installedVersion, latestVersion, action: 'skip' };

    const select = options.select || selectUpdateAction;
    const installTarget = options.installTarget || detectInstallTarget();
    const action = await select({
      installedVersion,
      latestVersion,
      installCommand: installTarget.display,
    });
    if (action === 'cancel') return { installedVersion, latestVersion, action };
    if (action === 'skip') {
      write(`\n  ${c.dim}Skipping update.${c.reset}\n\n`);
      return { installedVersion, latestVersion, action };
    }

    write(
      `\n  ${c.cyan}Updating ${PACKAGE_NAME} to ${latestVersion}...${c.reset}\n\n`,
    );
    const install =
      options.install ||
      ((expectedVersion) =>
        installLatest({ expectedVersion, target: installTarget }));
    const installed = await install(latestVersion);
    if (installed) {
      write(
        `\n  ${c.green}${c.bold}Update complete.${c.reset} Re-run your subc command.\n\n`,
      );
      return { installedVersion, latestVersion, action: 'updated' };
    }

    write(
      `\n  ${c.red}Update failed or the running installation stayed unchanged.${c.reset}\n`,
    );
    write(`  Try the exact detected install target manually:\n\n`);
    write(`    ${c.cyan}${installTarget.display}${c.reset}\n\n`);
    return { installedVersion, latestVersion, action: 'failed' };
  } catch {
    // Update discovery must never prevent the requested command from running.
    return null;
  }
}
