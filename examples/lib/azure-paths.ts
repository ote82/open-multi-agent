import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_EXPORT_ROOT = fileURLToPath(
  new URL('../fixtures/azure-export-corpus', import.meta.url),
)

export const DEFAULT_EVAL_INPUT_CSV = fileURLToPath(
  new URL('../../tests/e2e/fixtures/azure-eval-sample.csv', import.meta.url),
)

export const DEFAULT_EVAL_OUTPUT_DIR = fileURLToPath(
  new URL('../../tests/e2e/output', import.meta.url),
)

export const AZURE_CONFIG_EXAMPLE_PATH = fileURLToPath(
  new URL('../../azure.example.txt', import.meta.url),
)

export function getDefaultAzureConfigPath(cwd: string = process.cwd()): string {
  const repoLocal = path.resolve(cwd, 'azure.txt')
  if (existsSync(repoLocal)) return repoLocal

  const legacySibling = path.resolve(cwd, '..', 'azure.txt')
  if (existsSync(legacySibling)) return legacySibling

  return repoLocal
}

export function validateAzureExportRoot(exportRoot: string): void {
  if (!existsSync(exportRoot)) {
    throw new Error(
      [
        `Export root not found: ${exportRoot}`,
        `Use the bundled sample corpus at ${DEFAULT_EXPORT_ROOT}, or set EXPORT_ROOT to your own export root.`,
      ].join(' '),
    )
  }

  const requiredDirectories = ['calc_logic', 'confluence', 'jira']
  const missingDirectories = requiredDirectories.filter((directoryName) => (
    !existsSync(path.join(exportRoot, directoryName))
  ))

  if (missingDirectories.length > 0) {
    throw new Error(
      [
        `Export root is missing required directories: ${missingDirectories.join(', ')}.`,
        'Expected layout: <root>/calc_logic, <root>/confluence, <root>/jira.',
      ].join(' '),
    )
  }
}
