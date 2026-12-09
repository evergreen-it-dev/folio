-- Add Spanish, Brazilian Portuguese and French without changing existing language choices or the column default.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_lang_check;
ALTER TABLE users ADD CONSTRAINT users_lang_check CHECK (lang IN ('uk', 'en', 'ko', 'ja', 'es', 'pt', 'fr'));
