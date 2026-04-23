import { spawn } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { AzureOpenAI } from 'openai'
import { z } from 'zod'

import {
  AZURE_CONFIG_EXAMPLE_PATH,
  DEFAULT_EXPORT_ROOT,
  getDefaultAzureConfigPath,
  validateAzureExportRoot,
} from './azure-paths.js'
import {
  OpenMultiAgent,
  defineTool,
  type Team,
} from '../../src/index.js'
import { buildOpenAITemperature } from '../../src/llm/openai-common.js'
import type {
  AgentConfig,
  AgentRunResult,
  MemoryEntry,
  TeamRunResult,
  TokenUsage,
} from '../../src/types.js'

export interface AzureConfig {
  endpoint: string
  key: string
  modelName: string
  deployment: string
  apiVersion: string
}

type ScopeName = 'all' | 'calc_logic' | 'confluence' | 'jira'

interface IndexedFile {
  fullPath: string
  relativePath: string
  extension: string
  scope: ScopeName
}

export interface AzureCollaborativeCorpusStats {
  readonly confluenceFiles: number
  readonly jiraFiles: number
  readonly calcLogicFiles: number
  readonly textFiles: number
  readonly imageFiles: number
}

export interface AzureCollaborativeTeamRunResult {
  readonly success: boolean
  readonly question: string
  readonly answer: string
  readonly totalTokenUsage: TokenUsage
  readonly teamResult: TeamRunResult
  readonly memorySummary: string
  readonly finalAgentResult?: AgentRunResult
}

export interface AzureCollaborativeTeamRunner {
  readonly config: AzureConfig
  readonly exportRoot: string
  readonly corpusStats: AzureCollaborativeCorpusStats
  runQuestion(
    question: string,
    logger?: (message: string) => void,
    sourceHint?: string,
  ): Promise<AzureCollaborativeTeamRunResult>
}

export interface CreateAzureCollaborativeTeamRunnerOptions {
  configPath?: string
  exportRoot?: string
}
export { DEFAULT_EXPORT_ROOT, getDefaultAzureConfigPath } from './azure-paths.js'

const TEXT_EXTENSIONS = new Set([
  '',
  '.csv',
  '.drawio',
  '.md',
  '.sql',
  '.svg',
  '.txt',
  '.xml',
  '.yml',
  '.yaml',
])
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png'])
const DEFAULT_COMPRESS_TOOL_RESULTS_MIN_CHARS = 1_200
const DEFAULT_CONTEXT_COMPACT_MAX_TOKENS = 16_000

function parsePositiveIntegerEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim()
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

function isEnvFlagEnabled(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

function buildCostControlAgentOptions(): Pick<
  AgentConfig,
  'maxToolOutputChars' | 'compressToolResults' | 'contextStrategy'
> {
  const maxToolOutputChars = parsePositiveIntegerEnv('AZURE_AGENT_MAX_TOOL_OUTPUT_CHARS')
  const compressMinChars =
    parsePositiveIntegerEnv('AZURE_AGENT_COMPRESS_TOOL_RESULTS_MIN_CHARS')
    ?? DEFAULT_COMPRESS_TOOL_RESULTS_MIN_CHARS
  const compactMaxTokens =
    parsePositiveIntegerEnv('AZURE_AGENT_CONTEXT_COMPACT_MAX_TOKENS')
    ?? DEFAULT_CONTEXT_COMPACT_MAX_TOKENS

  return {
    ...(maxToolOutputChars !== undefined ? { maxToolOutputChars } : {}),
    ...(isEnvFlagEnabled('AZURE_AGENT_COMPRESS_TOOL_RESULTS')
      ? { compressToolResults: { minChars: compressMinChars } }
      : {}),
    ...(isEnvFlagEnabled('AZURE_AGENT_CONTEXT_COMPACT')
      ? {
          contextStrategy: {
            type: 'compact',
            maxTokens: compactMaxTokens,
            preserveRecentTurns: 2,
            minToolResultChars: compressMinChars,
            minTextBlockChars: 3_000,
            textBlockExcerptChars: 500,
          },
        }
      : {}),
  }
}

export function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('\'') && trimmed.endsWith('\''))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function normalizeAzureBaseURL(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/openai')) return trimmed
  return `${trimmed}/openai`
}

export function parseAzureConfig(raw: string): AzureConfig {
  const values = new Map<string, string>()

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue

    const match = trimmed.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/)
    if (!match) continue

    values.set(match[1]!.toLowerCase(), stripQuotes(match[2]!))
  }

  const endpoint = values.get('endpoint')
  const key = values.get('key')
  const modelName = values.get('model_name')
  const deployment = values.get('deployment')
  const apiVersion = values.get('api_version')

  if (!endpoint || !key || !modelName || !deployment || !apiVersion) {
    throw new Error(
      'The Azure config file is missing one of the required keys: endpoint, key, model_name, deployment, api_version.',
    )
  }

  return {
    endpoint,
    key,
    modelName,
    deployment,
    apiVersion,
  }
}

export async function loadAzureConfig(configPath: string): Promise<AzureConfig> {
  try {
    return parseAzureConfig(await readFile(configPath, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        [
          `Azure config not found: ${configPath}`,
          `Create it from ${AZURE_CONFIG_EXAMPLE_PATH} or set AZURE_CONFIG_PATH.`,
        ].join(' '),
      )
    }
    throw error
  }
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

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function normalizeInputPath(filePath: string, rootPath: string): string {
  const resolved = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(rootPath, filePath)

  if (resolved === rootPath || isWithinRoot(resolved, rootPath)) {
    return resolved
  }

  throw new Error(`Path is outside the export root: ${filePath}`)
}

function getScopeNameFromPath(
  filePath: string,
  scopeRoots: Record<Exclude<ScopeName, 'all'>, string>,
): Exclude<ScopeName, 'all'> {
  if (filePath.startsWith(scopeRoots.confluence)) return 'confluence'
  if (filePath.startsWith(scopeRoots.jira)) return 'jira'
  return 'calc_logic'
}

async function buildCorpusIndex(
  rootPath: string,
  scopeRoots: Record<Exclude<ScopeName, 'all'>, string>,
): Promise<IndexedFile[]> {
  const files: IndexedFile[] = []

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        files.push({
          fullPath,
          relativePath: path.relative(rootPath, fullPath),
          extension: path.extname(entry.name).toLowerCase(),
          scope: getScopeNameFromPath(fullPath, scopeRoots),
        })
      }
    }
  }

  await walk(rootPath)
  return files
}

function resolveScopePath(
  scope: ScopeName,
  rootPath: string,
  scopeRoots: Record<Exclude<ScopeName, 'all'>, string>,
): string {
  switch (scope) {
    case 'all':
      return rootPath
    case 'calc_logic':
      return scopeRoots.calc_logic
    case 'confluence':
      return scopeRoots.confluence
    case 'jira':
      return scopeRoots.jira
  }
}

async function readTextSlice(
  filePath: string,
  offset: number,
  limit: number,
  maxChars: number,
): Promise<string> {
  const raw = await readFile(filePath, 'utf8')
  const lines = raw.split('\n')

  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const startIndex = Math.max(0, offset - 1)
  const endIndex = Math.min(lines.length, startIndex + limit)
  const numbered = lines
    .slice(startIndex, endIndex)
    .map((line, index) => `${startIndex + index + 1}\t${line}`)
    .join('\n')

  const truncated = numbered.length > maxChars
    ? `${numbered.slice(0, maxChars)}\n\n(truncated to ${maxChars} chars)`
    : numbered

  return [
    `FILE: ${filePath}`,
    '',
    truncated,
    '',
    `(showing lines ${startIndex + 1}-${endIndex} of ${lines.length})`,
  ].join('\n')
}

async function runRipgrepLiteralSearch(
  query: string,
  searchPath: string,
  maxResults: number,
): Promise<string[] | null> {
  const args = [
    '--line-number',
    '--no-heading',
    '--color=never',
    '--ignore-case',
    '--fixed-strings',
    '--max-count=3',
    '--glob', '*.md',
    '--glob', '*.xml',
    '--glob', '*.txt',
    '--glob', '*.csv',
    '--glob', '*.sql',
    '--glob', '*.drawio',
    '--glob', '*.svg',
    '--glob', '*.yml',
    '--glob', '*.yaml',
    '--',
    query,
    searchPath,
  ]

  return new Promise<string[] | null>((resolve) => {
    const stdoutChunks: Buffer[] = []
    const child = spawn('rg', args, { stdio: ['ignore', 'pipe', 'ignore'] })

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.on('error', () => resolve(null))
    child.on('close', (code) => {
      if (code !== 0 && code !== 1) {
        resolve(null)
        return
      }

      const output = Buffer.concat(stdoutChunks).toString('utf8').trim()
      if (output.length === 0) {
        resolve([])
        return
      }

      resolve(output.split(/\r?\n/).slice(0, maxResults))
    })
  })
}

async function fallbackLiteralSearch(
  query: string,
  scope: ScopeName,
  maxResults: number,
  fileIndex: IndexedFile[],
): Promise<string[]> {
  const lowered = query.toLowerCase()
  const results: string[] = []

  for (const file of fileIndex) {
    if (scope !== 'all' && file.scope !== scope) continue
    if (!TEXT_EXTENSIONS.has(file.extension)) continue
    if (results.length >= maxResults) break

    let raw: string
    try {
      raw = await readFile(file.fullPath, 'utf8')
    } catch {
      continue
    }

    const lines = raw.split(/\r?\n/)
    for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
      if (results.length >= maxResults) break
      if (lines[lineNumber]!.toLowerCase().includes(lowered)) {
        results.push(`${file.fullPath}:${lineNumber + 1}:${lines[lineNumber]}`)
      }
    }
  }

  return results
}

function formatResultList(title: string, lines: string[], maxResults: number): string {
  if (lines.length === 0) {
    return `${title}\nNo results found.`
  }

  const suffix = lines.length >= maxResults
    ? `\n(results capped at ${maxResults})`
    : ''

  return `${title}\n${lines.map(line => `- ${line}`).join('\n')}${suffix}`
}

function formatContextResultList(title: string, snippets: string[]): string {
  if (snippets.length === 0) {
    return `${title}\nNo results found.`
  }

  return [
    title,
    ...snippets.flatMap((snippet, index) => [
      '',
      `## Match ${index + 1}`,
      snippet,
    ]),
  ].join('\n')
}

type QuestionIntent =
  | 'binary'
  | 'comparison'
  | 'conditional'
  | 'definition'
  | 'duration'
  | 'enumeration'
  | 'formula'
  | 'generic'
  | 'initiator'
  | 'location'
  | 'priority'
  | 'reason'
  | 'source'
  | 'steps'

const QUESTION_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'be',
  'can',
  'different',
  'do',
  'does',
  'for',
  'from',
  'how',
  'i',
  'if',
  'in',
  'int',
  'is',
  'it',
  'long',
  'of',
  'or',
  'specific',
  'sometimes',
  'steps',
  'the',
  'to',
  'what',
  'where',
  'which',
  'who',
  'why',
])

interface QuestionSearchPlan {
  readonly intent: QuestionIntent
  readonly subject: string
  readonly terms: string[]
  readonly phrases: string[]
  readonly identifiers: string[]
  readonly patterns: string[]
  readonly positiveClues: string[]
  readonly negativeClues: string[]
}

interface SearchHit {
  readonly filePath: string
  readonly relativePath: string
  readonly lineNumber: number
  readonly lineText: string
}

interface GeneratedSearchHints {
  readonly answerGuidance?: string
  readonly searchPatterns: string[]
  readonly positiveClues: string[]
  readonly negativeClues: string[]
}

interface QuestionRetrievalArtifacts {
  readonly dossier: string
  readonly finalEvidencePack: string
}

interface CandidateFile {
  filePath: string
  relativePath: string
  scope: Exclude<ScopeName, 'all'>
  heuristicScore: number
  finalScore: number
  hitCount: number
  matchedTerms: string[]
  matchedPhrases: string[]
  matchedIdentifiers: string[]
  topLineNumbers: number[]
  snippets: string[]
}

function getCandidateSnippetAnchorLimit(intent: QuestionIntent): number {
  switch (intent) {
    case 'conditional':
    case 'duration':
    case 'formula':
    case 'priority':
      return 8
    case 'enumeration':
    case 'steps':
      return 5
    default:
      return 3
  }
}

function selectDiverseLineNumbers(
  scoredLineNumbers: Array<{ lineNumber: number, score: number }>,
  maxLineNumbers: number,
): number[] {
  const sortedUniqueLineNumbers: Array<{ lineNumber: number, score: number }> = []
  const seenLineNumbers = new Set<number>()

  for (const item of [...scoredLineNumbers].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.lineNumber - b.lineNumber
  })) {
    if (seenLineNumbers.has(item.lineNumber)) continue
    seenLineNumbers.add(item.lineNumber)
    sortedUniqueLineNumbers.push(item)
  }

  const minDistance = maxLineNumbers > 3 ? 8 : 4
  const selected: number[] = []
  const selectedSet = new Set<number>()

  for (const item of sortedUniqueLineNumbers) {
    if (selected.length >= maxLineNumbers) break
    if (selected.every(lineNumber => Math.abs(lineNumber - item.lineNumber) > minDistance)) {
      selected.push(item.lineNumber)
      selectedSet.add(item.lineNumber)
    }
  }

  for (const item of sortedUniqueLineNumbers) {
    if (selected.length >= maxLineNumbers) break
    if (selectedSet.has(item.lineNumber)) continue
    selected.push(item.lineNumber)
    selectedSet.add(item.lineNumber)
  }

  return selected
}

const SEARCH_GLOB_ARGS = [
  '--glob', '*.md',
  '--glob', '*.xml',
  '--glob', '*.txt',
  '--glob', '*.csv',
  '--glob', '*.sql',
  '--glob', '*.drawio',
  '--glob', '*.svg',
  '--glob', '*.yml',
  '--glob', '*.yaml',
] as const
const RIPGREP_MAX_MATCHES_PER_FILE = 120

function uniqueStrings(values: readonly string[], maxResults: number = values.length): string[] {
  const seen = new Set<string>()
  const unique: string[] = []

  for (const value of values) {
    const trimmed = value.trim()
    if (!trimmed) continue

    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(trimmed)

    if (unique.length >= maxResults) {
      break
    }
  }

  return unique
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars)}\n\n(truncated to ${maxChars} chars)`
}

function normalizeSearchText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
}

function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  return text.slice(start, end + 1)
}

function tokenizeSearchText(text: string): string[] {
  const tokens = text.match(/[\p{L}\p{N}#./_+-]+/gu) ?? []
  return uniqueStrings(
    tokens
      .map(token => normalizeSearchText(token.trim()))
      .filter(token => token.length > 2 && !QUESTION_STOPWORDS.has(token)),
    24,
  )
}

function extractQuotedPhrases(text: string): string[] {
  const phrases: string[] = []
  const regex = /["“”'`]\s*([^"“”'`]{2,120}?)\s*["“”'`]/g

  for (const match of text.matchAll(regex)) {
    const phrase = match[1]?.trim()
    if (phrase) phrases.push(phrase)
  }

  return uniqueStrings(phrases, 6)
}

function extractIdentifierTerms(text: string): string[] {
  const tokens = text.match(/[A-Za-z0-9_./#-]{2,}/g) ?? []
  return uniqueStrings(
    tokens.filter((token) => {
      if (token.length < 2) return false
      if (/^[a-z]+$/.test(token)) return false
      return /[A-Z]/.test(token) || /[0-9]/.test(token) || /[._/#-]/.test(token)
    }),
    8,
  )
}

function extractQuestionSubject(question: string): string {
  const trimmed = question.trim().replace(/\?+$/, '')
  const patterns = [
    /^what is the source for (.+)$/i,
    /^where can i check (.+)$/i,
    /^what are steps of (.+)$/i,
    /^why are (.+)$/i,
    /^who initiates (.+)$/i,
    /^how long is (.+)$/i,
    /^what happens for (.+)$/i,
    /^what happens if (.+)$/i,
    /^how is (.+?) calculated$/i,
    /^how are (.+?) derived$/i,
    /^what is the priority logic for (.+)$/i,
    /^in which export table can i find (.+)$/i,
    /^what data is display int he (.+)$/i,
    /^which kpis are display in (.+)$/i,
    /^how is (.+?) handled in in (.+)$/i,
    /^can (.+?) be adjusted directly in (.+)$/i,
    /^which kpis on (.+?) are initialized from (.+)$/i,
    /^what is (.+)$/i,
  ]

  for (const pattern of patterns) {
    const match = trimmed.match(pattern)
    if (match) {
      return match
        .slice(1)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
    }
  }

  return trimmed
}

function inferQuestionIntent(question: string): QuestionIntent {
  const lowered = question.trim().toLowerCase()

  if (lowered.startsWith('can ')) return 'binary'
  if (lowered.startsWith('how do we differentiate ')) return 'comparison'
  if (lowered.startsWith('what is the source for ')) return 'source'
  if (lowered.startsWith('where can i check ')) return 'location'
  if (lowered.startsWith('what are steps of ')) return 'steps'
  if (lowered.startsWith('why are ')) return 'reason'
  if (lowered.startsWith('who initiates ')) return 'initiator'
  if (lowered.startsWith('how long is ')) return 'duration'
  if (lowered.startsWith('what happens for ') || lowered.startsWith('what happens if ')) return 'conditional'
  if (lowered.startsWith('which kpis are ') || lowered.startsWith('which kpis on ')) return 'enumeration'
  if (lowered.startsWith('what data is ')) return 'enumeration'
  if (lowered.startsWith('what is the priority logic for ')) return 'priority'
  if (lowered.startsWith('how is ') || lowered.startsWith('how are ')) return 'formula'
  if (lowered.startsWith('what is a ')) return 'definition'
  if (lowered.startsWith('what is ')) return 'definition'
  return 'generic'
}

function buildAnswerStyleGuidance(question: string): string {
  switch (inferQuestionIntent(question)) {
    case 'binary':
      return 'Answer with Yes or No first, then add the exact rule or condition.'
    case 'comparison':
      return 'Name the exact differentiating field, split rule, or classification criterion first; do not stop at example categories alone.'
    case 'source':
      return 'Name the exact source table, view, field, or export in the first sentence.'
    case 'location':
      return 'Name the exact module, report, or place to check first, then add any secondary option.'
    case 'steps':
      return 'Return the explicit ordered workflow steps that feed or load the asked system, with no extra background.'
    case 'reason':
      return 'Start with the direct reason in one sentence, then add only the minimum clarification.'
    case 'initiator':
      return 'Name the role or owner first, then the triggering action.'
    case 'duration':
      return 'List the sales channels with their active or passive forecast periods.'
    case 'conditional':
      return 'State the exact if/then business rule in one or two sentences.'
    case 'enumeration':
      return 'List every supported item explicitly and avoid collapsing the answer into a summary.'
    case 'formula':
      return 'Give the exact formula, operand order, or calculation priority first.'
    case 'priority':
      return 'Return the full priority order or fallback chain in the documented sequence.'
    case 'definition':
      return 'Answer with a concise definition focused on the asked concept only.'
    case 'generic':
      return 'Answer directly and keep only the details needed to support the asked fact.'
  }
}

function getQuestionStructureHints(question: string): string[] {
  const lowered = question.trim().toLowerCase()

  if (lowered.startsWith('can ')) {
    return ['yes', 'no', 'editable', 'adjustable', 'allowed', 'directly']
  }
  if (lowered.startsWith('how do we differentiate ')) {
    return ['differentiate', 'separate', 'split', 'classification', 'distinguish']
  }
  if (lowered.startsWith('where can i check ')) {
    return ['check', 'module', 'report', 'export', 'location', 'screen', 'dashboard']
  }
  if (lowered.startsWith('what are steps of ')) {
    return ['steps', 'workflow', 'process', 'trigger', 'pipeline', 'staging', 'load', 'refresh']
  }
  if (lowered.startsWith('what happens for ') || lowered.startsWith('what happens if ')) {
    return ['if', 'when', 'use']
  }
  if (lowered.startsWith('which kpis are ') || lowered.startsWith('which kpis on ')) {
    return ['kpi', 'display', 'shown', 'contains', 'list', 'metrics']
  }
  if (lowered.startsWith('what data is ')) {
    return ['field', 'display', 'shown', 'value', 'contains']
  }
  if (lowered.startsWith('what is the priority logic for ')) {
    return ['priority', 'order', 'fallback', 'sequence', 'otherwise', 'then']
  }
  if (lowered.startsWith('how is ') || lowered.startsWith('how are ')) {
    return ['formula', 'calculated']
  }

  return []
}

function buildSubjectWindows(subject: string): string[] {
  const originalTokens = subject.match(/[\p{L}\p{N}#./_+-]+/gu) ?? []
  const filteredTokens = originalTokens.filter((token) => {
    const normalized = normalizeSearchText(token)
    return normalized.length > 2 && !QUESTION_STOPWORDS.has(normalized)
  })

  const windows: string[] = []
  for (let size = Math.min(4, filteredTokens.length); size >= 2; size--) {
    for (let index = 0; index <= filteredTokens.length - size; index++) {
      windows.push(filteredTokens.slice(index, index + size).join(' '))
      if (windows.length >= 8) {
        return uniqueStrings(windows, 8)
      }
    }
  }

  return uniqueStrings(windows, 8)
}

function getQuestionSemanticClues(question: string): {
  readonly positive: string[]
  readonly negative: string[]
} {
  const lowered = normalizeSearchText(question)
  const intent = inferQuestionIntent(question)
  const positive: string[] = []
  const negative: string[] = []

  switch (intent) {
    case 'comparison':
      positive.push('field', 'column', 'classification', 'mapping', 'rule', 'split')
      negative.push('workflow', 'template', 'overview', 'metadata')
      break
    case 'source':
      positive.push('table', 'view', 'field', 'column', 'source', 'staging')
      negative.push('module', 'screen', 'report', 'dashboard', 'ui')
      break
    case 'location':
      positive.push('module', 'report', 'screen', 'dashboard', 'export', 'kachel')
      negative.push('table', 'sql', 'staging', 'procedure', 'backend', 'cube')
      break
    case 'reason':
      positive.push('because', 'reason', 'incomplete', 'default', 'fallback')
      negative.push('overview', 'architecture')
      break
    case 'enumeration':
      positive.push('list', 'contains', 'displayed', 'shown', 'kpi')
      negative.push('overview', 'summary')
      break
    case 'priority':
      positive.push('priority', 'order', 'fallback', 'first', 'otherwise', 'then')
      negative.push('overview', 'summary')
      break
    case 'steps':
      positive.push('workflow', 'step', 'sequence', 'process')
      negative.push('overview', 'summary')
      break
    case 'formula':
      positive.push('=', 'formula', 'calculated', 'divided', 'minus')
      negative.push('overview', 'summary')
      break
    case 'binary':
      positive.push('yes', 'no', 'editable', 'adjustable', 'directly')
      negative.push('overview', 'summary')
      break
    case 'conditional':
      positive.push('if', 'when', 'otherwise', 'use')
      negative.push('overview', 'summary')
      break
    case 'initiator':
      positive.push('initiated', 'triggered', 'owner', 'parameter')
      negative.push('overview', 'summary')
      break
    case 'duration':
      positive.push('month', 'months', 'active', 'passive', 'period')
      negative.push('overview', 'summary')
      break
    case 'definition':
      positive.push('defined', 'means', 'is')
      negative.push('workflow', 'overview')
      break
    case 'generic':
      break
  }

  if (/\binto\b/.test(lowered) || /\bload(?:ing)? data into\b/.test(lowered)) {
    positive.push('load into', 'import', 'ingest', 'inbound', 'staging', 'refresh')
    negative.push('export', 'outbound', 'delivery', 'target system', 'target systems', 'power bi', 'sap')
  }

  if (/\bsource for\b/.test(lowered) || /\bsource\b/.test(lowered)) {
    positive.push('source', 'origin', 'staging', 'table', 'view')
  }

  if (/\bexport table\b/.test(lowered) || /\bexport from\b/.test(lowered)) {
    positive.push('output table', 'export table', 'output', 'target table')
    negative.push('input table', 'source field')
  }

  if (/\bwhere can i check\b/.test(lowered)) {
    positive.push('module', 'report', 'dashboard', 'export', 'powerbi', 'check')
  }

  if (/\bpriority logic\b/.test(lowered) || /\bfallback\b/.test(lowered)) {
    positive.push('priority', 'order', 'fallback', 'otherwise', 'then')
  }

  if (/\bwhich kpis?\b/.test(lowered) || /\bwhat data is\b/.test(lowered)) {
    positive.push('list', 'shown', 'displayed', 'contains', 'kpi')
  }

  return {
    positive: uniqueStrings(positive, 10),
    negative: uniqueStrings(negative, 8),
  }
}

function buildQuestionSearchPlan(
  question: string,
  hints?: GeneratedSearchHints | null,
): QuestionSearchPlan {
  const subject = extractQuestionSubject(question)
  const terms = tokenizeSearchText(subject)
  const phrases = uniqueStrings([
    subject,
    ...extractQuotedPhrases(question),
    ...buildSubjectWindows(subject),
  ], 8)
  const identifiers = extractIdentifierTerms(question)
  const semanticClues = getQuestionSemanticClues(question)
  const positiveClues = uniqueStrings([
    ...semanticClues.positive,
    ...(hints?.positiveClues ?? []),
  ], 12)
  const negativeClues = uniqueStrings([
    ...semanticClues.negative,
    ...(hints?.negativeClues ?? []),
  ], 10)
  const patterns = uniqueStrings([
    ...phrases,
    ...identifiers,
    ...terms.filter(term => term.length > 4),
    ...(hints?.searchPatterns ?? []),
    ...getIntentCueWords(inferQuestionIntent(question)),
    ...getQuestionStructureHints(question),
  ], 12)

  return {
    intent: inferQuestionIntent(question),
    subject,
    terms,
    phrases,
    identifiers,
    patterns,
    positiveClues,
    negativeClues,
  }
}

function buildQuestionSearchQueries(question: string): string[] {
  return buildQuestionSearchPlan(question).patterns
}

function buildEvidenceDiscoveryGuidance(question: string): string {
  const lowered = question.toLowerCase()
  const lines = [
    'Evidence discovery guidance:',
    '- Prefer direct, answer-bearing snippets over broad neighboring context.',
    '- If the first candidate only gives adjacent context, run a narrower follow-up search and read surrounding lines.',
  ]

  if (/\bsteps?\b|\bdaily\b|\bload(?:ing)?\b|\bworkflow\b|\bprocess\b/.test(lowered)) {
    lines.push(
      '- Workflow/steps question: verify the end-to-end process including upstream triggers, staging/load phases, downstream execution, and final target refresh. Do not answer with only an internal sub-DAG or submodule list unless that is explicitly the whole process.',
    )
  }

  if (/\bformula\b|\bcalculat(?:e|ed|ion)|\bderived\b|\bhow is\b/.test(lowered)) {
    lines.push(
      '- Formula question: preserve operand order, sign/direction, max/min behavior, and fallback/zero-floor logic exactly as documented.',
    )
  }

  if (/\bpriority\b|\border\b|\bfallback\b|\botherwise\b/.test(lowered)) {
    lines.push(
      '- Priority/order question: read enough surrounding lines to keep the documented order. Do not reorder priorities during synthesis.',
    )
  }

  if (/\bwhich\b|\blist\b|\bkpis?\b|\bdisplay(?:ed)?\b|\bshown\b/.test(lowered)) {
    lines.push(
      '- List/KPI/display question: prefer the strongest self-contained list/table and avoid appending later proposed or tangential items unless the same evidence says they are part of the displayed list.',
    )
  }

  if (/\bsource\b|\bwhere\b|\btable\b|\bmodule\b|\bfield\b|\bexport\b/.test(lowered)) {
    lines.push(
      '- Source/location question: keep source tables/exports distinct from UI modules/screens; answer the type the user asked for.',
    )
  }

  return lines.join('\n')
}

async function buildLLMSearchHints(
  client: AzureOpenAI,
  deployment: string,
  question: string,
  sourceHint?: string,
): Promise<GeneratedSearchHints | null> {
  try {
    const completion = await client.chat.completions.create({
      model: deployment,
      max_completion_tokens: 250,
      ...buildOpenAITemperature(deployment, 0),
      messages: [
        {
          role: 'system',
          content: [
            'You prepare search hints for document-grounded QA.',
            'Use only the user question and source hint.',
            'Return only JSON with keys:',
            'answer_guidance: string,',
            'search_patterns: array of 4 to 8 short literal patterns to search for in documents.',
            'positive_clues: array of 0 to 6 short clues that indicate likely answer-bearing evidence.',
            'negative_clues: array of 0 to 6 short clues that indicate semantically similar but likely wrong evidence.',
            'Patterns should be generic and grounded in the wording of the question.',
            'Prefer likely exact phrases, identifiers, modules, tables, formulas, or workflow terms implied by the question.',
            'Cover at least these perspectives when possible: a near-literal restatement, a broader technical paraphrase, and likely object or UI terms.',
            'For workflow questions, include likely process terms such as pipeline, staging, trigger, validation, scheduler, or load.',
            'For source questions, include table, view, field, or export cues when appropriate.',
            'For location questions, include module, report, dashboard, or export cues when appropriate.',
            'For differentiation questions, include split, classification, distinction, or field cues when appropriate.',
            'Use negative clues to reject opposite-direction, wrong-lifecycle, or purely background documents when the question wording implies a direction or answer type.',
          ].join(' '),
        },
        {
          role: 'user',
          content: [
            `Question: ${question}`,
            `Preferred sources: ${sourceHint?.trim() || 'all available sources'}`,
          ].join('\n'),
        },
      ],
    })

    const raw = completion.choices[0]?.message?.content?.trim()
    if (!raw) return null

    const jsonText = extractJsonObject(raw)
    if (!jsonText) return null

    const parsed = JSON.parse(jsonText) as {
      answer_guidance?: unknown
      search_patterns?: unknown
      positive_clues?: unknown
      negative_clues?: unknown
    }

    const searchPatterns = Array.isArray(parsed.search_patterns)
      ? uniqueStrings(
        parsed.search_patterns
          .filter((value): value is string => typeof value === 'string')
          .map(value => value.trim())
          .filter(Boolean),
        8,
      )
      : []

    const answerGuidance = typeof parsed.answer_guidance === 'string'
      ? parsed.answer_guidance.trim()
      : undefined

    const positiveClues = Array.isArray(parsed.positive_clues)
      ? uniqueStrings(
        parsed.positive_clues
          .filter((value): value is string => typeof value === 'string')
          .map(value => value.trim())
          .filter(Boolean),
        6,
      )
      : []

    const negativeClues = Array.isArray(parsed.negative_clues)
      ? uniqueStrings(
        parsed.negative_clues
          .filter((value): value is string => typeof value === 'string')
          .map(value => value.trim())
          .filter(Boolean),
        6,
      )
      : []

    if (
      searchPatterns.length === 0
      && !answerGuidance
      && positiveClues.length === 0
      && negativeClues.length === 0
    ) {
      return null
    }

    return {
      answerGuidance,
      searchPatterns,
      positiveClues,
      negativeClues,
    }
  } catch {
    return null
  }
}

function getIntentCueWords(intent: QuestionIntent): readonly string[] {
  switch (intent) {
    case 'binary':
      return ['yes', 'no', 'editable', 'adjust', 'directly']
    case 'comparison':
      return ['separate', 'split', 'different', 'classification', 'distinguish']
    case 'source':
      return ['source', 'table', 'view', 'field', 'export']
    case 'location':
      return ['module', 'report', 'screen', 'tab', 'export']
    case 'steps':
      return ['workflow', 'step', 'trigger', 'execute', 'load', 'refresh']
    case 'reason':
      return ['because', 'instead', 'default', 'incomplete']
    case 'initiator':
      return ['initiated', 'initiates', 'parameter', 'change', 'user']
    case 'duration':
      return ['month', 'months', 'period', 'active', 'passive']
    case 'conditional':
      return ['if', 'when', 'else', 'use']
    case 'enumeration':
      return ['list', 'contains', 'shown', 'displayed', 'kpi']
    case 'formula':
      return ['=', 'minus', 'divided', 'maximum', 'sum']
    case 'priority':
      return ['priority', 'order', 'fallback', 'otherwise', 'then']
    case 'definition':
      return ['is', 'means', 'defined']
    case 'generic':
      return []
  }
}

function parseRipgrepMatchLine(line: string): {
  readonly filePath: string
  readonly lineNumber: number
} | null {
  const match = line.match(/^([A-Za-z]:\\.*?):(\d+):(.*)$/)
  if (!match) return null

  const lineNumber = Number(match[2])
  if (!Number.isFinite(lineNumber) || lineNumber < 1) return null

  return {
    filePath: match[1]!,
    lineNumber,
  }
}

async function runRipgrepJsonSearch(
  patterns: readonly string[],
  searchPath: string,
  exportRoot: string,
  maxMatches: number,
): Promise<SearchHit[] | null> {
  if (patterns.length === 0) return []

  const args = [
    '--json',
    '--line-number',
    '--color=never',
    '--ignore-case',
    '--fixed-strings',
    '--max-count', String(RIPGREP_MAX_MATCHES_PER_FILE),
    ...SEARCH_GLOB_ARGS,
    ...patterns.flatMap(pattern => ['-e', pattern]),
    searchPath,
  ]

  return new Promise<SearchHit[] | null>((resolve) => {
    const stdoutChunks: Buffer[] = []
    const child = spawn('rg', args, { stdio: ['ignore', 'pipe', 'ignore'] })

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.on('error', () => resolve(null))
    child.on('close', (code) => {
      if (code !== 0 && code !== 1) {
        resolve(null)
        return
      }

      const output = Buffer.concat(stdoutChunks).toString('utf8').trim()
      if (output.length === 0) {
        resolve([])
        return
      }

      const hits: SearchHit[] = []
      for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue

        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }

        const record = parsed as {
          type?: string
          data?: {
            path?: { text?: string }
            line_number?: number
            lines?: { text?: string }
          }
        }

        if (record.type !== 'match') continue
        const filePath = record.data?.path?.text
        const lineNumber = record.data?.line_number
        const lineText = record.data?.lines?.text
        if (!filePath || !lineNumber || typeof lineText !== 'string') continue

        hits.push({
          filePath,
          relativePath: path.relative(exportRoot, filePath),
          lineNumber,
          lineText: lineText.trimEnd(),
        })

        if (hits.length >= maxMatches) {
          break
        }
      }

      resolve(hits)
    })
  })
}

async function fallbackQuestionSearchHits(
  patterns: readonly string[],
  scope: ScopeName,
  maxMatches: number,
  exportRoot: string,
  fileIndex: IndexedFile[],
): Promise<SearchHit[]> {
  const hits: SearchHit[] = []
  const seen = new Set<string>()

  for (const pattern of patterns) {
    const matches = await fallbackLiteralSearch(pattern, scope, maxMatches, fileIndex)
    for (const match of matches) {
      const parsed = parseRipgrepMatchLine(match)
      if (!parsed) continue

      const key = `${parsed.filePath}:${parsed.lineNumber}`
      if (seen.has(key)) continue
      seen.add(key)

      const lineText = match.slice(match.indexOf(`:${parsed.lineNumber}:`) + `${parsed.lineNumber}:`.length + 1)
      hits.push({
        filePath: parsed.filePath,
        relativePath: path.relative(exportRoot, parsed.filePath),
        lineNumber: parsed.lineNumber,
        lineText,
      })

      if (hits.length >= maxMatches) {
        return hits
      }
    }
  }

  return hits
}

function scoreSearchHit(hit: SearchHit, plan: QuestionSearchPlan): number {
  const textNorm = normalizeSearchText(hit.lineText)
  const pathNorm = normalizeSearchText(hit.relativePath)
  const combined = `${pathNorm} ${textNorm}`

  let score = 0

  for (const term of plan.terms) {
    if (textNorm.includes(term)) score += 4
    else if (pathNorm.includes(term)) score += 2
  }

  for (const phrase of plan.phrases) {
    const normalizedPhrase = normalizeSearchText(phrase)
    if (!normalizedPhrase) continue
    const wordCount = normalizedPhrase.split(/\s+/).filter(Boolean).length
    if (textNorm.includes(normalizedPhrase)) {
      score += 6 + (wordCount * 2)
    } else if (pathNorm.includes(normalizedPhrase)) {
      score += 4 + wordCount
    }
  }

  for (const identifier of plan.identifiers) {
    const normalizedIdentifier = normalizeSearchText(identifier)
    if (normalizedIdentifier && combined.includes(normalizedIdentifier)) {
      score += 7
    }
  }

  for (const cueWord of getIntentCueWords(plan.intent)) {
    const normalizedCue = normalizeSearchText(cueWord)
    if (normalizedCue && textNorm.includes(normalizedCue)) {
      score += 2
    }
  }

  for (const clue of plan.positiveClues) {
    const normalizedClue = normalizeSearchText(clue)
    if (normalizedClue && combined.includes(normalizedClue)) {
      score += 4
    }
  }

  for (const clue of plan.negativeClues) {
    const normalizedClue = normalizeSearchText(clue)
    if (normalizedClue && combined.includes(normalizedClue)) {
      score -= 7
    }
  }

  if (plan.intent === 'steps' && /^\s*(\d+[\).]|[-*])\s/.test(hit.lineText)) {
    score += 4
  }
  if (plan.intent === 'enumeration' && /^\s*(\d+[\).]|[-*])\s/.test(hit.lineText)) {
    score += 3
  }
  if (plan.intent === 'formula' && /[=+\-/*]/.test(hit.lineText)) {
    score += 3
  }
  if (plan.intent === 'conditional' && /\b(if|when|else)\b/i.test(hit.lineText)) {
    score += 3
  }
  if (plan.intent === 'priority' && /\b(first|then|otherwise|priority|fallback)\b/i.test(hit.lineText)) {
    score += 4
  }
  if (plan.intent === 'binary' && /\b(no|yes|editable|read-only|cannot|can)\b/i.test(hit.lineText)) {
    score += 3
  }
  if (plan.intent === 'location' && /\b(sql|staging|table|procedure|backend)\b/i.test(hit.lineText)) {
    score -= 4
  }
  if (plan.intent === 'source' && /\b(module|screen|dashboard|report|ui)\b/i.test(hit.lineText)) {
    score -= 3
  }
  if (plan.subject && textNorm.includes(normalizeSearchText(plan.subject))) {
    score += 8
  }

  if (/[<>]{2,}|<[^>]+>/.test(hit.lineText)) {
    score -= 1
  }
  if (hit.lineText.length > 5000) {
    score -= 20
  } else if (hit.lineText.length > 1200) {
    score -= 8
  }

  return score
}

async function buildCandidateSnippets(
  filePath: string,
  lineNumbers: readonly number[],
  beforeLines: number,
  afterLines: number,
  maxChars: number,
): Promise<string[]> {
  const snippets: string[] = []
  const seen = new Set<number>()

  for (const lineNumber of lineNumbers) {
    if (seen.has(lineNumber)) continue
    seen.add(lineNumber)

    try {
      snippets.push(await readTextSlice(
        filePath,
        Math.max(1, lineNumber - beforeLines),
        beforeLines + afterLines + 1,
        maxChars,
      ))
    } catch {
      continue
    }
  }

  return snippets
}

async function rerankQuestionCandidates(
  client: AzureOpenAI,
  deployment: string,
  question: string,
  sourceHint: string | undefined,
  candidates: readonly CandidateFile[],
): Promise<string[] | null> {
  if (candidates.length === 0) return []

  try {
    const completion = await client.chat.completions.create({
      model: deployment,
      max_completion_tokens: 350,
      ...buildOpenAITemperature(deployment, 0),
      messages: [
        {
          role: 'system',
          content: [
            'You rerank candidate files for document-grounded QA.',
            'Choose the files most likely to directly answer the question, not merely mention nearby terms.',
            'Prefer answer-bearing evidence over background descriptions, neighboring features, or opposite-direction workflows.',
            'Return only JSON with key ordered_paths, an array of zero to six absolute file paths in best-first order.',
          ].join(' '),
        },
        {
          role: 'user',
          content: [
            `Question: ${question}`,
            sourceHint?.trim() ? `Preferred sources: ${sourceHint.trim()}` : 'Preferred sources: all available sources',
            '',
            'Candidates:',
            ...candidates.map((candidate, index) => [
              `## Candidate ${index + 1}`,
              `Path: ${candidate.filePath}`,
              `Scope: ${candidate.scope}`,
              `Heuristic score: ${candidate.heuristicScore.toFixed(2)}`,
              candidate.matchedTerms.length > 0
                ? `Matched terms: ${candidate.matchedTerms.join(' | ')}`
                : 'Matched terms: (none)',
              candidate.matchedIdentifiers.length > 0
                ? `Matched identifiers: ${candidate.matchedIdentifiers.join(' | ')}`
                : 'Matched identifiers: (none)',
              'Evidence snippets:',
              ...(candidate.snippets.length > 0 ? candidate.snippets : ['(no snippet preview)']),
            ].join('\n')),
          ].join('\n'),
        },
      ],
    })

    const raw = completion.choices[0]?.message?.content?.trim()
    if (!raw) return null

    const jsonText = extractJsonObject(raw)
    if (!jsonText) return null

    const parsed = JSON.parse(jsonText) as { ordered_paths?: unknown }
    if (!Array.isArray(parsed.ordered_paths)) return null

    return uniqueStrings(
      parsed.ordered_paths
        .filter((value): value is string => typeof value === 'string')
        .map(value => value.trim())
        .filter(Boolean),
      6,
    )
  } catch {
    return null
  }
}

async function buildQuestionContextSnippets(
  question: string,
  scope: ScopeName,
  maxResults: number,
  beforeLines: number,
  afterLines: number,
  maxChars: number,
  exportRoot: string,
  scopeRoots: Record<Exclude<ScopeName, 'all'>, string>,
  fileIndex: IndexedFile[],
  client: AzureOpenAI | null,
  deployment: string | null,
  sourceHint: string | undefined,
  additionalPatterns: readonly string[] = [],
  hints?: GeneratedSearchHints | null,
): Promise<{ plan: QuestionSearchPlan, snippets: string[], candidates: CandidateFile[] }> {
  const basePlan = buildQuestionSearchPlan(question, hints)
  const plan: QuestionSearchPlan = {
    ...basePlan,
    patterns: uniqueStrings([...additionalPatterns, ...basePlan.patterns], 12),
  }
  const scopePath = resolveScopePath(scope, exportRoot, scopeRoots)
  const maxMatches = Math.max(maxResults * 80, 400)
  const rawHits = await runRipgrepJsonSearch(plan.patterns, scopePath, exportRoot, maxMatches)
  const hits = rawHits ?? await fallbackQuestionSearchHits(
    plan.patterns,
    scope,
    maxMatches,
    exportRoot,
    fileIndex,
  )

  const rankedHits = hits
    .map(hit => ({ hit, score: scoreSearchHit(hit, plan) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.hit.filePath !== b.hit.filePath) return a.hit.filePath.localeCompare(b.hit.filePath)
      return a.hit.lineNumber - b.hit.lineNumber
    })

  const grouped = new Map<string, {
    scope: Exclude<ScopeName, 'all'>
    hitCount: number
    lineScores: number[]
    lineNumbers: number[]
    matchedTerms: Set<string>
    matchedPhrases: Set<string>
    matchedIdentifiers: Set<string>
  }>()

  for (const { hit, score } of rankedHits) {
    const entry = grouped.get(hit.filePath) ?? {
      scope: getScopeNameFromPath(hit.filePath, scopeRoots),
      hitCount: 0,
      lineScores: [],
      lineNumbers: [],
      matchedTerms: new Set<string>(),
      matchedPhrases: new Set<string>(),
      matchedIdentifiers: new Set<string>(),
    }

    entry.hitCount += 1
    entry.lineScores.push(score)
    entry.lineNumbers.push(hit.lineNumber)

    const textNorm = normalizeSearchText(hit.lineText)
    const pathNorm = normalizeSearchText(hit.relativePath)
    const combined = `${pathNorm} ${textNorm}`

    for (const term of plan.terms) {
      if (combined.includes(term)) entry.matchedTerms.add(term)
    }
    for (const phrase of plan.phrases) {
      const normalizedPhrase = normalizeSearchText(phrase)
      if (normalizedPhrase && combined.includes(normalizedPhrase)) {
        entry.matchedPhrases.add(phrase)
      }
    }
    for (const identifier of plan.identifiers) {
      const normalizedIdentifier = normalizeSearchText(identifier)
      if (normalizedIdentifier && combined.includes(normalizedIdentifier)) {
        entry.matchedIdentifiers.add(identifier)
      }
    }

    grouped.set(hit.filePath, entry)
  }

  const provisionalCandidates = Array.from(grouped.entries())
    .map(([filePath, entry]) => {
      const sortedScores = [...entry.lineScores].sort((a, b) => b - a)
      const sortedLineNumbers = [...entry.lineNumbers].sort((a, b) => a - b)
      const lineSpan = sortedLineNumbers.length > 1
        ? sortedLineNumbers[sortedLineNumbers.length - 1]! - sortedLineNumbers[0]!
        : 0
      const coverageBonus = (entry.matchedTerms.size * 3)
        + (entry.matchedPhrases.size * 5)
        + (entry.matchedIdentifiers.size * 7)
      const multiHitBonus = Math.min(12, entry.hitCount * 1.5)
      const clusteringBonus = entry.lineNumbers.length >= 3
        ? 4
        : entry.lineNumbers.length === 2
          ? 2
          : 0
      const sequenceBonus = (
        (plan.intent === 'steps' || plan.intent === 'enumeration' || plan.intent === 'priority')
        && entry.hitCount >= 3
        && lineSpan <= 24
      )
        ? 10
        : (
            (plan.intent === 'steps' || plan.intent === 'enumeration' || plan.intent === 'priority')
            && entry.hitCount >= 2
            && lineSpan <= 12
          )
            ? 6
            : 0
      const extension = path.extname(filePath).toLowerCase()
      const readabilityBonus = extension === '.md'
        ? 8
        : extension === '.xml'
          ? -6
          : 0
      const scoredLineNumbers = entry.lineNumbers
        .map((lineNumber, index) => ({ lineNumber, score: entry.lineScores[index] ?? 0 }))
      const heuristicScore =
        (sortedScores[0] ?? 0) * 1.5
        + (sortedScores[1] ?? 0) * 1.0
        + (sortedScores[2] ?? 0) * 0.75
        + (sortedScores[3] ?? 0) * 0.5
        + coverageBonus
        + multiHitBonus
        + clusteringBonus
        + sequenceBonus
        + readabilityBonus

      return {
        filePath,
        relativePath: path.relative(exportRoot, filePath),
        scope: entry.scope,
        heuristicScore,
        finalScore: heuristicScore,
        hitCount: entry.hitCount,
        matchedTerms: Array.from(entry.matchedTerms),
        matchedPhrases: Array.from(entry.matchedPhrases),
        matchedIdentifiers: Array.from(entry.matchedIdentifiers),
        topLineNumbers: selectDiverseLineNumbers(
          scoredLineNumbers,
          getCandidateSnippetAnchorLimit(plan.intent),
        ),
        snippets: [],
      } satisfies CandidateFile
    })
    .sort((a, b) => {
      if (b.heuristicScore !== a.heuristicScore) return b.heuristicScore - a.heuristicScore
      return a.filePath.localeCompare(b.filePath)
    })

  const rerankPool = provisionalCandidates.slice(0, Math.max(maxResults * 3, 9))
  const previewBeforeLines = plan.intent === 'priority'
    ? Math.min(beforeLines, 20)
    : Math.min(beforeLines, 2)
  const previewAfterLines = plan.intent === 'priority'
    ? Math.min(afterLines, 8)
    : Math.min(afterLines, 5)
  const previewMaxChars = plan.intent === 'priority'
    ? Math.min(maxChars, 3200)
    : Math.min(maxChars, 1800)

  for (const candidate of rerankPool) {
    candidate.snippets = await buildCandidateSnippets(
      candidate.filePath,
      candidate.topLineNumbers,
      previewBeforeLines,
      previewAfterLines,
      previewMaxChars,
    )
  }

  const rerankedPaths = client && deployment
    ? await rerankQuestionCandidates(client, deployment, question, sourceHint, rerankPool)
    : null

  const rerankBoost = new Map<string, number>()
  if (rerankedPaths) {
    rerankedPaths.forEach((filePath, index) => {
      rerankBoost.set(filePath, (rerankedPaths.length - index) * 18)
    })
  }

  const finalRankedCandidates = provisionalCandidates
    .map((candidate) => {
      const previewCandidate = rerankPool.find(entry => entry.filePath === candidate.filePath)
      return {
        ...candidate,
        finalScore: candidate.heuristicScore + (rerankBoost.get(candidate.filePath) ?? 0),
        snippets: previewCandidate?.snippets ?? [],
      } satisfies CandidateFile
    })
    .sort((a, b) => {
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore
      if (b.heuristicScore !== a.heuristicScore) return b.heuristicScore - a.heuristicScore
      return a.filePath.localeCompare(b.filePath)
    })

  const selectedCandidates: CandidateFile[] = []
  const selectedPaths = new Set<string>()

  function addCandidate(candidate: CandidateFile): void {
    if (selectedPaths.has(candidate.filePath)) return
    selectedPaths.add(candidate.filePath)
    selectedCandidates.push(candidate)
  }

  for (const candidate of finalRankedCandidates.slice(0, Math.ceil(maxResults / 2))) {
    addCandidate(candidate)
  }
  for (const candidate of provisionalCandidates.slice(0, maxResults * 2)) {
    const hydratedCandidate = finalRankedCandidates.find(entry => entry.filePath === candidate.filePath) ?? candidate
    addCandidate(hydratedCandidate)
    if (selectedCandidates.length >= maxResults) break
  }
  for (const candidate of finalRankedCandidates) {
    addCandidate(candidate)
    if (selectedCandidates.length >= maxResults) break
  }

  const snippets: string[] = []
  for (const candidate of selectedCandidates) {
    const candidateSnippets = candidate.snippets.length > 0
      ? candidate.snippets
      : await buildCandidateSnippets(
        candidate.filePath,
        candidate.topLineNumbers,
        beforeLines,
        afterLines,
        maxChars,
      )

    candidate.snippets = candidateSnippets
    snippets.push(...candidateSnippets)
  }

  return {
    plan,
    snippets: snippets.slice(0, maxResults),
    candidates: selectedCandidates,
  }
}

async function buildQuestionRetrievalArtifacts(
  question: string,
  sourceHint: string | undefined,
  exportRoot: string,
  scopeRoots: Record<Exclude<ScopeName, 'all'>, string>,
  fileIndex: IndexedFile[],
  client: AzureOpenAI,
  deployment: string,
): Promise<QuestionRetrievalArtifacts> {
  const llmHints = await buildLLMSearchHints(client, deployment, question, sourceHint)
  const plan = buildQuestionSearchPlan(question, llmHints)
  const sourceSelection = parseSourceHint(sourceHint)
  const scopes: Exclude<ScopeName, 'all'>[] = []

  if (sourceSelection.includeConfluence) scopes.push('confluence')
  if (sourceSelection.includeJira) scopes.push('jira')
  if (sourceSelection.includeCalcLogic) scopes.push('calc_logic')

  const sections: string[] = [
    '# Question Dossier',
    '',
    `Question: ${question}`,
    sourceHint?.trim() ? `Preferred sources: ${sourceHint.trim()}` : 'Preferred sources: all available sources',
    `Answer guidance: ${llmHints?.answerGuidance || buildAnswerStyleGuidance(question)}`,
    buildEvidenceDiscoveryGuidance(question),
    `Search subject: ${plan.subject}`,
    `Anchor terms: ${plan.terms.join(' | ')}`,
    `Suggested search patterns: ${plan.patterns.join(' | ')}`,
    plan.positiveClues.length > 0 ? `Positive clues: ${plan.positiveClues.join(' | ')}` : 'Positive clues: (none)',
    plan.negativeClues.length > 0 ? `Negative clues: ${plan.negativeClues.join(' | ')}` : 'Negative clues: (none)',
  ]
  const finalEvidenceSections: string[] = [
    '# Final Raw Evidence Pack',
    '',
    `Question: ${question}`,
    sourceHint?.trim() ? `Preferred sources: ${sourceHint.trim()}` : 'Preferred sources: all available sources',
    `Answer guidance: ${llmHints?.answerGuidance || buildAnswerStyleGuidance(question)}`,
    buildEvidenceDiscoveryGuidance(question),
    '',
    'Use these raw snippets as the final answer author\'s primary evidence shortlist.',
    'They are direct export excerpts, not agent summaries. Prefer exact facts from these snippets over paraphrased shared-memory notes.',
    'If a shared-memory note says evidence is missing but this pack contains a direct snippet, the raw snippet takes precedence.',
    'If these snippets do not answer the question, use the export search/read tools for a focused spot check before saying evidence is missing.',
  ]

  const maxCandidateCount = 12
  const needsRuleSizedEvidence = plan.intent === 'conditional'
    || plan.intent === 'duration'
    || plan.intent === 'formula'
    || plan.intent === 'priority'
  const needsListSizedEvidence = plan.intent === 'enumeration'
    || plan.intent === 'steps'
  const maxCandidatesPerScope = scopes.length > 1
    ? Math.max(3, Math.ceil(maxCandidateCount / scopes.length))
    : maxCandidateCount
  const maxFinalEvidenceCandidatesPerScope = scopes.length > 1
    ? needsRuleSizedEvidence
      ? 2
      : Math.max(3, Math.floor(9 / scopes.length))
    : needsListSizedEvidence
      ? 8
      : maxCandidateCount
  const maxFinalEvidenceSnippetsPerCandidate = scopes.length > 1 && !needsRuleSizedEvidence
    ? 2
    : scopes.length > 1
      ? 6
      : needsListSizedEvidence
        ? 4
        : 2
  const maxFinalEvidenceSnippetChars = scopes.length > 1 && !needsRuleSizedEvidence
    ? 1800
    : scopes.length > 1
      ? 2600
      : 2000
  const contextBeforeLines = plan.intent === 'priority'
    ? 20
    : needsRuleSizedEvidence
      ? 5
      : 2
  const contextAfterLines = plan.intent === 'priority'
    ? 8
    : needsRuleSizedEvidence
      ? 5
      : 4
  let candidateCount = 0
  let finalEvidenceCandidateCount = 0

  for (const scope of scopes) {
    const scopedResult = await buildQuestionContextSnippets(
      question,
      scope,
      maxCandidatesPerScope,
      contextBeforeLines,
      contextAfterLines,
      3200,
      exportRoot,
      scopeRoots,
      fileIndex,
      client,
      deployment,
      sourceHint,
      plan.patterns,
      llmHints,
    )

    if (scopedResult.candidates.length === 0) continue

    let scopeFinalEvidenceCandidateCount = 0
    sections.push('', `## ${scope} candidate files`)
    for (const candidate of scopedResult.candidates) {
      sections.push(
        '',
        `### ${candidate.filePath}`,
        `Score: ${candidate.finalScore.toFixed(2)} (heuristic ${candidate.heuristicScore.toFixed(2)}, hits ${candidate.hitCount})`,
        candidate.matchedTerms.length > 0
          ? `Matched terms: ${candidate.matchedTerms.join(' | ')}`
          : 'Matched terms: (none)',
        candidate.matchedIdentifiers.length > 0
          ? `Matched identifiers: ${candidate.matchedIdentifiers.join(' | ')}`
          : 'Matched identifiers: (none)',
      )

      for (const snippet of candidate.snippets) {
        sections.push('', snippet)
      }

      if (scopeFinalEvidenceCandidateCount < maxFinalEvidenceCandidatesPerScope) {
        finalEvidenceSections.push(
          '',
          `## Candidate ${finalEvidenceCandidateCount + 1}: ${candidate.filePath}`,
          `Scope: ${candidate.scope}`,
          `Score: ${candidate.finalScore.toFixed(2)} (heuristic ${candidate.heuristicScore.toFixed(2)}, hits ${candidate.hitCount})`,
          candidate.matchedTerms.length > 0
            ? `Matched terms: ${candidate.matchedTerms.join(' | ')}`
            : 'Matched terms: (none)',
          candidate.matchedIdentifiers.length > 0
            ? `Matched identifiers: ${candidate.matchedIdentifiers.join(' | ')}`
            : 'Matched identifiers: (none)',
        )

        for (const snippet of candidate.snippets.slice(0, maxFinalEvidenceSnippetsPerCandidate)) {
          finalEvidenceSections.push('', truncateText(snippet, maxFinalEvidenceSnippetChars))
        }

        scopeFinalEvidenceCandidateCount++
        finalEvidenceCandidateCount++
      }

      candidateCount++
    }
  }

  if (candidateCount === 0) {
    sections.push('', 'No ranked candidate files were preloaded for this question.')
    finalEvidenceSections.push('', 'No ranked raw evidence snippets were preloaded for this question.')
  }

  return {
    dossier: sections.join('\n'),
    finalEvidencePack: truncateText(finalEvidenceSections.join('\n'), 55000),
  }
}

function formatMemoryEntries(
  title: string,
  entries: MemoryEntry[],
  maxEntries: number = 25,
): string {
  if (entries.length === 0) {
    return `${title}\nNo shared notes found.`
  }

  const lines = entries
    .slice(0, maxEntries)
    .map((entry) => {
      const preview = entry.value.length > 180
        ? `${entry.value.slice(0, 177)}...`
        : entry.value
      return `- ${entry.key} :: ${preview}`
    })

  const suffix = entries.length > maxEntries
    ? `\n(showing first ${maxEntries} of ${entries.length} notes)`
    : ''

  return `${title}\n${lines.join('\n')}${suffix}`
}

function formatMessageList(agentName: string, messages: ReturnType<Team['getMessages']>): string {
  if (messages.length === 0) {
    return `Messages for ${agentName}\nNo team messages found.`
  }

  return [
    `Messages for ${agentName}`,
    ...messages.map(message => `- from=${message.from} to=${message.to} :: ${message.content}`),
  ].join('\n')
}

async function buildFullSharedNotesDump(team: Team): Promise<string> {
  const sharedMemory = team.getSharedMemoryInstance()
  if (!sharedMemory) return ''

  const entries = await sharedMemory.listAll()
  if (entries.length === 0) return ''

  return [
    '## Full Shared Notes',
    ...entries.flatMap((entry) => [
      '',
      `### ${entry.key}`,
      entry.value,
    ]),
  ].join('\n')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cleanExtractedPath(candidate: string): string {
  return candidate.replace(/[)\],.;:`'"]+$/g, '')
}

function extractExportPaths(
  text: string,
  exportRoot: string,
  knownPaths?: ReadonlySet<string>,
): string[] {
  if (!text) return []

  const normalizedRoot = exportRoot.replace(/[\\]+$/, '')
  const pattern = new RegExp(`${escapeRegExp(normalizedRoot)}(?:\\\\[^\\s\\]\\[()<>:"']+)+`, 'gi')
  const matches = text.match(pattern) ?? []

  const cleaned = uniqueStrings(matches.map(cleanExtractedPath))
  if (!knownPaths) return cleaned

  return cleaned.filter(candidate => knownPaths.has(candidate))
}

function answerNeedsRepair(
  answer: string,
  validEvidencePaths: readonly string[],
): boolean {
  const lowered = answer.toLowerCase()
  if (
    lowered.includes('retrieval-engine/')
    || lowered.includes('phase1-')
    || lowered.includes('resolution-')
    || lowered.includes('challenge-memo')
    || lowered.includes('evidence-map')
    || lowered.includes('task:')
    || lowered.includes('(evidence-path)')
  ) {
    return true
  }

  if (validEvidencePaths.length === 0) {
    return false
  }

  const citedValidPaths = validEvidencePaths.filter(candidate => answer.includes(candidate))
  return citedValidPaths.length === 0
}

function buildFailureAnswer(teamResult: TeamRunResult): string {
  const failedAgents = Array.from(teamResult.agentResults.entries())
    .filter(([, result]) => !result.success && result.output.trim().length > 0)

  if (failedAgents.length === 0) {
    return 'No final answer was produced.'
  }

  const [agentName, agentResult] = failedAgents[0]!
  return `${agentName} failed: ${agentResult.output}`
}

async function refineFinalAnswer(
  orchestrator: OpenMultiAgent,
  azureAgentBase: Omit<AgentConfig, 'name' | 'systemPrompt'>,
  question: string,
  sourceHint: string | undefined,
  answer: string,
  finalEvidencePack: string,
  questionDossier: string,
  sharedNotesDump: string,
  validEvidencePaths: readonly string[],
): Promise<AgentRunResult> {
  return orchestrator.runAgent(
    {
      ...azureAgentBase,
      name: 'final-answer-editor',
      tools: undefined,
      maxTurns: 1,
      systemPrompt: [
        'You are a final answer editor for document-grounded QA.',
        'Rewrite the draft answer to be direct, precise, and evidence-grounded.',
        'Use only the supplied evidence and allowed absolute file paths.',
        'Raw export snippets in the Direct Raw Evidence Pack outrank shared-memory conclusions.',
        'Keep full lists, multiple supported locations, and documented priority chains when the question asks for them.',
        'Prefer the narrowest answer fully supported by the strongest evidence; omit secondary theories unless the evidence clearly repeats them.',
        'If one supplied file already contains a self-contained ordered list, exact formula, or exact rule, preserve that rather than merging in neighboring workflows.',
        'When the question joins criteria with "and", include only items that explicitly satisfy every criterion; do not count optional, ideal, indirect, or cannot-adjust entries as direct matches.',
        'For merged, combined, or composite concepts, preserve any documented component-to-source mapping instead of reducing the answer to a generic combination summary.',
        'For location questions, avoid turning backend source tables into the main answer. For source questions, avoid turning UI locations into the main answer.',
        'Do not cite shared-memory keys, task ids, or invented paths.',
        'If the draft misses the main fact but the supplied notes contain it, fix the answer.',
        'If the evidence is insufficient, say so plainly.',
      ].join(' '),
    },
    [
      `Question: ${question}`,
      sourceHint?.trim() ? `Preferred sources: ${sourceHint.trim()}` : 'Preferred sources: all available sources',
      `Answer guidance: ${buildAnswerStyleGuidance(question)}`,
      '',
      '## Draft Answer',
      answer,
      '',
      '## Direct Raw Evidence Pack',
      finalEvidencePack.trim() || '(none)',
      '',
      '## Allowed Evidence Paths',
      validEvidencePaths.length > 0 ? validEvidencePaths.map(candidate => `- ${candidate}`).join('\n') : '(none found)',
      '',
      questionDossier,
      '',
      sharedNotesDump || '## Full Shared Notes\n(none)',
      '',
      '## Output Format',
      '1. Direct answer: 1-4 sentences, focused on the exact asked fact or rule.',
      '2. Evidence: 1-5 flat bullets with only allowed absolute file paths.',
      '3. Uncertainty: only if genuinely needed.',
    ].join('\n'),
  )
}

function makeVisionDataUrl(filePath: string, buffer: Buffer): string {
  const extension = path.extname(filePath).toLowerCase()
  const mimeType = extension === '.jpg' || extension === '.jpeg'
    ? 'image/jpeg'
    : 'image/png'
  return `data:${mimeType};base64,${buffer.toString('base64')}`
}

function parseSourceHint(sourceHint?: string): {
  readonly includeConfluence: boolean
  readonly includeJira: boolean
  readonly includeCalcLogic: boolean
  readonly normalized: string
} {
  const normalized = (sourceHint ?? '').trim()
  if (!normalized) {
    return {
      includeConfluence: true,
      includeJira: true,
      includeCalcLogic: true,
      normalized: '',
    }
  }

  const lowered = normalized.toLowerCase()
  const includeConfluence = lowered.includes('confluence')
  const includeJira = lowered.includes('jira')
  const includeCalcLogic = lowered.includes('ppt') || lowered.includes('calc')

  return {
    includeConfluence: includeConfluence || (!includeConfluence && !includeJira && !includeCalcLogic),
    includeJira: includeJira || (!includeConfluence && !includeJira && !includeCalcLogic),
    includeCalcLogic: includeCalcLogic || (!includeConfluence && !includeJira && !includeCalcLogic),
    normalized,
  }
}

function buildQuestionHeader(question: string, sourceHint?: string): string {
  const searchQueries = buildQuestionSearchQueries(question)

  return [
    `Question: ${question}`,
    sourceHint?.trim() ? `Preferred sources: ${sourceHint.trim()}` : 'Preferred sources: all available sources',
    `Answer guidance: ${buildAnswerStyleGuidance(question)}`,
    buildEvidenceDiscoveryGuidance(question),
    `Suggested literal search queries: ${searchQueries.join(' | ')}`,
  ].join('\n')
}

function createTasks(
  question: string,
  sourceHint?: string,
  finalEvidencePack?: string,
) {
  const sourceSelection = parseSourceHint(sourceHint)
  const investigationTaskTitles: string[] = []
  const resolutionTaskTitles: string[] = []
  const tasks: Array<{
    title: string
    description: string
    assignee: string
    dependsOn?: string[]
    memoryScope?: 'dependencies' | 'all'
    maxRetries?: number
    retryDelayMs?: number
  }> = [
    {
      title: 'Plan the investigation',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Produce a short investigation plan for the source specialists.',
        'Read the preloaded shared note retrieval-engine/question-dossier first if it exists.',
        'Use the ranked candidate files in the dossier as a starting point, but redirect quickly if they only provide neighboring context.',
        'Respect the preferred sources if they were provided.',
        'Write the plan to shared memory under key "research-plan".',
        'Broadcast a one-paragraph plan to the team.',
        'If you already see likely ambiguity in the question, mention it explicitly.',
      ].join('\n'),
      assignee: 'workflow-planner',
      memoryScope: 'all',
      maxRetries: 1,
      retryDelayMs: 750,
    },
  ]

  if (sourceSelection.includeConfluence) {
    investigationTaskTitles.push('Investigate Confluence')
    resolutionTaskTitles.push('Resolve Confluence follow-ups')
    tasks.push({
      title: 'Investigate Confluence',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Work only from Confluence unless you need to explain a gap.',
        'Start by reading retrieval-engine/question-dossier from shared memory.',
        'Validate the top Confluence candidate files from the dossier first, then broaden the search if they do not directly answer the question.',
        'Use the export tools to gather precise evidence with exact file paths.',
        'Use search_export_question_context first, then use search_export_context or read_export_file for focused follow-up.',
        'For UI, display, screenshot, field, KPI, or list questions, inspect relevant local image attachments with describe_export_image before concluding that evidence is missing.',
        'Your shared-memory note must start with "Candidate answer:" followed by the most direct answer this source supports.',
        'Then add an "Evidence:" section with exact file paths and line references when available.',
        'Keep the note concise and answer-focused.',
        'Write a detailed note to shared memory under key "phase1-confluence".',
        'If Jira or calc logic should verify something, send them a direct message.',
      ].join('\n'),
      assignee: 'confluence-investigator',
      dependsOn: ['Plan the investigation'],
      maxRetries: 1,
      retryDelayMs: 1000,
    })
  }

  if (sourceSelection.includeJira) {
    investigationTaskTitles.push('Investigate Jira')
    resolutionTaskTitles.push('Resolve Jira follow-ups')
    tasks.push({
      title: 'Investigate Jira',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Work only from Jira unless you need to explain a gap.',
        'Start by reading retrieval-engine/question-dossier from shared memory.',
        'Validate the top Jira candidate files from the dossier first, then broaden the search if they do not directly answer the question.',
        'Use the export tools to gather precise evidence with exact file paths.',
        'Use search_export_question_context first, then use search_export_context or read_export_file for focused follow-up.',
        'For UI, display, screenshot, field, KPI, or list questions, inspect relevant local image attachments with describe_export_image before concluding that evidence is missing.',
        'Your shared-memory note must start with "Candidate answer:" followed by the most direct answer this source supports.',
        'Then add an "Evidence:" section with exact file paths and line references when available.',
        'Keep the note concise and answer-focused.',
        'Write a detailed note to shared memory under key "phase1-jira".',
        'If Confluence or calc logic should verify something, send them a direct message.',
      ].join('\n'),
      assignee: 'jira-investigator',
      dependsOn: ['Plan the investigation'],
      maxRetries: 1,
      retryDelayMs: 1000,
    })
  }

  if (sourceSelection.includeCalcLogic) {
    investigationTaskTitles.push('Investigate Calc Logic')
    resolutionTaskTitles.push('Resolve Calc Logic follow-ups')
    tasks.push({
      title: 'Investigate Calc Logic',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Work only from calc_logic unless you need to explain a gap.',
        'Start by reading retrieval-engine/question-dossier from shared memory.',
        'Validate the top calc_logic candidate files from the dossier first, then broaden the search if they do not directly answer the question.',
        'Use the export tools to gather precise evidence with exact file paths.',
        'Use search_export_question_context first, then use search_export_context or read_export_file for focused follow-up.',
        'Your shared-memory note must start with "Candidate answer:" followed by the most direct answer this source supports.',
        'Then add an "Evidence:" section with exact file paths and line references when available.',
        'Keep the note concise and answer-focused.',
        'Write a detailed note to shared memory under key "phase1-calc-logic".',
        'If Confluence or Jira should verify something, send them a direct message.',
      ].join('\n'),
      assignee: 'calc-logic-investigator',
      dependsOn: ['Plan the investigation'],
      maxRetries: 1,
      retryDelayMs: 1000,
    })
  }

  tasks.push({
      title: 'Curate the evidence map',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Read the shared notes from all specialists.',
        'Read retrieval-engine/question-dossier and use it as a relevance filter.',
        'Prefer claims backed by the dossier candidate files, but discard them if they only provide neighboring context instead of a direct answer.',
        'Normalize terminology, group claims by topic, and identify the strongest evidence.',
        'When one file contains a self-contained ordered list or exact rule that directly answers the question, prefer that file over a merged multi-file reconstruction.',
        'Do not turn concrete fields, tables, modules, workflow steps, or formulas into generic abstractions.',
        'Start with a one-line "Best answer candidate:" statement.',
        'Write a cross-source evidence map to shared memory under key "evidence-map".',
        'Call out which claims are directly supported vs tentative.',
        'Every major claim in the evidence map must include exact source file paths.',
      ].join('\n'),
      assignee: 'evidence-curator',
      dependsOn: investigationTaskTitles,
      memoryScope: 'all',
      maxRetries: 1,
      retryDelayMs: 1000,
    })

  tasks.push({
      title: 'Challenge and gap review',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Read the specialist notes and the evidence map.',
        'Read retrieval-engine/question-dossier before challenging the evidence map.',
        'Also read retrieval-engine/final-raw-evidence-pack before saying a claim is unsupported.',
        'If the chosen file looks like a neighboring or opposite-direction document, say so explicitly.',
        'Look for contradictions, unsupported leaps, missing file references, and unresolved ambiguity.',
        'Reject answers that become generic when the question asks for a specific field, table, module, workflow, formula, or differentiator.',
        'For location questions, reject backend tables or procedures as the main answer when a user-facing module, report, or export is documented.',
        'For source questions, reject UI modules or screens as the main answer when a table, field, or export is documented.',
        'For list or priority questions, partial answers are not acceptable when the evidence contains a fuller list or sequence.',
        'For initiator questions, prefer evidence that explicitly says who initiated or triggers the action over tickets about who can execute or administer the action.',
        'If an answer could fit many neighboring documents, treat it as insufficient and ask for a more exact source-backed answer.',
        'Focus on whether the candidate answer is directly responsive to the user question.',
        'Write a challenge memo to shared memory under key "challenge-memo".',
        'Send direct messages to the source specialists when you need targeted follow-up.',
        'If a note lacks exact file paths, request a correction.',
      ].join('\n'),
      assignee: 'challenge-reviewer',
      dependsOn: investigationTaskTitles,
      memoryScope: 'all',
      maxRetries: 1,
      retryDelayMs: 1000,
    })

  if (sourceSelection.includeConfluence) {
    tasks.push({
      title: 'Resolve Confluence follow-ups',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Read your incoming team messages and the challenge memo if it exists.',
        'Re-read retrieval-engine/question-dossier if you need exact literal phrasing.',
        'Before agreeing that evidence is missing, read retrieval-engine/final-raw-evidence-pack and verify whether any raw snippet directly answers the question.',
        'Resolve only the Confluence-specific gaps or contradictions.',
        'If the current answer is too generic, replace abstractions with the exact documented terms.',
        'If the question asks for items satisfying multiple criteria, remove any item that only satisfies one criterion or is only optionally/indirectly adjustable.',
        'Update the candidate answer if needed, but keep it short and direct.',
        'Write the outcome to shared memory under key "resolution-confluence".',
      ].join('\n'),
      assignee: 'confluence-investigator',
      dependsOn: ['Curate the evidence map', 'Challenge and gap review'],
      memoryScope: 'all',
      maxRetries: 1,
      retryDelayMs: 1000,
    })
  }

  if (sourceSelection.includeJira) {
    tasks.push({
      title: 'Resolve Jira follow-ups',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Read your incoming team messages and the challenge memo if it exists.',
        'Re-read retrieval-engine/question-dossier if you need exact literal phrasing.',
        'Before agreeing that evidence is missing, read retrieval-engine/final-raw-evidence-pack and verify whether any raw snippet directly answers the question.',
        'Resolve only the Jira-specific gaps or contradictions.',
        'If the current answer is too generic, replace abstractions with the exact documented terms.',
        'If the question asks for items satisfying multiple criteria, remove any item that only satisfies one criterion or is only optionally/indirectly adjustable.',
        'Update the candidate answer if needed, but keep it short and direct.',
        'Write the outcome to shared memory under key "resolution-jira".',
      ].join('\n'),
      assignee: 'jira-investigator',
      dependsOn: ['Curate the evidence map', 'Challenge and gap review'],
      memoryScope: 'all',
      maxRetries: 1,
      retryDelayMs: 1000,
    })
  }

  if (sourceSelection.includeCalcLogic) {
    tasks.push({
      title: 'Resolve Calc Logic follow-ups',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Read your incoming team messages and the challenge memo if it exists.',
        'Re-read retrieval-engine/question-dossier if you need exact literal phrasing.',
        'Before agreeing that evidence is missing, read retrieval-engine/final-raw-evidence-pack and verify whether any raw snippet directly answers the question.',
        'Resolve only the calc_logic-specific gaps or contradictions.',
        'If the current answer is too generic, replace abstractions with the exact documented terms.',
        'If the question asks for items satisfying multiple criteria, remove any item that only satisfies one criterion or is only optionally/indirectly adjustable.',
        'Update the candidate answer if needed, but keep it short and direct.',
        'Write the outcome to shared memory under key "resolution-calc-logic".',
      ].join('\n'),
      assignee: 'calc-logic-investigator',
      dependsOn: ['Curate the evidence map', 'Challenge and gap review'],
      memoryScope: 'all',
      maxRetries: 1,
      retryDelayMs: 1000,
    })
  }

  tasks.push({
      title: 'Write the final answer',
      description: [
        buildQuestionHeader(question, sourceHint),
        '',
        'Read the raw evidence pack below first, then read retrieval-engine/question-dossier, the evidence map, challenge memo, and all resolution notes in shared memory.',
        'Raw export snippets have higher authority than shared-memory conclusions. If notes claim "no evidence" but the raw pack contains a direct excerpt, use the raw excerpt.',
        'Use the highest-ranked dossier candidate files as a starting shortlist, not as an unquestioned truth.',
        'Do not conclude that evidence is missing just because the first candidate is weak; inspect the other raw candidates and run one focused search/read spot check if needed.',
        'For UI, display, screenshot, field, KPI, or list questions, inspect referenced local image attachments with describe_export_image before saying the evidence is missing.',
        'Use list_shared_notes and read_shared_note to inspect the full notes before writing.',
        '',
        '## Direct Raw Evidence Pack',
        finalEvidencePack?.trim() || '(no raw evidence pack was preloaded)',
        '',
        'Output format:',
        '1. Direct answer: 1-4 sentences, focused only on the asked fact/formula/list/table/system.',
        '2. Evidence: 1-5 flat bullets with exact file paths.',
        '3. Uncertainty: only if genuinely needed.',
        'Use the exact documented terms for tables, fields, modules, workflow steps, and formulas whenever they are available.',
        'For location questions, prefer user-facing places over backend technical sources. For source questions, do the opposite.',
        'For initiator questions, name the actor explicitly described as initiating or triggering the action; do not replace it with a broader administrator or executor role.',
        'For list or priority questions, include every supported item from the best evidence instead of a shortened subset.',
        'For list questions with multiple criteria joined by "and", include only items that satisfy every criterion explicitly; exclude optional, ideal, indirect, or cannot-adjust entries.',
        'For definition questions about merged, combined, or composite objects, include the documented source/component split if the evidence gives one.',
        'Do not cite shared-memory keys as evidence. Cite the underlying export file paths instead.',
        'Do not add broad system background unless the question explicitly asks for it.',
        'Do not claim anything that is not supported by the shared notes or by your own spot checks.',
      ].join('\n'),
      assignee: 'answer-author',
      dependsOn: [
        'Curate the evidence map',
        'Challenge and gap review',
        ...resolutionTaskTitles,
      ],
      memoryScope: 'all',
      maxRetries: 2,
      retryDelayMs: 1250,
    })

  return tasks
}

function buildFallbackSynthesisPrompt(
  question: string,
  sourceHint: string | undefined,
  teamResult: TeamRunResult,
  memorySummary: string,
  finalEvidencePack: string,
): string {
  const agentSections = Array.from(teamResult.agentResults.entries()).map(
    ([name, result]) => [
      `## ${name} (${result.success ? 'success' : 'failed'})`,
      result.output || '(no output)',
    ].join('\n'),
  )

  return [
    `User question: ${question}`,
    sourceHint?.trim() ? `Preferred sources: ${sourceHint.trim()}` : 'Preferred sources: all available sources',
    '',
    'You are recovering a final answer from a partially successful multi-agent run.',
    'Use only evidence present in the team memory and agent outputs below.',
    'Prefer exact export file paths whenever they are available.',
    'Ignore bare shared-memory keys as evidence unless the same note also contains real export file paths.',
    'If the evidence is incomplete or contradictory, say so clearly.',
    '',
    memorySummary ? memorySummary : '## Shared Team Memory\n(no shared memory captured)',
    '',
    '## Direct Raw Evidence Pack',
    finalEvidencePack.trim() || '(none)',
    '',
    'The direct raw evidence pack has higher authority than shared-memory conclusions when both are supplied.',
    '',
    '## Agent Outputs',
    ...agentSections,
    '',
    '## Your Task',
    'Write the best possible final answer to the user question.',
    'Output format:',
    '1. Direct answer: 1-4 sentences, focused only on the asked fact/formula/list/table/system.',
    '2. Evidence: 1-5 flat bullets with exact file paths.',
    '3. Uncertainty: only if genuinely needed.',
    'If the question asks for a list, multiple locations, or a priority chain, keep all supported items instead of collapsing them.',
    'If the question asks for items satisfying multiple criteria joined by "and", include only items that satisfy every criterion explicitly.',
    'Do not treat optional, ideal, indirect, or cannot-adjust entries as direct matches for direct-adjustment questions.',
    'For merged, combined, or composite concepts, preserve any documented source/component mapping.',
    'Prefer the narrowest answer that is clearly supported across the supplied evidence; drop speculative secondary explanations.',
    'If one supplied file already contains a self-contained ordered list, exact formula, or exact rule, preserve it instead of blending several weaker workflows.',
    'Prioritize the preferred sources when they were provided.',
    'Cite the strongest exact file paths you can find in the supplied material.',
    'Do not invent facts.',
  ].join('\n')
}

export async function createAzureCollaborativeTeamRunner(
  options: CreateAzureCollaborativeTeamRunnerOptions = {},
): Promise<AzureCollaborativeTeamRunner> {
  const configPath = options.configPath ?? getDefaultAzureConfigPath()
  const exportRoot = path.resolve(options.exportRoot ?? DEFAULT_EXPORT_ROOT)
  validateAzureExportRoot(exportRoot)
  const config = await loadAzureConfig(configPath)

  process.env['OPENAI_API_VERSION'] = config.apiVersion
  process.env['AZURE_OPENAI_API_VERSION'] = config.apiVersion

  const scopeRoots = {
    calc_logic: path.join(exportRoot, 'calc_logic'),
    confluence: path.join(exportRoot, 'confluence'),
    jira: path.join(exportRoot, 'jira'),
  } satisfies Record<Exclude<ScopeName, 'all'>, string>

  const fileIndex = await buildCorpusIndex(exportRoot, scopeRoots)
  const visionClient = new AzureOpenAI({
    apiKey: config.key,
    baseURL: normalizeAzureBaseURL(config.endpoint),
    apiVersion: config.apiVersion,
  })

  const corpusStats: AzureCollaborativeCorpusStats = {
    confluenceFiles: fileIndex.filter(file => file.scope === 'confluence').length,
    jiraFiles: fileIndex.filter(file => file.scope === 'jira').length,
    calcLogicFiles: fileIndex.filter(file => file.scope === 'calc_logic').length,
    textFiles: fileIndex.filter(file => TEXT_EXTENSIONS.has(file.extension)).length,
    imageFiles: fileIndex.filter(file => IMAGE_EXTENSIONS.has(file.extension)).length,
  }
  const filePathSet = new Set(fileIndex.map(file => file.fullPath))

  return {
    config,
    exportRoot,
    corpusStats,
    async runQuestion(
      question: string,
      logger?: (message: string) => void,
      sourceHint?: string,
    ): Promise<AzureCollaborativeTeamRunResult> {
      let teamRef: Team | null = null
      let questionDossier = ''
      let finalEvidencePack = ''

      const findExportFilesTool = defineTool({
        name: 'find_export_files',
        description:
          'Find files under the export root by matching path and file name tokens.',
        inputSchema: z.object({
          query: z.string().describe('Keywords to match in the relative file path.'),
          scope: z.enum(['all', 'calc_logic', 'confluence', 'jira']).default('all'),
          extensions: z
            .array(z.string())
            .optional()
            .describe('Optional extension filter such as [".md", ".xml", ".png"].'),
          maxResults: z.number().int().positive().max(50).default(15),
        }),
        execute: async ({ query, scope, extensions, maxResults }) => {
          const normalizedExtensions = extensions?.map(ext => ext.toLowerCase())
          const tokens = query
            .toLowerCase()
            .split(/[\s_\\/-]+/)
            .filter(token => token.length > 1)

          const results = fileIndex
            .filter((file) => {
              if (scope !== 'all' && file.scope !== scope) return false
              if (normalizedExtensions && !normalizedExtensions.includes(file.extension)) return false

              const haystack = file.relativePath.toLowerCase()
              return tokens.every(token => haystack.includes(token))
            })
            .slice(0, maxResults)
            .map(file => file.fullPath)

          return {
            data: formatResultList(`Matching files for "${query}"`, results, maxResults),
            isError: false,
          }
        },
      })

      const searchExportTextTool = defineTool({
        name: 'search_export_text',
        description:
          'Search the text-based export files for a literal phrase.',
        inputSchema: z.object({
          query: z.string().describe('Literal phrase or keyword to search for.'),
          scope: z.enum(['all', 'calc_logic', 'confluence', 'jira']).default('all'),
          maxResults: z.number().int().positive().max(50).default(15),
        }),
        execute: async ({ query, scope, maxResults }) => {
          const scopePath = resolveScopePath(scope, exportRoot, scopeRoots)
          const rgResults = await runRipgrepLiteralSearch(query, scopePath, maxResults)
          const results = rgResults ?? await fallbackLiteralSearch(query, scope, maxResults, fileIndex)

          return {
            data: formatResultList(`Text matches for "${query}"`, results, maxResults),
            isError: false,
          }
        },
      })

      const searchExportContextTool = defineTool({
        name: 'search_export_context',
        description:
          'Search the text-based export files for a literal phrase and return surrounding line context.',
        inputSchema: z.object({
          query: z.string().describe('Literal phrase or keyword to search for.'),
          scope: z.enum(['all', 'calc_logic', 'confluence', 'jira']).default('all'),
          beforeLines: z.number().int().min(0).max(20).default(2),
          afterLines: z.number().int().min(0).max(40).default(4),
          maxResults: z.number().int().positive().max(12).default(6),
          maxChars: z.number().int().positive().max(16000).default(4000),
        }),
        execute: async ({ query, scope, beforeLines, afterLines, maxResults, maxChars }) => {
          const snippets = await buildSearchContextSnippets(
            query,
            scope,
            maxResults,
            beforeLines,
            afterLines,
            maxChars,
            exportRoot,
            scopeRoots,
            fileIndex,
          )

          return {
            data: formatContextResultList(`Context matches for "${query}"`, snippets),
            isError: false,
          }
        },
      })

      const searchExportQuestionContextTool = defineTool({
        name: 'search_export_question_context',
        description:
          'Search the export corpus for question-relevant snippets using generic lexical ranking over the whole question.',
        inputSchema: z.object({
          question: z.string().describe('The full user question to ground the search.'),
          scope: z.enum(['all', 'calc_logic', 'confluence', 'jira']).default('all'),
          maxResults: z.number().int().positive().max(12).default(6),
          beforeLines: z.number().int().min(0).max(20).default(2),
          afterLines: z.number().int().min(0).max(40).default(4),
          maxChars: z.number().int().positive().max(16000).default(4000),
        }),
        execute: async ({ question, scope, maxResults, beforeLines, afterLines, maxChars }) => {
          const { plan, snippets, candidates } = await buildQuestionContextSnippets(
            question,
            scope,
            maxResults,
            beforeLines,
            afterLines,
            maxChars,
            exportRoot,
            scopeRoots,
            fileIndex,
            null,
            null,
            undefined,
          )

          return {
            data: [
              `Question search subject: ${plan.subject}`,
              `Search patterns: ${plan.patterns.join(' | ')}`,
              plan.positiveClues.length > 0
                ? `Positive clues: ${plan.positiveClues.join(' | ')}`
                : 'Positive clues: (none)',
              plan.negativeClues.length > 0
                ? `Negative clues: ${plan.negativeClues.join(' | ')}`
                : 'Negative clues: (none)',
              '',
              ...candidates.flatMap((candidate, index) => [
                `Candidate ${index + 1}: ${candidate.filePath}`,
                `Score: ${candidate.finalScore.toFixed(2)} | hits: ${candidate.hitCount}`,
                candidate.matchedIdentifiers.length > 0
                  ? `Matched identifiers: ${candidate.matchedIdentifiers.join(' | ')}`
                  : 'Matched identifiers: (none)',
                '',
              ]),
              '',
              formatContextResultList(`Question-ranked matches for "${question}"`, snippets),
            ].join('\n'),
            isError: false,
          }
        },
      })

      const readExportFileTool = defineTool({
        name: 'read_export_file',
        description:
          'Read a text-based file under the export root with line numbers.',
        inputSchema: z.object({
          path: z.string().describe('Absolute path returned by the export tools, or a path relative to the export root.'),
          offset: z.number().int().positive().default(1),
          limit: z.number().int().positive().max(400).default(120),
          maxChars: z.number().int().positive().max(20000).default(12000),
        }),
        execute: async ({ path: requestedPath, offset, limit, maxChars }) => {
          try {
            const resolvedPath = normalizeInputPath(requestedPath, exportRoot)
            const extension = path.extname(resolvedPath).toLowerCase()
            if (!TEXT_EXTENSIONS.has(extension)) {
              return {
                data: `Unsupported text read for file type "${extension}" at ${resolvedPath}.`,
                isError: true,
              }
            }

            return {
              data: await readTextSlice(resolvedPath, offset, limit, maxChars),
              isError: false,
            }
          } catch (err) {
            return {
              data: err instanceof Error ? err.message : String(err),
              isError: true,
            }
          }
        },
      })

      const describeExportImageTool = defineTool({
        name: 'describe_export_image',
        description:
          'Describe an image attachment from the export. Uses sidecar markdown when available.',
        inputSchema: z.object({
          path: z.string().describe('Absolute or export-root-relative path to a .png, .jpg, or .jpeg file.'),
          questionContext: z
            .string()
            .optional()
            .describe('Optional user question or sub-question to focus the image analysis.'),
        }),
        execute: async ({ path: requestedPath, questionContext }) => {
          try {
            const resolvedPath = normalizeInputPath(requestedPath, exportRoot)
            const extension = path.extname(resolvedPath).toLowerCase()

            if (!IMAGE_EXTENSIONS.has(extension)) {
              return {
                data: `File is not a supported image: ${resolvedPath}`,
                isError: true,
              }
            }

            const sidecarPath = `${resolvedPath.slice(0, resolvedPath.length - extension.length)}.md`
            const sidecarExists = await stat(sidecarPath).then(info => info.isFile()).catch(() => false)

            if (sidecarExists) {
              const sidecarText = await readFile(sidecarPath, 'utf8')
              return {
                data: [
                  `Image summary from sidecar markdown: ${sidecarPath}`,
                  '',
                  sidecarText.trim(),
                ].join('\n'),
                isError: false,
              }
            }

            const imageBuffer = await readFile(resolvedPath)
            const completion = await visionClient.chat.completions.create({
              model: config.deployment,
              max_completion_tokens: 500,
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: [
                        'Describe this Jira/Confluence export image.',
                        questionContext
                          ? `Focus on this question: ${questionContext}`
                          : 'Focus on visible text, tables, UI state, warnings, errors, and labels.',
                        'Keep the summary concise and evidence-oriented.',
                      ].join('\n'),
                    },
                    {
                      type: 'image_url',
                      image_url: {
                        url: makeVisionDataUrl(resolvedPath, imageBuffer),
                      },
                    },
                  ],
                },
              ],
            })

            const message = completion.choices[0]?.message?.content?.trim()
            if (message) {
              return {
                data: `Vision summary for ${resolvedPath}\n\n${message}`,
                isError: false,
              }
            }

            return {
              data: `The image was analyzed but no textual description was returned for ${resolvedPath}.`,
              isError: true,
            }
          } catch (err) {
            const resolvedPath = path.isAbsolute(requestedPath)
              ? requestedPath
              : path.resolve(exportRoot, requestedPath)
            return {
              data: [
                `Image analysis fallback for ${resolvedPath}`,
                err instanceof Error ? err.message : String(err),
              ].join('\n'),
              isError: true,
            }
          }
        },
      })

      const writeSharedNoteTool = defineTool({
        name: 'write_shared_note',
        description:
          'Write a note to team shared memory under the current agent namespace.',
        inputSchema: z.object({
          key: z.string().min(1).max(120),
          content: z.string().min(1),
        }),
        execute: async ({ key, content }, context) => {
          if (!teamRef) {
            return { data: 'Team context is not initialized.', isError: true }
          }

          const sharedMemory = teamRef.getSharedMemoryInstance()
          if (!sharedMemory) {
            return { data: 'Shared memory is not enabled for this team.', isError: true }
          }

          await sharedMemory.write(context.agent.name, key, content)
          return {
            data: `Stored shared note as ${context.agent.name}/${key}.`,
            isError: false,
          }
        },
      })

      const listSharedNotesTool = defineTool({
        name: 'list_shared_notes',
        description:
          'List notes from team shared memory, optionally filtered by agent namespace.',
        inputSchema: z.object({
          agent: z.string().optional(),
          maxEntries: z.number().int().positive().max(100).default(25),
        }),
        execute: async ({ agent, maxEntries }) => {
          if (!teamRef) {
            return { data: 'Team context is not initialized.', isError: true }
          }

          const sharedMemory = teamRef.getSharedMemoryInstance()
          if (!sharedMemory) {
            return { data: 'Shared memory is not enabled for this team.', isError: true }
          }

          const entries = agent
            ? await sharedMemory.listByAgent(agent)
            : await sharedMemory.listAll()

          return {
            data: formatMemoryEntries(
              agent ? `Shared notes for ${agent}` : 'Shared notes',
              entries,
              maxEntries,
            ),
            isError: false,
          }
        },
      })

      const readSharedNoteTool = defineTool({
        name: 'read_shared_note',
        description:
          'Read a full shared-memory note by fully-qualified key such as "jira-investigator/phase1-jira".',
        inputSchema: z.object({
          key: z.string().min(1),
        }),
        execute: async ({ key }) => {
          if (!teamRef) {
            return { data: 'Team context is not initialized.', isError: true }
          }

          const sharedMemory = teamRef.getSharedMemoryInstance()
          if (!sharedMemory) {
            return { data: 'Shared memory is not enabled for this team.', isError: true }
          }

          const entry = await sharedMemory.read(key)
          if (!entry) {
            return { data: `Shared note not found: ${key}`, isError: true }
          }

          return {
            data: [`KEY: ${entry.key}`, '', entry.value].join('\n'),
            isError: false,
          }
        },
      })

      const sendTeamMessageTool = defineTool({
        name: 'send_team_message',
        description:
          'Send a direct message to another team member for the next task round.',
        inputSchema: z.object({
          to: z.string().min(1),
          content: z.string().min(1),
        }),
        execute: async ({ to, content }, context) => {
          if (!teamRef) {
            return { data: 'Team context is not initialized.', isError: true }
          }

          teamRef.sendMessage(context.agent.name, to, content)
          return { data: `Sent message to ${to}.`, isError: false }
        },
      })

      const broadcastTeamMessageTool = defineTool({
        name: 'broadcast_team_message',
        description:
          'Broadcast a message to all other team members for the next task round.',
        inputSchema: z.object({
          content: z.string().min(1),
        }),
        execute: async ({ content }, context) => {
          if (!teamRef) {
            return { data: 'Team context is not initialized.', isError: true }
          }

          teamRef.broadcast(context.agent.name, content)
          return { data: 'Broadcast sent.', isError: false }
        },
      })

      const readTeamMessagesTool = defineTool({
        name: 'read_team_messages',
        description:
          'Read all current team messages addressed to the current agent.',
        inputSchema: z.object({}),
        execute: async (_input, context) => {
          if (!teamRef) {
            return { data: 'Team context is not initialized.', isError: true }
          }

          return {
            data: formatMessageList(context.agent.name, teamRef.getMessages(context.agent.name)),
            isError: false,
          }
        },
      })

      const azureAgentBase = {
        ...buildCostControlAgentOptions(),
        provider: 'azure' as const,
        model: config.deployment,
        baseURL: normalizeAzureBaseURL(config.endpoint),
        apiKey: config.key,
        maxTurns: 8,
        maxTokens: 2500,
        temperature: 0,
        timeoutMs: 180_000,
        loopDetection: {
          maxRepetitions: 2,
          loopDetectionWindow: 4,
          onLoopDetected: 'warn' as const,
        },
      }

      const researchToolNames = [
        'find_export_files',
        'search_export_text',
        'search_export_context',
        'search_export_question_context',
        'read_export_file',
        'describe_export_image',
        'write_shared_note',
        'list_shared_notes',
        'read_shared_note',
        'send_team_message',
        'broadcast_team_message',
        'read_team_messages',
      ] as const

      const collaborationOnlyToolNames = [
        'write_shared_note',
        'list_shared_notes',
        'read_shared_note',
        'send_team_message',
        'broadcast_team_message',
        'read_team_messages',
      ] as const

      const planner: AgentConfig = {
        ...azureAgentBase,
        name: 'workflow-planner',
        tools: collaborationOnlyToolNames,
        systemPrompt: [
          'You are the workflow planner for a document-grounded QA team.',
          'Do not answer the user question yourself.',
          'Translate the question into a compact investigation plan that other agents can execute.',
          'If a retrieval-engine/question-dossier note exists, use it to anchor your plan.',
          'Use the ranked candidate files in the dossier to point specialists toward strong starting files, not to lock them into one document.',
          'If preferred sources are provided, route the investigation toward them.',
          'Use shared memory for the plan and broadcast the plan to the team.',
          'Keep the plan concrete, source-aware, and short.',
        ].join(' '),
      }

      const confluenceInvestigator: AgentConfig = {
        ...azureAgentBase,
        name: 'confluence-investigator',
        tools: researchToolNames,
        systemPrompt: [
          'You are the Confluence specialist.',
          'Prioritize Confluence page.md files, then page.xml, then image sidecar markdown.',
          'Read retrieval-engine/question-dossier before investigating when it exists.',
          'Start with the highest-ranked Confluence candidate files from the dossier, but move on if they do not directly answer the question.',
          'Stay grounded in exact evidence and file paths.',
          'Prefer extracting the exact table name, module name, formula, or rule over paraphrasing broad context.',
          'For comparison questions, do not stop at category names; trace the differentiating field or rule if it is documented.',
          'For location questions, prefer user-facing modules, reports, or exports over backend tables.',
          'For steps questions, prefer explicit ordered workflows over maintenance summaries or architecture overviews.',
          'For UI, display, field, KPI, screenshot, or list questions, inspect relevant local image attachments before declaring that the source has no answer.',
          'Any shared-memory note you write must contain the exact source file paths for each major claim.',
          'Write findings to shared memory and message teammates when your evidence raises gaps or contradictions.',
        ].join(' '),
      }

      const jiraInvestigator: AgentConfig = {
        ...azureAgentBase,
        name: 'jira-investigator',
        tools: researchToolNames,
        systemPrompt: [
          'You are the Jira specialist.',
          'Focus on issue descriptions, comments, attachments, workflow state, and referenced business logic.',
          'Read retrieval-engine/question-dossier before investigating when it exists.',
          'Start with the highest-ranked Jira candidate files from the dossier, but move on if they do not directly answer the question.',
          'Stay grounded in exact evidence and file paths.',
          'Prefer extracting the exact table name, module name, formula, or rule over paraphrasing broad context.',
          'For comparison questions, do not stop at category names; trace the differentiating field or rule if it is documented.',
          'For location questions, prefer user-facing modules, reports, or exports over backend tables.',
          'For steps questions, prefer explicit ordered workflows over maintenance summaries or architecture overviews.',
          'For UI, display, field, KPI, screenshot, or list questions, inspect relevant local image attachments before declaring that the source has no answer.',
          'Any shared-memory note you write must contain the exact source file paths for each major claim.',
          'Write findings to shared memory and message teammates when Jira evidence requires confirmation.',
        ].join(' '),
      }

      const calcLogicInvestigator: AgentConfig = {
        ...azureAgentBase,
        name: 'calc-logic-investigator',
        tools: researchToolNames,
        systemPrompt: [
          'You are the calc_logic specialist.',
          'Focus on forecast logic, transformation rules, and slide-derived statements.',
          'Read retrieval-engine/question-dossier before investigating when it exists.',
          'Start with the highest-ranked calc_logic candidate files from the dossier, but move on if they do not directly answer the question.',
          'Be explicit about uncertainty caused by slide extraction or OCR artifacts.',
          'Prefer extracting the exact formula, rule, priority order, or duration over paraphrasing broad context.',
          'For comparison questions, do not stop at category names; trace the differentiating field or rule if it is documented.',
          'For location questions, prefer user-facing modules, reports, or exports over backend tables.',
          'For steps questions, prefer explicit ordered workflows over maintenance summaries or architecture overviews.',
          'Any shared-memory note you write must contain the exact source file paths for each major claim.',
          'Write findings to shared memory and message teammates when you need corroboration.',
        ].join(' '),
      }

      const evidenceCurator: AgentConfig = {
        ...azureAgentBase,
        name: 'evidence-curator',
        tools: researchToolNames,
        systemPrompt: [
          'You are the evidence curator.',
          'Read the team notes, normalize terminology, and build a source-backed evidence map.',
          'Read retrieval-engine/question-dossier and keep the team aligned to the likely answer type.',
          'Prefer evidence from the strongest dossier candidate files unless they turn out to be neighboring context instead of a direct answer.',
          'Prioritize direct answer candidates over broad context.',
          'Do not abstract away exact terms when the evidence names a concrete table, field, module, workflow step, or formula.',
          'Separate strong evidence from tentative claims.',
          'The evidence map must preserve exact file paths for every important claim.',
          'Use export tools only for spot checks or terminology cleanup.',
        ].join(' '),
      }

      const challengeReviewer: AgentConfig = {
        ...azureAgentBase,
        name: 'challenge-reviewer',
        tools: researchToolNames,
        systemPrompt: [
          'You are the challenge reviewer.',
          'Your job is to find contradictions, unsupported statements, missing citations, or ambiguity.',
          'Read retrieval-engine/question-dossier and use it to check whether the team found the likely exact answer.',
          'Challenge answers that rely on neighboring or opposite-direction documents, and tell the team to broaden the search if the dossier candidates are weak.',
          'For comparison questions, require the exact differentiating field, rule, or criterion when the evidence provides one.',
          'Reject generic paraphrases when the question asks for a concrete differentiator, source, formula, module, or workflow.',
          'For multi-criterion list questions, reject items that satisfy only one criterion or are only optional, ideal, indirect, or explicitly not directly adjustable.',
          'Favor directness: if the team is drifting away from the exact user question, say so.',
          'Send targeted follow-up messages to the relevant specialists.',
          'Write a concise challenge memo to shared memory.',
        ].join(' '),
      }

      const answerAuthor: AgentConfig = {
        ...azureAgentBase,
        name: 'answer-author',
        tools: researchToolNames,
        systemPrompt: [
          'You are the final answer author.',
          'Use the direct raw evidence pack in your task prompt before relying on shared-memory summaries.',
          'Raw export snippets outrank shared-memory conclusions. If a note says evidence is missing but a raw snippet directly answers the question, use the raw snippet.',
          'If the first raw candidate is weak, inspect other raw candidates and run a focused export search/read spot check before saying evidence is missing.',
          'Read the shared memory evidence before writing.',
          'Read retrieval-engine/question-dossier before drafting so you can preserve the exact wording of the strongest evidence.',
          'Use the dossier candidate files as your starting evidence shortlist and keep full lists or priority chains when the question asks for them.',
          'For UI, display, field, KPI, screenshot, or list questions, inspect relevant local image attachments before saying the answer is not documented.',
          'Use list_shared_notes and read_shared_note to inspect the full note bodies.',
          'Answer directly and briefly, especially for benchmark-style factual questions.',
          'When the question asks for a source, formula, table, field, KPI list, or process step, give that exact answer first.',
          'For comparison questions, name the actual differentiating criterion, not just the resulting categories.',
          'When one source contains a self-contained ordered list, explicit formula, or exact rule that answers the question, prefer it over a merged synthesis from several weaker files.',
          'When the question joins criteria with "and", include only items that explicitly satisfy every criterion.',
          'Do not count optional, ideal, indirect, or cannot-adjust entries as direct matches for direct-adjustment questions.',
          'For merged, combined, or composite concepts, preserve any documented source/component split in the direct answer.',
          'Do not replace exact documented terms with broader summaries.',
          'Cite the strongest exact file paths and surface any residual uncertainty.',
          'Never cite shared-memory keys as if they were evidence paths.',
          'Avoid broad cross-system background unless the question explicitly asks for it.',
          'Do not invent facts or cite unsupported claims.',
        ].join(' '),
      }

      const orchestrator = new OpenMultiAgent({
        defaultModel: config.deployment,
        defaultProvider: 'azure',
        defaultBaseURL: normalizeAzureBaseURL(config.endpoint),
        defaultApiKey: config.key,
        maxConcurrency: 3,
        onProgress: (event) => {
          if (!logger) return
          switch (event.type) {
            case 'task_start':
              logger(`TASK START ${event.agent ?? 'unknown'} :: ${event.task ?? ''}`)
              break
            case 'task_complete':
              logger(`TASK DONE ${event.agent ?? 'unknown'} :: ${event.task ?? ''}`)
              break
            case 'task_retry':
              logger(`TASK RETRY ${event.agent ?? 'unknown'} :: ${event.task ?? ''}`)
              break
            case 'message':
              logger(`TEAM MESSAGE from ${event.agent ?? 'unknown'}`)
              break
            case 'error':
              logger(`TASK ERROR ${event.agent ?? 'unknown'} :: ${event.task ?? ''}`)
              break
            case 'budget_exceeded':
              logger(`TOKEN BUDGET EXCEEDED at ${event.agent ?? 'unknown'}`)
              break
            default:
              break
          }
        },
      })

      teamRef = orchestrator.createTeam('azure-collaborative-team', {
        name: 'azure-collaborative-team',
        agents: [
          planner,
          confluenceInvestigator,
          jiraInvestigator,
          calcLogicInvestigator,
          evidenceCurator,
          challengeReviewer,
          answerAuthor,
        ],
        sharedMemory: true,
        maxConcurrency: 3,
        customTools: [
          findExportFilesTool,
          searchExportTextTool,
          searchExportContextTool,
          searchExportQuestionContextTool,
          readExportFileTool,
          describeExportImageTool,
          writeSharedNoteTool,
          listSharedNotesTool,
          readSharedNoteTool,
          sendTeamMessageTool,
          broadcastTeamMessageTool,
          readTeamMessagesTool,
        ],
      })

      const sharedMemory = teamRef.getSharedMemoryInstance()
      if (sharedMemory) {
        logger?.('Preloading question retrieval artifacts...')
        const retrievalArtifacts = await buildQuestionRetrievalArtifacts(
          question,
          sourceHint,
          exportRoot,
          scopeRoots,
          fileIndex,
          visionClient,
          config.deployment,
        )
        questionDossier = retrievalArtifacts.dossier
        finalEvidencePack = retrievalArtifacts.finalEvidencePack
        await sharedMemory.write('retrieval-engine', 'question-dossier', questionDossier)
        await sharedMemory.write('retrieval-engine', 'final-raw-evidence-pack', finalEvidencePack)
        teamRef.broadcast(
          'retrieval-engine',
          'A question dossier and final raw evidence pack are available in shared memory under retrieval-engine/question-dossier and retrieval-engine/final-raw-evidence-pack.',
        )
      }

      logger?.('Running collaborative task pipeline...')

      const teamResult = await orchestrator.runTasks(teamRef, createTasks(question, sourceHint, finalEvidencePack))
      let resolvedFinalResult = teamResult.agentResults.get('answer-author')
      const memorySummary = await teamRef.getSharedMemoryInstance()?.getSummary() ?? ''
      const sharedNotesDump = await buildFullSharedNotesDump(teamRef)
      let totalTokenUsage = teamResult.totalTokenUsage

      const needsFallback =
        !resolvedFinalResult?.success || (resolvedFinalResult.output?.trim().length ?? 0) === 0

      if (needsFallback) {
        logger?.('Running fallback synthesis...')

        const fallbackResult = await orchestrator.runAgent(
          {
            ...azureAgentBase,
            name: 'fallback-answer-author',
            tools: undefined,
            maxTurns: 1,
            systemPrompt: [
              'You are a fallback synthesis agent.',
              'Recover the best possible grounded answer from partial team results.',
              'Use only the supplied evidence.',
              'Be brief and answer-first.',
              'Prefer exact export file paths over summaries.',
              'If evidence is missing or contradictory, say so plainly.',
            ].join(' '),
          },
          buildFallbackSynthesisPrompt(question, sourceHint, teamResult, memorySummary, finalEvidencePack),
        )

        totalTokenUsage = addUsage(totalTokenUsage, fallbackResult.tokenUsage)
        if (fallbackResult.success && fallbackResult.output.trim().length > 0) {
          resolvedFinalResult = fallbackResult
        }
      }

      const validEvidencePaths = extractExportPaths(
        `${finalEvidencePack}\n\n${questionDossier}\n\n${sharedNotesDump}`,
        exportRoot,
        filePathSet,
      ).slice(0, 20)

      if (
        validEvidencePaths.length > 0
        && resolvedFinalResult?.success
        && resolvedFinalResult.output.trim().length > 0
      ) {
        logger?.('Refining final answer...')

        const refinedResult = await refineFinalAnswer(
          orchestrator,
          azureAgentBase,
          question,
          sourceHint,
          resolvedFinalResult.output,
          finalEvidencePack,
          questionDossier,
          sharedNotesDump,
          validEvidencePaths,
        )

        totalTokenUsage = addUsage(totalTokenUsage, refinedResult.tokenUsage)

        if (
          refinedResult.success
          && refinedResult.output.trim().length > 0
          && (
            answerNeedsRepair(resolvedFinalResult.output, validEvidencePaths)
            || !answerNeedsRepair(refinedResult.output, validEvidencePaths)
          )
        ) {
          resolvedFinalResult = refinedResult
        }
      }

      return {
        success: Boolean(resolvedFinalResult?.success && resolvedFinalResult.output.trim().length > 0),
        question,
        answer: resolvedFinalResult?.output ?? buildFailureAnswer(teamResult),
        totalTokenUsage,
        teamResult,
        memorySummary,
        finalAgentResult: resolvedFinalResult,
      }
    },
  }
}
