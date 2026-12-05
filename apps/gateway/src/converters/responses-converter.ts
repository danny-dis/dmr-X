import { randomUUID } from 'node:crypto';

/** Deliberately stateless, text/function-only Responses subset. */
export type ResponsesRequest = Record<string, any> & { model: string; input: string | any[] };
export class ResponsesValidationError extends Error {
  readonly statusCode = 400;
}
function invalid(message: string): never { throw new ResponsesValidationError(message); }
function record(value: any): value is Record<string, any> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function textContent(value: any): any {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return invalid('Message content must be text or text parts');
  return value.map(part => {
    if (!record(part) || !['input_text', 'output_text', 'text'].includes(part.type) || typeof part.text !== 'string') return invalid('Only text content parts are supported');
    return { type: 'text', text: part.text };
  });
}
export function convertResponsesRequestToChat(value: unknown): Record<string, any> {
  if (!record(value)) return invalid('Request must be an object');
  const body = value as ResponsesRequest;
  const allowed = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'temperature', 'top_p', 'max_output_tokens', 'stream', 'store', 'background', 'parallel_tool_calls', 'metadata', 'user', 'include', 'truncation']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) invalid(`Unsupported Responses option: ${key}; supply complete stateless input instead`);
  if (body.store !== undefined && body.store !== false) invalid('Response storage is unsupported; use store:false');
  if (body.background !== undefined && body.background !== false) invalid('Background responses are unsupported');
  if (body.truncation !== undefined && body.truncation !== 'disabled') invalid('Automatic truncation is unsupported');
  if (body.include !== undefined && (!Array.isArray(body.include) || body.include.length)) invalid('Additional include fields are unsupported');
  if (typeof body.model !== 'string' || !body.model.trim()) invalid('model must be a nonempty string');
  for (const key of ['stream', 'parallel_tool_calls']) if (body[key] !== undefined && typeof body[key] !== 'boolean') invalid(`${key} must be boolean`);
  for (const key of ['temperature', 'top_p', 'max_output_tokens']) if (body[key] !== undefined && (typeof body[key] !== 'number' || !Number.isFinite(body[key]))) invalid(`${key} must be a finite number`);
  if (body.max_output_tokens !== undefined && (!Number.isInteger(body.max_output_tokens) || body.max_output_tokens <= 0)) invalid('max_output_tokens must be a positive integer');
  if (body.temperature !== undefined && (body.temperature < 0 || body.temperature > 2)) invalid('temperature must be between 0 and 2');
  if (body.top_p !== undefined && (body.top_p < 0 || body.top_p > 1)) invalid('top_p must be between 0 and 1');
  if (body.instructions !== undefined && typeof body.instructions !== 'string') invalid('instructions must be text');
  const messages: any[] = [];
  if (body.instructions !== undefined) messages.push({ role: 'system', content: body.instructions });
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input) || !input.length) invalid('input must be text or a nonempty item array');
  for (const item of input) {
    if (!record(item)) invalid('Input items must be objects');
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string' || !item.name || typeof item.arguments !== 'string') invalid('function_call requires call_id, name and string arguments');
      const previous = messages.at(-1);
      const assistant = previous?.role === 'assistant' ? previous : { role: 'assistant', content: null };
      if (assistant !== previous) messages.push(assistant);
      (assistant.tool_calls ??= []).push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    } else if (item.type === 'function_call_output') {
      if (typeof item.call_id !== 'string' || !item.call_id || typeof item.output !== 'string') invalid('function_call_output requires call_id and text output');
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
    } else {
      if (item.type !== undefined && item.type !== 'message') invalid(`Unsupported input item: ${item.type}`);
      if (!['system', 'developer', 'user', 'assistant'].includes(item.role)) invalid('Unsupported message role');
      messages.push({ role: item.role === 'developer' ? 'system' : item.role, content: textContent(item.content) });
    }
  }
  const chat: Record<string, any> = { model: body.model, messages, stream: body.stream ?? false };
  for (const key of ['temperature', 'top_p', 'parallel_tool_calls', 'metadata', 'user']) if (body[key] !== undefined) chat[key] = body[key];
  if (body.max_output_tokens !== undefined) chat.max_tokens = body.max_output_tokens;
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) invalid('tools must be an array');
    chat.tools = body.tools.map(tool => {
      if (!record(tool) || tool.type !== 'function' || typeof tool.name !== 'string' || !tool.name) invalid('Only named function tools are supported');
      for (const key of Object.keys(tool)) if (!['type', 'name', 'description', 'parameters', 'strict'].includes(key)) invalid(`Unsupported function tool option: ${key}`);
      if (tool.parameters !== undefined && !record(tool.parameters)) invalid('Function parameters must be an object');
      if (tool.description !== undefined && typeof tool.description !== 'string') invalid('Function description must be text');
      if (tool.strict !== undefined && typeof tool.strict !== 'boolean') invalid('Function strict must be boolean');
      const { type: _type, ...definition } = tool;
      return { type: 'function', function: definition };
    });
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (['auto', 'none', 'required'].includes(choice)) chat.tool_choice = choice;
    else if (record(choice) && choice.type === 'function' && typeof choice.name === 'string' && choice.name) chat.tool_choice = { type: 'function', function: { name: choice.name } };
    else invalid('Unsupported tool_choice');
  }
  if (chat.stream) chat.stream_options = { include_usage: true };
  return chat;
}
function responseUsage(usage: any): any {
  if (!usage) return null;
  return { input_tokens: usage.prompt_tokens ?? 0, input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 }, output_tokens: usage.completion_tokens ?? 0, output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 }, total_tokens: usage.total_tokens ?? ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)) };
}
function terminalStatus(reason: string): { status: string; incomplete_details: any } {
  if (reason === 'stop' || reason === 'tool_calls') return { status: 'completed', incomplete_details: null };
  if (reason === 'length' || reason === 'content_filter') return { status: 'incomplete', incomplete_details: { reason: reason === 'length' ? 'max_output_tokens' : 'content_filter' } };
  throw new Error(`Unsupported canonical finish reason: ${reason}`);
}
export function createResponsesEnvelope(body: ResponsesRequest): any {
  return { id: `resp_${randomUUID().replace(/-/g, '')}`, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'in_progress', error: null, incomplete_details: null, instructions: body.instructions ?? null, model: body.model, output: [], usage: null, tools: body.tools ?? [], tool_choice: body.tool_choice ?? 'auto', parallel_tool_calls: body.parallel_tool_calls ?? true, metadata: body.metadata ?? {}, store: false };
}
export function convertChatResponseToResponses(chat: any, body: ResponsesRequest): any {
  if (chat.error) throw new Error(chat.error.message ?? 'Canonical request failed');
  if (!Array.isArray(chat.choices) || chat.choices.length !== 1 || !chat.choices[0].message) throw new Error('Invalid canonical completion');
  const choice = chat.choices[0]; const response = createResponsesEnvelope(body);
  Object.assign(response, terminalStatus(choice.finish_reason)); response.model = chat.model ?? body.model; response.usage = responseUsage(chat.usage);
  const message = choice.message;
  if (message.refusal || (message.content !== null && message.content !== undefined && typeof message.content !== 'string')) throw new Error('Unsupported canonical output');
  if (message.content) response.output.push({ id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', status: response.status, content: [{ type: 'output_text', text: message.content, annotations: [] }] });
  for (const tool of message.tool_calls ?? []) {
    if (!tool.id || tool.type !== 'function' || !tool.function?.name || typeof tool.function.arguments !== 'string') throw new Error('Invalid canonical tool call');
    response.output.push({ id: `fc_${randomUUID()}`, type: 'function_call', status: response.status, call_id: tool.id, name: tool.function.name, arguments: tool.function.arguments });
  }
  return response;
}
/** Stateful only within one stream; never stores conversation state. */
export class ResponsesStreamConverter {
  readonly response: any;
  private sequence = 0;
  private textItem: any;
  private calls = new Map<number, any>();
  private finishReason: string | undefined;
  private terminal = false;
  constructor(body: ResponsesRequest) { this.response = createResponsesEnvelope(body); }
  private event(type: string, fields: any = {}): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: this.sequence++, ...fields })}\n\n`;
  }
  start(): string[] { return [this.event('response.created', { response: this.response }), this.event('response.in_progress', { response: this.response })]; }
  consume(chunk: any): string[] {
    if (this.terminal) throw new Error('Data after terminal response');
    if (!record(chunk) || chunk.error) throw new Error(chunk?.error?.message ?? 'Invalid canonical chunk');
    const frames: string[] = [];
    if (chunk.model) this.response.model = chunk.model;
    if (chunk.usage) this.response.usage = responseUsage(chunk.usage);
    if (!Array.isArray(chunk.choices) || chunk.choices.length > 1) throw new Error('Expected single-choice canonical stream');
    for (const choice of chunk.choices) {
      if (choice.index !== undefined && choice.index !== 0) throw new Error('Unsupported choice index');
      const delta = choice.delta ?? {};
      if (delta.refusal || delta.function_call || delta.audio) throw new Error('Unsupported canonical output');
      if (delta.content !== undefined && delta.content !== null && typeof delta.content !== 'string') throw new Error('Unsupported content delta');
      if (this.finishReason && (delta.content || delta.tool_calls)) throw new Error('Output after finish reason');
      if (delta.content) {
        if (!this.textItem) {
          this.textItem = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', status: 'in_progress', content: [{ type: 'output_text', text: '', annotations: [] }] };
          this.response.output.push(this.textItem);
          const index = this.response.output.indexOf(this.textItem);
          frames.push(this.event('response.output_item.added', { output_index: index, item: this.textItem }), this.event('response.content_part.added', { item_id: this.textItem.id, output_index: index, content_index: 0, part: this.textItem.content[0] }));
        }
        this.textItem.content[0].text += delta.content;
        frames.push(this.event('response.output_text.delta', { item_id: this.textItem.id, output_index: this.response.output.indexOf(this.textItem), content_index: 0, delta: delta.content, logprobs: [] }));
      }
      if (delta.tool_calls !== undefined && !Array.isArray(delta.tool_calls)) throw new Error('Malformed tool deltas');
      for (const tool of delta.tool_calls ?? []) {
        if (!Number.isInteger(tool.index) || tool.index < 0 || (tool.type && tool.type !== 'function')) throw new Error('Invalid tool index/type');
        let item = this.calls.get(tool.index);
        if (!item) {
          item = { id: `fc_${randomUUID()}`, type: 'function_call', status: 'in_progress', call_id: tool.id ?? '', name: '', arguments: '' };
          this.calls.set(tool.index, item); this.response.output.push(item);
          if (tool.function?.name) item.name = tool.function.name;
          frames.push(this.event('response.output_item.added', { output_index: this.response.output.indexOf(item), item }));
        } else if (tool.function?.name) item.name += tool.function.name;
        if (tool.id) { if (item.call_id && item.call_id !== tool.id) throw new Error('Conflicting call id'); item.call_id = tool.id; }
        const args = tool.function?.arguments;
        if (args !== undefined && typeof args !== 'string') throw new Error('Tool arguments delta must be a string');
        if (args) { item.arguments += args; frames.push(this.event('response.function_call_arguments.delta', { item_id: item.id, output_index: this.response.output.indexOf(item), delta: args })); }
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        terminalStatus(choice.finish_reason);
        if (this.finishReason && this.finishReason !== choice.finish_reason) throw new Error('Conflicting finish reason');
        this.finishReason = choice.finish_reason;
      }
    }
    if (JSON.stringify(this.response).length > 8 * 1024 * 1024) throw new Error('Response exceeds bridge output limit');
    return frames;
  }
  done(): string[] {
    if (this.terminal || !this.finishReason) throw new Error('Canonical stream ended without finish reason');
    for (const item of this.calls.values()) if (!item.call_id || !item.name) throw new Error('Incomplete canonical tool identity');
    Object.assign(this.response, terminalStatus(this.finishReason));
    const frames: string[] = [];
    this.response.output.forEach((item: any, output_index: number) => {
      item.status = this.response.status;
      if (item.type === 'message') frames.push(this.event('response.output_text.done', { item_id: item.id, output_index, content_index: 0, text: item.content[0].text, logprobs: [] }), this.event('response.content_part.done', { item_id: item.id, output_index, content_index: 0, part: item.content[0] }));
      else frames.push(this.event('response.function_call_arguments.done', { item_id: item.id, output_index, arguments: item.arguments, name: item.name }));
      frames.push(this.event('response.output_item.done', { output_index, item }));
    });
    this.terminal = true;
    frames.push(this.event(`response.${this.response.status}`, { response: this.response }));
    return frames;
  }
  fail(error: unknown): string {
    this.terminal = true; this.response.status = 'failed';
    this.response.error = { code: 'canonical_stream_failed', message: error instanceof Error ? error.message : 'Canonical stream failed' };
    return this.event('response.failed', { response: this.response });
  }
}
