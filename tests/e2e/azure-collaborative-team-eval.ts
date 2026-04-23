/**
 * Azure collaborative-team evaluation harness.
 *
 * Reads a CSV of question/reference-answer pairs, runs the Azure collaborative
 * team on each question, judges the answer against the reference answer with
 * the same Azure deployment, writes a result CSV, and prints aggregate stats.
 *
 * Run:
 *   npm run test:e2e:azure-collaborative-team
 *
 * Optional environment overrides:
 *   local file: tests/e2e/azure-e2e.local.txt       - optional gitignored key=value file loaded before reading env
 *   EVAL_INPUT_CSV                   - input CSV path (defaults to tests/e2e/fixtures/azure-eval-sample.csv)
 *   EVAL_OUTPUT_CSV                  - output CSV path (defaults to tests/e2e/output/)
 *   EVAL_LIMIT                       - max number of CSV rows to evaluate; e.g. 10 runs only the first 10 rows
 *   AZURE_CONFIG_PATH                - Azure config path (defaults to ./azure.txt)
 *   EXPORT_ROOT                      - export root (defaults to examples/fixtures/azure-export-corpus)
 *   AZURE_INPUT_PRICE_EUR_PER_1M_TOKENS        - uncached input-token price in EUR
 *   AZURE_CACHED_INPUT_PRICE_EUR_PER_1M_TOKENS - cached input-token price in EUR
 *   AZURE_OUTPUT_PRICE_EUR_PER_1M_TOKENS       - output-token price in EUR
 *   AZURE_AGENT_MAX_TOOL_OUTPUT_CHARS           - opt-in tool-result truncation limit in chars; unset disables it
 *   AZURE_AGENT_COMPRESS_TOOL_RESULTS           - set to 1/true/yes/on to enable consumed tool-result compression
 *   AZURE_AGENT_COMPRESS_TOOL_RESULTS_MIN_CHARS - min result size before compression when enabled (default: 1200)
 *   AZURE_AGENT_CONTEXT_COMPACT                 - set to 1/true/yes/on to enable compact context strategy
 *   AZURE_AGENT_CONTEXT_COMPACT_MAX_TOKENS      - estimated-token threshold for compaction when enabled (default: 16000)
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { AzureOpenAI } from 'openai'

import {
  DEFAULT_EXPORT_ROOT,
  createAzureCollaborativeTeamRunner,
  getDefaultAzureConfigPath,
} from '../../examples/lib/azure-collaborative-team.js'
import {
  DEFAULT_EVAL_INPUT_CSV,
  DEFAULT_EVAL_OUTPUT_DIR,
} from '../../examples/lib/azure-paths.js'
import { getCachedPromptTokens } from '../../src/llm/openai-common.js'
import type { TokenUsage } from '../../src/types.js'
import { loadLocalEnvFile } from './local-env.js'

interface EvaluationRow {
  question: string
  expectedAnswer: string
  sourceHint: string
}

interface JudgeResult {
  isCorrect: boolean
  score: number
  reason: string
  tokenUsage: TokenUsage
}

interface OutputRow {
  row_index: string
  question: string
  expected_answer: string
  source_hint: string
  team_answer: string
  team_success: string
  is_correct: string
  is_score_at_least_30: string
  score: string
  judge_reason: string
  team_input_tokens: string
  team_cached_input_tokens: string
  team_output_tokens: string
  judge_input_tokens: string
  judge_cached_input_tokens: string
  judge_output_tokens: string
  total_input_tokens: string
  total_cached_input_tokens: string
  total_output_tokens: string
  estimated_cost_eur: string
}

const ZERO_USAGE: TokenUsage = { input_tokens: 0, output_tokens: 0 }
const LENIENT_SCORE_THRESHOLD = 0.3
const DEFAULT_INPUT_PRICE_EUR_PER_1M_TOKENS = 1.52
const DEFAULT_CACHED_INPUT_PRICE_EUR_PER_1M_TOKENS = 0.16
const DEFAULT_OUTPUT_PRICE_EUR_PER_1M_TOKENS = 12.16
const DEFAULT_LOCAL_ENV_PATH = path.resolve('tests/e2e/azure-e2e.local.txt')

interface TokenPrices {
  inputPer1M: number
  cachedInputPer1M: number
  outputPer1M: number
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cachedInputTokens = (a.cached_input_tokens ?? 0) + (b.cached_input_tokens ?? 0)
  const usage = {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
  }
  return cachedInputTokens > 0
    ? { ...usage, cached_input_tokens: cachedInputTokens }
    : usage
}

function parseOptionalNumber(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function formatEur(value: number): string {
  return value.toFixed(6)
}

function calculateEstimatedCostEur(usage: TokenUsage, prices: TokenPrices): number {
  const cachedInputTokens = Math.min(usage.cached_input_tokens ?? 0, usage.input_tokens)
  const uncachedInputTokens = Math.max(0, usage.input_tokens - cachedInputTokens)

  return ((uncachedInputTokens / 1_000_000) * prices.inputPer1M)
    + ((cachedInputTokens / 1_000_000) * prices.cachedInputPer1M)
    + ((usage.output_tokens / 1_000_000) * prices.outputPer1M)
}

function formatPercent(value: number): string {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '0.0%'
}

function formatVerdict(isCorrect: boolean): string {
  return isCorrect ? 'CORRECT' : 'INCORRECT'
}

function escapeCsvField(value: string): string {
  if (/["\r\n,]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

function serializeCsv(rows: OutputRow[]): string {
  const headers = Object.keys(rows[0] ?? {
    row_index: '',
    question: '',
    expected_answer: '',
    source_hint: '',
    team_answer: '',
    team_success: '',
    is_correct: '',
    is_score_at_least_30: '',
    score: '',
    judge_reason: '',
    team_input_tokens: '',
    team_cached_input_tokens: '',
    team_output_tokens: '',
    judge_input_tokens: '',
    judge_cached_input_tokens: '',
    judge_output_tokens: '',
    total_input_tokens: '',
    total_cached_input_tokens: '',
    total_output_tokens: '',
    estimated_cost_eur: '',
  })

  const lines = [headers.join(',')]
  for (const row of rows) {
    lines.push(headers.map(header => escapeCsvField(row[header as keyof OutputRow])).join(','))
  }
  return lines.join('\r\n')
}

function parseCsv(raw: string): string[][] {
  const rows: string[][] = []
  let currentRow: string[] = []
  let currentField = ''
  let inQuotes = false

  const content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw

  for (let i = 0; i < content.length; i++) {
    const char = content[i]!
    const next = content[i + 1]

    if (inQuotes) {
      if (char === '"' && next === '"') {
        currentField += '"'
        i++
      } else if (char === '"') {
        inQuotes = false
      } else {
        currentField += char
      }
      continue
    }

    if (char === '"') {
      inQuotes = true
      continue
    }

    if (char === ',') {
      currentRow.push(currentField)
      currentField = ''
      continue
    }

    if (char === '\r') {
      continue
    }

    if (char === '\n') {
      currentRow.push(currentField)
      rows.push(currentRow)
      currentRow = []
      currentField = ''
      continue
    }

    currentField += char
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField)
    rows.push(currentRow)
  }

  return rows
}

function normalizeForHeuristic(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[`"'‘’“”]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function heuristicJudge(expectedAnswer: string, teamAnswer: string): JudgeResult {
  const expected = normalizeForHeuristic(expectedAnswer)
  const candidate = normalizeForHeuristic(teamAnswer)

  if (expected.length === 0 || candidate.length === 0) {
    return {
      isCorrect: false,
      score: 0,
      reason: 'Heuristic fallback: one of the answers was empty.',
      tokenUsage: ZERO_USAGE,
    }
  }

  if (candidate.includes(expected)) {
    return {
      isCorrect: true,
      score: 1,
      reason: 'Heuristic fallback: candidate contains the full reference answer.',
      tokenUsage: ZERO_USAGE,
    }
  }

  const expectedTokens = new Set(expected.split(' ').filter(token => token.length > 3))
  const candidateTokens = new Set(candidate.split(' ').filter(token => token.length > 3))
  let overlap = 0
  for (const token of expectedTokens) {
    if (candidateTokens.has(token)) overlap++
  }
  const ratio = expectedTokens.size === 0 ? 0 : overlap / expectedTokens.size

  return {
    isCorrect: ratio >= 0.7,
    score: ratio,
    reason: 'Heuristic fallback: token-overlap based verdict.',
    tokenUsage: ZERO_USAGE,
  }
}

function extractJsonObject(raw: string): string | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  return raw.slice(start, end + 1)
}

async function judgeAnswer(
  client: AzureOpenAI,
  deployment: string,
  row: EvaluationRow,
  teamAnswer: string,
): Promise<JudgeResult> {
  const completion = await client.chat.completions.create({
    model: deployment,
    max_completion_tokens: 250,
    messages: [
      {
        role: 'system',
        content: [
          'You grade a QA system answer against a reference answer.',
          'Accept paraphrases and extra details if they stay factually consistent.',
          'Reject answers that miss a core fact, contradict the reference, or are too vague.',
          'Return only JSON with keys: is_correct (boolean), score (0..1), reason (string).',
        ].join(' '),
      },
      {
        role: 'user',
        content: [
          `Question: ${row.question}`,
          `Reference answer: ${row.expectedAnswer}`,
          `Source hint: ${row.sourceHint || 'n/a'}`,
          `Candidate answer: ${teamAnswer}`,
        ].join('\n\n'),
      },
    ],
  })

  const rawText = completion.choices[0]?.message?.content ?? ''
  const jsonSlice = extractJsonObject(rawText)
  const cachedInputTokens = getCachedPromptTokens(completion.usage)
  const tokenUsage: TokenUsage = {
    input_tokens: completion.usage?.prompt_tokens ?? 0,
    output_tokens: completion.usage?.completion_tokens ?? 0,
    ...(cachedInputTokens > 0 ? { cached_input_tokens: cachedInputTokens } : {}),
  }

  if (!jsonSlice) {
    const fallback = heuristicJudge(row.expectedAnswer, teamAnswer)
    return { ...fallback, tokenUsage }
  }

  try {
    const parsed = JSON.parse(jsonSlice) as {
      is_correct?: unknown
      score?: unknown
      reason?: unknown
    }

    return {
      isCorrect: parsed.is_correct === true,
      score: typeof parsed.score === 'number' ? Math.max(0, Math.min(1, parsed.score)) : 0,
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'No reason provided.',
      tokenUsage,
    }
  } catch {
    const fallback = heuristicJudge(row.expectedAnswer, teamAnswer)
    return { ...fallback, tokenUsage }
  }
}

function chooseExistingInputCsv(): string {
  const explicit = process.env['EVAL_INPUT_CSV']
  if (explicit) return path.resolve(explicit)

  return DEFAULT_EVAL_INPUT_CSV
}

function buildDefaultOutputCsv(): string {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+/, '')
    .replace('T', '_')

  return path.join(
    DEFAULT_EVAL_OUTPUT_DIR,
    `azure_collaborative_team_eval_results_${timestamp}.csv`,
  )
}

function parseEvaluationRows(rawCsv: string): EvaluationRow[] {
  const rows = parseCsv(rawCsv)
  if (rows.length === 0) return []

  const [header, ...dataRows] = rows
  const hasHeader = header[0]?.trim().toLowerCase() === 'question'
  const actualRows = hasHeader ? dataRows : rows

  return actualRows
    .filter(row => (row[0] ?? '').trim().length > 0)
    .map((row) => ({
      question: (row[0] ?? '').trim(),
      expectedAnswer: (row[1] ?? '').trim(),
      sourceHint: (row[2] ?? '').trim(),
    }))
}

async function main(): Promise<void> {
  await loadLocalEnvFile(DEFAULT_LOCAL_ENV_PATH)
  const inputCsvPath = chooseExistingInputCsv()
  const outputCsvPath = path.resolve(
    process.env['EVAL_OUTPUT_CSV'] ?? buildDefaultOutputCsv(),
  )
  const configPath = process.env['AZURE_CONFIG_PATH'] ?? getDefaultAzureConfigPath()
  const exportRoot = process.env['EXPORT_ROOT'] ?? DEFAULT_EXPORT_ROOT
  const maxRows = parseOptionalNumber(process.env['EVAL_LIMIT']) ?? Number.POSITIVE_INFINITY
  const tokenPrices: TokenPrices = {
    inputPer1M: parseOptionalNumber(process.env['AZURE_INPUT_PRICE_EUR_PER_1M_TOKENS'])
      ?? DEFAULT_INPUT_PRICE_EUR_PER_1M_TOKENS,
    cachedInputPer1M: parseOptionalNumber(process.env['AZURE_CACHED_INPUT_PRICE_EUR_PER_1M_TOKENS'])
      ?? DEFAULT_CACHED_INPUT_PRICE_EUR_PER_1M_TOKENS,
    outputPer1M: parseOptionalNumber(process.env['AZURE_OUTPUT_PRICE_EUR_PER_1M_TOKENS'])
      ?? DEFAULT_OUTPUT_PRICE_EUR_PER_1M_TOKENS,
  }

  console.log(`Input CSV:  ${inputCsvPath}`)
  console.log(`Output CSV: ${outputCsvPath}`)

  const csvContent = await readFile(inputCsvPath, 'utf8')
  const allRows = parseEvaluationRows(csvContent)
  const rows = allRows.slice(0, Number.isFinite(maxRows) ? maxRows : allRows.length)

  if (rows.length === 0) {
    throw new Error(`No evaluation rows found in ${inputCsvPath}`)
  }

  const runner = await createAzureCollaborativeTeamRunner({
    configPath,
    exportRoot,
  })
  const judgeClient = new AzureOpenAI({
    apiKey: runner.config.key,
    baseURL: `${runner.config.endpoint.replace(/\/+$/, '')}/openai`,
    apiVersion: runner.config.apiVersion,
  })

  console.log(`Azure endpoint: ${runner.config.endpoint}`)
  console.log(`Deployment: ${runner.config.deployment}`)
  console.log(
    `Corpus stats: confluence=${runner.corpusStats.confluenceFiles}, ` +
      `jira=${runner.corpusStats.jiraFiles}, ` +
      `calc_logic=${runner.corpusStats.calcLogicFiles}, ` +
      `text=${runner.corpusStats.textFiles}, ` +
      `images=${runner.corpusStats.imageFiles}`,
  )
  console.log(`Rows to evaluate: ${rows.length}`)
  console.log()

  const outputRows: OutputRow[] = []
  let correctCount = 0
  let lenientCorrectCount = 0
  let successCount = 0
  let teamUsage = ZERO_USAGE
  let judgeUsage = ZERO_USAGE

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    console.log(`[${index + 1}/${rows.length}] ${row.question}`)

    const teamResult = await runner.runQuestion(row.question, undefined, row.sourceHint)
    teamUsage = addUsage(teamUsage, teamResult.totalTokenUsage)
    if (teamResult.success) successCount++

    let judgeResult: JudgeResult
    if (teamResult.success) {
      judgeResult = await judgeAnswer(
        judgeClient,
        runner.config.deployment,
        row,
        teamResult.answer,
      )
    } else {
      judgeResult = {
        isCorrect: false,
        score: 0,
        reason: 'Team run failed, so the answer was marked incorrect.',
        tokenUsage: ZERO_USAGE,
      }
    }

    judgeUsage = addUsage(judgeUsage, judgeResult.tokenUsage)

    if (judgeResult.isCorrect) correctCount++
    if (judgeResult.score >= LENIENT_SCORE_THRESHOLD) lenientCorrectCount++

    console.log(
      `  judgement: ${formatVerdict(judgeResult.isCorrect)} ` +
        `(${formatPercent(judgeResult.score)})`,
    )
    console.log(
      `  running strict accuracy: ${correctCount}/${index + 1} ` +
        `(${formatPercent(correctCount / (index + 1))})`,
    )
    console.log(
      `  running >=30% accuracy: ${lenientCorrectCount}/${index + 1} ` +
        `(${formatPercent(lenientCorrectCount / (index + 1))})`,
    )
    console.log()

    const totalUsage = addUsage(teamResult.totalTokenUsage, judgeResult.tokenUsage)
    const estimatedCostEur = calculateEstimatedCostEur(totalUsage, tokenPrices)

    outputRows.push({
      row_index: String(index + 1),
      question: row.question,
      expected_answer: row.expectedAnswer,
      source_hint: row.sourceHint,
      team_answer: teamResult.answer,
      team_success: String(teamResult.success),
      is_correct: String(judgeResult.isCorrect),
      is_score_at_least_30: String(judgeResult.score >= LENIENT_SCORE_THRESHOLD),
      score: judgeResult.score.toFixed(3),
      judge_reason: judgeResult.reason,
      team_input_tokens: String(teamResult.totalTokenUsage.input_tokens),
      team_cached_input_tokens: String(teamResult.totalTokenUsage.cached_input_tokens ?? 0),
      team_output_tokens: String(teamResult.totalTokenUsage.output_tokens),
      judge_input_tokens: String(judgeResult.tokenUsage.input_tokens),
      judge_cached_input_tokens: String(judgeResult.tokenUsage.cached_input_tokens ?? 0),
      judge_output_tokens: String(judgeResult.tokenUsage.output_tokens),
      total_input_tokens: String(totalUsage.input_tokens),
      total_cached_input_tokens: String(totalUsage.cached_input_tokens ?? 0),
      total_output_tokens: String(totalUsage.output_tokens),
      estimated_cost_eur: formatEur(estimatedCostEur),
    })
  }

  await mkdir(path.dirname(outputCsvPath), { recursive: true })
  await writeFile(outputCsvPath, serializeCsv(outputRows), 'utf8')

  const totalUsage = addUsage(teamUsage, judgeUsage)
  const totalEstimatedCostEur = calculateEstimatedCostEur(totalUsage, tokenPrices)

  console.log('\nStatistics')
  console.log(`  strict correct: ${correctCount}/${rows.length}`)
  console.log(`  >=30% correct:  ${lenientCorrectCount}/${rows.length}`)
  console.log(`  team_success: ${successCount}/${rows.length}`)
  console.log(`  strict accuracy: ${formatPercent(correctCount / rows.length)}`)
  console.log(`  >=30% accuracy:  ${formatPercent(lenientCorrectCount / rows.length)}`)
  console.log('\nToken usage')
  console.log(`  team input:   ${teamUsage.input_tokens}`)
  console.log(`  team cached:  ${teamUsage.cached_input_tokens ?? 0}`)
  console.log(`  team output:  ${teamUsage.output_tokens}`)
  console.log(`  judge input:  ${judgeUsage.input_tokens}`)
  console.log(`  judge cached: ${judgeUsage.cached_input_tokens ?? 0}`)
  console.log(`  judge output: ${judgeUsage.output_tokens}`)
  console.log(`  total input:  ${totalUsage.input_tokens}`)
  console.log(`  total cached: ${totalUsage.cached_input_tokens ?? 0}`)
  console.log(`  total output: ${totalUsage.output_tokens}`)

  console.log(`\nEstimated cost (EUR): ${totalEstimatedCostEur.toFixed(6)}`)
  console.log(
    `  rates: input=€${tokenPrices.inputPer1M}/1M, ` +
      `cached input=€${tokenPrices.cachedInputPer1M}/1M, ` +
      `output=€${tokenPrices.outputPer1M}/1M`,
  )

  console.log(`\nResults written to: ${outputCsvPath}`)
}

await main()
