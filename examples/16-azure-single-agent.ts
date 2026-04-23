/**
 * Example 16 - Azure single-agent CLI
 *
 * Reads Azure OpenAI connection settings from a simple key/value file,
 * prompts for one user question, then runs a single `runAgent()` call.
 *
 * Run:
 *   npx tsx examples/16-azure-single-agent.ts
 *
 * Optional environment overrides:
 *   AZURE_CONFIG_PATH - path to the config file
 *   AZURE_QUESTION    - skips the interactive prompt when set
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { stdin as input, stdout as output } from 'node:process'
import { createInterface } from 'node:readline/promises'

import { OpenMultiAgent } from '../src/index.js'
import type { OrchestratorEvent } from '../src/types.js'

interface AzureConfig {
  endpoint: string
  key: string
  modelName: string
  deployment: string
  apiVersion: string
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('\'') && trimmed.endsWith('\''))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function normalizeAzureBaseURL(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/openai')) return trimmed
  return `${trimmed}/openai`
}

function parseAzureConfig(raw: string): AzureConfig {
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

async function readQuestion(): Promise<string> {
  const questionFromEnv = process.env['AZURE_QUESTION']?.trim()
  if (questionFromEnv) return questionFromEnv

  const questionFromArgs = process.argv.slice(2).join(' ').trim()
  if (questionFromArgs) return questionFromArgs

  const rl = createInterface({ input, output })
  try {
    return (await rl.question('Kerdes: ')).trim()
  } finally {
    rl.close()
  }
}

function onProgress(event: OrchestratorEvent): void {
  if (event.type === 'agent_start') {
    console.log(`[start] ${event.agent}`)
  } else if (event.type === 'agent_complete') {
    const success = typeof event.data === 'object'
      && event.data !== null
      && 'success' in event.data
      && typeof event.data.success === 'boolean'
      ? event.data.success
      : true

    console.log(success ? `[done] ${event.agent}` : `[failed] ${event.agent}`)
  } else if (event.type === 'error') {
    console.error('[error]', event.data)
  }
}

const defaultConfigPath = path.resolve(process.cwd(), '..', 'azure.txt')
const configPath = process.env['AZURE_CONFIG_PATH'] ?? defaultConfigPath
const config = parseAzureConfig(await readFile(configPath, 'utf8'))
const question = await readQuestion()

if (!question) {
  console.error('No question provided.')
  process.exit(1)
}

process.env['OPENAI_API_VERSION'] = config.apiVersion
process.env['AZURE_OPENAI_API_VERSION'] = config.apiVersion

const orchestrator = new OpenMultiAgent({
  defaultProvider: 'azure',
  defaultModel: config.deployment,
  defaultBaseURL: normalizeAzureBaseURL(config.endpoint),
  defaultApiKey: config.key,
  onProgress,
})

console.log(`Azure endpoint: ${config.endpoint}`)
console.log(`Deployment: ${config.deployment}`)
console.log(`Model name: ${config.modelName}`)

const result = await orchestrator.runAgent(
  {
    name: 'azure-assistant',
    provider: 'azure',
    model: config.deployment,
    systemPrompt: 'You are a concise, helpful assistant. Answer directly and clearly.',
    maxTurns: 1,
  },
  question,
)

if (!result.success) {
  console.error('\nAgent failed:')
  console.error(result.output)
  process.exit(1)
}

console.log('\nValasz:')
console.log(result.output)
console.log('\nToken usage:')
console.log(`  input:  ${result.tokenUsage.input_tokens}`)
console.log(`  output: ${result.tokenUsage.output_tokens}`)
