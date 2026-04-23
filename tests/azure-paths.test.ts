import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_EXPORT_ROOT,
  getDefaultAzureConfigPath,
  validateAzureExportRoot,
} from '../examples/lib/azure-paths.js'

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(tempDirectories.map(dir => rm(dir, { recursive: true, force: true })))
  tempDirectories.length = 0
})

async function createTempDirectory(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oma-azure-paths-'))
  tempDirectories.push(dir)
  return dir
}

describe('azure fixture paths', () => {
  it('points DEFAULT_EXPORT_ROOT at the bundled sample corpus', () => {
    expect(() => validateAzureExportRoot(DEFAULT_EXPORT_ROOT)).not.toThrow()
  })

  it('prefers a repo-local azure.txt over the legacy parent fallback', async () => {
    const parentDir = await createTempDirectory()
    const repoDir = path.join(parentDir, 'repo')
    await mkdir(repoDir)
    const localConfig = path.join(repoDir, 'azure.txt')
    const legacyConfig = path.join(parentDir, 'azure.txt')

    await writeFile(localConfig, 'endpoint=x\nkey=y\nmodel_name=z\ndeployment=z\napi_version=v\n')
    await writeFile(legacyConfig, 'endpoint=legacy\nkey=y\nmodel_name=z\ndeployment=z\napi_version=v\n')

    expect(getDefaultAzureConfigPath(repoDir)).toBe(localConfig)
  })

  it('falls back to ../azure.txt when the repo-local file does not exist', async () => {
    const parentDir = await createTempDirectory()
    const repoDir = path.join(parentDir, 'repo')
    await mkdir(repoDir)

    const legacyConfig = path.join(parentDir, 'azure.txt')
    await writeFile(legacyConfig, 'endpoint=x\nkey=y\nmodel_name=z\ndeployment=z\napi_version=v\n')

    expect(getDefaultAzureConfigPath(repoDir)).toBe(legacyConfig)
  })

  it('rejects export roots that miss required source directories', async () => {
    const exportRoot = await createTempDirectory()
    await mkdir(path.join(exportRoot, 'calc_logic'))
    await mkdir(path.join(exportRoot, 'confluence'))

    expect(() => validateAzureExportRoot(exportRoot)).toThrow(/missing required directories/i)
  })
})
