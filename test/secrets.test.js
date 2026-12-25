import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SUSPECT, leaks } from '../src/secrets.js';

// Keys are put together here, or scanners would take this file for a leak.
const body = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V2w3X4y5Z6a7B8c9D0e1F2g3H4';
const jwt = (role) => ['{"alg":"HS256"}', JSON.stringify({ iss: 'supabase', role })].map((p) => Buffer.from(p).toString('base64url')).join('.') + `.${body.slice(0, 43)}`;
const kinds = (...texts) => [...leaks(texts.map((text, n) => ({ text, at: `${n}.js` })).filter(({ text }) => new RegExp(SUSPECT).test(text))).keys()];

test('knows secret keys', () => {
  const secret = {
    'Anthropic key': `sk-ant-api03-${body}`,
    'OpenAI key': `sk-proj-${body}`,
    'OpenRouter key': `sk-or-v1-${'0123456789abcdef'.repeat(4)}`,
    'Groq key': `gsk_${body.slice(0, 52)}`,
    'Stripe secret key': `sk_live_${body.slice(0, 24)}`,
    'Supabase secret key': `sb_secret_${body.slice(0, 31)}`,
    'Supabase service_role key': jwt('service_role'),
    'GitHub token': `ghp_${body.slice(0, 36)}`,
    'Slack token': `xoxb-123456789012-${body.slice(0, 24)}`,
    'Telegram bot token': `1234567890:AA${body.slice(0, 33)}`,
    'private key': `-----BEGIN PRIVATE KEY-----\\n${body.slice(0, 64)}`,
  };
  for (const [kind, key] of Object.entries(secret)) assert.deepEqual(kinds(`const k="${key}";`), [kind]);
  assert.deepEqual(kinds(`sk-${body.slice(0, 20)}T3BlbkFJ${body.slice(0, 20)}`), ['OpenAI key']);
});

test('leaves public keys and examples alone', () => {
  for (const text of [`pk_live_${body.slice(0, 24)}`, `sb_publishable_${body.slice(0, 31)}`, jwt('anon'), `sk-ant-${'x'.repeat(40)}`, 'sk-proj-your-key-goes-here-1234',
    'class="disk-admin-a1b2c3d4e5f6g7h8i9j0k1"', '"-----BEGIN PRIVATE KEY-----\\n" + pem', `AIza${body.slice(0, 35)}`]) assert.deepEqual(kinds(text), [], text);
  assert.deepEqual(kinds(`AIza${body.slice(0, 35)}`, 'fetch("https://generativelanguage.googleapis.com/v1beta")'), ['Gemini key']); // the same look as a Maps key, but used for Gemini
});
