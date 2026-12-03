---
name: tangle-cli
description: Drive the open-source Tangle CLI (`tangle-cli`) via Bash for local pipeline/component workflows and API-backed run submission, status, logs, and artifacts. Use whenever an agent needs to validate, hydrate, submit, inspect, or debug Tangle pipelines and runs from the command line.
allowed-tools: [Bash, Read]
---

# Tangle CLI

All command-line work against Tangle goes through the open-source
[`tangle-cli`](https://github.com/TangleML/tangle-cli). Invoke it as
`uvx tangle-cli ...`. This skill is the canonical reference; the role agents
(`builder`, `debugger`, `reviewer`, `researcher`, `reporter`, `designer`) point
here instead of duplicating the command list.

The CLI is split into two families:

- `uvx tangle-cli api ...` — thin OpenAPI wrappers around backend endpoints.
- `uvx tangle-cli sdk ...` — hand-written local and API-backed workflows
  (validate, hydrate, submit, component generation, etc.).

## Running the CLI

Requires `uv` on the machine running the agent; the shipped Docker images don't
include it yet. `uvx` fetches `tangle-cli` from PyPI on first use and reuses the
cached copy afterwards. If `uvx` is missing, say so instead of trying other ways
to install the CLI. Verify and discover commands:

```bash
uvx tangle-cli --help
uvx tangle-cli quickstart
uvx tangle-cli sdk --help
uvx tangle-cli api --help
```

Any command's exact options: `uvx tangle-cli sdk pipelines validate --help`.

## Auth & environment

API-backed commands need a base URL and (usually) auth. Explicit flags win over
config-file values, which win over environment defaults.

- `--base-url` / `TANGLE_API_URL` — API origin (defaults to the local dev API).
- `--token` / `TANGLE_API_TOKEN` — bearer token shorthand.
- `--auth-header` / `TANGLE_API_AUTH_HEADER` — full `Authorization` value
  (`Bearer ...` / `Basic ...`).
- `-H` / `--header` — extra headers, repeatable.
- `--log-type` — `console`, `none`, or `file`. Progress logs go to stderr / a
  temp file so structured stdout stays parseable; use `none` for
  machine-readable output.

Local-only commands (validate, hydrate, layout, diagram, component generation)
need no base URL or auth.

## Command reference

Local pipeline commands:

```bash
uvx tangle-cli sdk pipelines validate pipeline.yaml
uvx tangle-cli sdk pipelines hydrate pipeline.yaml --output hydrated.yaml
uvx tangle-cli sdk pipelines diagram pipeline.yaml
uvx tangle-cli sdk pipelines layout pipeline.yaml --recursive
```

Pipeline-run commands (API-backed):

```bash
# Submit (hydrates refs by default). --dry-run prints the payload; --no-hydrate
# submits the local YAML as-is. Args and annotations are repeatable flags.
uvx tangle-cli sdk pipeline-runs submit pipeline.yaml --config config.yaml
uvx tangle-cli sdk pipeline-runs submit pipeline.yaml --arg key=value --annotation tangent=true
uvx tangle-cli sdk pipeline-runs submit pipeline.yaml --dry-run --log-type none

uvx tangle-cli sdk pipeline-runs status RUN_ID
uvx tangle-cli sdk pipeline-runs wait RUN_ID --max-wait 600 --poll-interval 10
uvx tangle-cli sdk pipeline-runs logs EXECUTION_ID
uvx tangle-cli sdk pipeline-runs export RUN_ID --output pipeline.yaml
uvx tangle-cli sdk pipeline-runs annotations set RUN_ID key value
```

Artifacts (API-backed):

```bash
uvx tangle-cli sdk artifacts get --run-id RUN_ID --query '{"artifact_ids":["artifact-id"]}'
```

Components:

```bash
uvx tangle-cli sdk components generate from-python component.py --image python:3.12
uvx tangle-cli sdk components bump-version component.yaml
uvx tangle-cli sdk published-components search "<keyword>"
uvx tangle-cli sdk published-components inspect "<name-or-digest>"
uvx tangle-cli sdk published-components publish components/my-component.yaml --dry-run
```

Direct API (positional path params, query params as options):

```bash
uvx tangle-cli api pipeline-runs list --base-url https://api.example
uvx tangle-cli api pipeline-runs get RUN_ID
uvx tangle-cli api components get DIGEST
uvx tangle-cli api published-components list
```

## Not available in the OSS CLI

Do not reach for these — they are intentionally out of scope. Use the mapped
alternative or the `tangle-help` skill (docs Q&A) instead:

- `component generate from-dbt` / `from-docker` (no dbt or container-build
  materialization). Generate from Python, or publish a pre-built component.
- Artifact `download` — use `artifacts get` to obtain URIs and fetch them
  yourself, or the read-only `tangle_*` API tools' `tangle_artifact_signed_url`.
- `docs <topic>` subcommands — use `--help` on the relevant command and the
  `tangle-help` skill for concepts.
- `pipeline auto-layout` is now `sdk pipelines layout ... --recursive`.
- There is no cloud-storage, service-account, notification, or scheduler
  behavior baked in — those live in downstream extensions, not this CLI.
