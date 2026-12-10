import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  codexExcludeNames,
  extraExcludeNames,
  guardCodexPassthroughArgs,
  keyAliasNames,
  parseShellEnvironmentExclude,
  snapshotExcludeUnion,
  staleSnapshotDirs,
  unionExclude,
  userExcludeFragmentNames,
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
  // The classic `$(cat keyfile)` alias carries a trailing newline; the
  // trimmed value is the credential, so the alias joins the exclude.
  assert.deepEqual(
    keyAliasNames({ MY_KEYFILE_ALIAS: 'sk-test\n' }, 'sk-test'),
    ['MY_KEYFILE_ALIAS'],
  );
});

test('codexExcludeNames reads every config.toml layer Codex might apply', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-env-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'codex-home');
  await fs.mkdir(dir, { recursive: true });

  // No config.toml anywhere: nothing to preserve, no failure.
  assert.deepEqual(codexExcludeNames({ CODEX_HOME: dir }, root, root), {
    status: 'ok',
    names: [],
  });

  await fs.writeFile(
    path.join(dir, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["A"]\n',
  );
  assert.deepEqual(codexExcludeNames({ CODEX_HOME: dir }, root, root), {
    status: 'ok',
    names: ['A'],
  });
  // CODEX_DIR points the same way subc's own tooling prints it.
  assert.deepEqual(codexExcludeNames({ CODEX_DIR: dir }, root, root), {
    status: 'ok',
    names: ['A'],
  });

  // CODEX_HOME is the directory Codex documents; when CODEX_DIR disagrees,
  // every candidate is unioned rather than trusting one of them: dropping
  // a list Codex is hiding would put the hidden values into the snapshot.
  const other = path.join(root, 'other-home');
  await fs.mkdir(other, { recursive: true });
  await fs.writeFile(
    path.join(other, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["B"]\n',
  );
  assert.deepEqual(
    codexExcludeNames({ CODEX_HOME: dir, CODEX_DIR: other }, root, root),
    { status: 'ok', names: ['A', 'B'] },
  );

  // A candidate whose policy cannot be read with certainty fails closed
  // for the whole launch: no override, snapshots off.
  await fs.writeFile(
    path.join(other, 'config.toml'),
    '[shell_environment_policy]\nexclude = ["B"\n',
  );
  assert.equal(
    codexExcludeNames({ CODEX_HOME: dir, CODEX_DIR: other }, root, root).status,
    'unparsable',
  );

  const projectRoot = path.join(root, 'project');
  const nested = path.join(projectRoot, 'nested');
  await fs.mkdir(path.join(nested, '.codex'), { recursive: true });
  await fs.writeFile(path.join(projectRoot, '.git'), '');
  await fs.writeFile(
    path.join(nested, '.codex', 'config.toml'),
    '[shell_environment_policy]\nexclude = ["C"]\n',
  );

  // Project-scoped layers (a trusted project's .codex/config.toml) are
  // unioned with the user-level ones.
  assert.deepEqual(codexExcludeNames({ CODEX_HOME: dir }, root, nested), {
    status: 'ok',
    names: ['A', 'C'],
  });
  // An unparsable project layer fails closed too.
  await fs.writeFile(
    path.join(nested, '.codex', 'config.toml'),
    'shell_environment_policy = { exclude = ["C"] }\n',
  );
  assert.equal(
    codexExcludeNames({ CODEX_HOME: dir }, root, nested).status,
    'unparsable',
  );
});

test('codexExcludeNames reads profile config files, failing closed on one it cannot parse', async (t) => {
  // A profile config file (<name>.config.toml) is a full config Codex loads
  // from the codex home when that profile is selected (verified on
  // codex-cli 0.166.0, which reports a [shell_environment_policy] error in
  // the file), so its exclude list is a layer a -c override would replace.
  // subc cannot know which profile a launch selects — the passthrough args
  // or the user's own config choose it — so every profile file is unioned.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-env-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'codex-home');
  await fs.mkdir(dir, { recursive: true });

  assert.deepEqual(codexExcludeNames({ CODEX_HOME: dir }, root, root), {
    status: 'ok',
    names: [],
  });

  await fs.writeFile(
    path.join(dir, 'work.config.toml'),
    '[shell_environment_policy]\nexclude = ["P1"]\n',
  );
  // Profile files are read sorted, after config.toml; duplicates are
  // removed later, when the names join subc's own list.
  await fs.writeFile(
    path.join(dir, 'personal.config.toml'),
    '[shell_environment_policy]\nexclude = ["P2"]\n',
  );
  assert.deepEqual(codexExcludeNames({ CODEX_HOME: dir }, root, root), {
    status: 'ok',
    names: ['P2', 'P1'],
  });

  // A profile file whose policy cannot be read with certainty fails closed
  // for the whole launch, like any other layer: an unread profile could be
  // the selected one, and its hidden names must not be un-hidden.
  await fs.writeFile(
    path.join(dir, 'broken.config.toml'),
    '[shell_environment_policy]\nexclude = ["P3"\n',
  );
  assert.equal(
    codexExcludeNames({ CODEX_HOME: dir }, root, root).status,
    'unparsable',
  );
});

test('staleSnapshotDirs reports snapshot files still holding the key', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-env-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const snapshots = path.join(root, 'shell_snapshots');
  await fs.mkdir(snapshots, { recursive: true });

  // No snapshots: nothing to warn about.
  assert.deepEqual(staleSnapshotDirs({ CODEX_HOME: root }, 'sk-key'), []);

  await fs.writeFile(
    path.join(snapshots, 'old.sh'),
    'declare -x SUBCONSCIOUS_API_KEY="sk-key"\n',
  );
  await fs.writeFile(path.join(snapshots, 'clean.sh'), 'declare -x PATH\n');
  assert.deepEqual(staleSnapshotDirs({ CODEX_HOME: root }, 'sk-key'), [
    { dir: snapshots, count: 1 },
  ]);
  // A different key: the old file is not stale for this launch.
  assert.deepEqual(staleSnapshotDirs({ CODEX_HOME: root }, 'sk-other'), []);
  // No key resolved: nothing to scan for.
  assert.deepEqual(staleSnapshotDirs({ CODEX_HOME: root }, ''), []);
});

test('extraExcludeNames dedupes the caller names minus subc own', () => {
  assert.deepEqual(extraExcludeNames(['A', 'B'], ['B', 'C', 'C', 'A', 'D']), [
    'C',
    'D',
  ]);
  assert.deepEqual(extraExcludeNames(['A'], []), []);
});

const OURS = [
  'SUBCONSCIOUS_API_KEY',
  'CODEX_API_KEY',
  'API_KEY',
  'SUBC_API_KEY',
];

test('the launch env carries the exclude union for the passthrough guard', () => {
  // userExcludeFragmentNames decodes the ${SUBC_CODEX_USER_EXCLUDES}
  // fragments the agent.json template splices into its exclude value, so
  // a caller holding the rendered env rebuilds the union without reading
  // the user's config files again.
  assert.deepEqual(userExcludeFragmentNames(''), []);
  assert.deepEqual(userExcludeFragmentNames(undefined), []);
  assert.deepEqual(userExcludeFragmentNames(',"MY_CUSTOM_VALUE"'), [
    'MY_CUSTOM_VALUE',
  ]);
  assert.deepEqual(userExcludeFragmentNames(',"THEIR_FIRST","THEIR_SECOND"'), [
    'THEIR_FIRST',
    'THEIR_SECOND',
  ]);
  // snapshotExcludeUnion rebuilds subc's list from the launch env, or
  // reports that the launch passes no override at all.
  assert.deepEqual(snapshotExcludeUnion({}), OURS);
  assert.deepEqual(
    snapshotExcludeUnion({ SUBC_CODEX_USER_EXCLUDES: ',"MY_CUSTOM_VALUE"' }),
    [...OURS, 'MY_CUSTOM_VALUE'],
  );
  assert.equal(snapshotExcludeUnion({ SUBC_CODEX_SNAPSHOT_OFF: '1' }), null);
});

test('the passthrough guard merges a user exclude list into the union', () => {
  const union = [...OURS, 'MY_CUSTOM_VALUE'];
  // The two-word form, after a -- separator, like the reviewer's repro.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      [
        '--',
        '-c',
        'shell_environment_policy.exclude=["THEIRS"]',
        '--dangerously-bypass-approvals-and-sandbox',
      ],
      union,
    ),
    [
      '--',
      '-c',
      `shell_environment_policy.exclude=${JSON.stringify([...union, 'THEIRS'])}`,
      '--dangerously-bypass-approvals-and-sandbox',
    ],
  );
  // The attached short form, and the long form with =.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      [
        '-cshell_environment_policy.exclude=["A"]',
        '--config=shell_environment_policy.exclude=["B"]',
      ],
      union,
    ),
    [
      `-cshell_environment_policy.exclude=${JSON.stringify([...union, 'A'])}`,
      `--config=shell_environment_policy.exclude=${JSON.stringify([...union, 'B'])}`,
    ],
  );
  // A duplicate of subc's own name is dropped, theirs kept once.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['-c', 'shell_environment_policy.exclude=["API_KEY","THEIRS"]'],
      union,
    ),
    [
      '-c',
      `shell_environment_policy.exclude=${JSON.stringify([...union, 'THEIRS'])}`,
    ],
  );
  // Other -c overrides, and other flags' values, pass through untouched.
  const untouched = [
    '--',
    '-c',
    'model_reasoning_effort=low',
    '-cmodel_reasoning_effort=low',
    'exec',
    'a prompt that is not a flag',
  ];
  assert.deepEqual(guardCodexPassthroughArgs(untouched, union), untouched);
  // A dangling -c is left for Codex to reject.
  assert.deepEqual(guardCodexPassthroughArgs(['-c'], union), ['-c']);
});

test('the passthrough guard forces snapshots off when it cannot merge', () => {
  const union = OURS;
  // A list the guard cannot parse as an array of strings.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['-c', 'shell_environment_policy.exclude=not-a-list'],
      union,
    ),
    ['-c', 'features.shell_snapshot=false'],
  );
  // An array holding something that is not a string.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['-c', 'shell_environment_policy.exclude=["A", 1]'],
      union,
    ),
    ['-c', 'features.shell_snapshot=false'],
  );
  // The policy in inline-table form: its exclude could hide names the
  // reader cannot see, so snapshots go off rather than merging blind.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['--config', 'shell_environment_policy={ exclude = ["A"] }'],
      union,
    ),
    ['--config', 'features.shell_snapshot=false'],
  );
  // A shell_snapshot override, true or false, cannot re-enable snapshots.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      [
        '-c',
        'features.shell_snapshot=true',
        '-c',
        'features.shell_snapshot=false',
      ],
      union,
    ),
    [
      '-c',
      'features.shell_snapshot=false',
      '-c',
      'features.shell_snapshot=false',
    ],
  );
});

test('the passthrough guard leaves a user list alone when snapshots are off', () => {
  // union null: the launch passes no exclude override because the user's
  // own policy could not be read with certainty, and no snapshot is
  // written, so their explicit list has nothing left to leak and stays as
  // they wrote it — even in a form this reader cannot parse, which Codex
  // itself will reject or honor. Only the shell_snapshot overrides are
  // rewritten: a true there would re-enable snapshots with their list as
  // the only policy.
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['-c', 'shell_environment_policy.exclude=["THEIRS"]'],
      null,
    ),
    ['-c', 'shell_environment_policy.exclude=["THEIRS"]'],
  );
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['-c', 'shell_environment_policy.exclude=not-a-list'],
      null,
    ),
    ['-c', 'shell_environment_policy.exclude=not-a-list'],
  );
  assert.deepEqual(
    guardCodexPassthroughArgs(
      ['-c', 'shell_environment_policy={ exclude = ["A"] }'],
      null,
    ),
    ['-c', 'shell_environment_policy={ exclude = ["A"] }'],
  );
  assert.deepEqual(
    guardCodexPassthroughArgs(['-c', 'features.shell_snapshot=true'], null),
    ['-c', 'features.shell_snapshot=false'],
  );
});
