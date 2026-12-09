import io
import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from open_kritt_engine import harnesses, model_catalog
from open_kritt_engine.generation import generation_environment
from open_kritt_engine.harnesses import HarnessError, codex_exec_command
from open_kritt_engine.model_catalog import ModelCatalogError, ModelCatalogRefresher, fetch_orcarouter_models
from open_kritt_engine.provider_credentials import job_environment
from open_kritt_engine.workspace import prepare_job_workspace


def test_catalog_uses_authenticated_fixed_endpoint_and_filters_non_text(monkeypatch):
    payload = {
        "data": [
            {"id": "vendor/chat", "name": "Chat", "supported_endpoint_types": ["openai"]},
            {"id": "orcarouter/auto", "supported_endpoint_types": None},
            {"id": "vendor/image", "architecture": {"output_modalities": ["image"]}},
            {"id": "vendor/audio", "supported_endpoint_types": ["audio"]},
            {"id": "vendor/chat"},
            {"id": "bad\nmodel"},
        ]
    }

    def fetch(request, timeout):
        assert request.full_url == "https://api.orcarouter.ai/v1/models"
        assert request.get_header("Authorization") == "Bearer synthetic-orca"
        return io.BytesIO(json.dumps(payload).encode())

    monkeypatch.setattr(model_catalog, "urlopen", fetch)
    models, default = fetch_orcarouter_models("synthetic-orca", 3)
    assert [m["id"] for m in models] == ["vendor/chat", "orcarouter/auto"]
    assert default == "orcarouter/auto"
    assert models[0]["thinkingEfforts"] == ["default"]
    assert "synthetic-orca" not in json.dumps(models)


@pytest.mark.parametrize(
    "payload", [b"bad json", b'{"data":{}}', b'{"data":[]}', b"x" * (model_catalog.MAX_HTTP_CATALOG_BYTES + 1)]
)
def test_catalog_rejects_invalid_empty_or_oversized_response(monkeypatch, payload):
    monkeypatch.setattr(model_catalog, "urlopen", lambda *args, **kwargs: io.BytesIO(payload))
    with pytest.raises(ModelCatalogError):
        fetch_orcarouter_models("synthetic-orca", 3)


@pytest.mark.parametrize("allow_tools", [True, False])
def test_codex_uses_orca_provider_even_with_other_default(allow_tools):
    command = codex_exec_command(
        repo_dir="/repo",
        model="openai/test",
        schema_path="/schema",
        output_path="/output",
        model_provider="orcarouter",
        thinking_effort="default",
        allow_tools=allow_tools,
        codex_model_provider="openrouter",
    )
    assert 'model_provider="orcarouter"' in command
    assert 'model_providers.orcarouter.base_url="https://api.orcarouter.ai/v1"' in command
    assert 'model_providers.orcarouter.env_key="ORCAROUTER_API_KEY"' in command
    assert "--search" not in command
    assert "openai/test" in command


def test_claude_keeps_orca_model_and_overrides_foreign_auth(monkeypatch):
    monkeypatch.setenv("ENGINE_CLAUDE_AUTH_HOME", "/foreign-login")
    monkeypatch.setenv("ENGINE_CLAUDE_DOCKER_RUNNER", "0")
    env = harnesses._claude_env(
        {"ORCAROUTER_API_KEY": "orca-only", "ANTHROPIC_AUTH_TOKEN": "foreign", "ANTHROPIC_BASE_URL": "https://foreign"},
        "vendor/custom",
        "orcarouter",
    )
    assert env["ANTHROPIC_BASE_URL"] == "https://api.orcarouter.ai"
    assert env["ANTHROPIC_AUTH_TOKEN"] == "orca-only"
    assert env["ANTHROPIC_API_KEY"] == ""
    assert harnesses._claude_model_name("sonnet", env, "orcarouter") == "sonnet"
    assert harnesses._apply_claude_host_auth_home(env, "orcarouter") == env
    with pytest.raises(HarnessError, match="ORCAROUTER_API_KEY"):
        harnesses._claude_env({"OPENROUTER_API_KEY": "other"}, "vendor/custom", "orcarouter")


@pytest.mark.parametrize("harness", ["codex", "claude-code"])
def test_job_isolates_orca_credentials_and_homes(monkeypatch, tmp_path, harness):
    monkeypatch.setenv("OPEN_KRITT_PROVIDER_CREDENTIALS_PATH", str(tmp_path / "credentials/providers.json"))
    monkeypatch.setenv("ORCAROUTER_API_KEY", "orca-only")
    monkeypatch.setenv("OPENROUTER_API_KEY", "other-key")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "native-key")
    env = job_environment("orcarouter", harness)
    assert env["ORCAROUTER_API_KEY"] == "orca-only"
    assert "OPENROUTER_API_KEY" not in env
    assert "ANTHROPIC_API_KEY" not in env
    workspace = prepare_job_workspace(str(tmp_path / "data"), 301, harness_name=harness, model_provider="orcarouter")
    assert workspace.codex_source_home is None
    assert not (Path(workspace.env["HOME"]) / ".codex/auth.json").exists()
    assert not (Path(workspace.env["HOME"]) / ".claude/.credentials.json").exists()
    if harness == "codex":
        assert "ORCAROUTER_API_KEY" in (Path(workspace.env["CODEX_HOME"]) / "config.toml").read_text()


def test_refresher_sanitizes_orca_failures():
    db = Mock()
    db.connect.return_value.__enter__ = Mock(return_value=Mock())
    db.connect.return_value.__exit__ = Mock(return_value=False)
    refresher = ModelCatalogRefresher(
        db,
        env={"ORCAROUTER_API_KEY": "synthetic-orca"},
        fetch_orcarouter=Mock(side_effect=RuntimeError("synthetic-orca")),
    )
    assert refresher.refresh() == {"orcarouter": False}
    assert db.record_model_catalog_error.call_args.kwargs == {
        "provider": "orcarouter",
        "error": model_catalog.CATALOG_REFRESH_ERROR,
    }


def test_generation_uses_only_orca_key(tmp_path):
    env = generation_environment(
        "orcarouter",
        {
            "ORCAROUTER_API_KEY": "orca-only",
            "OPENROUTER_API_KEY": "other",
            "ANTHROPIC_API_KEY": "native",
            "OPEN_KRITT_PROVIDER_CREDENTIALS_PATH": str(tmp_path / "providers.json"),
        },
    )
    assert env == {"ORCAROUTER_API_KEY": "orca-only"}


@pytest.mark.parametrize("allow_tools", [True, False])
def test_claude_orca_structured_response_path(monkeypatch, tmp_path, allow_tools):
    from types import SimpleNamespace

    payload = harnesses._with_extractor_marker({"results": []})
    captured = {}

    def run(cmd, prompt, cwd, timeout, env=None):
        captured.update(command=cmd, env=env)
        return SimpleNamespace(
            stdout=json.dumps({"type": "result", "result": json.dumps(payload), "usage": {"input_tokens": 2}}),
            stderr="",
            returncode=0,
        )

    monkeypatch.setattr(harnesses, "_run_process", run)
    monkeypatch.setattr(harnesses, "_scan_docker_command", lambda cmd, *args, **kwargs: cmd)
    result = harnesses.ClaudeHarness(timeout_seconds=5, model_provider="orcarouter").run(
        prompt="dummy",
        schema={},
        repo_dir=str(tmp_path),
        model="vendor/custom",
        env={"HOME": str(tmp_path), "ORCAROUTER_API_KEY": "orca-synthetic"},
        allow_tools=allow_tools,
    )
    assert result.payload == payload
    assert captured["env"]["ANTHROPIC_BASE_URL"] == "https://api.orcarouter.ai"
    assert captured["env"]["ANTHROPIC_AUTH_TOKEN"] == "orca-synthetic"
    assert "orca-synthetic" not in " ".join(captured["command"])
    assert captured["command"][captured["command"].index("--output-format") + 1] == "json"
    assert captured["command"][captured["command"].index("--model") + 1] == "vendor/custom"
    if allow_tools:
        assert "--strict-mcp-config" in captured["command"]
        assert captured["command"][captured["command"].index("--setting-sources") + 1] == ""
    assert captured["command"][captured["command"].index("--max-budget-usd") + 1] == "0.50"
    tools = captured["command"][captured["command"].index("--tools") + 1]
    if allow_tools:
        assert tools == "Read,Glob,Grep"
        system_prompt = captured["command"][captured["command"].index("--append-system-prompt") + 1]
        assert "no more than 12 tool calls" in system_prompt
    else:
        assert tools == ""


def test_scan_container_inherits_orca_key_by_name_only(monkeypatch, tmp_path):
    data = tmp_path / "data"
    home = data / "home"
    repo = data / "workspace"
    home.mkdir(parents=True)
    repo.mkdir()
    monkeypatch.setenv("ENGINE_DATA_DIR", str(data))
    monkeypatch.setenv("ENGINE_DOCKER_DATA_DIR_HOST", str(tmp_path / "host-data"))
    monkeypatch.setattr(harnesses.shutil, "which", lambda _name: "/usr/bin/docker")
    command = harnesses._scan_docker_command(
        ["codex", "exec", "-"], str(repo), {"HOME": str(home), "ORCAROUTER_API_KEY": "synthetic-secret"}
    )
    assert "ORCAROUTER_API_KEY" in command
    assert command[command.index("ORCAROUTER_API_KEY") - 1] == "--env"
    assert "synthetic-secret" not in " ".join(command)
    assert "OPENROUTER_API_KEY" not in command
