-- Allow OrcaRouter draft generation through its supported harnesses.
ALTER TABLE public.generations
    DROP CONSTRAINT IF EXISTS generations_model_provider_check;
ALTER TABLE public.generations
    ADD CONSTRAINT generations_model_provider_check
    CHECK (model_provider IN ('codex', 'claude', 'openrouter', 'xai', 'deepseek', 'orcarouter'));
ALTER TABLE public.generations
    DROP CONSTRAINT IF EXISTS generations_check;
ALTER TABLE public.generations
    ADD CONSTRAINT generations_check
    CHECK (
        (model_provider = 'codex' AND harness = 'codex') OR
        (model_provider = 'claude' AND harness = 'claude-code') OR
        model_provider = 'openrouter' OR
        (model_provider = 'xai' AND harness = 'grok-build') OR
        (model_provider = 'deepseek' AND harness = 'codex') OR
        (model_provider = 'orcarouter' AND harness IN ('codex', 'claude-code'))
    );
