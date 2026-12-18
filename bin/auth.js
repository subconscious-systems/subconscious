/**
 * Authentication + credential storage for the Subconscious CLI.
 *
 * Login flow (device code):
 *  1. CLI asks the platform for a device code and a short user code.
 *  2. Opens {platformUrl}/cli/device?code=... in any browser.
 *  3. Polls the platform until the signed-in browser approves the code.
 *  4. The platform mints a new key for this machine. It is saved to the macOS
 *     Keychain, or to the 0600 ~/.subconscious/config.json where there is
 *     no Keychain, and the runbook profile is created without it.
 *
 * Override SUBCONSCIOUS_URL env var for local development
 * (e.g. http://localhost:3000). Production defaults to platform.subconscious.dev.
 */

import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { c } from './colors.js';
import { createCredentialStore } from './credential-store.js';
import {
  describeFetchError,
  proxyAwareFetch,
  proxyHint,
  tlsTrustHint,
} from './network.js';
import {
  clearProfileApiKey,
  DEFAULT_PROFILE,
  ensureProfile,
} from './profiles.js';
import { printLoginUpgradeWarning } from './upgrade.js';
import { openWindowsBrowser } from './windows/process.js';

function configDir() {
  return (
    process.env.SUBC_CONFIG_DIR?.trim() ||
    path.join(os.homedir(), '.subconscious')
  );
}

function configFile() {
  return path.join(configDir(), 'config.json');
}

function legacyConfigFile() {
  if (process.env.SUBC_CONFIG_DIR?.trim()) return null;
  return path.join(os.homedir(), '.subcon', 'config.json');
}

function keyFile() {
  return path.join(configDir(), '.key');
}

// Encrypts the API key at rest (AES-256-GCM) using a per-install key stored
// in a separate 0o600 file, so leaking config.json alone does not expose it.
async function getEncryptionKey() {
  try {
    return await fs.readFile(keyFile());
  } catch {
    await fs.mkdir(configDir(), { recursive: true });
    const key = crypto.randomBytes(32);
    await fs.writeFile(keyFile(), key);
    await fs.chmod(keyFile(), 0o600);
    return key;
  }
}

async function encryptApiKey(plaintext) {
  const key = await getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf-8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    'base64',
  );
}

async function decryptApiKey(encoded) {
  const key = await getEncryptionKey();
  const data = Buffer.from(encoded, 'base64');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    data.subarray(0, 12),
  );
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([
    decipher.update(data.subarray(28)),
    decipher.final(),
  ]).toString('utf-8');
}
// Defaults to the platform host. Developers set SUBCONSCIOUS_URL for local dev.
export const DEFAULT_PLATFORM_URL = 'https://platform.subconscious.dev';

export function getPlatformUrl(profile) {
  const fromEnv = process.env.SUBCONSCIOUS_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  const fromProfile = profile?.values?.PLATFORM_URL?.trim();
  if (fromProfile) return fromProfile.replace(/\/$/, '');
  return DEFAULT_PLATFORM_URL;
}

async function loadConfig() {
  try {
    const content = await fs.readFile(configFile(), 'utf-8');
    const config = JSON.parse(content);
    if (config.subconscious_api_key) {
      try {
        config.subconscious_api_key = await decryptApiKey(
          config.subconscious_api_key,
        );
      } catch {
        // Legacy plaintext key from before encryption was added; it will
        // be re-encrypted the next time saveConfig() runs.
      }
    }
    return config;
  } catch (error) {
    if (error.code !== 'ENOENT' || !legacyConfigFile()) return {};
  }

  try {
    const content = await fs.readFile(legacyConfigFile(), 'utf-8');
    const config = JSON.parse(content);
    await saveConfig(config);
    return config;
  } catch {
    return {};
  }
}

async function saveConfig(config) {
  await fs.mkdir(configDir(), { recursive: true });
  const toWrite = config.subconscious_api_key
    ? {
        ...config,
        subconscious_api_key: await encryptApiKey(config.subconscious_api_key),
      }
    : config;
  await fs.writeFile(configFile(), JSON.stringify(toWrite, null, 2), 'utf-8');
  await fs.chmod(configFile(), 0o600);
}

const defaultCredentialStore = () => createCredentialStore();

export async function getApiKey(
  profile,
  { credentialStore = defaultCredentialStore() } = {},
) {
  const envKey = process.env.SUBCONSCIOUS_API_KEY?.trim();
  if (envKey) return { key: envKey, source: 'SUBCONSCIOUS_API_KEY env var' };

  const profileKey = profile?.values?.API_KEY?.trim();
  if (profileKey) return { key: profileKey, source: profile.path };

  const profileName = profile?.name || DEFAULT_PROFILE;
  const storedKey = await credentialStore.read(profileName);
  if (storedKey) return { key: storedKey, source: credentialStore.label };

  if (profileName !== DEFAULT_PROFILE) return null;

  const config = await loadConfig();
  if (config.subconscious_api_key) {
    return {
      key: config.subconscious_api_key,
      source: '~/.subconscious/config.json',
    };
  }
  return null;
}

// ── Browser opener ──────────────────────────────────────────────────────

function openBrowser(url) {
  if (process.platform === 'win32') {
    void openWindowsBrowser(url)
      .then((code) => {
        if (code) throw new Error('Browser could not be opened');
      })
      .catch(() => console.log(`Please open this URL manually:\n\n  ${url}\n`));
    return;
  }
  const cmd =
    process.platform === 'darwin'
      ? `open "${url}"`
      : process.platform === 'win32'
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, (err) => {
    if (err) {
      console.log(
        `\n${c.yellow}Could not open browser automatically.${c.reset}`,
      );
      console.log(`Please open this URL manually:\n`);
      console.log(`  ${c.underline}${c.cyan}${url}${c.reset}\n`);
    }
  });
}

const DEVICE_POLL_INTERVAL_MS = 2000;
const DEVICE_POLL_TIMEOUT_MS = 5 * 60 * 1000;

function terminalLink(url) {
  return `\u001b]8;;${url}\u0007${url}\u001b]8;;\u0007`;
}

export async function registerDeviceLogin(
  platformUrl,
  fetchImpl = proxyAwareFetch,
) {
  // The hostname only names the key the platform mints for this machine.
  const res = await fetchImpl(`${platformUrl}/api/cli/device/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostname: os.hostname() }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || 'Could not start CLI login.');
  }
  if (!data.device_code || !data.user_code) {
    throw new Error('CLI login response was missing a device code.');
  }
  return data;
}

export async function pollDeviceLogin(
  platformUrl,
  deviceCode,
  fetchImpl = proxyAwareFetch,
) {
  const res = await fetchImpl(`${platformUrl}/api/cli/device/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.key) return { status: 'approved', key: data.key };
  if (data.error === 'authorization_pending') return { status: 'pending' };
  if (data.error === 'expired') return { status: 'expired' };
  throw new Error(data.message || data.error || 'CLI login failed.');
}

function printDeviceInstructions(platformUrl, userCode) {
  const deviceUrl = `${platformUrl}/cli/device`;
  const verificationUrl = `${deviceUrl}?code=${encodeURIComponent(userCode)}`;
  console.log(`  ${c.dim}Opening browser to sign in...${c.reset}`);
  console.log();
  console.log(`  ${c.dim}If a window doesn't open, go to:${c.reset}`);
  console.log(
    `  ${c.underline}${c.cyan}${terminalLink(verificationUrl)}${c.reset}`,
  );
  console.log();
  console.log(
    `  ${c.dim}Or open ${c.reset}${c.underline}${c.cyan}${terminalLink(deviceUrl)}${c.reset}${c.dim} and enter:${c.reset} ${c.bold}${userCode}${c.reset}`,
  );
  console.log();
  return verificationUrl;
}

function printLoginFallback() {
  console.error(
    `  ${c.dim}You can also copy an API key from the dashboard and run${c.reset} ${c.cyan}subc update-key <your-api-key>${c.reset}${c.dim}, which needs no network.${c.reset}`,
  );
}

// Render a login failure with the real underlying network cause. Node's fetch
// reports every connection problem as a bare "fetch failed"; the diagnostic
// (`ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`, TLS, proxy) lives on `cause`.
function printLoginFailure(platformUrl, error) {
  const message = describeFetchError(error);
  console.error(`  ${c.red}✗ ${message}${c.reset}`);
  const hint = tlsTrustHint(error);
  if (hint) {
    console.error(`  ${c.yellow}${hint}${c.reset}`);
    return;
  }
  const proxy = proxyHint(error, platformUrl);
  if (proxy) console.error(`  ${c.dim}${proxy}${c.reset}`);
}

/**
 * Saves a key to the credential store when there is one, clearing any older
 * plaintext copy, else to the 0600 config file (default profile) or profile.
 *
 * @returns - the profile, and the label of the store that holds the key
 *   (null when it went to a file).
 */
async function saveLoginKey(profileName, token, credentialStore) {
  if (await credentialStore.write(profileName, token)) {
    if (profileName === DEFAULT_PROFILE) {
      const config = await loadConfig();
      if (config.subconscious_api_key) {
        delete config.subconscious_api_key;
        await saveConfig(config);
      }
    }
    const profile = await ensureProfile(profileName, '');
    return { profile, storedIn: credentialStore.label };
  }
  if (profileName === DEFAULT_PROFILE) {
    const config = await loadConfig();
    config.subconscious_api_key = token;
    await saveConfig(config);
  }
  return { profile: await ensureProfile(profileName, token), storedIn: null };
}

function printKeyLocation(profileName, storedIn, credentialStore) {
  if (storedIn) {
    console.log(`  ${c.dim}Stored in ${storedIn}.${c.reset}`);
    return;
  }
  if (credentialStore.label) {
    console.log(
      `  ${c.yellow}Could not use the ${credentialStore.label}; saved to a file only you can read.${c.reset}`,
    );
  }
  if (profileName === DEFAULT_PROFILE) {
    console.log(`  ${c.dim}Saved to ~/.subconscious/config.json${c.reset}`);
  }
}

/** Asks the platform whether a stored key still works. Unknown counts as valid. */
async function storedKeyRejected(platformUrl, key, fetchImpl) {
  try {
    const res = await fetchImpl(`${platformUrl}/api/cli/whoami`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    });
    return res.status === 401;
  } catch {
    return false;
  }
}

export async function loginCommand(_argv = [], options = {}) {
  const profileName = options.profileName || DEFAULT_PROFILE;
  const credentialStore = options.credentialStore || defaultCredentialStore();
  const fetchImpl = options.fetchImpl || proxyAwareFetch;
  const platformUrl = getPlatformUrl(options.profile);
  const existing = await getApiKey(
    options.profile ?? { name: profileName, values: {} },
    { credentialStore },
  );

  // A revoked or expired key (CLI keys unused for 30 days are revoked) should
  // not block a fresh login.
  if (
    existing &&
    (await storedKeyRejected(platformUrl, existing.key, fetchImpl))
  ) {
    console.log(
      `\n  ${c.yellow}Your saved key is no longer valid. Logging in again.${c.reset}`,
    );
  } else if (existing) {
    const profile = await ensureProfile(profileName, existing.key);
    const logout =
      profileName === DEFAULT_PROFILE
        ? 'subc logout'
        : `subc --profile ${profileName} logout`;
    const masked = `${existing.key.slice(0, 8)}...${existing.key.slice(-4)}`;
    console.log(`\n${c.yellow}Already logged in.${c.reset}`);
    console.log(`  Key: ${c.dim}${masked}${c.reset}`);
    console.log(`  Profile: ${c.dim}${profile.path}${c.reset}`);
    console.log(
      `\n  Run ${c.cyan}${logout}${c.reset} first to switch accounts.\n`,
    );
    return;
  }

  console.log();
  console.log(
    `  ${c.magenta}${c.bold}Subconscious${c.reset} ${c.dim}— CLI Login${c.reset}`,
  );
  console.log();

  let registered;
  try {
    registered = await registerDeviceLogin(platformUrl, fetchImpl);
  } catch (error) {
    printLoginFailure(platformUrl, error);
    printLoginFallback();
    console.log();
    process.exitCode = 1;
    return;
  }

  const verificationUrl = printDeviceInstructions(
    platformUrl,
    registered.user_code,
  );
  (options.openBrowser || openBrowser)(verificationUrl);

  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  const spinner = setInterval(() => {
    process.stdout.write(
      `\r  ${c.cyan}${frames[i++ % frames.length]}${c.reset} Waiting for authentication...`,
    );
  }, 80);

  const started = Date.now();
  let cancelled = false;
  const onSigint = () => {
    cancelled = true;
  };
  process.on('SIGINT', onSigint);

  try {
    while (!cancelled) {
      if (Date.now() - started > DEVICE_POLL_TIMEOUT_MS) {
        throw new Error('Authentication timed out (5 min). Please try again.');
      }
      const polled = await pollDeviceLogin(
        platformUrl,
        registered.device_code,
        fetchImpl,
      );
      if (polled.status === 'approved') {
        clearInterval(spinner);
        process.stdout.write(`\r${' '.repeat(50)}\r`);
        const { profile, storedIn } = await saveLoginKey(
          profileName,
          polled.key,
          credentialStore,
        );
        const masked = `${polled.key.slice(0, 8)}...${polled.key.slice(-4)}`;
        console.log(`  ${c.green}${c.bold}✓ Logged in successfully!${c.reset}`);
        console.log(
          `  ${c.dim}Created a new key for this machine: ${masked}${c.reset}`,
        );
        printKeyLocation(profileName, storedIn, credentialStore);
        console.log(
          `  ${c.dim}Login keys unused for 30 days are revoked automatically.${c.reset}`,
        );
        console.log(`  ${c.dim}Runbook profile: ${profile.path}${c.reset}`);
        console.log(
          `  ${c.dim}Launch a terminal agent with ${c.reset}${c.cyan}subc claude${c.reset}${c.dim}, or set up VS Code Copilot with ${c.reset}${c.cyan}subc copilot install${c.reset}${c.dim}.${c.reset}`,
        );
        console.log(
          `  ${c.dim}Pi needs ${c.reset}${c.cyan}subc pi install${c.reset}${c.dim} first. List profiles with ${c.reset}${c.cyan}subc config${c.reset}${c.dim}.${c.reset}`,
        );
        console.log();
        return;
      }
      if (polled.status === 'expired') {
        throw new Error('Login code expired. Please try again.');
      }
      await new Promise((resolve) =>
        setTimeout(resolve, DEVICE_POLL_INTERVAL_MS),
      );
    }
    clearInterval(spinner);
    process.stdout.write(`\r${' '.repeat(50)}\r`);
    console.log(`\n  ${c.dim}Login cancelled.${c.reset}\n`);
    process.exitCode = 1;
  } catch (error) {
    clearInterval(spinner);
    process.stdout.write(`\r${' '.repeat(50)}\r`);
    printLoginFailure(platformUrl, error);
    printLoginFallback();
    console.log();
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

export async function updateApiKeyCommand(argv = [], options = {}) {
  if (argv.length !== 1 || !argv[0]?.trim()) {
    throw new Error('Usage: subc update-key <api-key>');
  }

  const key = argv[0].trim();
  const profileName = options.profileName || DEFAULT_PROFILE;
  const credentialStore = options.credentialStore || defaultCredentialStore();
  const { profile, storedIn } = await saveLoginKey(
    profileName,
    key,
    credentialStore,
  );

  const masked =
    key.length <= 12 ? '********' : `${key.slice(0, 8)}...${key.slice(-4)}`;
  console.log(`\n  ${c.green}${c.bold}✓ API key updated.${c.reset}`);
  console.log(`  ${c.dim}Profile: ${profile.path}${c.reset}`);
  console.log(`  ${c.dim}Key:     ${masked}${c.reset}`);
  printKeyLocation(profileName, storedIn, credentialStore);
  if (process.env.SUBCONSCIOUS_API_KEY?.trim()) {
    console.log(
      `\n  ${c.yellow}SUBCONSCIOUS_API_KEY is set and will override this saved key.${c.reset}`,
    );
  }
  console.log();
}

/**
 * Asks the platform to revoke a saved key before logout forgets it. Only keys
 * minted by `subc login` are revoked; the platform leaves any other key alone.
 * @returns {Promise<'revoked' | 'already_revoked' | 'not_cli_key' | {failed: string}>}
 */
async function revokeSavedKey(platformUrl, key, fetchImpl) {
  try {
    const res = await fetchImpl(`${platformUrl}/api/cli/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 409) return 'not_cli_key';
    if (!res.ok) return { failed: `HTTP ${res.status}` };
    const body = await res.json().catch(() => ({}));
    return body.revoked ? 'revoked' : 'already_revoked';
  } catch (error) {
    return { failed: describeFetchError(error) };
  }
}

function printRevocation(revocation, platformUrl) {
  if (revocation === 'revoked') {
    console.log(`  ${c.green}✓${c.reset} Revoked this machine's login key.`);
  } else if (revocation === 'not_cli_key') {
    console.log(
      `  ${c.dim}This key was not created by subc login, so it stays active. Manage it at ${platformUrl}/api-keys.${c.reset}`,
    );
  } else if (revocation?.failed) {
    console.log(
      `  ${c.yellow}Could not revoke the key (${revocation.failed}). It stays active until you delete it at ${platformUrl}/api-keys, or until it goes 30 days unused.${c.reset}`,
    );
  }
}

/** The key logout will forget. An env var key is not saved, so it is left out. */
async function savedKey(profile, profileName, credentialStore, config) {
  const fromProfile = profile?.values?.API_KEY?.trim();
  if (fromProfile) return fromProfile;
  const fromStore = await credentialStore.read(profileName);
  if (fromStore) return fromStore;
  return profileName === DEFAULT_PROFILE ? config.subconscious_api_key : null;
}

export async function logoutCommand(_argv = [], options = {}) {
  const profileName = options.profileName || DEFAULT_PROFILE;
  const credentialStore = options.credentialStore || defaultCredentialStore();
  const fetchImpl = options.fetchImpl || proxyAwareFetch;
  const platformUrl = getPlatformUrl(options.profile);
  const config = await loadConfig();

  // Revoke first, while the key is still at hand. Logout finishes locally
  // either way, so a network failure never leaves the user logged in.
  const key = await savedKey(
    options.profile,
    profileName,
    credentialStore,
    config,
  );
  const revocation = key
    ? await revokeSavedKey(platformUrl, key, fetchImpl)
    : null;

  const clearedStore = await credentialStore.remove(profileName);
  const clearedProfile = await clearProfileApiKey(profileName);
  const clearSavedConfig =
    profileName === DEFAULT_PROFILE && config.subconscious_api_key;

  if (!clearSavedConfig && !clearedProfile && !clearedStore) {
    console.log(`\n  ${c.dim}Not logged in.${c.reset}\n`);
    return;
  }

  if (clearSavedConfig) {
    delete config.subconscious_api_key;
    await saveConfig(config);
  }

  console.log(
    `\n  ${c.green}✓${c.reset} Logged out of profile '${profileName}'.${c.reset}`,
  );
  printRevocation(revocation, platformUrl);
  console.log();
}

export async function whoamiCommand(_argv = [], options = {}) {
  const auth = await getApiKey(options.profile);
  const profileFlag =
    options.profileName && options.profileName !== DEFAULT_PROFILE
      ? `--profile ${options.profileName} `
      : '';

  if (!auth) {
    console.log(`\n  ${c.dim}Not logged in.${c.reset}`);
    console.log(
      `  Run ${c.cyan}subc ${profileFlag}login${c.reset} to get started.\n`,
    );
    return;
  }

  const { key, source } = auth;
  const masked = `${key.slice(0, 8)}...${key.slice(-4)}`;

  console.log();

  // Validate the key against the server; falls back to offline display if unreachable
  try {
    const res = await proxyAwareFetch(
      `${getPlatformUrl(options.profile)}/api/cli/whoami`,
      {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5000),
      },
    );

    if (res.status === 404) {
      printLoginUpgradeWarning();
      return;
    }

    if (res.ok) {
      const data = await res.json();
      console.log(`  ${c.green}✓ Authenticated${c.reset}`);
      if (data.organization) {
        console.log(`  ${c.dim}Org:    ${c.reset}${data.organization}`);
      }
      console.log(`  ${c.dim}Key:    ${masked}${c.reset}`);
      console.log(`  ${c.dim}Source: ${source}${c.reset}`);
    } else if (res.status === 401) {
      console.log(`  ${c.red}✗ Key is invalid or revoked${c.reset}`);
      console.log(`  ${c.dim}Key:    ${masked}${c.reset}`);
      console.log(`  ${c.dim}Source: ${source}${c.reset}`);
      console.log();
      console.log(
        `  Run ${c.cyan}subc ${profileFlag}logout${c.reset} then ${c.cyan}subc ${profileFlag}login${c.reset} to re-authenticate.`,
      );
    } else {
      // Only a 401 means the key was rejected. A 5xx or 429 says nothing
      // about the key, so don't tell the user to log out.
      console.log(
        `  ${c.yellow}Could not verify the key (platform returned HTTP ${res.status})${c.reset}`,
      );
      console.log(`  ${c.dim}Key:    ${masked}${c.reset}`);
      console.log(`  ${c.dim}Source: ${source}${c.reset}`);
    }
  } catch {
    console.log(
      `  ${c.green}✓ Authenticated${c.reset} ${c.dim}(offline — key not verified)${c.reset}`,
    );
    console.log(`  ${c.dim}Key:    ${masked}${c.reset}`);
    console.log(`  ${c.dim}Source: ${source}${c.reset}`);
  }

  console.log();
}
