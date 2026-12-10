// The user's own Codex shell_environment_policy.exclude list, read from
// config.toml. A subc codex launch overrides shell_environment_policy.exclude
// with a -c list, and Codex keeps exactly one list: the override replaces
// whatever the user configured, so without this read the launch would put
// the very values they hid into ~/.codex/shell_snapshots (mode 644, left
// behind by a killed session; openai/codex#30971). subc unions the user's
// names into its override, and when their policy exists but cannot be read
// with certainty the launch passes no override at all and turns snapshots
// off instead, leaving the policy untouched.
//
// Codex profiles cannot configure this policy: ConfigProfile has a fixed
// field set that forbids unknown keys (openai/codex,
// codex-rs/config/src/profile_toml.rs), so only the top-level
// [shell_environment_policy] section and the dotted top-level key
// shell_environment_policy.exclude are read here. The inline-table form
// of the same policy is not read: it fails closed (no override, snapshots
// off), because its exclude could hide names this reader cannot see.
// Patterns may carry the wildcards * and ? (EnvironmentVariablePattern),
// so names are kept verbatim.

import { readFileSync } from 'node:fs';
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

/** subc's names plus the user's, deduplicated, subc's first. */
export function unionExclude(ours, theirs) {
  const seen = new Set(ours);
  const names = [...ours];
  for (const name of theirs)
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  return names;
}

/**
 * The env names in a codex launch env carrying the same value as the
 * resolved gateway key, except the carrier SUBCONSCIOUS_API_KEY. The
 * caller's environment can hold the credential under any name — a wrapper,
 * a custom alias — and Codex persists every exported variable into
 * ~/.codex/shell_snapshots (openai/codex#30971), so each such name joins
 * the exclude override. The variables stay in the Codex process
 * environment; what they stop reaching is the snapshot, and with it the
 * environment of the shell commands Codex rebuilds from that snapshot.
 */
export function keyAliasNames(env, key) {
  if (!key) return [];
  return Object.keys(env).filter(
    (name) => name !== 'SUBCONSCIOUS_API_KEY' && env[name] === key,
  );
}

/**
 * The user's exclude names from the config.toml under the Codex home:
 * CODEX_DIR, then CODEX_HOME, then `<home>/.codex`, matching where the
 * runbook's own hook cleanup looks. A missing or unreadable file carries
 * no policy of this kind.
 */
export function codexUserExcludeNames(env, home = os.homedir()) {
  const dir = env.CODEX_DIR || env.CODEX_HOME || path.join(home, '.codex');
  let text;
  try {
    text = readFileSync(path.join(dir, 'config.toml'), 'utf8');
  } catch {
    return { status: 'none', names: [] };
  }
  return parseShellEnvironmentExclude(text);
}
