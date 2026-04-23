/**
 * @fileoverview Azure OpenAI adapter implementing {@link LLMAdapter}.
 *
 * This mirrors the OpenAI chat-completions adapter, but uses the SDK's
 * `AzureOpenAI` client so requests include Azure-specific auth and the
 * mandatory `api-version` query parameter.
 */

import { AzureOpenAI } from 'openai'
import type {
  ChatCompletionChunk,
} from 'openai/resources/chat/completions/index.js'

import type {
  ContentBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  LLMToolDef,
  StreamEvent,
  TextBlock,
  ToolUseBlock,
} from '../types.js'

import {
  buildOpenAITokenLimit,
  buildOpenAITemperature,
  toOpenAITool,
  fromOpenAICompletion,
  getCachedPromptTokens,
  normalizeFinishReason,
  buildOpenAIMessageList,
} from './openai-common.js'
import { extractToolCallsFromText } from '../tool/text-tool-extractor.js'

function normalizeAzureBaseURL(baseURL?: string): string | undefined {
  if (!baseURL) return undefined

  const trimmed = baseURL.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/openai')) return trimmed
  return `${trimmed}/openai`
}

export class AzureOpenAIAdapter implements LLMAdapter {
  readonly name: string = 'azure'

  readonly #client: AzureOpenAI

  constructor(apiKey?: string, baseURL?: string) {
    const apiVersion = process.env['OPENAI_API_VERSION'] ?? process.env['AZURE_OPENAI_API_VERSION']
    const resolvedBaseURL = normalizeAzureBaseURL(
      baseURL
      ?? process.env['OPENAI_BASE_URL']
      ?? process.env['AZURE_OPENAI_ENDPOINT'],
    )

    this.#client = new AzureOpenAI({
      apiKey: apiKey ?? process.env['AZURE_OPENAI_API_KEY'],
      baseURL: resolvedBaseURL,
      apiVersion,
    })
  }

  async chat(messages: LLMMessage[], options: LLMChatOptions): Promise<LLMResponse> {
    const openAIMessages = buildOpenAIMessageList(messages, options.systemPrompt)

    const completion = await this.#client.chat.completions.create(
      {
        model: options.model,
        messages: openAIMessages,
        ...buildOpenAITokenLimit(options.model, options.maxTokens),
        ...buildOpenAITemperature(options.model, options.temperature),
        tools: options.tools ? options.tools.map(toOpenAITool) : undefined,
        stream: false,
      },
      {
        signal: options.abortSignal,
      },
    )

    const toolNames = options.tools?.map(t => t.name)
    return fromOpenAICompletion(completion, toolNames)
  }

  async *stream(
    messages: LLMMessage[],
    options: LLMStreamOptions,
  ): AsyncIterable<StreamEvent> {
    const openAIMessages = buildOpenAIMessageList(messages, options.systemPrompt)

    const streamResponse = await this.#client.chat.completions.create(
      {
        model: options.model,
        messages: openAIMessages,
        ...buildOpenAITokenLimit(options.model, options.maxTokens),
        ...buildOpenAITemperature(options.model, options.temperature),
        tools: options.tools ? options.tools.map(toOpenAITool) : undefined,
        stream: true,
        stream_options: { include_usage: true },
      },
      {
        signal: options.abortSignal,
      },
    )

    let completionId = ''
    let completionModel = ''
    let finalFinishReason: string = 'stop'
    let inputTokens = 0
    let outputTokens = 0
    let cachedInputTokens = 0

    const toolCallBuffers = new Map<
      number,
      { id: string; name: string; argsJson: string }
    >()

    let fullText = ''

    try {
      for await (const chunk of streamResponse) {
        completionId = chunk.id
        completionModel = chunk.model

        if (chunk.usage !== null && chunk.usage !== undefined) {
          inputTokens = chunk.usage.prompt_tokens
          outputTokens = chunk.usage.completion_tokens
          cachedInputTokens = getCachedPromptTokens(chunk.usage)
        }

        const choice: ChatCompletionChunk.Choice | undefined = chunk.choices[0]
        if (choice === undefined) continue

        const delta = choice.delta

        if (delta.content !== null && delta.content !== undefined) {
          fullText += delta.content
          yield { type: 'text', data: delta.content } satisfies StreamEvent
        }

        for (const toolCallDelta of delta.tool_calls ?? []) {
          const idx = toolCallDelta.index

          if (!toolCallBuffers.has(idx)) {
            toolCallBuffers.set(idx, {
              id: toolCallDelta.id ?? '',
              name: toolCallDelta.function?.name ?? '',
              argsJson: '',
            })
          }

          const buf = toolCallBuffers.get(idx)
          if (buf !== undefined) {
            if (toolCallDelta.id) buf.id = toolCallDelta.id
            if (toolCallDelta.function?.name) buf.name = toolCallDelta.function.name
            if (toolCallDelta.function?.arguments) {
              buf.argsJson += toolCallDelta.function.arguments
            }
          }
        }

        if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
          finalFinishReason = choice.finish_reason
        }
      }

      const finalToolUseBlocks: ToolUseBlock[] = []
      for (const buf of toolCallBuffers.values()) {
        let parsedInput: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(buf.argsJson)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedInput = parsed as Record<string, unknown>
          }
        } catch {
          // Malformed JSON: surface as an empty object.
        }

        const toolUseBlock: ToolUseBlock = {
          type: 'tool_use',
          id: buf.id,
          name: buf.name,
          input: parsedInput,
        }
        finalToolUseBlocks.push(toolUseBlock)
        yield { type: 'tool_use', data: toolUseBlock } satisfies StreamEvent
      }

      const doneContent: ContentBlock[] = []
      if (fullText.length > 0) {
        const textBlock: TextBlock = { type: 'text', text: fullText }
        doneContent.push(textBlock)
      }
      doneContent.push(...finalToolUseBlocks)

      if (finalToolUseBlocks.length === 0 && fullText.length > 0 && options.tools) {
        const toolNames = options.tools.map(t => t.name)
        const extracted = extractToolCallsFromText(fullText, toolNames)
        if (extracted.length > 0) {
          doneContent.push(...extracted)
          for (const block of extracted) {
            yield { type: 'tool_use', data: block } satisfies StreamEvent
          }
        }
      }

      const hasToolUseBlocks = doneContent.some(b => b.type === 'tool_use')
      const resolvedStopReason = hasToolUseBlocks && finalFinishReason === 'stop'
        ? 'tool_use'
        : normalizeFinishReason(finalFinishReason)

      const finalResponse: LLMResponse = {
        id: completionId,
        content: doneContent,
        model: completionModel,
        stop_reason: resolvedStopReason,
        usage: cachedInputTokens > 0
          ? { input_tokens: inputTokens, output_tokens: outputTokens, cached_input_tokens: cachedInputTokens }
          : { input_tokens: inputTokens, output_tokens: outputTokens },
      }

      yield { type: 'done', data: finalResponse } satisfies StreamEvent
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      yield { type: 'error', data: error } satisfies StreamEvent
    }
  }
}

export type {
  ContentBlock,
  LLMAdapter,
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMStreamOptions,
  LLMToolDef,
  StreamEvent,
}
