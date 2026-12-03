import { BRIDGE_CONNECT, BRIDGE_HELLO } from './apps';

/**
 * The bridge client an app imports from /apps/sdk.js. It is plain browser
 * JavaScript with no build step, so generated apps can use it as is:
 *
 *   import proofdeck from '/apps/sdk.js';
 *   const state = await proofdeck.getState();
 *   proofdeck.onEvent((event) => ...);
 *   proofdeck.onContext((context) => ...);   // e.g. the picked repo changed
 *   await proofdeck.storage.set('filters', { area: 'auth' });
 *   const res = await proofdeck.fetch('https://api.example.com/x');  // through the daemon
 *   const text = await proofdeck.claude.complete('Summarise: ...');
 *
 * It says hello to the hosting page and waits for a MessagePort; calls made
 * before the port arrives are queued, not lost.
 */
export const APP_SDK_SOURCE = `// proofdeck app bridge. Served by the proofdeck daemon; do not edit.
const HELLO = ${JSON.stringify(BRIDGE_HELLO)};
const CONNECT = ${JSON.stringify(BRIDGE_CONNECT)};
let port = null;
let nextId = 1;
const queue = [];
const pending = new Map();
const eventListeners = new Set();
const contextListeners = new Set();
let context = null;
let subscribed = false;

function send(message) {
  if (port) port.postMessage(message);
  else queue.push(message);
}

function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params: params ?? {} });
  });
}

function receive(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'response') {
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.ok) waiting.resolve(message.result);
    else waiting.reject(new Error(message.error));
  } else if (message.type === 'event') {
    for (const listener of eventListeners) listener(message.event);
  } else if (message.type === 'context') {
    context = message.context;
    for (const listener of contextListeners) listener(context);
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || port) return;
  if (!event.data || event.data.type !== CONNECT || !event.ports[0]) return;
  port = event.ports[0];
  port.onmessage = (message) => receive(message.data);
  for (const message of queue.splice(0)) port.postMessage(message);
});
window.parent.postMessage({ type: HELLO }, '*');

function decodeBase64(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return bytes;
}

/** A small Response-like object for a fetch made through the daemon. */
function response(raw) {
  const bytes = decodeBase64(raw.bodyBase64);
  const text = () => new TextDecoder().decode(bytes);
  return {
    url: raw.url,
    status: raw.status,
    statusText: raw.statusText,
    ok: raw.status >= 200 && raw.status < 300,
    headers: raw.headers,
    text: async () => text(),
    json: async () => JSON.parse(text()),
    arrayBuffer: async () => bytes.buffer,
  };
}

const proofdeck = {
  /** { appId, appName, version, repo, repos } */
  getContext: () => call('getContext'),
  /** The folded state: { tasks, changes, pullRequests, apps, lastSeq }. */
  getState: () => call('getState'),
  /** Review of a change: its files, areas, risk and what you have viewed. */
  getReview: (changeId) => call('getReview', { changeId }),
  /** The diff of one file of a change. */
  getDiff: (changeId, path) => call('getDiff', { changeId, path }),
  /** A file from a repository proofdeck knows. repo defaults to the picked one, ref to HEAD. */
  readFile: (path, options = {}) => call('readFile', { path, ...options }),
  /** Show a task ({ taskId }) or change ({ changeId }) in proofdeck. */
  open: (target) => call('open', target),
  /** Start an agent task. options.repo defaults to the picked repository. Resolves to { taskId }. */
  createTask: (prompt, options = {}) => call('createTask', { prompt, ...options }),
  /** Allow or deny an action an agent is waiting on. */
  decideApproval: (taskId, requestId, decision, note) =>
    call('decideApproval', { taskId, requestId, decision, ...(note ? { note } : {}) }),
  /** Send a message to a running agent. */
  sendMessage: (taskId, text) => call('sendMessage', { taskId, text }),
  /** This app's own storage, kept by proofdeck. Values are any JSON. */
  storage: {
    get: (key) => call('storage', { op: 'get', key }),
    set: (key, value) => call('storage', { op: 'set', key, value }),
    delete: (key) => call('storage', { op: 'delete', key }),
    keys: (prefix) => call('storage', { op: 'keys', ...(prefix ? { prefix } : {}) }),
  },
  /** Like fetch, but made by proofdeck's daemon, so hosts without CORS work. Text bodies only. */
  fetch: async (url, init = {}) =>
    response(await call('fetch', { url: String(url), method: init.method?.toUpperCase(), headers: init.headers, body: init.body })),
  /** A model, with no tools. */
  claude: {
    complete: async (prompt, options = {}) => (await call('complete', { prompt, ...options })).text,
  },
  /** Called with every new event. Returns a function that stops it. */
  onEvent(listener) {
    eventListeners.add(listener);
    if (!subscribed) {
      subscribed = true;
      void call('subscribe');
    }
    return () => {
      eventListeners.delete(listener);
      if (eventListeners.size === 0 && subscribed) {
        subscribed = false;
        void call('unsubscribe');
      }
    };
  },
  /** Called whenever the context changes, and once now if it is known. Returns a function that stops it. */
  onContext(listener) {
    contextListeners.add(listener);
    if (context) listener(context);
    return () => contextListeners.delete(listener);
  },
};

export default proofdeck;
export { proofdeck };
`;
