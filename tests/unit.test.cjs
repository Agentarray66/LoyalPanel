'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { KeyStore, maskKey, PREFIX } = require('../src/keys.cjs');
const { DEFAULT_CONFIG, validateConfig, applyPanelUpdate } = require('../src/config.cjs');
const { EngineManager } = require('../src/engine.cjs');
const {
  anthropicToOpenAI, openAIToAnthropic, AnthropicStreamSession, anthropicErrorBody, parseToolArguments,
} = require('../src/anthropic.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'loyal-panel-test-'));
}

test('key store: creates, masks, authenticates and persists keys', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'keys.json');
    const store = new KeyStore(file);
    assert.equal(store.keys.length, 1);
    const first = store.list()[0];
    assert.equal(first.name, 'default');
    const secret = store.reveal(first.id);
    assert.ok(secret.startsWith(PREFIX));
    assert.ok(secret.length > 40);
    assert.notEqual(first.masked, secret);
    assert.equal(first.masked.includes(secret.slice(20, 30)), false);
    assert.equal(store.authenticate(secret).id, first.id);
    assert.equal(store.authenticate(secret + 'x'), null);
    assert.equal(store.authenticate(''), null);
    assert.equal(store.authenticate(null), null);
    const second = store.create('automation-client');
    assert.notEqual(second.secret, secret);
    assert.equal(store.authenticate(second.secret).name, 'automation-client');
    store.flush();
    const reloaded = new KeyStore(file);
    assert.equal(reloaded.keys.length, 2);
    assert.equal(reloaded.authenticate(secret).name, 'default');
    assert.equal(reloaded.authenticate(second.secret).name, 'automation-client');
    const masked = reloaded.list();
    assert.ok(masked.every((k) => !('secret' in k)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('key store: rotation invalidates old secret and last key cannot be removed', () => {
  const dir = tempDir();
  try {
    const store = new KeyStore(path.join(dir, 'keys.json'));
    const first = store.keys[0];
    const oldSecret = first.secret;
    assert.throws(() => store.remove(first.id), (err) => err.code === 'last_key' && err.statusCode === 409);
    store.rotate(first.id);
    assert.notEqual(first.secret, oldSecret);
    assert.equal(store.authenticate(oldSecret), null);
    assert.equal(store.authenticate(first.secret).id, first.id);
    store.create('temp');
    store.remove(first.id);
    assert.equal(store.keys.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('key helpers: masking keeps only a short prefix and suffix', () => {
  const secret = PREFIX + 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
  const masked = maskKey(secret);
  assert.ok(masked.startsWith(PREFIX + 'abcd'));
  assert.ok(masked.endsWith('DEFG'));
  assert.ok(masked.includes('••••••••'));
  assert.ok(masked.length < secret.length);
});

test('config: panel updates are validated and bounds enforced', () => {
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  const next = applyPanelUpdate(base, { autoStartEngine: false, engine: { ctxSize: 16384, threads: 6, flashAttn: 'auto', cacheTypeK: 'q8_0', cacheTypeV: 'q8_0', temperature: 0.6, topP: 0.9, topK: 32, minP: 0.02, presencePenalty: 1.2, diskMode: true, sleepIdleSeconds: 45 } });
  assert.equal(next.engine.ctxSize, 16384);
  assert.equal(next.engine.threads, 6);
  assert.equal(next.engine.temperature, 0.6);
  assert.equal(next.engine.topP, 0.9);
  assert.equal(next.engine.topK, 32);
  assert.equal(next.engine.minP, 0.02);
  assert.equal(next.engine.presencePenalty, 1.2);
  assert.equal(next.engine.diskMode, true);
  assert.equal(next.engine.sleepIdleSeconds, 45);
  assert.equal(next.autoStartEngine, false);
  assert.equal(base.engine.ctxSize, 8192, 'original config must not be mutated');
  assert.equal(base.engine.diskMode, false, 'portable starter defaults keep optional disk mode off');
  assert.equal(base.autoStartEngine, false, 'starter defaults do not launch an unconfigured model');
  assert.equal(base.engine.temperature, 1.0, 'recommended sampling defaults must not be mutated');
  assert.equal(base.engine.topP, 0.95);
  assert.throws(() => applyPanelUpdate(base, { engine: { ctxSize: 10 } }), /ctxSize/);
  assert.throws(() => applyPanelUpdate(base, { engine: { flashAttn: 'maybe' } }), /flashAttn/);
  assert.throws(() => applyPanelUpdate(base, { engine: { temperature: -0.01 } }), /temperature/);
  assert.throws(() => applyPanelUpdate(base, { engine: { temperature: 2.01 } }), /temperature/);
  assert.throws(() => applyPanelUpdate(base, { engine: { topP: 0 } }), /topP/);
  assert.throws(() => applyPanelUpdate(base, { engine: { topP: 1.01 } }), /topP/);
  assert.throws(() => applyPanelUpdate(base, { engine: { topK: 1.5 } }), /topK/);
  assert.throws(() => applyPanelUpdate(base, { engine: { topK: 1001 } }), /topK/);
  assert.throws(() => applyPanelUpdate(base, { engine: { minP: '' } }), /minP/);
  assert.throws(() => applyPanelUpdate(base, { engine: { presencePenalty: -2.1 } }), /presencePenalty/);
  assert.throws(() => applyPanelUpdate(base, { engine: { presencePenalty: 2.1 } }), /presencePenalty/);
  assert.throws(() => applyPanelUpdate(base, { engine: { diskMode: 'yes' } }), /diskMode/);
  assert.throws(() => applyPanelUpdate(base, { engine: { sleepIdleSeconds: 4 } }), /sleepIdleSeconds/);
  assert.throws(() => applyPanelUpdate(base, { engine: { sleepIdleSeconds: 1.5 } }), /sleepIdleSeconds/);
  assert.throws(() => applyPanelUpdate(base, { autoStartEngine: 'yes' }), /autoStartEngine/);
  assert.throws(() => applyPanelUpdate(base, { panelPort: 1 }), /panelPort/);
  const bad = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  bad.apiPort = bad.panelPort;
  assert.throws(() => validateConfig(bad), /不能重复/);
});

test('engine arguments follow Loyal recommended sampling and configurable limits', () => {
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.engine.diskMode = false;
  const engine = new EngineManager({ getConfig: () => config, runtimeFile: 'unused', logsDir: 'unused', internalKey: 'internal-test-key' });
  const args = engine.buildArgs();
  const valueAfter = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(valueAfter('--model'), config.modelPath);
  assert.equal(valueAfter('--alias'), 'loyal');
  assert.equal(valueAfter('--host'), '127.0.0.1');
  assert.equal(valueAfter('--reasoning-format'), 'deepseek');
  assert.equal(valueAfter('--temp'), '1');
  assert.equal(valueAfter('--top-p'), '0.95');
  assert.equal(valueAfter('--top-k'), '20');
  assert.equal(valueAfter('--min-p'), '0');
  assert.equal(valueAfter('--presence-penalty'), '1.5');
  assert.equal(valueAfter('--api-key'), 'internal-test-key');
  assert.equal(args.includes('--jinja'), true);
  assert.equal(args.includes('--sleep-idle-seconds'), false, 'resident mode must not unload automatically');
  assert.equal(args.includes('--load-mode'), false);
  config.engine.ctxSize = 4096;
  const nextArgs = engine.buildArgs();
  assert.equal(nextArgs[nextArgs.indexOf('--ctx-size') + 1], '4096');
  config.engine.temperature = 0.6;
  config.engine.topP = 0.9;
  config.engine.topK = 32;
  config.engine.minP = 0.02;
  config.engine.presencePenalty = 1.2;
  const tuned = engine.buildArgs();
  const tunedValue = (flag) => tuned[tuned.indexOf(flag) + 1];
  assert.equal(tunedValue('--temp'), '0.6');
  assert.equal(tunedValue('--top-p'), '0.9');
  assert.equal(tunedValue('--top-k'), '32');
  assert.equal(tunedValue('--min-p'), '0.02');
  assert.equal(tunedValue('--presence-penalty'), '1.2');
  config.engine.temperature = 0;
  config.engine.topK = 0;
  const greedy = engine.buildArgs();
  assert.equal(greedy[greedy.indexOf('--temp') + 1], '0');
  assert.equal(greedy[greedy.indexOf('--top-k') + 1], '0');
  config.engine.diskMode = true;
  config.engine.sleepIdleSeconds = 300;
  const diskArgs = engine.buildArgs();
  assert.equal(diskArgs[diskArgs.indexOf('--load-mode') + 1], 'mmap');
  assert.equal(diskArgs[diskArgs.indexOf('--cache-ram') + 1], '0');
  assert.equal(diskArgs[diskArgs.indexOf('--sleep-idle-seconds') + 1], '300');
  config.engine.diskMode = false;
  const explicitResident = engine.buildArgs();
  assert.equal(explicitResident.includes('--sleep-idle-seconds'), false);
});

test('Anthropic request translation: system, text, tools and tool results', () => {
  const req = {
    model: 'claude-sonnet', max_tokens: 512, temperature: 0.3, top_p: 0.9, top_k: 20, stop_sequences: ['END'], stream: true,
    system: [{ type: 'text', text: '你是本地助手。' }],
    tools: [{ name: 'get_weather', description: '查询天气', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    tool_choice: { type: 'tool', name: 'get_weather' },
    messages: [
      { role: 'user', content: '里约天气？' },
      { role: 'assistant', content: [{ type: 'text', text: '我查一下。' }, { type: 'tool_use', id: 'call_abc', name: 'get_weather', input: { city: 'Rio' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_abc', content: [{ type: 'text', text: '29°C 晴' }] }, { type: 'text', text: '要带伞吗？' }] },
    ],
  };
  const out = anthropicToOpenAI(req, 'loyal');
  assert.equal(out.model, 'loyal');
  assert.deepEqual(out.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user']);
  assert.equal(out.messages[0].content, '你是本地助手。');
  assert.equal(out.messages[2].content, '我查一下。');
  assert.equal(out.messages[2].tool_calls[0].id, 'call_abc');
  assert.deepEqual(JSON.parse(out.messages[2].tool_calls[0].function.arguments), { city: 'Rio' });
  assert.equal(out.messages[3].tool_call_id, 'call_abc');
  assert.equal(out.messages[3].content, '29°C 晴');
  assert.equal(out.messages[4].content, '要带伞吗？');
  assert.equal(out.tools[0].type, 'function');
  assert.equal(out.tools[0].function.name, 'get_weather');
  assert.equal(out.tools[0].function.parameters.properties.city.type, 'string');
  assert.deepEqual(out.tool_choice, { type: 'function', function: { name: 'get_weather' } });
  assert.deepEqual(out.stop, ['END']);
  assert.equal(out.max_tokens, 512);
  assert.equal(out.temperature, 0.3);
  assert.equal(out.stream, true);
  assert.deepEqual(out.stream_options, { include_usage: true });
  assert.equal(out.chat_template_kwargs, undefined);
});

test('Anthropic request translation: tool_choice variants and thinking switch', () => {
  assert.equal(anthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], tool_choice: { type: 'auto' } }, 'loyal').tool_choice, 'auto');
  assert.equal(anthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], tool_choice: { type: 'any' } }, 'loyal').tool_choice, 'required');
  assert.equal(anthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], tool_choice: { type: 'none' } }, 'loyal').tool_choice, 'none');
  const noThink = anthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'disabled' } }, 'alias');
  assert.deepEqual(noThink.chat_template_kwargs, { enable_thinking: false });
  assert.throws(() => anthropicToOpenAI({ messages: [] }, 'loyal'), /非空数组/);
  assert.throws(() => anthropicToOpenAI({ messages: [{ role: 'system', content: 'x' }] }, 'loyal'), /user 或 assistant/);
  assert.deepEqual(parseToolArguments('not json'), {});
  assert.deepEqual(parseToolArguments('[1,2]'), { value: [1, 2] });
});

test('Anthropic response translation: text and tool calls', () => {
  const text = openAIToAnthropic({ choices: [{ message: { role: 'assistant', content: '你好，我是 Loyal。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 8 } }, 'loyal', (p) => p + 'fixed');
  assert.equal(text.type, 'message');
  assert.equal(text.role, 'assistant');
  assert.equal(text.id, 'msg_fixed');
  assert.deepEqual(text.content, [{ type: 'text', text: '你好，我是 Loyal。' }]);
  assert.equal(text.stop_reason, 'end_turn');
  assert.deepEqual(text.usage, { input_tokens: 12, output_tokens: 8 });
  const tool = openAIToAnthropic({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 20, completion_tokens: 9 },
  }, 'loyal', (p) => p + 'fixed');
  assert.equal(tool.stop_reason, 'tool_use');
  assert.equal(tool.content.length, 1);
  assert.equal(tool.content[0].type, 'tool_use');
  assert.equal(tool.content[0].name, 'get_weather');
  assert.deepEqual(tool.content[0].input, { city: 'Lisbon' });
  assert.match(tool.content[0].id, /^toolu_/);
  assert.equal(openAIToAnthropic({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }, 'loyal').stop_reason, 'max_tokens');
  assert.deepEqual(anthropicErrorBody('bad', 'invalid_request_error'), { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } });
});

function collectSession(options = {}) {
  const events = [];
  const session = new AnthropicStreamSession({ model: 'loyal', inputTokens: 10, send: (type, payload) => events.push({ type, payload }), makeId: (p) => p + 'fixed', ...options });
  return { events, session };
}

test('Anthropic streaming: text deltas produce valid Messages events', () => {
  const { events, session } = collectSession();
  session.start();
  session.handleChunk({ choices: [{ delta: { role: 'assistant', reasoning_content: 'secret reasoning' } }] });
  session.handleChunk({ choices: [{ delta: { content: '你好' } }] });
  session.handleChunk({ choices: [{ delta: { content: '，世界' }, finish_reason: 'stop' }] });
  session.handleChunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  session.finish();
  const types = events.map((e) => e.type);
  assert.deepEqual(types, ['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
  assert.equal(events[0].payload.message.id, 'msg_fixed');
  assert.equal(events[0].payload.message.role, 'assistant');
  assert.equal(events[2].payload.delta.text + events[3].payload.delta.text, '你好，世界');
  const delta = events.find((e) => e.type === 'message_delta').payload;
  assert.equal(delta.delta.stop_reason, 'end_turn');
  assert.equal(delta.usage.output_tokens, 5);
  assert.equal(JSON.stringify(events).includes('secret reasoning'), false, 'reasoning must not leak into assistant text');
});

test('Anthropic streaming: tool calls are emitted as input_json_delta blocks', () => {
  const { events, session } = collectSession();
  session.start();
  session.handleChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] } }] });
  session.handleChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Lisbon"}' } }, { index: 1, id: 'call_time', function: { name: 'get_time', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
  session.finish();
  const starts = events.filter((e) => e.type === 'content_block_start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].payload.content_block.type, 'tool_use');
  assert.equal(starts[0].payload.content_block.name, 'get_weather');
  assert.equal(starts[1].payload.content_block.name, 'get_time');
  const delta = events.find((e) => e.type === 'content_block_delta').payload;
  assert.equal(delta.delta.type, 'input_json_delta');
  assert.deepEqual(JSON.parse(delta.delta.partial_json), { city: 'Lisbon' });
  assert.deepEqual(events.filter((e) => e.type === 'content_block_stop').map((e) => e.payload.index), [0, 1]);
  assert.equal(events.find((e) => e.type === 'message_delta').payload.delta.stop_reason, 'tool_use');
});

test('Anthropic streaming: empty answer still yields a complete message', () => {
  const { events, session } = collectSession();
  session.start();
  session.handleChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
  session.finish();
  session.finish();
  assert.equal(events.filter((e) => e.type === 'message_stop').length, 1);
  assert.equal(events.filter((e) => e.type === 'content_block_start')[0].payload.content_block.type, 'text');
  assert.equal(events.find((e) => e.type === 'message_delta').payload.usage.output_tokens, 1);
});
