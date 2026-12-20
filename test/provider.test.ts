import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveProvider, ProviderError, requireOAuth } from '../src/provider.js';

test('smoke defaults to OAuth and never substitutes an API key or test model', () => {
  assert.equal(liveProvider({}).id, 'omega-cli:openai');
  for (const model of ['echo', 'scripted', 'openai:gpt-4o-mini', 'groq:', 'ollama:']) {
    assert.throws(() => liveProvider({ NIGHTSHIFT_MODEL: model }), ProviderError);
  }
});

test('CLI gate requires stored OpenAI OAuth and refuses gateway overrides', () => {
  const login = { vendor: 'openai', source: 'store', authMode: 'oauth' };
  assert.doesNotThrow(() => requireOAuth({ vendors: [login] }));
  for (const status of [
    { vendors: [] },
    { vendors: [{ ...login, authMode: 'apiKey' }] },
    { vendors: [{ ...login, source: 'env' }] },
    { vendors: [{ ...login, vendor: 'google' }] },
    { vendors: [login], oneKeyGateway: { configured: true } },
  ]) {
    assert.throws(() => requireOAuth(status), ProviderError);
  }
});

test('other providers require explicit selection and Groq requires its own key', () => {
  assert.equal(liveProvider({ NIGHTSHIFT_MODEL: 'ollama:qwen3' }).id, 'ollama:qwen3');
  assert.throws(() => liveProvider({ NIGHTSHIFT_MODEL: 'groq:openai/gpt-oss-20b' }), /GROQ_API_KEY/);
});
