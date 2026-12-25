// Finds secret keys in what the browser received. Only keys that must never leave a server are listed:
// Firebase, Maps, Stripe pk_ and Supabase anon keys are meant to be public.
const kinds = {
  'Anthropic key': 'sk-ant-[\\w-]{20,}',
  'OpenAI key': 'sk-(?:(?:proj|svcacct|admin)-[\\w-]{20,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})',
  'OpenRouter key': 'sk-or-v1-[0-9a-f]{40,}',
  'Groq key': 'gsk_[A-Za-z0-9]{40,}',
  'Stripe secret key': '[sr]k_(?:live|test)_[A-Za-z0-9]{20,}',
  'Supabase secret key': 'sb_secret_[\\w-]{20,}',
  'GitHub token': '(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_\\w{60,})',
  'Slack token': 'xox[bp]-\\d+-[\\w-]{20,}',
  'Telegram bot token': '\\d{8,10}:AA[\\w-]{33}',
  'private key': '-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----(?:\\\\[nr])*[A-Za-z0-9+/]{40}',
};
const google = '(?:AIza[\\w-]{35}|AQ\\.[\\w-]{45,})', gemini = 'generativelanguage\\.googleapis\\.com'; // Maps and Firebase keys look the same as Gemini keys
const token = 'eyJ[\\w-]{10,}\\.(eyJ[\\w-]{10,})\\.[\\w-]{20,}';

const any = `(?:${[...Object.values(kinds), google, token].join('|')})`;
/** One expression that finds every line worth a look. */
export const SUSPECT = `(?:(?<![\\w-])${any}|${gemini})`;

const real = (key) => /\d/.test(key) && new Set(key).size > 12 && !/your|here|example/i.test(key); // not sk-ant-xxxxxxxx in an example

/** The kinds of secret keys in these texts, a list of { text, at }, with the places where each was found. Never returns a key. */
export function leaks(texts) {
  const found = new Map(), add = (kind, at) => found.set(kind, (found.get(kind) || new Set()).add(at));
  const each = (source, text) => [...text.matchAll(new RegExp(`(?<![\\w-])${source}`, 'g'))];
  const usesGemini = texts.some(({ text }) => new RegExp(gemini).test(text));
  for (const { text, at } of texts) {
    for (const [kind, source] of Object.entries(kinds)) if (each(source, text).some(([key]) => real(key))) add(kind, at);
    if (usesGemini && each(google, text).some(([key]) => real(key))) add('Gemini key', at);
    for (const [, body] of each(token, text)) {
      try { if (JSON.parse(Buffer.from(body, 'base64url')).role === 'service_role') add('Supabase service_role key', at); } catch { /* not a token */ }
    }
  }
  return found;
}
