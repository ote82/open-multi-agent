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
  Agent,
  AgentPool,
  ToolExecutor,
  ToolRegistry,
  defineTool,
} from '../../src/index.js'
import type { AgentConfig, AgentRunResult, TokenUsage } from '../../src/types.js'

export interface AzureConfig {
  endpoint: string
  key: string
  modelName: string
  deployment: string
  apiVersion: string
}

interface IndexedFile {
  fullPath: string
  relativePath: string
  extension: string
  scope: ScopeName
}

type ScopeName = 'all' | 'calc_logic' | 'confluence' | 'jira'

export interface AzureExportTeamCorpusStats {
  readonly confluenceFiles: number
  readonly jiraFiles: number
  readonly calcLogicFiles: number
  readonly textFiles: number
  readonly imageFiles: number
}

export interface AzureExportTeamRunResult {
  readonly success: boolean
  readonly question: string
  readonly answer: string
  readonly tokenUsage: TokenUsage
  readonly researchResults: Map<string, AgentRunResult>
  readonly finalResult?: AgentRunResult
  readonly imageAnalysisEvents: readonly AzureImageAnalysisEvent[]
  readonly imageAnswerUsage: readonly AzureImageAnswerUsage[]
}

export type AzureImageAnalysisSource = 'sidecar' | 'vision'
export type AzureImageUsageMode = 'none' | 'final_tool_call' | 'path_cited' | 'content_overlap'

export interface AzureImageAnalysisEvent {
  readonly agent: string
  readonly imagePath: string
  readonly source: AzureImageAnalysisSource
  readonly success: boolean
  readonly referencedPath: string
  readonly questionContext?: string
  readonly summary: string
}

export interface AzureImageAnswerUsage {
  readonly agent: string
  readonly imagePath: string
  readonly source: AzureImageAnalysisSource
  readonly usedInAnswer: boolean
  readonly usageMode: AzureImageUsageMode
  readonly matchedPaths: readonly string[]
  readonly matchedTerms: readonly string[]
}

export interface AzureExportTeamRunner {
  readonly config: AzureConfig
  readonly exportRoot: string
  readonly corpusStats: AzureExportTeamCorpusStats
  runQuestion(
    question: string,
    logger?: (message: string) => void,
    sourceHint?: string,
  ): Promise<AzureExportTeamRunResult>
}

export interface CreateAzureExportTeamRunnerOptions {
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
const ZERO_USAGE: TokenUsage = { input_tokens: 0, output_tokens: 0 }
const RIPGREP_LITERAL_MAX_MATCHES_PER_FILE = 20
const DEFAULT_COMPRESS_TOOL_RESULTS_MIN_CHARS = 1_200
const DEFAULT_CONTEXT_COMPACT_MAX_TOKENS = 16_000
const IMAGE_USAGE_STOP_WORDS = new Set([
  'about',
  'after',
  'before',
  'below',
  'button',
  'confluence',
  'described',
  'export',
  'field',
  'image',
  'issue',
  'jira',
  'label',
  'line',
  'lines',
  'list',
  'notes',
  'panel',
  'screen',
  'screenshot',
  'shows',
  'shown',
  'sidecar',
  'summary',
  'table',
  'text',
  'value',
  'vision',
  'visible',
  'with',
])

interface ActiveImageLoggingRun {
  readonly question: string
  readonly logger?: (message: string) => void
  readonly imageAnalysisEvents: AzureImageAnalysisEvent[]
}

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

function normalizeUsageText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s./\\_-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateForLog(text: string, maxChars: number = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars - 3)}...`
}

function extractImageSummaryBody(summary: string): string {
  const trimmed = summary.trim()
  const lines = trimmed.split(/\r?\n/)

  if (lines[0]?.startsWith('Image summary from sidecar markdown:')) {
    return lines.slice(2).join('\n').trim()
  }
  if (lines[0]?.startsWith('Vision summary for ')) {
    return lines.slice(2).join('\n').trim()
  }

  return trimmed
}

function buildPathCandidates(filePath: string): string[] {
  const basename = path.basename(filePath)
  const basenameWithoutExtension = path.basename(filePath, path.extname(filePath))
  const candidates = [filePath, basename]

  if (
    basenameWithoutExtension.length >= 8
    && !['image', 'screenshot', 'screen', 'page', 'attachment'].includes(
      basenameWithoutExtension.toLowerCase(),
    )
  ) {
    candidates.push(normalizeUsageText(basenameWithoutExtension))
  }

  return Array.from(new Set(candidates.filter(Boolean)))
}

function extractSignalTokens(summary: string, question: string): string[] {
  const normalizedSummary = normalizeUsageText(summary)
  const questionTokens = new Set(
    normalizeUsageText(question)
      .split(' ')
      .filter(token => token.length >= 4),
  )
  const seen = new Set<string>()
  const tokens: string[] = []

  for (const token of normalizedSummary.split(' ')) {
    if (token.length < 5) continue
    if (token.includes('/') || token.includes('\\') || token.includes('.')) continue
    if (IMAGE_USAGE_STOP_WORDS.has(token)) continue
    if (questionTokens.has(token)) continue
    if (seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
    if (tokens.length >= 10) break
  }

  return tokens
}

function buildImageAnswerUsage(
  answer: string,
  question: string,
  events: readonly AzureImageAnalysisEvent[],
  resolvedFinalAgentName: string,
): AzureImageAnswerUsage[] {
  const normalizedAnswer = normalizeUsageText(answer)

  return events.map((event) => {
    if (event.agent === resolvedFinalAgentName && resolvedFinalAgentName === 'exact-answer-verifier') {
      return {
        agent: event.agent,
        imagePath: event.imagePath,
        source: event.source,
        usedInAnswer: true,
        usageMode: 'final_tool_call',
        matchedPaths: [],
        matchedTerms: [],
      } satisfies AzureImageAnswerUsage
    }

  const pathCandidates = [
      ...buildPathCandidates(event.imagePath),
      ...buildPathCandidates(event.referencedPath),
    ]
    const matchedPaths = Array.from(new Set(pathCandidates.filter(candidate => (
      candidate.length >= 6 && normalizedAnswer.includes(normalizeUsageText(candidate))
    ))))

    if (matchedPaths.length > 0) {
      return {
        agent: event.agent,
        imagePath: event.imagePath,
        source: event.source,
        usedInAnswer: true,
        usageMode: 'path_cited',
        matchedPaths,
        matchedTerms: [],
      } satisfies AzureImageAnswerUsage
    }

    const signalTokens = extractSignalTokens(extractImageSummaryBody(event.summary), question)
    const matchedTerms = signalTokens.filter(token => normalizedAnswer.includes(token))
    const requiredMatches = signalTokens.length >= 6 ? 3 : Math.min(2, signalTokens.length)

    if (requiredMatches > 0 && matchedTerms.length >= requiredMatches) {
      return {
        agent: event.agent,
        imagePath: event.imagePath,
        source: event.source,
        usedInAnswer: true,
        usageMode: 'content_overlap',
        matchedPaths: [],
        matchedTerms,
      } satisfies AzureImageAnswerUsage
    }

    return {
      agent: event.agent,
      imagePath: event.imagePath,
      source: event.source,
      usedInAnswer: false,
      usageMode: 'none',
      matchedPaths: [],
      matchedTerms: [],
    } satisfies AzureImageAnswerUsage
  })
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

function getScopeNameFromPath(filePath: string, scopeRoots: Record<Exclude<ScopeName, 'all'>, string>): Exclude<ScopeName, 'all'> {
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
    '--max-count', String(RIPGREP_LITERAL_MAX_MATCHES_PER_FILE),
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

function makeVisionDataUrl(filePath: string, buffer: Buffer): string {
  const extension = path.extname(filePath).toLowerCase()
  const mimeType = extension === '.jpg' || extension === '.jpeg'
    ? 'image/jpeg'
    : 'image/png'
  return `data:${mimeType};base64,${buffer.toString('base64')}`
}

function summarizeAgentResult(result: AgentRunResult, label: string): string {
  if (!result.success) {
    return `${label}: FAILED\n${result.output}`
  }

  return `${label}: OK\n${result.output}`
}

function answerNeedsVerificationReplacement(answer: string): boolean {
  const lowered = answer.toLowerCase()
  return [
    'no evidence',
    'not documented',
    'cannot be determined',
    'cannot determine',
    'insufficient evidence',
    'missing evidence',
    'no source',
    'no document',
    'conflict',
    'contradict',
    'uncertain',
    'uncertainty',
  ].some(marker => lowered.includes(marker))
}

function buildResearchGuidance(question: string): string {
  const lowered = question.toLowerCase()
  const lines = [
    'General research guidance:',
    '- Prefer direct, answer-bearing snippets over broad neighboring context.',
    '- If the first result is only adjacent context, run a narrower follow-up search and read surrounding lines.',
  ]

  if (/\bsteps?\b|\bdaily\b|\bload(?:ing)?\b|\bworkflow\b|\bprocess\b/.test(lowered)) {
    lines.push(
      '- Workflow/steps question: look for the end-to-end process including upstream triggers, staging/load phases, downstream execution, and final target refresh. Do not answer with only an internal sub-DAG or submodule list unless that is explicitly the whole process.',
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

function buildAzureAgent(
  agentConfig: AgentConfig,
  extraTools: ReturnType<typeof defineTool>[],
): Agent {
  const registry = new ToolRegistry()
  for (const tool of extraTools) {
    registry.register(tool)
  }
  const executor = new ToolExecutor(registry, {
    ...(agentConfig.maxToolOutputChars !== undefined
      ? { maxToolOutputChars: agentConfig.maxToolOutputChars }
      : {}),
  })
  return new Agent(agentConfig, registry, executor)
}

export async function createAzureExportTeamRunner(
  options: CreateAzureExportTeamRunnerOptions = {},
): Promise<AzureExportTeamRunner> {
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
  let activeImageRun: ActiveImageLoggingRun | null = null

  const findExportFilesTool = defineTool({
    name: 'find_export_files',
    description:
      'Find files under the export root by matching path and file name tokens. ' +
      'Useful for locating Jira issues, Confluence pages, attachments, screenshots, and image summaries.',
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
      'Search the text-based export files for a literal phrase. ' +
      'Searches .md, .xml, .txt, .csv, .sql, .drawio, .svg, .yml, and .yaml files.',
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

  const readExportFileTool = defineTool({
    name: 'read_export_file',
    description:
      'Read a text-based file under the export root with line numbers. ' +
      'Use this after search_export_text or find_export_files to inspect relevant evidence.',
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
      'Describe an image attachment from the export. ' +
      'Uses a sidecar .md summary when available, otherwise tries the Azure model on the raw image.',
    inputSchema: z.object({
      path: z.string().describe('Absolute or export-root-relative path to a .png, .jpg, or .jpeg file.'),
      questionContext: z
        .string()
        .optional()
        .describe('Optional user question or sub-question to focus the image analysis.'),
    }),
    execute: async ({ path: requestedPath, questionContext }, context) => {
      try {
        const resolvedPath = normalizeInputPath(requestedPath, exportRoot)
        const extension = path.extname(resolvedPath).toLowerCase()
        const agentName = context.agent.name

        if (!IMAGE_EXTENSIONS.has(extension)) {
          return {
            data: `File is not a supported image: ${resolvedPath}`,
            isError: true,
          }
        }

        const sidecarPath = `${resolvedPath.slice(0, resolvedPath.length - extension.length)}.md`
        const sidecarExists = await stat(sidecarPath).then(info => info.isFile()).catch(() => false)

        if (sidecarExists) {
          activeImageRun?.logger?.(
            `[IMAGE] ${agentName} using sidecar description for ${resolvedPath} (${sidecarPath})` +
              (questionContext ? ` | focus: ${truncateForLog(questionContext, 120)}` : ''),
          )
          const sidecarText = await readFile(sidecarPath, 'utf8')
          const summary = [
            `Image summary from sidecar markdown: ${sidecarPath}`,
            '',
            sidecarText.trim(),
          ].join('\n')
          activeImageRun?.imageAnalysisEvents.push({
            agent: agentName,
            imagePath: resolvedPath,
            source: 'sidecar',
            success: true,
            referencedPath: sidecarPath,
            ...(questionContext ? { questionContext } : {}),
            summary,
          })
          return {
            data: summary,
            isError: false,
          }
        }

        activeImageRun?.logger?.(
          `[IMAGE] ${agentName} sending image to Azure vision: ${resolvedPath}` +
            (questionContext ? ` | focus: ${truncateForLog(questionContext, 120)}` : ''),
        )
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
                    questionContext ? `Focus on this question: ${questionContext}` : 'Focus on visible text, tables, UI state, warnings, errors, and labels.',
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
          const summary = `Vision summary for ${resolvedPath}\n\n${message}`
          activeImageRun?.imageAnalysisEvents.push({
            agent: agentName,
            imagePath: resolvedPath,
            source: 'vision',
            success: true,
            referencedPath: resolvedPath,
            ...(questionContext ? { questionContext } : {}),
            summary,
          })
          activeImageRun?.logger?.(
            `[IMAGE] ${agentName} received vision summary for ${resolvedPath}: ${truncateForLog(message)}`,
          )
          return {
            data: summary,
            isError: false,
          }
        }

        activeImageRun?.logger?.(
          `[IMAGE] ${agentName} image analysis returned no text for ${resolvedPath}`,
        )
        return {
          data: `The image was analyzed but no textual description was returned for ${resolvedPath}.`,
          isError: true,
        }
      } catch (err) {
        const resolvedPath = path.isAbsolute(requestedPath)
          ? requestedPath
          : path.resolve(exportRoot, requestedPath)
        activeImageRun?.logger?.(
          `[IMAGE] image analysis failed for ${resolvedPath}: ${truncateForLog(err instanceof Error ? err.message : String(err))}`,
        )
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

  const azureAgentBase = {
    ...buildCostControlAgentOptions(),
    provider: 'azure' as const,
    model: config.deployment,
    baseURL: normalizeAzureBaseURL(config.endpoint),
    apiKey: config.key,
    maxTurns: 8,
    maxTokens: 2500,
    timeoutMs: 180_000,
    loopDetection: {
      maxRepetitions: 2,
      loopDetectionWindow: 4,
      onLoopDetected: 'warn' as const,
    },
    tools: [
      'find_export_files',
      'search_export_text',
      'read_export_file',
      'describe_export_image',
    ],
  }

  const sharedTools = [
    findExportFilesTool,
    searchExportTextTool,
    readExportFileTool,
    describeExportImageTool,
  ]

  const confluenceResearcher = buildAzureAgent(
    {
      ...azureAgentBase,
      name: 'confluence-researcher',
      systemPrompt: [
        'You are a Confluence export researcher.',
        'Search only for evidence relevant to the user question.',
        'Prioritize Confluence page.md files, then page.xml, then attachment sidecar markdown files.',
        'If screenshots or diagrams matter, use describe_export_image.',
        'For UI, display, field, KPI, screenshot, or list questions, inspect relevant local image attachments before declaring that no evidence is available.',
        'Do not invent facts. Return a short research memo with exact file paths.',
      ].join(' '),
    },
    sharedTools,
  )

  const jiraResearcher = buildAzureAgent(
    {
      ...azureAgentBase,
      name: 'jira-researcher',
      systemPrompt: [
        'You are a Jira export researcher.',
        'Look for issue summaries, descriptions, comments, statuses, assignees, and attachments relevant to the question.',
        'Use describe_export_image for screenshot attachments when they matter.',
        'For UI, display, field, KPI, screenshot, or list questions, inspect relevant local image attachments before declaring that no evidence is available.',
        'Return a short research memo with exact file paths and note if evidence is tentative.',
      ].join(' '),
    },
    sharedTools,
  )

  const calcLogicResearcher = buildAzureAgent(
    {
      ...azureAgentBase,
      name: 'calc-logic-researcher',
      systemPrompt: [
        'You research the calc_logic export.',
        'Focus on forecast logic, business rules, calculation assumptions, and slide-derived statements.',
        'Return a concise memo with exact file paths.',
      ].join(' '),
    },
    sharedTools,
  )

  const synthesizer = buildAzureAgent(
    {
      ...azureAgentBase,
      name: 'answer-synthesizer',
      maxTurns: 1,
      tools: undefined,
      systemPrompt: [
        'You synthesize a final answer from multiple research memos.',
        'Use only the supplied evidence.',
        'Be explicit about uncertainty, contradictions, and missing coverage.',
        'Include exact file paths in the final answer whenever you cite evidence.',
      ].join(' '),
    },
    [],
  )

  const exactAnswerVerifier = buildAzureAgent(
    {
      ...azureAgentBase,
      name: 'exact-answer-verifier',
      maxTurns: 4,
      systemPrompt: [
        'You are an exact final-answer verifier for document-grounded QA.',
        'Your output must be a corrected final answer, not just a critique.',
        'Be conservative: preserve the draft when it is directly supported, but fix it when the evidence clearly contradicts or supplements it.',
        'Check formula signs and operand order, priority/order sequences, full KPI/list coverage, source-vs-location distinctions, and unsupported no-evidence claims.',
        'When a primary memo already gives a direct self-contained answer, do not broaden it with tangential variants from secondary tickets.',
        'For list questions, use the strongest self-contained list/table; do not append later or proposed items unless the same source says they are part of the displayed list.',
        'For field/value questions, answer the asked field only; do not add mode-specific edge cases unless the question asks for variants or the primary source states them together.',
        'For UI, display, field, KPI, screenshot, or list questions, inspect relevant local image attachments when the memo points to them.',
        'Use tools only for focused verification; do not do broad unrelated research.',
        'Cite exact export file paths for the facts you keep or change.',
      ].join(' '),
    },
    sharedTools,
  )

  const pool = new AgentPool(3)
  pool.add(confluenceResearcher)
  pool.add(jiraResearcher)
  pool.add(calcLogicResearcher)
  pool.add(synthesizer)
  pool.add(exactAnswerVerifier)

  const corpusStats: AzureExportTeamCorpusStats = {
    confluenceFiles: fileIndex.filter(file => file.scope === 'confluence').length,
    jiraFiles: fileIndex.filter(file => file.scope === 'jira').length,
    calcLogicFiles: fileIndex.filter(file => file.scope === 'calc_logic').length,
    textFiles: fileIndex.filter(file => TEXT_EXTENSIONS.has(file.extension)).length,
    imageFiles: fileIndex.filter(file => IMAGE_EXTENSIONS.has(file.extension)).length,
  }

  return {
    config,
    exportRoot,
    corpusStats,
    async runQuestion(
      question: string,
      logger?: (message: string) => void,
      sourceHint?: string,
    ): Promise<AzureExportTeamRunResult> {
      await pool.shutdown()

      const imageAnalysisEvents: AzureImageAnalysisEvent[] = []
      activeImageRun = {
        question,
        logger,
        imageAnalysisEvents,
      }

      try {
        logger?.('Running research team...')
        const sourceSelection = parseSourceHint(sourceHint)
        const researchGuidance = buildResearchGuidance(question)

        const researchPrompts: Array<{ readonly agent: string, readonly prompt: string }> = [
          {
            agent: 'confluence-researcher',
            prompt: [
              `User question: ${question}`,
              sourceSelection.normalized ? `Preferred sources: ${sourceSelection.normalized}` : 'Preferred sources: all available sources',
              researchGuidance,
              '',
              `Primary source root: ${scopeRoots.confluence}`,
              '',
              'Research only the Confluence export and return:',
              '1. A short answer from Confluence evidence only.',
              '2. Bullet evidence with exact file paths.',
              '3. Any screenshots or image-derived findings that matter.',
              '4. Open questions or uncertainty.',
            ].join('\n'),
          },
          {
            agent: 'jira-researcher',
            prompt: [
              `User question: ${question}`,
              sourceSelection.normalized ? `Preferred sources: ${sourceSelection.normalized}` : 'Preferred sources: all available sources',
              researchGuidance,
              '',
              `Primary source root: ${scopeRoots.jira}`,
              '',
              'Research only the Jira export and return:',
              '1. A short answer from Jira evidence only.',
              '2. Relevant issues, statuses, and comments with exact file paths.',
              '3. Screenshot findings if useful.',
              '4. Open questions or uncertainty.',
            ].join('\n'),
          },
          {
            agent: 'calc-logic-researcher',
            prompt: [
              `User question: ${question}`,
              sourceSelection.normalized ? `Preferred sources: ${sourceSelection.normalized}` : 'Preferred sources: all available sources',
              researchGuidance,
              '',
              `Primary source root: ${scopeRoots.calc_logic}`,
              '',
              'Research only the calc_logic export and return:',
              '1. Any calculation or forecast logic relevant to the question.',
              '2. Bullet evidence with exact file paths.',
              '3. Any uncertainty due to OCR or slide format.',
            ].join('\n'),
          },
        ]

        const researchResults = await pool.runParallel(researchPrompts)

        for (const prompt of researchPrompts) {
          const result = researchResults.get(prompt.agent)
          const status = result?.success ? 'OK' : 'FAILED'
          logger?.(`[${status}] ${prompt.agent}`)
        }

        let totalUsage = ZERO_USAGE
        for (const result of researchResults.values()) {
          totalUsage = addUsage(totalUsage, result.tokenUsage)
        }

        const successfulResearch = Array.from(researchResults.values()).filter(result => result.success)
        if (successfulResearch.length === 0) {
          const errorText = researchPrompts
            .map((prompt) => {
              const result = researchResults.get(prompt.agent)
              return `${prompt.agent}\n${result?.output ?? 'No result'}`
            })
            .join('\n\n')

          return {
            success: false,
            question,
            answer: errorText,
            tokenUsage: totalUsage,
            researchResults,
            imageAnalysisEvents,
            imageAnswerUsage: [],
          }
        }

        logger?.('Synthesizing final answer...')

        const memoSections = [
          ['confluence-researcher', 'Confluence'],
          ['jira-researcher', 'Jira'],
          ['calc-logic-researcher', 'Calc logic'],
        ]
          .map(([agentName, label]) => {
            const result = researchResults.get(agentName!)
            return result
              ? summarizeAgentResult(result, label!)
              : `${label}: NOT AVAILABLE`
          })

        const synthesisPrompt = [
          `User question: ${question}`,
          sourceSelection.normalized ? `Preferred sources: ${sourceSelection.normalized}` : 'Preferred sources: all available sources',
          researchGuidance,
          '',
          'Research memos:',
          '',
          memoSections.join('\n\n'),
          '',
          'Write a final answer that:',
          '- Answers the question directly.',
          '- Uses only evidence present in the memos.',
          '- Notes disagreement or missing evidence.',
          '- Includes exact file paths for the most important evidence.',
        ].join('\n')

        const finalResult = await pool.run('answer-synthesizer', synthesisPrompt)
        totalUsage = addUsage(totalUsage, finalResult.tokenUsage)

        if (!finalResult.success) {
          return {
            success: false,
            question,
            answer: finalResult.output,
            tokenUsage: totalUsage,
            researchResults,
            finalResult,
            imageAnalysisEvents,
            imageAnswerUsage: [],
          }
        }

        let resolvedFinalResult = finalResult
        let resolvedFinalAgentName = 'answer-synthesizer'
        if (answerNeedsVerificationReplacement(finalResult.output)) {
          logger?.('Verifying exact final answer...')

          const verificationPrompt = [
            `User question: ${question}`,
            sourceSelection.normalized ? `Preferred sources: ${sourceSelection.normalized}` : 'Preferred sources: all available sources',
            researchGuidance,
            '',
            '## Draft Final Answer',
            finalResult.output,
            '',
            '## Research Memos',
            memoSections.join('\n\n'),
            '',
            '## Verification Instructions',
            'Return a corrected final answer in the same direct style.',
            'Check exact formulas, operand order, signs, priority/order sequences, complete lists/KPIs, direct-adjustment criteria, and source-vs-location wording.',
            'Do not broaden a direct answer with tangential variants, proposed/new items, or secondary edge cases that are not needed to answer the question.',
            'For lists, prefer the strongest self-contained list/table over scattered later mentions.',
            'If the draft says evidence is missing, run one focused search/read check before preserving that claim.',
            'If a memo cites a screenshot or local attachment that likely contains the answer, inspect it before finalizing.',
            'Do not add unsupported background. Cite exact export file paths.',
          ].join('\n')

          const verifiedResult = await pool.run('exact-answer-verifier', verificationPrompt)
          totalUsage = addUsage(totalUsage, verifiedResult.tokenUsage)

          if (verifiedResult.success && verifiedResult.output.trim().length > 0) {
            resolvedFinalResult = verifiedResult
            resolvedFinalAgentName = 'exact-answer-verifier'
          }
        }

        const imageAnswerUsage = buildImageAnswerUsage(
          resolvedFinalResult.output,
          question,
          imageAnalysisEvents,
          resolvedFinalAgentName,
        )

        return {
          success: true,
          question,
          answer: resolvedFinalResult.output,
          tokenUsage: totalUsage,
          researchResults,
          finalResult: resolvedFinalResult,
          imageAnalysisEvents,
          imageAnswerUsage,
        }
      } finally {
        activeImageRun = null
      }
    },
  }
}
