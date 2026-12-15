// Codex replaces the configured exclude list when subc supplies one on the command line.
// Preserve names from every applicable layer, or disable snapshots if a policy is ambiguous.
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

// Keep prerelease suffixes when parsing CLI version output.
export function parseCodexVersion(text) {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text));
  return match ? match[1] : '';
}

// Unknown versions and prereleases of the first fixed version require snapshots off.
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

// Distinguish a missing exclude list from a policy that cannot be read safely.
export function parseShellEnvironmentExclude(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  const names = [];
  let found = false;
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

  const readString = () => {
    const part = readTomlString(src, i, true);
    if (!part) return null;
    i = part.end;
    return part.text;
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
      if (found) return unparsable();
      found = true;
      const parsed = readTomlStringArray(src, i, true);
      if (parsed === null) return unparsable();
      i = parsed.end;
      names.push(...parsed.names);
    } else if (section === '' && key === 'shell_environment_policy') {
      // The inline-table form of the same policy. Its exclude could hide
      // names this reader cannot see, so the launch fails closed instead:
      // no override, snapshots off, the user's config untouched.
      return unparsable();
    } else if (!skipValue()) {
      return unparsable();
    }
  }
  return found ? { status: 'ok', names } : { status: 'none', names: [] };
}

/** The caller's names, deduplicated, minus the ones already in `ours`. */
export function extraExcludeNames(ours, theirs) {
  const seen = new Set(ours);
  const names = [];
  for (const name of theirs)
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  return names;
}

/** subc's names plus the user's, deduplicated, subc's first. */
export function unionExclude(ours, theirs) {
  return [...ours, ...extraExcludeNames(ours, theirs)];
}

// Check both home overrides because launchers can set them independently.
export function codexConfigDirs(env, home = os.homedir()) {
  const dirs = [env.CODEX_HOME, env.CODEX_DIR, path.join(home, '.codex')];
  return [...new Set(dirs.filter(Boolean))];
}

// Collect project layers up to the nearest Git root, including potentially trusted directories.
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

// Include every profile because the selected profile can come from config or CLI options.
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

// A single ambiguous layer prevents safely replacing the configured exclude list.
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

// Decode the comma-prefixed JSON items used by the manifest template.
export function userExcludeFragmentNames(fragments) {
  if (!fragments) return [];
  return JSON.parse(`[${String(fragments).replace(/^,/, '')}]`);
}

// A null union leaves the user policy in place with snapshots disabled.
export function snapshotExcludeUnion(env) {
  if (env.SUBC_CODEX_SNAPSHOT_OFF === '1') return null;
  return unionExclude(
    SNAPSHOT_EXCLUDE_OURS,
    userExcludeFragmentNames(env.SUBC_CODEX_USER_EXCLUDES),
  );
}

const GUARDED_ASSIGNMENTS = new Map([
  ['shell_environment_policy.exclude', 'exclude'],
  ['features.shell_snapshot', 'feature'],
  ['shell_environment_policy', 'policy'],
  ['features', 'features'],
]);

// Extract the flag prefix of an attached config assignment.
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

// Config files allow multiline strings. Command-line table keys and list items use single-line strings.
function readTomlString(src, at, multiline = false) {
  const quote = src[at];
  const delimiter =
    multiline && src.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote;
  let i = at + delimiter.length;
  let out = '';
  while (i < src.length) {
    if (src.startsWith(delimiter, i))
      return { text: out, end: i + delimiter.length };
    const c = src[i++];
    if (c === '\n' && delimiter.length === 1) return null;
    if (c === '\\' && quote === '"') {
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
    }
  }
  return null;
}

// File arrays can include comments and multiline strings. CLI arrays use inline strings.
function readTomlStringArray(src, at, file = false) {
  let i = at;
  const skipSpace = () => {
    while (i < src.length) {
      if (/[\t\n\r ]/.test(src[i])) i++;
      else if (file && src[i] === '#') {
        while (i < src.length && src[i] !== '\n') i++;
      } else break;
    }
  };
  if (src[i++] !== '[') return null;
  const names = [];
  skipSpace();
  while (src[i] !== ']') {
    if (src[i] !== '"' && src[i] !== "'") return null;
    const part = readTomlString(src, i, file);
    if (!part) return null;
    names.push(part.text);
    i = part.end;
    skipSpace();
    if (src[i] === ']') break;
    if (src[i++] !== ',') return null;
    skipSpace();
  }
  return { names, end: i + 1 };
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
  const parsed = readTomlStringArray(value, 0);
  return parsed?.end === value.length ? parsed.names : null;
}

// Return the raw top-level value, “absent”, or null for an ambiguous inline table.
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
        const part = readTomlString(src, i);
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
      const part = readTomlString(src, i);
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
          const part = readTomlString(src, i);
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

// Codex applies the last assignment. Merge user exclusions there, or preserve the assignment and force snapshots off.
export function guardCodexPassthroughArgs(words, union) {
  const out = [...words];
  const forceOffAfter = (index) => {
    out.splice(index + 1, 0, '-c', 'features.shell_snapshot=false');
  };
  for (let i = 0; i < out.length; i++) {
    const word = out[i];
    if (word === '--enable=shell_snapshot') {
      out[i] = '--disable=shell_snapshot';
      continue;
    }
    if (word === '--enable' && out[i + 1] === 'shell_snapshot') {
      out[i] = '--disable';
      i++;
      continue;
    }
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
    const equals = assignment.indexOf('=');
    if (equals < 0) continue;
    const kind = GUARDED_ASSIGNMENTS.get(assignment.slice(0, equals).trim());
    if (!kind) continue;
    const value = assignment.slice(equals + 1).trim();
    if (kind === 'feature') {
      out[index] = `${prefix}features.shell_snapshot=false`;
      continue;
    }
    // Preserve unrelated feature settings.
    if (kind === 'features') {
      const snapshot = inlineTableValue(value, 'shell_snapshot');
      if (snapshot !== 'false' && snapshot !== 'absent') forceOffAfter(index);
      continue;
    }
    if (!union) continue;
    if (kind === 'exclude') {
      const theirs = parseStringArray(value);
      if (theirs) {
        out[index] =
          `${prefix}shell_environment_policy.exclude=${JSON.stringify(unionExclude(union, theirs))}`;
        continue;
      }
    }
    // Preserve unmergeable settings for the tool environment.
    forceOffAfter(index);
  }
  return out;
}
