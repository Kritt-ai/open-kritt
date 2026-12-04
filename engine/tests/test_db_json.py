from open_kritt_engine.db import _json


def test_json_parameter_escapes_nul_characters_rejected_by_postgres_jsonb():
    answer = {
        "explanation": "a body containing \x00 reaches the parser",
        "items": ["first\x00", {"nested\x00key": ("tuple\x00value",)}],
        "line": 42,
        "valid": True,
        "missing": None,
    }

    adapted = _json(answer)

    assert adapted.obj == {
        "explanation": "a body containing \\u0000 reaches the parser",
        "items": ["first\\u0000", {"nested\\u0000key": ["tuple\\u0000value"]}],
        "line": 42,
        "valid": True,
        "missing": None,
    }


def test_json_parameter_keeps_none_as_sql_null():
    assert _json(None) is None
