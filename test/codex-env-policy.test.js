import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  codexUserExcludeNames,
  keyAliasNames,
  parseShellEnvironmentExclude,
  unionExclude,
} from '../bin/codex-env-policy.js';

test('a config.toml without the policy sets no exclude list', () => {
  assert.deepEqual(parseShellEnvironmentExclude(''), {
    status: 'none',
    names: [],
  });
  assert.deepEqual(parseShellEnvironmentExclude('# only a comment\n'), {
    status: 'none',
    names: [],
  });
  // A policy table without exclude adds nothing for the union; other
  // tables never count, wherever they sit.
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '[shell_environment_policy]\ninherit = "all"\n',
    ),
    { status: 'none', names: [] },
  );
  assert.deepEqual(parseShellEnvironmentExclude('[other]\nexclude = ["A"]\n'), {
    status: 'none',
    names: [],
  });
  assert.deepEqual(
    parseShellEnvironmentExclude('[profiles.work]\nexclude = ["A"]\n'),
    { status: 'none', names: [] },
  );
});

test('the top-level exclude list parses in every common form', () => {
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '[shell_environment_policy]\nexclude = ["A"]\n',
    ),
    { status: 'ok', names: ['A'] },
  );
  // Across lines, with comments and a trailing comma.
  assert.deepEqual(
    parseShellEnvironmentExclude(
      [
        '# their own hides',
        '[shell_environment_policy]',
        'exclude = [',
        '  "FIRST",',
        '  "SECOND",  # trailing comment',
        '  "SUBCONSCIOUS_API_KEY",',
        ']',
      ].join('\n'),
    ),
    { status: 'ok', names: ['FIRST', 'SECOND', 'SUBCONSCIOUS_API_KEY'] },
  );
  // The dotted top-level key, quoted keys, quoted headers, and literal
  // strings are all the same setting.
  assert.deepEqual(
    parseShellEnvironmentExclude('shell_environment_policy.exclude = ["A"]\n'),
    { status: 'ok', names: ['A'] },
  );
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '"shell_environment_policy"."exclude" = [\'A\']\n',
    ),
    { status: 'ok', names: ['A'] },
  );
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '["shell_environment_policy"]\n"exclude" = []\n',
    ),
    { status: 'ok', names: [] },
  );
  // CRLF line endings.
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '[shell_environment_policy]\r\nexclude = ["A"]\r\n',
    ),
    { status: 'ok', names: ['A'] },
  );
});

test('strings decode the way Codex would read them', () => {
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '[shell_environment_policy]\nexclude = ["A\\"B"]\n',
    ),
    { status: 'ok', names: ['A"B'] },
  );
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '[shell_environment_policy]\nexclude = ["a\\nb", "\\u0041"]\n',
    ),
    { status: 'ok', names: ['a\nb', 'A'] },
  );
  // Patterns keep their wildcards verbatim.
  assert.deepEqual(
    parseShellEnvironmentExclude(
      '[shell_environment_policy]\nexclude = ["*_TOKEN", "X?Y"]\n',
    ),
    { status: 'ok', names: ['*_TOKEN', 'X?Y'] },
  );
});

test('other tables and values do not disturb the read', () => {
  const config = [
    'profile = "work"',
    '',
    '[shell_environment_policy]',
    'exclude = ["A"]',
    '',
    '[mcp_servers.example]',
    'command = "npx"',
    'args = ["--start", "] not a bracket"]',
    'env = { KEY = "value" }',
    '',
    '[[array_of_tables]]',
    'x = 1',
    '',
    '[other]',
    '# a fake policy inside a multiline string must not count',
    'note = """',
    'exclude = ["FAKE"]',
    '"""',
    "poem = '''",
    'exclude = ["FAKE"]',
    "'''",
  ].join('\n');
  assert.deepEqual(parseShellEnvironmentExclude(config), {
    status: 'ok',
    names: ['A'],
  });
});

test('a policy this reader cannot be certain of is unparsable', () => {
  const unparsable = (text) =>
    assert.deepEqual(parseShellEnvironmentExclude(text), {
      status: 'unparsable',
      names: [],
    });
  // An array that never closes.
  unparsable('[shell_environment_policy]\nexclude = ["A"\n');
  // Not an array of strings.
  unparsable('[shell_environment_policy]\nexclude = "A"\n');
  unparsable('[shell_environment_policy]\nexclude = [1]\n');
  unparsable('[shell_environment_policy]\nexclude = true\n');
  // An unterminated string.
  unparsable('[shell_environment_policy]\nexclude = ["A]\n');
  // A line without a value.
  unparsable('[shell_environment_policy]\nexclude ["A"]\n');
  // The same key twice, in either form.
  unparsable('[shell_environment_policy]\nexclude = ["A"]\nexclude = ["B"]\n');
  unparsable(
    'shell_environment_policy.exclude = ["A"]\n[shell_environment_policy]\nexclude = ["B"]\n',
  );
  // A value this reader cannot skip with certainty.
  unparsable(
    '[other]\nx = ["A"\n[shell_environment_policy]\nexclude = ["A"]\n',
  );
  // The inline-table form of the same policy: Codex applies its exclude,
  // but this reader cannot see the names inside, so the launch fails
  // closed instead of overriding them.
  unparsable('shell_environment_policy = { exclude = ["A"] }\n');
  unparsable('shell_environment_policy = { inherit_environment = true }\n');
});

test('unionExclude keeps subc names first and drops duplicates', () => {
  assert.deepEqual(unionExclude(['A', 'B'], ['B', 'C', 'C']), ['A', 'B', 'C']);
  assert.deepEqual(unionExclude(['A'], []), ['A']);
});

test('keyAliasNames finds every env name carrying the resolved key', () => {
  // The caller's environment can hold the credential under any name, and
  // every name that reaches the Codex process is persisted into its shell
  // snapshots (openai/codex#30971), so the exclude list has to be derived
  // from the launch env itself, not from a fixed set of names.
  const env = {
    SUBCONSCIOUS_API_KEY: 'sk-test', // the carrier, never an alias
    API_KEY: 'sk-test',
    CODEX_API_KEY: 'sk-test',
    SUBC_API_KEY: 'sk-test',
    MY_GATEWAY_TOKEN: 'sk-test',
    OTHER_TOKEN: 'sk-other',
    EMPTY: '',
  };
  assert.deepEqual(keyAliasNames(env, 'sk-test'), [
    'API_KEY',
    'CODEX_API_KEY',
    'SUBC_API_KEY',
    'MY_GATEWAY_TOKEN',
  ]);
  // No key resolved, or nothing carries it: no aliases.
  assert.deepEqual(keyAliasNames(env, ''), []);
  assert.deepEqual(keyAliasNames(env, undefined), []);
  assert.deepEqual(keyAliasNames(env, 'sk-none'), []);
  // An empty value never matches an empty key: excluding every empty
  // variable would be wrong, and an unresolved key guards it anyway.
  assert.deepEqual(keyAliasNames({ EMPTY: '' }, ''), []);
});

test('codexUserExcludeNames reads the config.toml under the codex home', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-env-policy-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // No config.toml: no policy.
  assert.deepEqual(codexUserExcludeNames({ CODEX_DIR: dir }), {
    status: 'none',
    names: [],
  });
  const emptyHome = path.join(dir, 'empty-home');
  assert.deepEqual(codexUserExcludeNames({}, emptyHome), {
    status: 'none',
    names: [],
  });
  await fs.writeFile(
    path.join(dir, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["A"]\n',
  );
  assert.deepEqual(codexUserExcludeNames({ CODEX_DIR: dir }), {
    status: 'ok',
    names: ['A'],
  });
  // CODEX_HOME is the fallback, CODEX_DIR wins over it.
  assert.deepEqual(codexUserExcludeNames({ CODEX_HOME: dir }), {
    status: 'ok',
    names: ['A'],
  });
  assert.deepEqual(
    codexUserExcludeNames({ CODEX_DIR: emptyHome, CODEX_HOME: dir }),
    { status: 'none', names: [] },
  );
  assert.deepEqual(
    codexUserExcludeNames({ CODEX_HOME: dir }, path.join(dir, 'missing')),
    { status: 'ok', names: ['A'] },
  );
});
