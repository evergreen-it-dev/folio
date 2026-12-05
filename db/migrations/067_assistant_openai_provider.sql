-- OpenAI-compatible provider ("openai": OpenRouter, Ollama, vLLM, LM Studio, api.openai.com ...).
-- The credential row carries its endpoint in `config`: { "baseUrl": string, "models": string[] }.
-- The secret may be an empty string (a local server without a key). No rows are touched.
ALTER TABLE assistant_provider_credentials DROP CONSTRAINT IF EXISTS assistant_provider_credentials_provider_check;
ALTER TABLE assistant_provider_credentials
  ADD CONSTRAINT assistant_provider_credentials_provider_check
  CHECK (provider IN ('minimax', 'anthropic', 'codex', 'openai'));
ALTER TABLE assistant_provider_credentials ADD COLUMN IF NOT EXISTS config jsonb;
