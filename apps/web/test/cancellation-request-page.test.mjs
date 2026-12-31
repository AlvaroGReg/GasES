import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import { createElement, act } from 'react';
import { createServer } from 'vite';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
let server, Page, createRoot, dom, root, calls, statusCode;
const originalFetch = globalThis.fetch;

before(async () => {
  const initial = new JSDOM('<div></div>', { url: 'http://localhost/' });
  globalThis.window = initial.window;
  globalThis.document = initial.window.document;
  ({ createRoot } = await import('react-dom/client'));
  initial.window.close();
  server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
  ({ CancellationRequestPage: Page } = await server.ssrLoadModule('/src/pages/CancellationRequestPage.tsx'));
});

after(async () => server.close());

beforeEach(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  statusCode = 202;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { status: statusCode };
  };
  root = createRoot(document.querySelector('#root'));
  await act(async () => root.render(createElement(Page)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.fetch = originalFetch;
});

async function setEmail(value) {
  await act(async () => {
    const input = document.querySelector('#cancellation-request-email');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function submit() {
  await act(async () => document.querySelector('button[type=submit]').click());
}

test('posts normalized email and shows privacy-preserving generic success', async () => {
  await setEmail(' USER@example.com ');
  await submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://localhost:3000/subscriptions/cancellation-request');
  assert.deepEqual(JSON.parse(calls[0].options.body), { email: 'user@example.com' });
  assert.match(document.querySelector('[role=status]').textContent, /no confirma si existe una configuración/i);
  assert.match(document.querySelector('[role=status]').textContent, /deberás confirmar la cancelación/i);
});

test('validates input locally and displays a generic provider/service error', async () => {
  await setEmail('not an email');
  await submit();
  assert.equal(calls.length, 0);
  assert.ok(document.querySelector('[role=alert]'));
  await setEmail('user@example.com');
  statusCode = 503;
  await submit();
  assert.equal(calls.length, 1);
  assert.ok(document.querySelector('[role=alert]'));
});
