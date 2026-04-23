# Azure Export E2E Setup

This repository now ships the non-secret inputs needed by:

- `npm run test:e2e:azure-export-team`
- `npm run test:e2e:azure-collaborative-team`
- `npm run example:azure-export-team`
- `npm run example:azure-collaborative-team`

The only external prerequisite is a working Azure OpenAI deployment and a local
config file or `AZURE_CONFIG_PATH` override that points to it.

## What is included in the repo

- Azure config template: [`azure.example.txt`](../azure.example.txt)
- Sample export corpus: [`examples/fixtures/azure-export-corpus`](../examples/fixtures/azure-export-corpus)
- Sample evaluation CSV: [`tests/e2e/fixtures/azure-eval-sample.csv`](../tests/e2e/fixtures/azure-eval-sample.csv)
- Local E2E config template: [`tests/e2e/azure-e2e.local.example.txt`](../tests/e2e/azure-e2e.local.example.txt)
- Default output directory for evaluation runs: `tests/e2e/output/` (gitignored)

## External prerequisites

1. Node.js 18 or newer
2. `npm install`
3. An Azure OpenAI deployment reachable from your machine

Optional:

- `rg` / ripgrep for faster local search. The runners fall back to Node-based
  file scanning if `rg` is unavailable.
- An Azure deployment that supports image input if your real export corpus
  contains `.jpg`, `.jpeg`, or `.png` files and you want image inspection.

## Azure config

Create `azure.txt` in the repository root from the template:

```powershell
Copy-Item azure.example.txt azure.txt
```

Fill it with real values:

```text
endpoint=https://your-resource-name.openai.azure.com
key=replace-with-your-azure-openai-key
model_name=gpt-4.1-mini
deployment=gpt-4.1-mini
api_version=2025-01-01-preview
```

Default lookup order:

1. `AZURE_CONFIG_PATH` if set
2. `./azure.txt` in the repository root
3. legacy fallback: `../azure.txt` if present

`azure.txt` is gitignored.

## Default corpus and benchmark inputs

If you do not set overrides, the Azure scripts use these repo-local defaults:

- export root: [`examples/fixtures/azure-export-corpus`](../examples/fixtures/azure-export-corpus)
- evaluation CSV: [`tests/e2e/fixtures/azure-eval-sample.csv`](../tests/e2e/fixtures/azure-eval-sample.csv)

The sample corpus preserves the expected source layout:

- `calc_logic/`
- `confluence/`
- `jira/`

If you want to run on a real export, point `EXPORT_ROOT` to a directory with the
same three subdirectories.

## Run commands

Examples:

```powershell
npm run example:azure-export-team
npm run example:azure-collaborative-team
```

Evaluation harnesses:

```powershell
npm run test:e2e:azure-export-team
npm run test:e2e:azure-collaborative-team
```

The evaluation harnesses:

- read the benchmark CSV
- run the selected Azure team on each row
- grade the answer with the same Azure deployment
- write a result CSV into `tests/e2e/output/` by default

## Local E2E config file

If you do not want to export a long list of shell variables every time, create:

```powershell
Copy-Item tests/e2e/azure-e2e.local.example.txt tests/e2e/azure-e2e.local.txt
```

The runners load `tests/e2e/azure-e2e.local.txt` automatically before reading
`process.env`. This file is gitignored.

Priority order:

1. explicit shell environment variables
2. `tests/e2e/azure-e2e.local.txt`
3. script defaults

`EVAL_LIMIT` means the maximum number of benchmark CSV rows to execute from the
top of the file. Example: `EVAL_LIMIT=10` runs only the first 10 questions.

## Useful overrides

```powershell
$env:AZURE_CONFIG_PATH="D:\path\to\azure.txt"
$env:EXPORT_ROOT="D:\path\to\real\final_source"
$env:EVAL_INPUT_CSV="D:\path\to\benchmark.csv"
$env:EVAL_OUTPUT_CSV="D:\path\to\results.csv"
$env:EVAL_LIMIT="10"
```

Optional cost-report tuning:

```powershell
$env:AZURE_INPUT_PRICE_EUR_PER_1M_TOKENS="1.52"
$env:AZURE_CACHED_INPUT_PRICE_EUR_PER_1M_TOKENS="0.16"
$env:AZURE_OUTPUT_PRICE_EUR_PER_1M_TOKENS="12.16"
```

Optional agent cost-control flags. These are opt-in only:

```powershell
$env:AZURE_AGENT_MAX_TOOL_OUTPUT_CHARS="12000"
$env:AZURE_AGENT_COMPRESS_TOOL_RESULTS="1"
$env:AZURE_AGENT_COMPRESS_TOOL_RESULTS_MIN_CHARS="1200"
$env:AZURE_AGENT_CONTEXT_COMPACT="1"
$env:AZURE_AGENT_CONTEXT_COMPACT_MAX_TOKENS="16000"
```

## Notes

- The two `test:e2e:azure-*` scripts are evaluation harnesses, not strict pass/fail
  test cases. They generate per-row results and aggregate stats.
- The sample corpus is intentionally small. It is useful for setup verification,
  not for measuring real-world retrieval quality.
- If you replace the sample corpus with a private export, keep the directory
  structure stable so the source-specific tools can scope correctly.
