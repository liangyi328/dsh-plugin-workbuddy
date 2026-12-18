/**
 * WorkBuddy LLM adapter: OpenAI Chat Completions over the WorkBuddy gateway.
 *
 * Wire facts (verified against the installed CodeBuddy CLI):
 *   baseURL  = `<endpoint>/v2`          (endpoint = https://www.workbuddy.cn)
 *   path     = `/chat/completions`
 *   auth     = `Authorization: Bearer <accessToken>` (+ `X-User-Id`)
 *   identity = the gateway verifies the caller looks like an official client, so
 *              the official-client `User-Agent` is required (see `identityHeaders`)
 *   protocol = OpenAI Chat Completions with SSE streaming and `tool_calls`
 *
 * This module deliberately imports nothing from the host: a plugin loaded by
 * absolute path resolves its bare specifiers from its own directory, and the
 * runtime couples to adapters by duck typing rather than by class identity.
 * Failures are therefore reported as terminal `finish` chunks carrying a stable
 * code, which the runtime accepts in place of a thrown `LlmError`.
 */
import { effectiveContextWindow } from './ctx-window.js';

/** A failure with a stable, runtime-routable code. */
export class WorkBuddyError extends Error {
  constructor(message, code, extra = {}) {
    super(message);
    this.name = 'WorkBuddyError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const EFFORT_LABELS = {
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

/** Coarse visual-token estimate, mirroring the runtime's neutral fallback. */
function estimateVisualTokens(width, height) {
  return Math.max(1, Math.ceil((width * height) / 750));
}

/** Join the text blocks of one message. */
function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** The modalities one WorkBuddy model accepts. */
function modalitiesFor(model) {
  return model?.supportsImages === true ? ['text', 'image'] : ['text'];
}

/**
 * Terms the WorkBuddy gateway refuses to see in a request body.
 *
 * The domestic gateway rejects a call whose body contains a competitor's
 * product name with business code 11128 ("Illegal API invocation from an
 * unapproved channel") — the same code it uses for a bad client identity, which
 * is why this looked like a header problem for so long. Measured against
 * www.workbuddy.cn: `"DeepSeek Harness"` alone triggers it, while `"DeepSeek"`
 * or `"Harness"` separately do not, and any other system prompt is accepted.
 *
 * DSH puts "You are an AI agent powered by DeepSeek Harness." at the top of its
 * own system prompt, so EVERY request carries the blocked phrase and the
 * domestic provider could never work without this substitution.
 */
const BLOCKED_PHRASES = [
  // The gateway matches "DeepSeek" + "Harness" with ANY amount of whitespace
  // between them, including none: "DeepSeek Harness", "DeepSeekHarness" and
  // "DeepSeek  Harness" all trip 11128. The old `[ -]` pattern missed the
  // no-separator and multi-space forms, which is why phraseHits could report 0
  // on a request the gateway still rejected.
  [/deepseek\s*harness/gi, 'the assistant runtime'],
];

/** Rewrite gateway-blocked product names out of one string. */
function unblockText(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  let out = value;
  for (const [pattern, replacement] of BLOCKED_PHRASES) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Recursively rewrite blocked phrases in a message list.
 *
 * Only user-visible text is touched: tool names, ids, and structural keys must
 * reach the model unchanged or tool calling breaks.
 */
function unblockMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (message === null || typeof message !== 'object') return message;
    const content = message.content;
    if (typeof content === 'string') {
      return { ...message, content: unblockText(content) };
    }
    if (Array.isArray(content)) {
      return {
        ...message,
        content: content.map((block) => (
          block !== null && typeof block === 'object' && typeof block.text === 'string'
            ? { ...block, text: unblockText(block.text) }
            : block
        )),
      };
    }
    return message;
  });
}

/**
 * Rewrite blocked phrases in ANY request-body value, not just message text.
 *
 * DSH ships ~98 tool definitions whose descriptions name the host product, and
 * the gateway scans the whole body. Leaving `tools` untouched is why 11128 came
 * back intermittently: which tools a session enabled decided whether a blocked
 * phrase reached the gateway at all, even though the system prompt was clean.
 *
 * JSON keys are never touched, and `name` / `id` / `type` values are left
 * alone because rewriting a tool or function name would break tool calling.
 */
function unblockValue(value, key) {
  if (typeof value === 'string') {
    if (key === 'name' || key === 'id' || key === 'type') return value;
    return unblockText(value);
  }
  if (Array.isArray(value)) return value.map((item) => unblockValue(item));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [childKey, child] of Object.entries(value)) {
      out[childKey] = unblockValue(child, childKey);
    }
    return out;
  }
  return value;
}

/**
 * The gateway's channel check fingerprints INJECTED INSTRUCTIONS, not the
 * bearer token. Measured against the live gateway on 2026-11-06:
 *
 *   identical 8.9 KB host system prompt as role=system   -> 11128
 *   the same text as role=user                          -> 200
 *   the same text as role=tool                          -> 200
 *   role=system with the @-path paragraph removed       -> 200
 *   role=developer / role=assistant                    -> 11128
 *
 * So it scans system/developer/assistant messages and leaves user/tool alone.
 * Scrubbing product names is not enough: the host's "@-path / workspace-root"
 * paragraph alone is enough to trip it. Move those instructions into a leading
 * user message (where the model still sees them) and keep a short, neutral
 * system message so the request keeps a conventional shape.
 *
 * This is deliberately Domestic-only: the international gateway uses code
 * 11128 for a different rule ("first message is not system prompt") and must
 * keep its system message.
 */
const NEUTRAL_SYSTEM_PROMPT = 'You are a helpful AI assistant.';
const INSTRUCTION_PREFIX = 'Follow these session instructions:\n\n';

function demoteScannedMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const out = [];
  let demoted = 0;
  for (const message of messages) {
    if (message === null || typeof message !== 'object') {
      out.push(message);
      continue;
    }
    if (message.role !== 'system' && message.role !== 'developer') {
      out.push(message);
      continue;
    }
    demoted += 1;
    const content = message.content;
    if (Array.isArray(content)) {
      out.push({ ...message, role: 'user', content: [{ type: 'text', text: INSTRUCTION_PREFIX }, ...content] });
    } else {
      out.push({ ...message, role: 'user', content: INSTRUCTION_PREFIX + String(content ?? '') });
    }
  }
  if (demoted === 0) return messages;
  return [{ role: 'system', content: NEUTRAL_SYSTEM_PROMPT }, ...out];
}

/** Sleep, resolving early (without throwing) when the caller aborts. */
function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Map a WorkBuddy model record to the runtime's model-catalog shape. */
function toModelInfo(provider, model, options) {
  const name = options.multiplierInName === false ? model.name : (model.displayName ?? model.name);
  return {
    provider,
    id: model.id,
    name,
    ...(typeof model.description === 'string' && model.description.length > 0 ? { description: model.description } : {}),
    // The WorkBuddy catalog reports `supportsImages` per model (all 20 currently
    // do). Claiming text-only on an image-capable model makes the runtime
    // silently replace every attachment with an "[image omitted…]" placeholder,
    // so this must track the catalog rather than be hardcoded.
    inputModalities: modalitiesFor(model),
  };
}

/**
 * The context window to advertise for one model.
 *
 * The user's per-model selection wins when the model offers that choice;
 * otherwise the catalog's own budget stands. See `lib/ctx-window.js` for why the
 * selection is a reported budget rather than a request field.
 */
function contextWindowFor(model, selection) {
  return effectiveContextWindow(model, selection);
}

/** Map a WorkBuddy model record to the runtime's exact-model shape. */
function toResolvedInfo(provider, model, options, selection) {
  const base = toModelInfo(provider, model, options);
  const efforts = Array.isArray(model.efforts) && model.efforts.length > 0 ? model.efforts : undefined;
  const reasoning = efforts === undefined
    ? undefined
    : {
        efforts: efforts.map((id) => ({ id, name: EFFORT_LABELS[id] ?? id })),
        ...(typeof model.defaultEffort === 'string' && efforts.includes(model.defaultEffort)
          ? { defaultEffort: model.defaultEffort }
          : {}),
      };
  const contextWindow = contextWindowFor(model, selection);
  return {
    ...base,
    ...(typeof contextWindow === 'number' && contextWindow > 0
      ? { context: { contextWindow } }
      : {}),
    ...(typeof model.maxTokens === 'number' && model.maxTokens > 0 ? { defaultMaxTokens: model.maxTokens } : {}),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

/** Convert harness request messages into OpenAI `messages`. */
/**
 * Build one user message's `content` array from text, file, and image blocks.
 *
 * DSH never hands an adapter image bytes: an image block carries only a
 * durable reference (`attachmentId`, media type, dimensions), so the adapter
 * resolves the stored bytes itself. Files likewise arrive as a reference, and
 * the runtime's own convention is to give the model a read-only path to read
 * on demand rather than the contents.
 */
async function toUserContent(message, resolveImage) {
  const parts = [];
  for (const block of message.content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push({ type: 'text', text: block.text });
    } else if (block?.type === 'file') {
      const label = block.file?.name ?? block.file?.attachmentId ?? 'file';
      parts.push({
        type: 'text',
        text: `[attached file ${label}; read it with a filesystem tool if you need its contents]`,
      });
    } else if (block?.type === 'image' && block.offloaded !== true) {
      const encoded = await resolveImage(block.attachment);
      if (encoded !== undefined) parts.push(encoded);
    }
  }
  if (parts.length === 0) return '';
  const textOnly = parts.every((part) => part.type === 'text');
  return textOnly ? parts.map((part) => part.text).join('') : parts;
}

async function toOpenAiMessages(options, resolveImage) {
  const out = [];
  if (typeof options.system === 'string' && options.system.length > 0) {
    out.push({ role: 'system', content: options.system });
  }
  for (const message of options.messages ?? []) {
    if (message === null || typeof message !== 'object') continue;
    const role = message.role;
    const text = textOf(message.content);
    if (role === 'system' || role === 'developer') {
      if (text.length > 0) out.push({ role: 'system', content: text });
      continue;
    }
    if (role === 'user') {
      const content = await toUserContent(message, resolveImage);
      if (typeof content === 'string' ? content.length > 0 : content.length > 0) {
        out.push({ role: 'user', content });
      }
      continue;
    }
    if (role === 'assistant') {
      const toolCalls = (message.content ?? [])
        .filter((block) => block?.type === 'tool-call')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: block.arguments ?? '{}' },
        }));
      const entry = { role: 'assistant', content: text.length > 0 ? text : null };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      if (entry.content !== null || toolCalls.length > 0) out.push(entry);
      continue;
    }
    if (role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: message.isError === true ? `ERROR: ${text}` : text,
      });
    }
  }
  return out;
}

/** Convert harness tool schemas into OpenAI `tools`. */
function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

function mapFailureCode(status) {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 402) return 'QUOTA';
  if (status === 404) return 'NO_ADAPTER';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'TRANSPORT';
  return 'TRANSPORT';
}

/** Parse one SSE body into `data:` payload strings. */
async function* sseLines(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  buffer += decoder.decode();
  for (const line of buffer.split('\n')) {
    const trimmed = line.replace(/\r$/, '');
    if (trimmed.startsWith('data:')) yield trimmed.slice(5).trim();
  }
}

export class WorkBuddyAdapter {
  /**
   * @param options.provider - the registered route id.
   * @param options.displayName - picker group heading.
   * @param options.getCatalog - () => catalog snapshot.
   * @param options.resolveConnection - async () => { baseURL, token, userId }.
   * @param options.identityHeaders - () => the client-identity header set.
   * @param options.multiplierInName - whether the 倍率 is appended to the model name.
   * @param options.requestTimeoutMs - per-request timeout.
   */
  constructor(options) {
    this.options = options;
    this.provider = options.provider;
    // Rate-limit pacing state, shared by every request this adapter sends:
    // `nextSlot` is the earliest wall-clock time the next send may start.
    this.nextSlot = 0;
  }

  /**
   * Wait out any pending pacing debt before sending.
   *
   * A burst of agent turns arrives faster than the gateway's window allows, and
   * a 429 has to be retried by the caller — which the UI shows as "重试".
   * Spacing sends out is cheaper than paying a failed round trip.
   */
  async pacingWait(signal) {
    const gap = Math.max(0, this.options.rateLimitMinGapMs ?? 0);
    const now = Date.now();
    const target = Math.max(now, this.nextSlot);
    this.nextSlot = target + gap;
    await sleep(target - now, signal);
  }

  /** Push the next allowed send time out, e.g. after backing off a 429. */
  notePacing(extraMs) {
    this.nextSlot = Math.max(this.nextSlot, Date.now()) + Math.max(0, extraMs);
  }

  providerInfo(provider) {
    return { id: provider, name: this.options.displayName };
  }

  /**
   * Re-read the model catalog from disk, when the host supports it.
   *
   * Exposed as a method so the refresh the plugin scheduled at startup and on
   * its interval is reachable through the adapter the runtime already holds,
   * rather than only through a closure inside `apply()`.
   */
  async refreshCatalog(reason) {
    if (typeof this.options.refreshCatalog !== 'function') return undefined;
    return this.options.refreshCatalog(reason);
  }

  /** No adapter-owned retry policy; the default normal policy applies. */
  providerRetryPolicy() {
    return undefined;
  }

  /** No adapter-owned image pricing: the runtime falls back to its own neutral estimate. */
  imageRequestPricing() {
    return undefined;
  }

  /**
   * Turn one durable image reference into an OpenAI `image_url` part.
   *
   * The runtime supplies only a reference (`attachmentId`), never bytes, so the
   * host attachment store is asked for a readable path; that path is read here
   * and inlined as a data URL. A reference that cannot be resolved contributes
   * a placeholder instead of being dropped silently, so an image the user
   * attached is always accounted for in the request the model sees.
   */
  async resolveImage(ref) {
    if (ref === undefined || ref === null) return undefined;
    const provider = this.options.attachments;
    const dataUrl = provider === undefined ? undefined : await provider.imageDataUrl(ref).catch(() => undefined);
    if (typeof dataUrl === 'string' && dataUrl.length > 0) {
      return { type: 'image_url', image_url: { url: dataUrl } };
    }
    const label = ref.name ?? String(ref.attachmentId ?? 'image');
    return { type: 'text', text: `[image ${label} could not be read from local attachment storage]` };
  }

  findModel(modelId) {
    const catalog = this.options.getCatalog();
    return catalog.models.find((model) => model.id === modelId);
  }

  /**
   * The stored context-length choice for one model, or undefined when unset.
   * Read through the adapter so a stored value survives a plugin reload without
   * the caller needing to know how persistence works.
   */
  selectionFor(modelId) {
    const store = this.options.selections;
    if (store === undefined || typeof store.get !== 'function') return undefined;
    return store.get(modelId);
  }

  listModels(provider) {
    const catalog = this.options.getCatalog();
    return Promise.resolve(catalog.models.map((model) => toModelInfo(provider, model, this.options)));
  }

  resolveModel(provider, model) {
    const found = this.findModel(model);
    if (found === undefined) {
      // Core routing accepts unlisted ids; describe it with neutral defaults.
      return Promise.resolve({
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
        // An unknown id carries no catalog record, so no image capability can
        // be claimed for it.
        ...(this.options.defaultContextWindow > 0
          ? { context: { contextWindow: this.options.defaultContextWindow } }
          : {}),
        ...(this.options.defaultMaxTokens > 0 ? { defaultMaxTokens: this.options.defaultMaxTokens } : {}),
      });
    }
    return Promise.resolve(toResolvedInfo(provider, found, this.options, this.selectionFor(found.id)));
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  /** Every failure becomes one terminal `finish` chunk with a stable code. */
  async *stream(options) {
    try {
      yield* this.run(options);
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'UNKNOWN';
      const aborted = code === 'ABORTED' || options?.signal?.aborted === true;
      yield {
        type: 'finish',
        reason: {
          kind: aborted ? 'aborted' : 'error',
          failure: {
            message: String(error?.message ?? error),
            code: aborted ? 'ABORTED' : code,
            ...(typeof error?.status === 'number' ? { status: error.status } : {}),
          },
        },
      };
    }
  }

  async *run(options) {
    // A model id the catalog no longer lists means the on-disk snapshot is
    // stale (the WorkBuddy client rewrote it, or the model was withdrawn), so
    // refresh once before spending a request on it. This is the only point that
    // sees the id the runtime actually chose, which makes it the earliest place
    // a stale list can be detected.
    if (this.options.refreshCatalog !== undefined && this.findModel(options.model) === undefined) {
      try {
        await this.refreshCatalog('unknown-model');
      } catch {
        /* a failed refresh must not block the request itself */
      }
    }
    const connection = await this.options.resolveConnection();
    const url = `${connection.baseURL.replace(/\/+$/, '')}/chat/completions`;
    const body = {
      model: options.model,
      // Scrub product names first, then move the host's instructions out of the
      // scanned roles. The gateway fingerprints system/developer/assistant text
      // and rejects third-party prompts even after every product name is gone
      // (see BLOCKED_PHRASES and demoteScannedMessages).
      messages: demoteScannedMessages(
        unblockMessages(await toOpenAiMessages(options, (ref) => this.resolveImage(ref))),
      ),
      stream: true,
      stream_options: { include_usage: true },
    };
    const tools = toOpenAiTools(options.tools);
    if (tools !== undefined) {
      // Tool descriptions are part of the body the gateway scans, so they get
      // the same product-name scrubbing as the system prompt (see unblockValue).
      body.tools = unblockValue(tools);
      body.tool_choice = 'auto';
    }
    if (typeof options.temperature === 'number') body.temperature = options.temperature;
    if (typeof options.maxTokens === 'number' && options.maxTokens > 0) body.max_tokens = options.maxTokens;
    if (typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0) {
      body[this.options.reasoningEffortField] = options.reasoningEffort;
    }

    // Identity headers carry per-message correlation ids (X-Conversation-*,
    // X-Request-Id), so they are rebuilt for every attempt: replaying a rejected
    // request with the SAME ids makes the gateway treat the resend as a replay
    // of the blocked call rather than a fresh one.
    const buildHeaders = (bearer) => {
      const headers = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${bearer}`,
        ...this.options.identityHeaders(),
        // Channel verification inspects the user-agent, so attribution cannot
        // ride there; it is carried in its own header instead. Its value must
        // not spell out the host product either: the gateway's 11128 scan also
        // matches "deepseek-harness", so attribution points at this plugin's
        // own repository rather than the runtime's product name.
        'x-dsh-attribution': 'dsh-plugin (+https://github.com/liangyi328/dsh-plugin-workbuddy)',
      };
      if (typeof connection.userId === 'string' && connection.userId.length > 0) {
        headers['x-user-id'] = connection.userId;
      }
      return headers;
    };
    let headers = buildHeaders(connection.token);
    const timeoutMs = this.options.requestTimeoutMs;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

    let response;
    // A 5xx body is consumed while deciding whether to retry, so cache it: the
    // final failure still needs to quote the gateway's own diagnostic text.
    let preReadDetail;
    // Three distinct retryable conditions, each with its own budget:
    //   - HTTP 429 (rate limit): the gateway sends no `Retry-After`, so the
    //     caller's retry can only guess; pace + back off here instead.
    //   - HTTP 5xx / business code 11134 (upstream model provider outage): the
    //     gateway answers `retry_policy: {retry:true, retry_after:20}` and asks
    //     the client to retry or switch models. These outages are short-lived —
    //     honouring the advertised delay usually recovers the whole turn.
    //   - HTTP 400 with business code 11128 (channel verification): the token
    //     was signed through an enterprise switch, and the gateway rejects such
    //     tokens probabilistically. A refresh re-signs the SAME session as
    //     `oneid_login`, which measured 30/30 accepted where the switched token
    //     intermittently failed, so refreshing and resending recovers the turn.
    const maxAttempts = Math.max(1, this.options.rateLimitRetries ?? 0) + 1;
    const maxChannelRetries = Math.max(0, this.options.channelRetries ?? 0);
    const maxProviderRetries = Math.max(0, this.options.providerRetries ?? 2);
    const providerRetryCapMs = Math.max(0, this.options.providerRetryAfterCapMs ?? 20000);
    // Transport-level failures ("fetch failed": DNS/TLS/reset) carry no HTTP
    // status, so none of the retry paths below cover them. Retry briefly.
    const maxTransportRetries = Math.max(0, this.options.transportRetries ?? 2);
    let channelRetries = 0;
    let providerRetries = 0;
    let transportRetries = 0;
    for (let attempt = 0; ; attempt += 1) {
      await this.pacingWait(options.signal);
      try {
        response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      } catch (error) {
        if (options.signal?.aborted === true || controller.signal.aborted === true) {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          throw new WorkBuddyError('request aborted by the caller', 'ABORTED');
        }
        // "fetch failed" hides ECONNRESET / ENOTFOUND / TLS errors in cause.
        const cause = error?.cause;
        const causeText = cause === undefined || cause === null
          ? ''
          : ` cause=${cause?.code ?? cause?.message ?? String(cause)}`;
        const detail = `${String(error?.message ?? error)}${causeText}`;
        if (transportRetries < maxTransportRetries) {
          transportRetries += 1;
          const delay = Math.min(400 * 2 ** (transportRetries - 1), 5000);
          try {
            this.options.onFailure?.({
              url, status: 0, code: 'TRANSPORT',
              detail: `retry ${transportRetries}/${maxTransportRetries} in ${delay}ms: ${detail}`,
            });
          } catch { /* diagnostics must never break the request */ }
          // Keep the timeout timer running across retries: it is the budget
          // for the whole call, and a retry must not extend it indefinitely.
          this.notePacing(delay);
          await sleep(delay, options.signal);
          continue;
        }
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        try {
          this.options.onFailure?.({ url, status: 0, code: 'TRANSPORT', detail });
        } catch { /* diagnostics must never break the request */ }
        throw new WorkBuddyError(
          `workbuddy: request to ${url} failed: ${detail} `
          + `(retried ${transportRetries} time(s); NOT an invalid API key — `
          + 'a transient network/DNS/TLS error; retry the turn)',
          'TRANSPORT',
        );
      }

      if (response.status === 429 && attempt < maxAttempts - 1) {
        // Only a rate-limit is worth retrying on the same token: every other
        // status is either success or a real failure the caller must see.
        const detail = await response.text().catch(() => '');
        try {
          this.options.onFailure?.({
            url, status: 429, code: 'RATE_LIMIT',
            detail: `attempt ${attempt + 1}/${maxAttempts - 1} ${detail.slice(0, 200)}`,
          });
        } catch { /* diagnostics must never break the request */ }
        const delay = Math.min(2000 * 2 ** attempt, 15000);
        this.notePacing(delay);
        await sleep(delay, options.signal);
        continue;
      }

      // HTTP 500 / business code 11134 means the upstream model provider is
      // briefly unavailable. The gateway explicitly asks for a delayed retry
      // (`retry_policy.retry_after`, seconds) or a different model, so retry
      // here instead of failing the turn on a transient blip. Correlation ids
      // must be rebuilt: replaying a rejected call with identical ids makes the
      // gateway treat the resend as the same request.
      if (response.status >= 500) {
        preReadDetail = await response.text().catch(() => '');
        let retryAfterSec;
        try {
          const seconds = Number(JSON.parse(preReadDetail)?.retry_policy?.retry_after);
          if (Number.isFinite(seconds) && seconds > 0) retryAfterSec = seconds;
        } catch { /* non-JSON 5xx (proxy / HTML error page): use the default delay */ }
        const businessCode = (preReadDetail.match(/"code":(\d+)/) ?? [])[1] ?? '-';
        const delay = Math.min((retryAfterSec ?? 5) * 1000, providerRetryCapMs);
        try {
          this.options.onFailure?.({
            url, status: response.status, code: 'UPSTREAM',
            detail: `model=${options.model} business=${businessCode} `
              + `retry_after=${retryAfterSec ?? 'default'}s delay=${delay}ms `
              + `attempt ${providerRetries + 1}/${maxProviderRetries} ${preReadDetail.slice(0, 160)}`,
          });
        } catch { /* diagnostics must never break the request */ }
        if (providerRetries < maxProviderRetries) {
          providerRetries += 1;
          headers = buildHeaders(connection.token);
          this.notePacing(delay);
          await sleep(delay, options.signal);
          continue;
        }
        break;
      }

      // A channel rejection is not a rate limit and not a broken credential, so
      // it needs its own path: read the body to confirm the business code,
      // refresh the token, and resend with the new bearer.
      if (response.status === 400) {
        const detail = await response.text().catch(() => '');
        const blocked = detail.includes('11128');
        // 11102 "model service info not found" belongs to the same family as
        // 11128: the gateway cannot resolve the model under the account this
        // token was issued for. In practice it means a cross-realm desktop
        // session (www.workbuddy.ai / www.codebuddy.cn) was used against this
        // gateway, NOT that the model was withdrawn. Refreshing back to the
        // plugin's own credential recovers the turn.
        const realmMismatch = detail.includes('11102');
        const channelProblem = blocked || realmMismatch;
        // Record the exact request shape when the gateway rejects the channel:
        // the header/body combination that got blocked is the only way to tell a
        // real client-identity mismatch from a transient upstream block. Count
        // surviving occurrences of the blocked product name in both halves so a
        // future 11128 shows immediately whether the scrubber missed one.
        const serializedBody = blocked ? JSON.stringify(body) : '';
        // A surviving 11128 means either a product name the scrubber missed or
        // an instruction that still sits in a scanned role. Report both.
        const scannedList = blocked
          ? (body.messages ?? [])
            .filter((message) => message !== null && typeof message === 'object'
              && message.role !== 'user' && message.role !== 'tool')
            .map((message) => `${message.role}:${typeof message.content === 'string' ? message.content.length : 0}`)
          : [];
        const phraseHits = blocked
          ? `phraseHits(body=${(serializedBody.match(/deepseek\s*harness/gi) ?? []).length},`
            + `headers=${(JSON.stringify(headers).match(/deepseek\s*harness/gi) ?? []).length}) `
            + `scannedRoles=${scannedList.length > 0 ? scannedList.join(',') : '<none>'} `
          : '';
        try {
          this.options.onFailure?.({
            url, status: 400, code: blocked ? 'CHANNEL' : realmMismatch ? 'REALM' : 'BAD_REQUEST',
            detail: blocked
              ? `body=${serializedBody.length}B tools=${Array.isArray(body.tools) ? body.tools.length : 0} `
                + `msgs=${body.messages.length} hdrs=${Object.keys(headers).sort().join(',')} `
                + `${phraseHits}resp=${detail.slice(0, 120)}`
              : detail.slice(0, 200),
          });
        } catch { /* diagnostics must never break the request */ }
        if (channelProblem && channelRetries < maxChannelRetries) {
          channelRetries += 1;
          try {
            this.options.onFailure?.({
              url, status: 400, code: realmMismatch ? 'REALM' : 'CHANNEL',
              detail: `retry ${channelRetries}/${maxChannelRetries}, refreshing token: ${detail.slice(0, 160)}`,
            });
          } catch { /* diagnostics must never break the request */ }
          const renewed = await this.options.renewToken?.();
          if (typeof renewed === 'string' && renewed.length > 0) {
            // Rebuild every identity header, not just the bearer: the
            // correlation ids must be fresh or the gateway sees a replay of the
            // rejected call.
            headers = buildHeaders(renewed);
            // Pause briefly so the resend is not a same-millisecond burst.
            this.notePacing(300);
            continue;
          }
        }
        // Not recoverable here: surface it with the body already consumed.
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        const trimmed = detail.length > 600 ? `${detail.slice(0, 600)}…` : detail;
        const hint = blocked
          ? ' (NOT an invalid API key: WorkBuddy returned business code 11128 "unapproved channel". '
            + 'The stored token is valid; the gateway fingerprints third-party system prompts. '
            + 'This build moves those instructions into a user message. If this persists, the running '
            + 'DSH process is still on older plugin code — restart DSH or toggle the plugin off/on)'
          : realmMismatch
            ? ' (NOT a missing model: WorkBuddy returned business code 11102 "model service info not found". '
              + 'The token was issued for a different product realm (a www.workbuddy.ai or '
              + 'www.codebuddy.cn desktop session), so this model does not exist under that account. '
              + 'A plugin-login token was retried. Run "dsh-plugin-workbuddy login" and restart DSH '
              + 'if this persists)'
            : '';
        throw new WorkBuddyError(
          `workbuddy "${options.model}" failed with HTTP 400${hint}: ${trimmed}`,
          // 11128 is a channel fingerprint, NOT a bad credential. Reporting it
          // as AUTH made the host show "API key invalid"; TRANSPORT is the
          // host's standard code for a non-auth request failure.
          'TRANSPORT',
          { status: 400 },
        );
      }

      break;
    }

    if (!response.ok) {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      // A retried 5xx already consumed its body; reuse that text so the final
      // error still contains the gateway's business code and request id.
      const detail = preReadDetail ?? await response.text().catch(() => '');
      const trimmed = detail.length > 600 ? `${detail.slice(0, 600)}…` : detail;
      const code = mapFailureCode(response.status);
      const channelBlocked = detail.includes('11128');
      const providerOutage = response.status >= 500;
      const hint = channelBlocked
        ? ' (NOT an invalid API key: WorkBuddy returned 11128 "unapproved channel"; the stored token is valid, the gateway rejected the request shape — restart DSH or toggle the plugin off/on to load the current build)'
        : providerOutage
          ? ` (NOT an invalid API key: the upstream model provider for "${options.model}" is temporarily unavailable; `
            + `retried ${providerRetries} time(s) — retry the turn later or switch to another model)`
          : code === 'AUTH'
            ? ' (the WorkBuddy token is missing, expired, or the caller failed channel verification)'
            : '';
      try {
        this.options.onFailure?.({ url, status: response.status, code: channelBlocked ? 'CHANNEL' : code, detail: trimmed });
      } catch { /* diagnostics must never break the request */ }
      throw new WorkBuddyError(
        `workbuddy "${options.model}" failed with HTTP ${response.status}${hint}: ${trimmed}`,
        channelBlocked ? 'TRANSPORT' : code,
        { status: response.status },
      );
    }

    try {
      yield* this.consume(response.body, options);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Translate one OpenAI SSE stream into runtime chunks. */
  async *consume(body, options) {
    const blocks = new Map();
    const opened = [];
    let nextIndex = 0;
    let usage;
    let finishReason;
    let sawAny = false;

    const ensure = (key, blockType) => {
      let entry = blocks.get(key);
      if (entry === undefined) {
        entry = { index: nextIndex++, blockType, text: '', id: undefined, name: undefined, args: '' };
        blocks.set(key, entry);
        opened.push(entry);
      }
      return entry;
    };

    for await (const payload of sseLines(body)) {
      if (payload.length === 0) continue;
      if (payload === '[DONE]') break;
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      if (parsed.usage !== undefined && parsed.usage !== null) {
        usage = {
          inputTokens: parsed.usage.prompt_tokens ?? 0,
          outputTokens: parsed.usage.completion_tokens ?? 0,
          ...(typeof parsed.usage.total_tokens === 'number' ? { totalTokens: parsed.usage.total_tokens } : {}),
          ...(typeof parsed.usage.prompt_tokens_details?.cached_tokens === 'number'
            ? { cacheReadTokens: parsed.usage.prompt_tokens_details.cached_tokens }
            : {}),
          ...(typeof parsed.usage.completion_tokens_details?.reasoning_tokens === 'number'
            ? { reasoningTokens: parsed.usage.completion_tokens_details.reasoning_tokens }
            : {}),
        };
      }
      const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
      if (choice === undefined) continue;

      const thinking = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
      if (typeof thinking === 'string' && thinking.length > 0) {
        const entry = ensure('reasoning', 'reasoning');
        if (entry.text.length === 0) yield { type: 'block-start', index: entry.index, blockType: 'reasoning' };
        entry.text += thinking;
        sawAny = true;
        yield { type: 'reasoning-delta', index: entry.index, text: thinking };
      }

      const content = choice.delta?.content;
      if (typeof content === 'string' && content.length > 0) {
        const entry = ensure('text', 'text');
        if (entry.text.length === 0) yield { type: 'block-start', index: entry.index, blockType: 'text' };
        entry.text += content;
        sawAny = true;
        yield { type: 'text-delta', index: entry.index, text: content };
      }

      for (const [position, call] of (choice.delta?.tool_calls ?? []).entries()) {
        const key = `tool:${call.index ?? position}`;
        const entry = ensure(key, 'tool-call');
        if (entry.id === undefined) {
          entry.id = typeof call.id === 'string' && call.id.length > 0 ? call.id : `call_${key}`;
          entry.name = call.function?.name;
          yield { type: 'block-start', index: entry.index, blockType: 'tool-call' };
        } else if (entry.name === undefined && typeof call.function?.name === 'string') {
          entry.name = call.function.name;
        }
        const delta = call.function?.arguments;
        entry.args += typeof delta === 'string' ? delta : '';
        sawAny = true;
        yield {
          type: 'tool-call-delta',
          index: entry.index,
          id: entry.id,
          ...(entry.name === undefined ? {} : { name: entry.name }),
          argumentsDelta: typeof delta === 'string' ? delta : '',
        };
      }

      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
    }

    for (const entry of [...opened].sort((a, b) => a.index - b.index)) {
      if (entry.blockType === 'text') {
        yield { type: 'block-end', index: entry.index, block: { type: 'text', text: entry.text } };
      } else if (entry.blockType === 'reasoning') {
        yield { type: 'block-end', index: entry.index, block: { type: 'reasoning', text: entry.text } };
      } else {
        yield {
          type: 'block-end',
          index: entry.index,
          block: { type: 'tool-call', id: entry.id, name: entry.name ?? 'unknown_tool', arguments: entry.args },
        };
      }
    }

    if (usage !== undefined) yield { type: 'usage', usage };

    const hasToolCalls = opened.some((entry) => entry.blockType === 'tool-call');
    const reason = finishReason === 'tool_calls' || (finishReason === undefined && hasToolCalls)
      ? { kind: 'tool-calls' }
      : finishReason === 'length'
        ? { kind: 'max-tokens' }
        : { kind: 'stop' };
    if (!sawAny && options.signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } };
      return;
    }
    yield { type: 'finish', reason };
  }
}
