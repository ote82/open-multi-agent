/**
 * Example 18 - Azure collaborative export team
 *
 * Multi-phase document QA pipeline over Jira / Confluence / calc_logic exports.
 * Uses:
 * - explicit task dependencies via runTasks()
 * - shared memory notes
 * - inter-agent team messages
 * - Azure-backed custom export tools
 *
 * Run:
 *   npm run example:azure-collaborative-team
 *
 * Default corpus root:
 *   examples/fixtures/azure-export-corpus
 *
 * Optional environment overrides:
 *   AZURE_CONFIG_PATH - path to the Azure config file (defaults to ./azure.txt)
 *   AZURE_QUESTION    - skip the interactive prompt when set
 *   AZURE_SOURCE_HINT - optional preferred source hint such as "JIRA" or "Confluence"
 *   EXPORT_ROOT       - override the document export root
 */

import path from 'node:path'
import { stdin as input, stdout as output } from 'node:process'
import { createInterface } from 'node:readline/promises'

import {
  DEFAULT_EXPORT_ROOT,
  createAzureCollaborativeTeamRunner,
  getDefaultAzureConfigPath,
} from './lib/azure-collaborative-team.js'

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

const question = await readQuestion()

if (!question) {
  console.error('No question provided.')
  process.exit(1)
}

const configPath = process.env['AZURE_CONFIG_PATH'] ?? getDefaultAzureConfigPath()
const exportRoot = path.resolve(process.env['EXPORT_ROOT'] ?? DEFAULT_EXPORT_ROOT)
const sourceHint = process.env['AZURE_SOURCE_HINT']?.trim()
const runner = await createAzureCollaborativeTeamRunner({ configPath, exportRoot })

console.log(`Azure endpoint: ${runner.config.endpoint}`)
console.log(`Deployment: ${runner.config.deployment}`)
console.log(`Model name: ${runner.config.modelName}`)
console.log(`Export root: ${runner.exportRoot}`)
if (sourceHint) console.log(`Preferred sources: ${sourceHint}`)
console.log(
  `Corpus stats: confluence=${runner.corpusStats.confluenceFiles}, ` +
  `jira=${runner.corpusStats.jiraFiles}, ` +
  `calc_logic=${runner.corpusStats.calcLogicFiles}, ` +
  `text=${runner.corpusStats.textFiles}, ` +
  `images=${runner.corpusStats.imageFiles}`,
)
console.log('Workflow: planner -> 3 specialists -> curator + reviewer -> 3 follow-ups -> answer-author')
console.log()

const result = await runner.runQuestion(question, message => console.log(message), sourceHint)

if (!result.success) {
  console.error('\nRun failed:')
  console.error(result.answer)
  process.exit(1)
}

console.log('\nFinal answer:')
console.log(result.answer)
console.log('\nToken usage:')
console.log(`  input:  ${result.totalTokenUsage.input_tokens}`)
console.log(`  output: ${result.totalTokenUsage.output_tokens}`)
