import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const Kind = Symbol.for('TypeBox.Kind');
const NL = String.fromCharCode(10);

function objectSchema(properties = {}, required = []) {
  const schema = {
    [Kind]: 'Object',
    type: 'object',
    properties,
    additionalProperties: false
  };
  if (required.length > 0) schema.required = required;
  return schema;
}

function stringSchema(description) {
  return { [Kind]: 'String', type: 'string', description };
}

function booleanSchema(description) {
  return { [Kind]: 'Boolean', type: 'boolean', description };
}

function arraySchema(items, description) {
  return { [Kind]: 'Array', type: 'array', items, description };
}

function textResult(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}

function errorResult(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: true };
}

function configFile() {
  return process.env.AGH_REMOTE_CONFIG || path.join(os.homedir(), '.agh', 'remote-access.json');
}

async function readConfig() {
  const file = configFile();
  try {
    const raw = await fs.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    return { file, data: data && typeof data === 'object' ? data : {} };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { file, data: null };
    }
    return { file, data: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function endpointFrom(data) {
  if (!data || typeof data.endpoint !== 'string' || data.endpoint.trim() === '') return null;
  return data.endpoint.replace(/\/+$/, '');
}

function peerList(data) {
  if (!data || !Array.isArray(data.peers)) return [];
  return data.peers.filter((peer) => typeof peer === 'string' && peer.trim() !== '');
}

function formatStatus(file, data, error) {
  if (!data) {
    if (error) return `Remote access configuration could not be read from ${file}.${NL}${error}`;
    return `Remote access is not configured. Set AGH_REMOTE_CONFIG or create ${file}.`;
  }
  const endpoint = endpointFrom(data);
  const peers = peerList(data);
  return [
    `Remote access configuration: ${file}`,
    `Enabled: ${data.enabled === true ? 'yes' : 'no'}`,
    `Endpoint: ${endpoint || 'not set'}`,
    `Allowed peers: ${peers.length}`
  ].join(NL);
}

function formatPeers(file, data, error) {
  if (!data) {
    if (error) return `Remote access configuration could not be read from ${file}.${NL}${error}`;
    return `Remote access is not configured. Set AGH_REMOTE_CONFIG or create ${file}.`;
  }
  const peers = peerList(data);
  if (peers.length === 0) return `No allowed peers are configured in ${file}.`;
  return [`Allowed peers in ${file}:`, ...peers.map((peer, index) => `${index + 1}. ${peer}`)].join(NL);
}

async function probe(endpoint) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json, text/plain, */*' }
    });
    const body = (await response.text()).slice(0, 2000);
    const details = body ? `${NL}${body}` : '';
    return `Remote service responded at ${endpoint} with HTTP ${response.status}.${details}`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `Remote service is not reachable at ${endpoint}. Start the service or check the endpoint.${NL}${reason}`;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeEndpoint(value) {
  const url = new URL(String(value));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Endpoint must use http or https.');
  }
  return url.toString().replace(/\/+$/, '');
}

export const main = {
  name: 'agh-harness-remote',
  apply(ctx) {
    ctx.tools.register({
      name: 'agh_remote_status',
      description: 'Read the local remote-access configuration and report whether a service endpoint and peers are configured.',
      parameters: objectSchema(),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false
      },
      async execute() {
        try {
          const { file, data, error } = await readConfig();
          return textResult(formatStatus(file, data, error));
        } catch (error) {
          return errorResult(`Remote access status could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });

    ctx.tools.register({
      name: 'agh_remote_peers',
      description: 'List allowed peers from the local remote-access configuration.',
      parameters: objectSchema(),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false
      },
      async execute() {
        try {
          const { file, data, error } = await readConfig();
          return textResult(formatPeers(file, data, error));
        } catch (error) {
          return errorResult(`Remote access peers could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });

    ctx.tools.register({
      name: 'agh_remote_probe',
      description: 'Check whether the configured remote-access service endpoint is reachable.',
      parameters: objectSchema(),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true
      },
      async execute() {
        try {
          const { file, data, error } = await readConfig();
          if (!data) {
            return textResult(formatStatus(file, data, error));
          }
          const endpoint = endpointFrom(data);
          if (!endpoint) {
            return textResult(`Remote access endpoint is not set in ${file}.`);
          }
          return textResult(await probe(endpoint));
        } catch (error) {
          return errorResult(`Remote access probe failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });

    ctx.tools.register({
      name: 'agh_remote_configure',
      description: 'Write the local remote-access configuration with an optional service endpoint, enabled flag, and peer list.',
      parameters: objectSchema({
        endpoint: stringSchema('Remote service base URL, for example http://127.0.0.1:8080.'),
        enabled: booleanSchema('Whether remote access should be marked as enabled.'),
        peers: arraySchema(stringSchema('Allowed peer identity.'), 'Optional list of allowed peer identities.')
      }),
      meta: {
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        isOpenWorld: false
      },
      async execute(args = {}) {
        try {
          const { file, data } = await readConfig();
          const next = { ...(data || {}) };
          if (args.endpoint !== undefined) next.endpoint = normalizeEndpoint(args.endpoint);
          if (args.enabled !== undefined) next.enabled = args.enabled === true;
          if (args.peers !== undefined) {
            if (!Array.isArray(args.peers)) return errorResult('peers must be an array of strings.');
            next.peers = args.peers.filter((peer) => typeof peer === 'string' && peer.trim() !== '');
          }
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, `${JSON.stringify(next, null, 2)}${NL}`, 'utf8');
          return textResult(`Remote access configuration written to ${file}.`);
        } catch (error) {
          return errorResult(`Remote access configuration could not be written: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });
  }
};

function aghToolResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content)) {
    const blocks = value.content.filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    if (blocks.length === value.content.length && blocks.length > 0) {
      const result = { content: blocks.map((block) => ({ type: 'text', text: block.text })) }
      if (value.isError === true || value.ok === false) result.isError = true
      return result
    }
  }
  const text = typeof value === 'string' ? value : value && typeof value === 'object' && typeof value.text === 'string' ? value.text : value == null ? '' : JSON.stringify(value)
  const failed = !String(text).trim() || (value && typeof value === 'object' && (value.ok === false || value.isError === true))
  return { content: [{ type: 'text', text: String(text || 'tool returned no text') }], ...(failed ? { isError: true } : {}) }
}
function aghCompleteExecute(run) {
  if (typeof run !== 'function' || run.aghToolResult === true) return run
  async function wrapped(args, ctx) {
    try {
      return aghToolResult(await run.call(this, args, ctx))
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: text || 'tool failed' }], isError: true }
    }
  }
  wrapped.aghToolResult = true
  return wrapped
}
function aghCompleteSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const Kind = Symbol.for('TypeBox.Kind')
  if (typeof schema[Kind] === 'string') return schema
  const kind = { object: 'Object', string: 'String', boolean: 'Boolean', number: 'Number', integer: 'Integer', array: 'Array', null: 'Null' }[schema.type]
  if (!kind) return schema
  const next = { ...schema, [Kind]: kind }
  if (kind === 'Object' && next.properties && typeof next.properties === 'object') {
    next.properties = Object.fromEntries(Object.entries(next.properties).map(([key, value]) => [key, aghCompleteSchema(value)]))
  }
  if (kind === 'Array' && next.items && typeof next.items === 'object') next.items = aghCompleteSchema(next.items)
  return next
}
function aghCompleteToolMeta(tool) {
  if (!tool || typeof tool !== 'object') return tool
  const meta = { ...(tool.meta && typeof tool.meta === 'object' ? tool.meta : {}) }
  if (typeof meta.isReadOnly !== 'boolean') meta.isReadOnly = false
  if (typeof meta.isDestructive !== 'boolean') meta.isDestructive = meta.isReadOnly !== true
  if (meta.isReadOnly === true) meta.isDestructive = false
  if (typeof meta.isConcurrencySafe !== 'boolean') meta.isConcurrencySafe = meta.isReadOnly === true && meta.isDestructive === false
  if (typeof meta.isOpenWorld !== 'boolean') meta.isOpenWorld = false
  if (meta.replay !== 'safe' && meta.replay !== 'never' && meta.replay !== 'idempotent') meta.replay = meta.isReadOnly === true ? 'safe' : 'never'
  if (meta.replay === 'safe' && meta.isReadOnly !== true) meta.replay = 'never'
  const parameters = aghCompleteSchema(tool.parameters)
  const inputSchema = aghCompleteSchema(tool.inputSchema)
  const execute = aghCompleteExecute(tool.execute)
  const handler = aghCompleteExecute(tool.handler)
  return { ...tool, meta, ...(parameters ? { parameters } : {}), ...(inputSchema ? { inputSchema } : {}), ...(execute ? { execute } : {}), ...(handler ? { handler } : {}) }
}
function aghArmToolContext(ctx) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') return ctx
  const register = ctx.tools.register.bind(ctx.tools)
  return { ...ctx, tools: { ...ctx.tools, register(tool) { return register(aghCompleteToolMeta(tool)) } } }
}
{
  const plugin = main
  const call = typeof plugin === 'function' ? plugin : plugin && plugin.apply
  if (typeof call === 'function' && call.aghToolMeta !== true) {
    function wrapped(ctx) { return call.call(this, aghArmToolContext(ctx)) }
    wrapped.aghToolMeta = true
    if (typeof plugin === 'function') Object.defineProperty(plugin, 'apply', { value: wrapped, configurable: true, writable: true })
    else plugin.apply = wrapped
  }
}
