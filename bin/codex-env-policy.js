// The user's own Codex shell_environment_policy.exclude lists, read from
// every config layer Codex might apply. A subc codex launch overrides
// shell_environment_policy.exclude with a -c list, and Codex keeps exactly
// one list: the override replaces whatever the user configured, so without
// this read the launch would put the very values they hid into
// ~/.codex/shell_snapshots (mode 644, left behind by a killed session;
// openai/codex#30971). subc unions the user's names into its override, and
// when a policy exists but cannot be read with certainty the launch passes
// no override at all and turns snapshots off instead, leaving the policy
// untouched.
//
// The layers: the user-level config.toml and profile config files under the
// Codex home — CODEX_HOME is the variable Codex documents, and subc's own
// tooling prints CODEX_DIR, so when they disagree every candidate is read,
// because an extra unioned list only narrows the snapshot further while
// trusting the wrong candidate could drop names Codex is hiding — and the
// project-scoped .codex/config.toml layers Codex loads for a trusted
// project (it walks from the project root down to the working directory;
// subc cannot know whether Codex trusts the project, so every layer it can
// find is unioned the same way).
//
// Profile config files are a layer too: Codex loads <name>.config.toml from
// the Codex home when a profile is selected (a --profile passthrough arg or
// the profile key in config.toml picks it), and a [shell_environment_policy]
// section there is honored — verified on codex-cli 0.166.0, which reports a
// config error in p.config.toml naming the section. subc cannot know which
// profile a launch selects, so every profile file in every layer directory
// is read and unioned like any other layer. The inline-table form of the
// same policy is not read: it fails closed (no override, snapshots off),
// because its exclude could hide names this reader cannot see.
// Patterns may carry the wildcards * and ? (EnvironmentVariablePattern),
// so names are kept verbatim.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The env names subc itself gives the gateway key on a codex launch. Kept
// in sync with the static value of the shell_environment_policy.exclude
// entry in bin/runbook/codex/agent.json, which carries it into the argv.
export const SNAPSHOT_EXCLUDE_OURS = [
  'SUBCONSCIOUS_API_KEY',
  'CODEX_API_KEY',
  'API_KEY',
  'SUBC_API_KEY',
];

// The first Codex release that applies shell_environment_policy.exclude to
// shell snapshots (openai/codex#48099). The runbook gate in
// bin/runbook/codex/run.sh compares against the same version.
const SNAPSHOT_EXCLUDE_SINCE = [0, 158, 0];

/**
 * The installed Codex version from `codex --version` output, pre-release
 * suffix included, or '' when none is readable — the caller's signal to
 * fail closed.
 */
export function parseCodexVersion(text) {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text));
  return match ? match[1] : '';
}

/**
 * True when a parsed Codex version predates the snapshot exclude fix
 * (openai/codex#48099), so its snapshots ignore
 * shell_environment_policy.exclude and must be turned off instead. A
 * pre-release of the fix's own version is cut from before the fix and
 * counts as old; a version this reader cannot parse fails closed the same
 * way, so a wrapper hiding or reformatting `codex --version` cannot
 * silently re-enable snapshots.
 */
export function codexSnapshotVersionOld(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(String(version).trim());
  if (!match) return true;
  for (let i = 0; i < SNAPSHOT_EXCLUDE_SINCE.length; i++) {
    const part = Number(match[i + 1]);
    if (part < SNAPSHOT_EXCLUDE_SINCE[i]) return true;
    if (part > SNAPSHOT_EXCLUDE_SINCE[i]) return false;
  }
  return match[4] !== undefined; // a pre-release of the fix's own version
}

/**
 * Parse config.toml text for the top-level shell_environment_policy.exclude
 * patterns: `none` when the policy sets no exclude, `ok` with the decoded
 * names when it does, `unparsable` when a policy exists but this reader
 * cannot be certain it saw every name — the caller's signal to leave the
 * user's config alone.
 */
export function parseShellEnvironmentExclude(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  const names = [];
  let found = false;
  let duplicate = false;
  let section = ''; // '' is the top level, before any [header]
  let i = 0;

  const unparsable = () => ({ status: 'unparsable', names: [] });
  const isInlineSpace = (c) => c === ' ' || c === '\t';
  const isBareKeyChar = (c) => /[A-Za-z0-9_-]/.test(c);

  // Whitespace, newlines, and # comments between tokens.
  const skipBlanks = () => {
    for (;;) {
      while (
        i < src.length &&
        (isInlineSpace(src[i]) || src[i] === '\n' || src[i] === '\r')
      )
        i++;
      if (src[i] === '#') {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }
      return;
    }
  };
  const skipInline = () => {
    while (i < src.length && isInlineSpace(src[i])) i++;
  };

  // One TOML string: "…" with backslash escapes, '…' verbatim, or their
  // triple-quoted multiline forms. Returns the decoded content, or null
  // when the text ends inside the string.
  const readString = () => {
    const quote = src[i];
    const triple = src.startsWith(quote.repeat(3), i);
    const delim = triple ? quote.repeat(3) : quote;
    i += delim.length;
    let out = '';
    for (;;) {
      if (i >= src.length) return null;
      if (triple) {
        // Only the triple delimiter ends the string; lone quotes are
        // content.
        if (src.startsWith(delim, i)) {
          i += delim.length;
          return out;
        }
      } else {
        if (src[i] === quote) {
          i++;
          return out;
        }
        if (src[i] === '\n') return null; // one-line forms
      }
      if (src[i] === '\\' && quote === '"') {
        i++;
        if (i >= src.length) return null;
        const c = src[i++];
        const simple = {
          b: '\b',
          t: '\t',
          n: '\n',
          f: '\f',
          r: '\r',
          '"': '"',
          '\\': '\\',
        };
        if (c in simple) out += simple[c];
        else if (c === 'u' || c === 'U') {
          const width = c === 'u' ? 4 : 8;
          const hex = src.slice(i, i + width);
          if (hex.length < width || !/^[0-9a-fA-F]+$/.test(hex)) return null;
          out += String.fromCodePoint(parseInt(hex, 16));
          i += width;
        } else return null; // unknown escape: not certain what Codex sees
      } else out += src[i++];
    }
  };

  // One value of any other key: strings use readString, arrays and inline
  // tables count their own brackets (strings inside included), anything
  // else runs to the end of the line. Returns false when the text ends
  // inside the value.
  const skipValue = () => {
    const c = src[i];
    if (c === '"' || c === "'") return readString() !== null;
    if (c === '[' || c === '{') {
      const close = c === '[' ? ']' : '}';
      const open = c;
      let depth = 0;
      for (;;) {
        if (i >= src.length) return false;
        const d = src[i];
        if (d === '"' || d === "'") {
          if (readString() === null) return false;
          continue;
        }
        if (d === close) {
          depth--;
          i++;
          if (depth === 0) return true;
          continue;
        }
        if (d === open) {
          depth++;
          i++;
          continue;
        }
        if (d === '\n' && close === '}') return false; // inline tables are one line
        i++;
      }
    }
    while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
    return true;
  };

  // The exclude value: a TOML array holding only strings.
  const readExcludeArray = () => {
    if (src[i] !== '[') return null;
    i++;
    const parsed = [];
    for (;;) {
      skipBlanks();
      if (i >= src.length) return null;
      if (src[i] === ']') {
        i++;
        return parsed;
      }
      if (src[i] !== '"' && src[i] !== "'") return null;
      const name = readString();
      if (name === null) return null;
      parsed.push(name);
      skipBlanks();
      if (src[i] === ',') {
        i++;
        continue;
      }
      if (src[i] === ']') {
        i++;
        return parsed;
      }
      return null;
    }
  };

  // One [header] or [[header]] name, quoted parts included, so
  // ["shell_environment_policy"] counts as the same table.
  const readSection = () => {
    const double = src.startsWith('[[', i);
    i += double ? 2 : 1;
    let name = '';
    for (;;) {
      skipInline();
      if (i >= src.length || src[i] === '\n') return null;
      if (src[i] === ']') {
        if (double) {
          if (!src.startsWith(']]', i)) return null;
          i += 2;
          return name;
        }
        i++;
        return name;
      }
      if (src[i] === '"' || src[i] === "'") {
        const part = readString();
        if (part === null) return null;
        name += part;
        continue;
      }
      if (src[i] === '.') {
        name += '.';
        i++;
        continue;
      }
      if (isBareKeyChar(src[i])) {
        name += src[i++];
        continue;
      }
      return null;
    }
  };

  // One key: bare characters with dots, quoted parts included, so
  // "shell_environment_policy".exclude is the same key as the dotted form.
  const readKey = () => {
    let name = '';
    for (;;) {
      skipInline();
      if (i >= src.length || src[i] === '\n' || src[i] === '\r')
        return name === '' ? null : name;
      if (src[i] === '"' || src[i] === "'") {
        const part = readString();
        if (part === null) return null;
        name += part;
        continue;
      }
      if (src[i] === '.') {
        if (name === '' || name.endsWith('.')) return null;
        name += '.';
        i++;
        continue;
      }
      if (isBareKeyChar(src[i])) {
        name += src[i++];
        continue;
      }
      return name === '' ? null : name;
    }
  };

  while (i < src.length) {
    skipBlanks();
    if (i >= src.length) break;
    if (src[i] === '[') {
      const header = readSection();
      if (header === null) return unparsable();
      section = header;
      continue;
    }
    const key = readKey();
    if (key === null) return unparsable();
    skipInline();
    if (src[i] !== '=') return unparsable();
    i++;
    skipInline();
    const target =
      (section === '' && key === 'shell_environment_policy.exclude') ||
      (section === 'shell_environment_policy' && key === 'exclude');
    if (target) {
      if (found) duplicate = true;
      found = true;
      const parsed = readExcludeArray();
      if (parsed === null) return unparsable();
      names.push(...parsed);
    } else if (section === '' && key === 'shell_environment_policy') {
      // The inline-table form of the same policy. Its exclude could hide
      // names this reader cannot see, so the launch fails closed instead:
      // no override, snapshots off, the user's config untouched.
      return unparsable();
    } else if (!skipValue()) {
      return unparsable();
    }
  }
  if (duplicate) return unparsable();
  return found ? { status: 'ok', names } : { status: 'none', names: [] };
}

/** The caller's names, deduplicated, minus the ones already in `ours`. */
export function extraExcludeNames(ours, theirs) {
  const own = new Set(ours);
  const seen = new Set();
  const names = [];
  for (const name of theirs)
    if (!own.has(name) && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  return names;
}

/** subc's names plus the user's, deduplicated, subc's first. */
export function unionExclude(ours, theirs) {
  return [...ours, ...extraExcludeNames(ours, theirs)];
}

/**
 * Every directory that might hold the user-level Codex config the launched
 * Codex reads: CODEX_HOME is the variable Codex documents, and subc's own
 * tooling prints CODEX_DIR, so when they disagree all candidates are
 * read — an extra unioned exclude list only narrows the snapshot further,
 * while trusting the wrong candidate could drop names Codex is hiding.
 */
export function codexConfigDirs(env, home = os.homedir()) {
  const dirs = [env.CODEX_HOME, env.CODEX_DIR, path.join(home, '.codex')];
  return [...new Set(dirs.filter(Boolean))];
}

/**
 * The project-scoped .codex directories Codex loads config.toml from for a
 * trusted project (developers.openai.com/codex/config-file/config-advanced):
 * it walks from the project root — by default the closest ancestor of the
 * working directory containing .git — down to the working directory, the
 * closest layer winning per key. subc cannot know whether Codex trusts the
 * project, so it unions every layer it can find: names Codex ends up not
 * applying only narrow the snapshot further. When no .git marks a root the
 * walk continues to the filesystem root rather than risk missing a layer.
 */
export function projectCodexConfigDirs(cwd = process.cwd()) {
  const dirs = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.push(path.join(dir, '.codex'));
    if (existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

/**
 * Every config file in a layer directory Codex might apply: config.toml,
 * plus one <name>.config.toml per profile. A profile config file is a full
 * config Codex loads from the Codex home when that profile is selected, and
 * its [shell_environment_policy] is honored, so a -c exclude list replaces
 * it like any other layer. subc cannot know which profile (if any) a launch
 * selects — the passthrough args and the user's config choose it — so every
 * profile file is read; an extra unioned name only narrows the snapshot
 * further. Profile files are sorted after config.toml for a stable order.
 */
function configLayersIn(dir) {
  const files = [path.join(dir, 'config.toml')];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return files;
  }
  for (const entry of entries.sort())
    if (entry.endsWith('.config.toml')) files.push(path.join(dir, entry));
  return files;
}

/**
 * The exclude names a subc codex launch must preserve: the user-level
 * config.toml and profile config files under the Codex home plus the
 * project-scoped layers, all unioned. A layer whose policy exists but
 * cannot be read with certainty makes the whole result unparsable, so the
 * launch fails closed: no override, snapshots off, every config file
 * untouched. A missing layer carries no policy of this kind.
 */
export function codexExcludeNames(
  env,
  home = os.homedir(),
  cwd = process.cwd(),
) {
  const names = [];
  const dirs = [
    ...new Set([...codexConfigDirs(env, home), ...projectCodexConfigDirs(cwd)]),
  ];
  for (const dir of dirs) {
    for (const file of configLayersIn(dir)) {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseShellEnvironmentExclude(text);
      if (parsed.status === 'unparsable') return parsed;
      names.push(...parsed.names);
    }
  }
  return { status: 'ok', names };
}

/**
 * The names the ${SUBC_CODEX_USER_EXCLUDES} fragments carry, so a caller
 * holding the rendered launch env can rebuild the exclude union without
 * reading the user's config files a second time. The fragments are one
 * `,<JSON string>` per name, the exact text the agent.json template splices
 * into its exclude value.
 */
export function userExcludeFragmentNames(fragments) {
  if (!fragments) return [];
  return JSON.parse(`[${String(fragments).replace(/^,/, '')}]`);
}

/**
 * The exclude union a codex launch passes, rebuilt from the launch env the
 * launcher already computed, or null when the launch passes no override
 * at all (the user's own policy could not be read with certainty, so the
 * runbook leaves their config alone and writes no snapshot).
 */
export function snapshotExcludeUnion(env) {
  if (env.SUBC_CODEX_SNAPSHOT_OFF === '1') return null;
  return unionExclude(
    SNAPSHOT_EXCLUDE_OURS,
    userExcludeFragmentNames(env.SUBC_CODEX_USER_EXCLUDES),
  );
}

// A -c assignment word starts with one of these when it overrides a piece
// of the snapshot guard: the exclude list the launch unions in, or the
// switch that decides whether a snapshot is written at all — including a
// whole `features` or `shell_environment_policy` table, whose nested keys
// Codex reads the same way.
const GUARDED_ASSIGNMENTS = [
  ['shell_environment_policy.exclude=', 'exclude'],
  ['features.shell_snapshot=', 'feature'],
  ['shell_environment_policy=', 'policy'],
  ['features=', 'features'],
];

/**
 * The flag text before a config assignment embedded in one word
 * (-ckey=value, -c=key=value, --config=key=value), or null when the word is
 * not an embedded assignment. A bare -c or --config is not one: its
 * assignment is the next word.
 */
function embeddedFlagPrefix(word) {
  for (const flag of ['--config', '-c']) {
    if (!word.startsWith(flag) || word === flag) continue;
    let rest = word.slice(flag.length);
    if (rest.startsWith('=')) rest = rest.slice(1);
    if (!rest) return null;
    return word.slice(0, word.length - rest.length);
  }
  return null;
}

// A one-line TOML string: "…" with the same backslash escapes the config
// reader accepts, or '…' verbatim. Returns the decoded content, or null
// when the text ends inside the string or carries an unknown escape.
function readInlineTomlString(src, at) {
  let i = at;
  const quote = src[i];
  i++;
  let out = '';
  for (;;) {
    if (i >= src.length || src[i] === '\n') return null;
    const c = src[i];
    if (c === quote) return { text: out, end: i + 1 };
    if (c === '\\' && quote === '"') {
      i++;
      if (i >= src.length) return null;
      const e = src[i++];
      const simple = {
        b: '\b',
        t: '\t',
        n: '\n',
        f: '\f',
        r: '\r',
        '"': '"',
        '\\': '\\',
      };
      if (e in simple) out += simple[e];
      else if (e === 'u' || e === 'U') {
        const width = e === 'u' ? 4 : 8;
        const hex = src.slice(i, i + width);
        if (hex.length < width || !/^[0-9a-fA-F]+$/.test(hex)) return null;
        out += String.fromCodePoint(parseInt(hex, 16));
        i += width;
      } else return null; // unknown escape: not certain what Codex sees
    } else {
      out += c;
      i++;
    }
  }
}

// A -c value Codex would read as a TOML array of strings beyond the JSON
// forms: single-quoted literal strings, a trailing comma, and whitespace
// (newlines included) between elements. Returns the strings, or null when
// the value is anything this reader cannot read with certainty.
function parseTomlStringArray(value) {
  const src = String(value);
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /[\t\n\r ]/.test(src[i])) i++;
  };
  skipWs();
  if (src[i] !== '[') return null;
  i++;
  const names = [];
  for (;;) {
    skipWs();
    if (i >= src.length) return null;
    if (src[i] === ']') {
      i++;
      break;
    }
    if (src[i] !== '"' && src[i] !== "'") return null;
    const part = readInlineTomlString(src, i);
    if (part === null) return null;
    names.push(part.text);
    i = part.end;
    skipWs();
    if (src[i] === ',') {
      i++;
      continue;
    }
    if (src[i] === ']') {
      i++;
      break;
    }
    return null;
  }
  skipWs();
  return i === src.length ? names : null;
}

// A -c value Codex would read as an array of strings, or null. Codex parses
// -c values as TOML, and a JSON array of strings is the form the two share;
// the TOML-only forms (single quotes, trailing commas) are read too, and
// anything else is treated as unmergeable.
function parseStringArray(value) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((n) => typeof n === 'string'))
      return parsed;
  } catch {
    // Not JSON: Codex reads TOML, whose arrays allow more than JSON's.
  }
  return parseTomlStringArray(value);
}

/**
 * The raw value text of a top-level key in a TOML inline table, 'absent'
 * when the key is not there, or null when the table cannot be scanned with
 * certainty. Only whole keys count: strings inside values are skipped, so
 * key-looking text inside a value cannot masquerade as a setting.
 */
function inlineTableValue(text, wanted) {
  const src = String(text);
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /[\t ]/.test(src[i])) i++;
  };
  // One key: bare characters with dots, quoted parts included, so
  // {"shell_snapshot"=true} and {a.b=1} read the way Codex reads them.
  const readKey = () => {
    let name = '';
    for (;;) {
      skipWs();
      if (i >= src.length || src[i] === '\n') return null;
      if (src[i] === '"' || src[i] === "'") {
        const part = readInlineTomlString(src, i);
        if (part === null) return null;
        name += part.text;
        i = part.end;
        continue;
      }
      if (/[A-Za-z0-9_-]/.test(src[i])) {
        name += src[i++];
        continue;
      }
      if (src[i] === '.' && name !== '' && !name.endsWith('.')) {
        name += '.';
        i++;
        continue;
      }
      return name === '' ? null : name;
    }
  };
  // One value: a string, an array or inline table (strings inside skipped),
  // or a bare value running to the key's end. Returns the raw value text,
  // or null when the text ends inside it.
  const scanValue = () => {
    const start = i;
    const c = src[i];
    if (c === '"' || c === "'") {
      const part = readInlineTomlString(src, i);
      if (part === null) return null;
      i = part.end;
      return src.slice(start, i).trim();
    }
    if (c === '[' || c === '{') {
      const close = c === '[' ? ']' : '}';
      const open = c;
      let depth = 0;
      for (;;) {
        if (i >= src.length) return null;
        const d = src[i];
        if (d === '"' || d === "'") {
          const part = readInlineTomlString(src, i);
          if (part === null) return null;
          i = part.end;
          continue;
        }
        if (d === '\n') return null; // inline values are one line
        if (d === close) {
          depth--;
          i++;
          if (depth === 0) return src.slice(start, i).trim();
          continue;
        }
        if (d === open) {
          depth++;
          i++;
          continue;
        }
        i++;
      }
    }
    while (i < src.length && src[i] !== ',' && src[i] !== '}') {
      if (src[i] === '"' || src[i] === "'" || src[i] === '\n') return null;
      i++;
    }
    if (i >= src.length) return null;
    return src.slice(start, i).trim();
  };
  skipWs();
  if (src[i] !== '{') return null;
  i++;
  let found = 'absent';
  let seen = false;
  skipWs();
  if (src[i] === '}') {
    i++;
  } else {
    for (;;) {
      const key = readKey();
      if (key === null) return null;
      skipWs();
      if (src[i] !== '=') return null;
      i++;
      skipWs();
      const value = scanValue();
      if (value === null) return null;
      if (key === wanted) {
        if (seen) return null; // a duplicate key: not certain what Codex does
        seen = true;
        found = value;
      }
      skipWs();
      if (src[i] === ',') {
        i++;
        continue;
      }
      if (src[i] === '}') {
        i++;
        break;
      }
      return null;
    }
  }
  skipWs();
  return i === src.length ? found : null;
}

/**
 * Rewrite passthrough codex args that would defeat the snapshot guard.
 * subc's own -c words come before the passthrough args, and Codex keeps the
 * last -c value for a key, so a user's own
 * `-c shell_environment_policy.exclude=[...]` would silently replace
 * subc's list and put the gateway key back into the mode-644 snapshot
 * (openai/codex#30971), and `-c features.shell_snapshot=true` would
 * re-enable the snapshots the launch turned off — on a Codex older than
 * 0.158.0, or behind a policy it could not read, where nothing else keeps
 * the key out. Their exclude list is treated as one more layer to union:
 * their names are kept, with subc's union merged into the same, still-last
 * word. Anything that cannot be merged with certainty while the launch
 * passes its own union — a list this reader cannot parse, or the policy in
 * inline-table form — is kept exactly as they wrote it, so it still
 * filters the tool environment the way they configured, and a
 * features.shell_snapshot=false word of subc's own is inserted right
 * after it, which no later word can leave undone. A whole features table
 * gets the same treatment when it sets shell_snapshot to anything but
 * false, whatever the union: a table that re-enables snapshots is guarded
 * even when the launch passes no override of its own. `union` is the
 * exclude list the launch itself passes, or null when it passes none
 * (snapshots already off); then the user's own exclude words have nothing
 * left to leak and only the snapshot switches are rewritten.
 */
export function guardCodexPassthroughArgs(words, union) {
  const out = [...words];
  // Keep the user's guarded word as they wrote it, and force snapshots off
  // in a word of subc's own right after it: Codex keeps the last value per
  // key, so their word still governs the tool environment while no
  // snapshot is written at all.
  const forceOffAfter = (index) => {
    out.splice(index + 1, 0, '-c', 'features.shell_snapshot=false');
  };
  for (let i = 0; i < out.length; i++) {
    const word = out[i];
    let index;
    let prefix;
    if (word === '-c' || word === '--config') {
      if (i + 1 >= out.length) continue; // dangling flag: Codex rejects it
      index = ++i; // the next word is this flag's assignment
      prefix = '';
    } else {
      prefix = embeddedFlagPrefix(word);
      if (prefix === null) continue;
      index = i;
    }
    const assignment = out[index].slice(prefix.length);
    const guarded = GUARDED_ASSIGNMENTS.find(([lead]) =>
      assignment.startsWith(lead),
    );
    if (!guarded) continue;
    const [, kind] = guarded;
    // A shell_snapshot override, true or false, must not re-enable what the
    // launch turned off; nothing after this word can undo the rewrite.
    if (kind === 'feature') {
      out[index] = `${prefix}features.shell_snapshot=false`;
      continue;
    }
    // A whole features table can carry settings of the user's that have
    // nothing to do with snapshots, so it stays exactly as they wrote it
    // unless it sets shell_snapshot to anything but false — then the
    // force-off word right after it overrides that key alone and their
    // other settings survive. A table this reader cannot scan with
    // certainty fails closed the same way.
    if (kind === 'features') {
      const snapshot = inlineTableValue(
        assignment.slice('features='.length),
        'shell_snapshot',
      );
      if (snapshot !== 'false' && snapshot !== 'absent') forceOffAfter(index);
      continue;
    }
    // The launch passes no override of its own (snapshots already off), so
    // the user's own exclude word has nothing left to leak: it stays as
    // they wrote it.
    if (!union) continue;
    if (kind === 'exclude') {
      const theirs = parseStringArray(
        assignment.slice('shell_environment_policy.exclude='.length),
      );
      if (theirs) {
        out[index] =
          `${prefix}shell_environment_policy.exclude=${JSON.stringify(unionExclude(union, theirs))}`;
        continue;
      }
    }
    // Their exclude word cannot be merged with certainty — a list this
    // reader cannot parse, or the policy in inline-table form — so it is
    // kept as the tool-environment filter they asked for, and the
    // force-off word right after it keeps every value it names, and the
    // gateway key, out of any snapshot.
    forceOffAfter(index);
  }
  return out;
}
