/* model.js -- the model: the one place the workspace asks it anything.
 *
 * The model is a cloud endpoint that speaks the OpenAI chat-completions dialect
 * (OpenRouter's free models by default). It is chosen in model.config.json, and
 * the API key lives only in the bridge's environment: this file asks the bridge
 * (`/api/model/chat`), and the bridge adds the key and forwards the call. So the
 * page never holds the key, and the CSP lets it connect to the bridge alone.
 *
 * Three questions are ever put to it: how does this brief decompose, what should
 * these arguments be, and -- in the repair loop -- what should happen next. The
 * first two go through `askModel`, so there is one address, one timeout and one
 * way a reply is parsed; the third is `chatWithTools`, which is the same address
 * and the same timeout with a tool list attached. A second copy of the client is
 * how the two paths drifted apart before.
 *
 * The model never gets the last word on structure. The brief is parsed first and
 * the model may only add sub-steps under its leaves, so a typed outline survives
 * by construction -- asking a model to hand back the whole outline was tried, and
 * a live model promoted typed children to siblings. The refined tree goes back
 * out as indented text through the same `parseBrief` as any brief, so it is held
 * to the same budgets and depth cap, and a resumed run rebuilds the same tree
 * from its record with no model at all.
 *
 * Loaded by index.html after bridge.js and before plan.js. Needs `Tornado` and
 * `bridgeFetch` (fix.js supplies its own `bridgeFetch`).
 */
'use strict';

/* The bridge route that forwards to the configured endpoint. A `model` of ''
   or null means "whatever model.config.json names". */
const MODEL_PATH = '/api/model/chat';
/* How long one answer may take. With a dozen turns of transcript to read, a
   model regularly needs more than half a minute -- 30s aborted the first live
   repair run mid-job -- so the default is three minutes. */
const MODEL_TIMEOUT = 180000;

/* How many sub-steps the model may add under one leaf, and how many leaves it
   is shown. The typed outline is the plan; the model only fills in what a leaf
   left implicit. */
const MODEL_SPLIT = 5;
const MODEL_LEAVES = 32;

const EXPAND_SCHEMA = {
  type: 'object',
  properties: {
    expand: {
      type: 'array',
      items: {
        type: 'object',
        properties: { index: { type: 'integer' }, steps: { type: 'array', items: { type: 'string' } } },
        required: ['index', 'steps']
      }
    }
  },
  required: ['expand']
};

const PROPOSE_SCHEMA = {
  type: 'object',
  properties: {
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: { index: { type: 'integer' }, args: { type: 'object' } },
        required: ['index', 'args']
      }
    }
  },
  required: ['steps']
};

/* One POST to the bridge's model route. Returns { status, ok, payload }.
   The deadline covers the body as well as the headers: a model can answer the
   headers at once and then take minutes over the reply itself. A Stop button's
   `signal` ends the wait too, and says 'stopped' rather than timing out. */
async function postModel(body, timeoutMs, signal) {
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : MODEL_TIMEOUT;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, limit);
  const forward = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forward, { once: true });
  }
  // the page and fix.js supply bridgeFetch (token and base added); a bare
  // context with only fetch is the test harness
  const send = typeof bridgeFetch === 'function'
    ? (path, init) => bridgeFetch(path, Object.assign({ timeout: limit + 5000 }, init))
    : fetch;
  try {
    const response = await send(MODEL_PATH, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: controller.signal
    });
    let payload = null;
    try { payload = await response.json(); } catch (error) {
      if (controller.signal.aborted) throw error;
      payload = null;
    }
    return { status: response.status, ok: response.ok, payload };
  } catch (error) {
    if (timedOut) throw new Error(`the model took longer than ${Math.round(limit / 1000)}s to answer`);
    if (signal && signal.aborted) throw new Error('stopped');
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', forward);
  }
}

function modelError(response) {
  const p = response.payload || {};
  const detail = (p.error && (p.error.message || p.error)) || '';
  return new Error('model HTTP ' + response.status + (detail ? ': ' + String(detail).slice(0, 300) : ''));
}

/* A reply's text as JSON. Free models often wrap it in a ``` fence or add a
   sentence around it, so the outermost {...} is taken when the whole is not JSON. */
function parseJsonReply(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(raw || '{}'); } catch (error) { /* fall through */ }
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(raw.slice(first, last + 1)); } catch (error) { /* fall through */ }
  }
  throw new Error('the model replied with something that is not JSON');
}

/* One question, one JSON answer. The reply is constrained by `schema` where the
   model supports structured output; one that refuses it with a 400 is asked for
   a plain JSON object, and then for nothing but the prompt's own instructions,
   rather than failing the build. Either way the caller validates the shape: a
   schema narrows a reply, it does not prove it. */
async function askModel(model, system, user, schema) {
  const formats = [];
  if (schema) formats.push({ type: 'json_schema', json_schema: { name: 'reply', strict: false, schema } });
  formats.push({ type: 'json_object' }, null);
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let response;
  for (const format of formats) {
    response = await postModel({ model: model || null, messages, ...(format ? { response_format: format } : {}) });
    if (response.status !== 400) break;
  }
  if (!response.ok) throw modelError(response);
  const choice = response.payload && Array.isArray(response.payload.choices) ? response.payload.choices[0] : null;
  return parseJsonReply(choice && choice.message ? choice.message.content : '');
}

/* The loop keeps its transcript in a dialect-free shape: an assistant turn
   carries `tool_calls: [{ function: { name, arguments } }]` with arguments as an
   object, and each result is `{ role: 'tool', tool_name, content }` in order.
   The OpenAI dialect wants ids tying each result to its call and arguments as a
   JSON string, so they are added here, in order, on the way out. */
function toOpenAiMessages(messages) {
  const pending = [];
  let next = 0;
  return messages.map(message => {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const calls = message.tool_calls.map(call => {
        const fn = (call && call.function) || {};
        const id = call.id || 'call_' + (next++);
        pending.push({ id, name: fn.name });
        return { id, type: 'function', function: {
          name: String(fn.name || ''),
          arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {})
        } };
      });
      return { role: 'assistant', content: message.content || null, tool_calls: calls };
    }
    if (message.role === 'tool') {
      const owner = pending.shift() || { id: 'call_' + (next++), name: message.tool_name };
      return { role: 'tool', tool_call_id: message.tool_call_id || owner.id, content: String(message.content || '') };
    }
    return { role: message.role, content: message.content };
  });
}

/* One turn of the repair loop: what should happen next, given everything that
   already happened. The reply is a tool call or a sentence, and both come back so
   the loop can decide -- this function does not choose, it only asks.

   No `response_format` here on purpose. A JSON schema and a tool call are two
   different constraints, and asking for both is how a model ends up answering in
   neither. Arguments arrive as a JSON string in this dialect (and as an object
   from some providers), so both are normalised before the loop sees them. */
async function chatWithTools(model, messages, tools, timeoutMs, signal) {
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : MODEL_TIMEOUT;
  // an abort says "This operation was aborted", which names nothing you can
  // act on, so postModel turns it into the deadline or 'stopped'
  const response = await postModel({ model: model || null, messages: toOpenAiMessages(messages), tools }, limit, signal);
  if (!response.ok) throw modelError(response);
  const choice = response.payload && Array.isArray(response.payload.choices) ? response.payload.choices[0] : null;
  const message = (choice && choice.message) || {};
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return {
    content: String(message.content || ''),
    toolCalls: calls
      .map(call => ({
        name: String((call && call.function && call.function.name) || ''),
        args: asArguments(call && call.function ? call.function.arguments : null)
      }))
      .filter(call => call.name)
  };
}

function asArguments(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return {}; }
  }
  return raw;
}

/* One model-written step as one clause. The outline grammar splits on `;`, `,`,
   `|` and on joining words, and a colon nests; the model does not know that, and
   "check the input and output values" must not come back as two siblings. So the
   model's text is flattened to the one clause it meant. Typed text never passes
   through here -- it was parsed already and stays exactly as written. */
function asOneClause(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/:/g, ' -')
    .replace(/\s*[;,|]\s*/g, ' ')
    .replace(/\s+(and then|then|and|next|plus)\s+/gi, ' & ')
    .replace(/^(and then|then|and|next|plus)\s+/i, '')
    .trim();
}

/* A tree back to the indented text a person would type. Parsing this gives the
   same tree back, which is what lets the record's brief rebuild the run with no
   model at all. */
function outlineFromTree(nodes, depth = 0, lines = []) {
  for (const node of nodes) {
    lines.push('  '.repeat(depth) + node.clause);
    outlineFromTree(node.children, depth + 1, lines);
  }
  return lines.join('\n');
}

/* The brief, refined by the model. The brief is parsed here first, so whatever
   structure you typed is the plan by construction: the model is shown only the
   leaves, and may only add sub-steps beneath one that clearly holds several
   actions. It can deepen the outline; it cannot flatten, reorder or reword it.
   Throws when the model had nothing to add, and the caller builds locally. */
async function decomposeBrief(text, model) {
  const tree = Tornado.parseBrief(text);
  const leaves = [];
  (function walk(nodes) {
    for (const node of nodes) node.children.length ? walk(node.children) : leaves.push(node);
  })(tree);
  const shown = leaves.slice(0, MODEL_LEAVES);
  const parsed = await askModel(model,
    'You refine a plan. You are shown its steps, numbered. For each step that clearly contains ' +
    `several distinct actions, list 2 to ${MODEL_SPLIT} concrete sub-steps in order. Leave simple steps out. ` +
    'Each sub-step is one short imperative action in plain words. Reply with JSON only: ' +
    '{"expand":[{"index":1,"steps":["..."]}]}.',
    shown.map((node, i) => `${i + 1}. ${node.clause}`).join('\n'), EXPAND_SCHEMA);
  let added = 0;
  for (const entry of Array.isArray(parsed && parsed.expand) ? parsed.expand : []) {
    const leaf = shown[Number(entry && entry.index) - 1];
    if (!leaf || leaf.children.length || !Array.isArray(entry.steps)) continue;
    const steps = entry.steps.map(asOneClause).filter(Boolean).slice(0, MODEL_SPLIT);
    if (steps.length < 2) continue;  // one sub-step is a rewording, not a split
    leaf.children = steps.map(clause => ({ clause, children: [] }));
    added += steps.length;
  }
  if (!added) throw new Error('the model had nothing to add');
  return outlineFromTree(tree);
}

/* Values for blank arguments. Only the reply is returned: deciding which values
   are allowed, and marking them as the model's rather than yours, is the plan's
   job, because the plan is what has to ask before running them. */
async function proposeArgs(model, steps) {
  const parsed = await askModel(model,
    'You fill in tool arguments. Reply with JSON only: {"steps":[{"index":0,"args":{...}}]}. ' +
    'Use absolute paths. Never invent an argument that is not in the schema. ' +
    'If you cannot know a value, omit that key.',
    JSON.stringify({ steps }), PROPOSE_SCHEMA);
  return Array.isArray(parsed && parsed.steps) ? parsed.steps : [];
}
