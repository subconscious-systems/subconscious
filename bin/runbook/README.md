# Coding-agent integrations

Each directory here is one agent. Its `agent.json` is the only place that
agent's data is written; the code reads it at runtime. `shared.json` lists the
agents in menu order and holds what is truly shared: the packaged model list,
the default gateway, model capabilities, and the settings every agent uses
(`GATEWAY_URL`, `API_KEY`, `MODEL`, `MAX_CONCURRENT_SUBAGENTS`).

| Agent | Launch | Setup |
| --- | --- | --- |
| `opencode` | `run.sh` | `install.sh` (leftover status/uninstall) |
| `claude-code` | binary | `install.sh` (leftover status/uninstall) |
| `codex` | `run.sh` | `install.sh` (removes hooks from older versions) |
| `pi` | `run.sh` | `install.sh` (provider and extensions) |
| `copilot` | none | `install.sh` (provider and prompt hook) |
| `deepseek-harness` | `run.sh` | none |

## What `agent.json` holds and who reads it

| Field | Read by |
| --- | --- |
| `id`, `command`, `aliases`, `name`, `description` | routing, `subc help`, the TUI menu |
| `install` | the missing-agent message, agent help, and the upgrade warning (`minimum_version`); `{package}` fills in `commands` |
| `runbook` | which script launches the agent (none means the binary is run directly) and which setup actions exist |
| `help` | `subc <agent> help`; flags with a `help` text are added from `inputs` |
| `sessions`, `launch.resume`, `launch.handoff` | `subc sessions resume` |
| `launch.argv`, `launch.headless_argv`, `headless_stdin`, `headless_platforms` | every launch: subc builds the full argv and stdin from these |
| `inputs` | profile settings and the TUI (`label`, `type`, `min`, `max`, `choices`), the new-profile template, launch flags (`flag`), and defaults (`default`, `aliases`, `keep_empty`) |
| `env` | the env subc gives the agent: the first set `override`, otherwise `value` |
| `config` | `cli-config` entries become `config_flag NAME=VALUE` (Codex `-c`) when `when` holds; other entries describe files the runbooks write |
| `capabilities`, `prerequisites` | the harness manifest only |

## Install data is display-only

subc never installs an agent. When an agent's binary is missing, subc prints
`install.commands` for the current OS and `install.url`, then exits with
status 127. Windows never shows the Linux command. Rules for `install`, checked
by `bin/agent-data.js` and `test/agent-install-policy.test.js`:

- `url` is required: an `https://` link to the vendor's official install page.
- `commands` is `null`, or an object keyed by `darwin`, `linux`, and `win32`.
- A command is one the user can paste, such as `npm i -g {package}`. It never
  pipes a downloaded script into a shell.

Values may use `{baseUrl}`, `{baseUrlV1}`, `{apiKey}`, `{model}`, `{prompt}`,
`{args}`, `{config}`, and `${NAME}` for another input or env entry.
`subc harness-manifest --json` prints every agent file with `${NAME}` replaced
by its default, so readers such as bench-runner parse JSON instead of these
scripts.

## The runbook contract

subc starts a runbook as `bash run.sh ARGV...`, where `ARGV` is the agent's
complete command line. The env already holds every input with its default,
every `env` entry, `SUBC_MODEL_IDS` (launch model first, then the catalog),
and `SUBC_VISION_MODELS`. An agent that writes one catalog entry per model
(Codex, Pi, DeepSeek Harness) also gets `SUBC_MODEL_WINDOWS`: its context
window and compaction inputs per model, derived from each model's listed
`limits.context_length`. Read a value with `subc_model_window NAME MODEL`
from `lib.sh`; a setting the user chose is the same for every model. A runbook does its own work, such as writing a
temporary file, and ends with `subc_exec` from `lib.sh`, which replaces a
`{tempFile}` placeholder in the template words and execs the agent. A runbook
declares no defaults, flags, or argv of its own.

Setup scripts (`install.sh`) get the same inputs and keep their own
`install|status|uninstall` command line.

A protocol launch is a Codex launch that a host starts many times to probe
Codex. `subc t3` (T3 Code) uses it. It sets `SUBC_CODEX_PROTOCOL_LAUNCH=1` and
`SUBC_CODEX_CATALOG_FILE`. Codex's `run.sh` then skips the cleanup of old
hooks (`subc t3 install` does it once) and replaces that one catalog file only
when its content changes. Ordinary
launches leave both variables unset. T3 Code is a host for Codex, not an
agent, so it has no agent file here; its code is `bin/t3*.js`.

## Adding or changing an agent

1. Create `bin/runbook/<id>/agent.json` (copy the closest agent) and add the
   id to `shared.json`.
2. Add `run.sh` only if the launch must do work subc cannot express as data,
   such as writing a file; otherwise leave `runbook.script` out.
3. Run `npm test`. `test/agent-files.test.js` validates every agent file and
   renders each launch template.

To change a default, flag, env value, argv, or help text, edit the agent file.
The launcher, profiles, help, Windows launcher, and manifest all read it. The
contents of files a runbook writes (the Codex catalog, Pi's provider, the
DeepSeek Harness overlay, Copilot's provider) live in that script, and on
Windows in `bin/windows/launch.js` and `bin/windows/setup.js`, whose Codex
`-c` list also differs from the one in `agent.json`.
