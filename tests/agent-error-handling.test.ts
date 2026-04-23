import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/llm/adapter.js', () => ({
  createAdapter: async () => ({
    name: 'mock',
    async chat() {
      throw new Error('boom')
    },
    async *stream() {
      yield { type: 'error' as const, data: new Error('boom') }
    },
  }),
}))

import { Agent } from '../src/agent/agent.js'
import { ToolRegistry } from '../src/tool/framework.js'
import { ToolExecutor } from '../src/tool/executor.js'

describe('Agent error handling', () => {
  it('returns a failed result when the adapter errors during run()', async () => {
    const registry = new ToolRegistry()
    const executor = new ToolExecutor(registry)
    const agent = new Agent(
      {
        name: 'broken-agent',
        model: 'mock-model',
        provider: 'openai',
      },
      registry,
      executor,
    )

    const result = await agent.run('hello')

    expect(result.success).toBe(false)
    expect(result.output).toBe('boom')
    expect(result.tokenUsage).toEqual({ input_tokens: 0, output_tokens: 0 })
  })
})
