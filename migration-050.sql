-- Retire the inaccessible ElevenLabs default voice 2DkHmQavK9V2UzTYrMYT and
-- replace it with the verified premade voice JBFqnCBsd6RMkjVDRZzb. Existing
-- custom tenant voices are preserved. MIZAN_VOICE_ID in Wrangler takes explicit
-- priority in runtime code; this migration repairs stored rows and SQLite
-- defaults/triggers so the database no longer reintroduces the invalid voice.
DROP TRIGGER IF EXISTS mizan_tenant_voice_default_006;
DROP TRIGGER IF EXISTS mizan_global_voice_default_006;

UPDATE tenant_voice_config
SET voice_id = 'JBFqnCBsd6RMkjVDRZzb', updated_at = unixepoch()
WHERE voice_id IN ('2DkHmQavK9V2UzTYrMYT','MX8opBj7bbi4G2cE9j2w','P2DK6Lg0vxyKGYj3QOik');

UPDATE global_voice_config
SET voice_id = 'JBFqnCBsd6RMkjVDRZzb', updated_at = unixepoch()
WHERE voice_id IN ('2DkHmQavK9V2UzTYrMYT','MX8opBj7bbi4G2cE9j2w','P2DK6Lg0vxyKGYj3QOik');

UPDATE _portal_assets
SET html = json_set(html, '$.voice_id', 'JBFqnCBsd6RMkjVDRZzb')
WHERE key = 'elevenlabs_config'
  AND json_valid(html)
  AND json_extract(html, '$.voice_id') IN ('2DkHmQavK9V2UzTYrMYT','MX8opBj7bbi4G2cE9j2w','P2DK6Lg0vxyKGYj3QOik');

CREATE TRIGGER IF NOT EXISTS mizan_tenant_voice_default_050
AFTER INSERT ON tenant_voice_config
WHEN NEW.voice_id IN ('2DkHmQavK9V2UzTYrMYT','MX8opBj7bbi4G2cE9j2w','P2DK6Lg0vxyKGYj3QOik')
BEGIN
  UPDATE tenant_voice_config SET voice_id='JBFqnCBsd6RMkjVDRZzb' WHERE tenant_slug=NEW.tenant_slug;
END;

CREATE TRIGGER IF NOT EXISTS mizan_global_voice_default_050
AFTER INSERT ON global_voice_config
WHEN NEW.voice_id IN ('2DkHmQavK9V2UzTYrMYT','MX8opBj7bbi4G2cE9j2w','P2DK6Lg0vxyKGYj3QOik')
BEGIN
  UPDATE global_voice_config SET voice_id='JBFqnCBsd6RMkjVDRZzb' WHERE id=NEW.id;
END;
