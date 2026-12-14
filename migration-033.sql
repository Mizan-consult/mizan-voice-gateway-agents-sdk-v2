-- The LLM share of a turn's first-audio latency. Existing rows keep NULL:
-- unknown, never zero, so averages only use turns that reported it.
ALTER TABLE voice_audio_measurements ADD COLUMN llm_ms INTEGER;
