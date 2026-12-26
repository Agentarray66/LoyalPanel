'use strict';

// Translation between Anthropic Messages API and the OpenAI Chat Completions
// endpoint exposed by the bundled llama-server. Only text/tool blocks are
// translated; Loyal is a text-only model, so image blocks are not forwarded.

const crypto = require('node:crypto');

function httpError(message, statusCode = 400, type = 'invalid_request_error') {
  return Object.assign(new Error(message), { statusCode, errorType: type });
}

function newId(prefix) {
  return prefix + crypto.randomBytes(12).toString('hex');
}

function textFromBlocks(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => {
    if (typeof b === 'string') return b;
    if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
    return '';
  }).join('');
}

function toolResultText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text') return b.text || '';
      if (b && b.type === 'image') return '[image omitted: Loyal is text-only]';
      return '';
    }).join('\n');
  }
  return JSON.stringify(content);
}

function anthropicToOpenAI(body, modelAlias) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError('请求体必须是 JSON 对象');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw httpError('messages 必须是非空数组');
  const messages = [];
  const system = textFromBlocks(body.system);
  if (system) messages.push({ role: 'system', content: system });

  for (const msg of body.messages) {
    if (!msg || !['user', 'assistant'].includes(msg.role)) throw httpError('messages.role 只支持 user 或 assistant');
    const role = msg.role;
    if (typeof msg.content === 'string') {
      messages.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) throw httpError('messages.content 必须是字符串或内容块数组');
    if (role === 'assistant') {
      const text = textFromBlocks(msg.content);
      const toolCalls = [];
      for (const block of msg.content) {
        if (block && block.type === 'tool_use') {
          if (!block.name) throw httpError('tool_use 缺少 name');
          toolCalls.push({
            id: block.id || newId('call_'), type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
          });
        }
      }
      if (toolCalls.length) messages.push({ role: 'assistant', content: text || null, tool_calls: toolCalls });
      else messages.push({ role: 'assistant', content: text });
      continue;
    }
    // User turn: tool_result blocks become OpenAI role=tool messages; any
    // accompanying text blocks stay in a user message after the tool results.
    const userText = [];
    for (const block of msg.content) {
      if (typeof block === 'string') { userText.push(block); continue; }
      if (!block) continue;
      if (block.type === 'tool_result') {
        if (!block.tool_use_id) throw httpError('tool_result 缺少 tool_use_id');
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: toolResultText(block.content) });
      } else if (block.type === 'text') {
        if (typeof block.text === 'string') userText.push(block.text);
      } else if (block.type === 'image') {
        userText.push('[image omitted: Loyal is text-only]');
      }
    }
    if (userText.length) messages.push({ role: 'user', content: userText.join('\n') });
  }

  const out = { model: modelAlias, messages };
  if (Number.isFinite(body.max_tokens) && body.max_tokens > 0) out.max_tokens = Math.floor(body.max_tokens);
  for (const key of ['temperature', 'top_p', 'top_k']) if (typeof body[key] === 'number') out[key] = body[key];
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences.filter((s) => typeof s === 'string');
  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = [];
    for (const tool of body.tools) {
      if (!tool || !tool.name) throw httpError('tools 中的每一项都需要 name');
      tools.push({
        type: 'function',
        function: { name: tool.name, description: tool.description || '', parameters: tool.input_schema || { type: 'object', properties: {} } },
      });
    }
    if (tools.length) out.tools = tools;
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } };
  }
  if (body.thinking && body.thinking.type === 'disabled') {
    out.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: false };
  } else if (body.chat_template_kwargs && typeof body.chat_template_kwargs === 'object') {
    out.chat_template_kwargs = body.chat_template_kwargs;
  }
  if (body.stream === true) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  return out;
}

function mapStopReason(reason, hasTools) {
  if (hasTools || reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'stop') return 'end_turn';
  return 'end_turn';
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

function normalizeToolCalls(toolCalls) {
  return (Array.isArray(toolCalls) ? toolCalls : []).map((tc) => ({
    id: tc.id || newId('toolu_'),
    name: tc.function?.name || tc.name || '',
    input: parseToolArguments(tc.function?.arguments ?? tc.input),
  }));
}

function openAIToAnthropic(data, model, makeId = newId) {
  if (!data || !Array.isArray(data.choices)) throw new Error('上游响应缺少 choices');
  const choice = data.choices[0] || {};
  const message = choice.message || {};
  const text = typeof message.content === 'string' ? message.content : textFromBlocks(message.content);
  const toolCalls = normalizeToolCalls(message.tool_calls);
  const content = [];
  if (text || toolCalls.length === 0) content.push({ type: 'text', text });
  for (const tc of toolCalls) {
    content.push({ type: 'tool_use', id: tc.id.startsWith('toolu_') ? tc.id : newId('toolu_'), name: tc.name, input: tc.input });
  }
  const usage = data.usage || {};
  return {
    id: makeId('msg_'), type: 'message', role: 'assistant', model,
    content,
    stop_reason: mapStopReason(choice.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: { input_tokens: Number(usage.prompt_tokens || 0), output_tokens: Number(usage.completion_tokens || 0) },
  };
}

function estimateInputTokens(openAIRequest) {
  let chars = 0;
  try { chars = JSON.stringify({ m: openAIRequest.messages, t: openAIRequest.tools || [] }).length; } catch { chars = 0; }
  return Math.max(1, Math.ceil(chars / 4));
}

function anthropicErrorBody(message, type = 'api_error') {
  return { type: 'error', error: { type, message } };
}

// Converts OpenAI streaming chunks into Anthropic Messages SSE events.
// `send(eventName, payload)` is supplied by the HTTP layer.
class AnthropicStreamSession {
  constructor({ model, inputTokens = 0, send, makeId = newId }) {
    this.model = model;
    this.inputTokens = inputTokens;
    this.send = send;
    this.makeId = makeId;
    this.messageId = makeId('msg_');
    this.started = false;
    this.finished = false;
    this.textIndex = null;
    this.textClosed = false;
    this.nextIndex = 0;
    this.tools = new Map();
    this.finishReason = null;
    this.usage = { prompt_tokens: inputTokens, completion_tokens: 0 };
    this.outputChars = 0;
  }

  _emit(type, payload) {
    this.send(type, { type, ...payload });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this._emit('message_start', {
      message: {
        id: this.messageId, type: 'message', role: 'assistant', model: this.model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: this.inputTokens, output_tokens: 0 },
      },
    });
  }

  _openText() {
    if (this.textIndex !== null) return;
    this.start();
    this.textIndex = this.nextIndex++;
    this.textClosed = false;
    this._emit('content_block_start', { index: this.textIndex, content_block: { type: 'text', text: '' } });
  }

  _closeText() {
    if (this.textIndex === null || this.textClosed) return;
    this.textClosed = true;
    this._emit('content_block_stop', { index: this.textIndex });
  }

  handleChunk(chunk) {
    if (this.finished || !chunk || typeof chunk !== 'object') return;
    this.start();
    if (chunk.usage && typeof chunk.usage === 'object') {
      if (Number.isFinite(chunk.usage.prompt_tokens)) this.usage.prompt_tokens = chunk.usage.prompt_tokens;
      if (Number.isFinite(chunk.usage.completion_tokens)) this.usage.completion_tokens = chunk.usage.completion_tokens;
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this._openText();
      this.outputChars += delta.content.length;
      this._emit('content_block_delta', { index: this.textIndex, delta: { type: 'text_delta', text: delta.content } });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const key = Number.isInteger(tc.index) ? tc.index : 0;
        if (!this.tools.has(key)) this.tools.set(key, { id: '', name: '', args: '' });
        const acc = this.tools.get(key);
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') { acc.args += tc.function.arguments; this.outputChars += tc.function.arguments.length; }
      }
    }
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.start();
    this._closeText();
    let hasContentBlock = this.textIndex !== null;
    const toolList = [...this.tools.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).filter((t) => t.name);
    for (const tool of toolList) {
      hasContentBlock = true;
      const index = this.nextIndex++;
      this._emit('content_block_start', { index, content_block: { type: 'tool_use', id: tool.id && tool.id.startsWith('toolu_') ? tool.id : this.makeId('toolu_'), name: tool.name, input: {} } });
      if (tool.args) this._emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: tool.args } });
      this._emit('content_block_stop', { index });
    }
    if (!hasContentBlock) {
      const index = this.nextIndex++;
      this._emit('content_block_start', { index, content_block: { type: 'text', text: '' } });
      this._emit('content_block_stop', { index });
    }
    const outputTokens = this.usage.completion_tokens || Math.max(1, Math.ceil(this.outputChars / 4));
    this._emit('message_delta', {
      delta: { stop_reason: mapStopReason(this.finishReason, toolList.length > 0), stop_sequence: null },
      usage: { output_tokens: outputTokens },
    });
    this._emit('message_stop', {});
  }

  fail(message) {
    if (this.finished) return;
    this.finished = true;
    this._emit('error', { error: { type: 'api_error', message } });
  }
}

module.exports = {
  anthropicToOpenAI, openAIToAnthropic, AnthropicStreamSession, anthropicErrorBody,
  mapStopReason, parseToolArguments, estimateInputTokens, textFromBlocks,
};
