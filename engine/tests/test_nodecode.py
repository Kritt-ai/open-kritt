from __future__ import annotations

import io
import json
from unittest.mock import patch

from open_kritt_engine.generation import MODEL_PROVIDERS, MODEL_PROVIDER_HARNESSES, GENERATION_PROVIDER_ENV_KEYS
from open_kritt_engine.harnesses import NODECODE_CODEX_BASE_URL, _append_nodecode_codex_config
from open_kritt_engine.model_catalog import fetch_nodecode_models


class _FakeResponse:
    def __init__(self, payload: dict):
        self._buf = io.BytesIO(json.dumps(payload).encode("utf-8"))

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def test_nodecode_provider_constants():
    assert "nodecode" in MODEL_PROVIDERS
    assert MODEL_PROVIDER_HARNESSES["nodecode"] == frozenset({"codex"})
    assert GENERATION_PROVIDER_ENV_KEYS["nodecode"] == frozenset({"NODECODE_API_KEY"})


def test_append_nodecode_codex_config():
    cmd: list[str] = ["codex", "exec"]
    _append_nodecode_codex_config(cmd)
    joined = " ".join(cmd)
    assert f'model_providers.nodecode.base_url="{NODECODE_CODEX_BASE_URL}"' in joined
    assert 'model_providers.nodecode.env_key="NODECODE_API_KEY"' in joined
    assert 'model_providers.nodecode.wire_api="responses"' in joined
    assert 'web_search="disabled"' in joined


def test_fetch_nodecode_models_filters_image_and_defaults_cyber():
    payload = {
        "data": [
            {"id": "nodecode-cyber-v1", "name": "Cyber v1 (security model)", "kind": "chat"},
            {"id": "nodecode-image-v1", "name": "Image v1", "kind": "image"},
        ]
    }
    with patch("open_kritt_engine.model_catalog.urlopen", return_value=_FakeResponse(payload)):
        models, default_model = fetch_nodecode_models("sk-nc-test", 5.0)
    assert default_model == "nodecode-cyber-v1"
    assert [m["id"] for m in models] == ["nodecode-cyber-v1"]
