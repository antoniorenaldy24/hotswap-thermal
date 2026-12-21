"""RFC 8785 JSON Canonicalization Scheme (JCS) matching `src/core/jcs.ts` byte-for-byte."""

from __future__ import annotations

import json
import math
from typing import Any


def _format_js_number(value: int | float) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if not math.isfinite(value):
        raise ValueError(f"RFC 8785 JCS forbids non-finite number: {value!r}")
    if value == 0.0:
        return "0"
    # Match ES2015 Number.prototype.toString / JSON.stringify for finite IEEE-754 floats
    if value.is_integer() and abs(value) < 1e21:
        return str(int(value))
    abs_val = abs(value)
    if 1e-6 <= abs_val < 1e21:
        # repr() in Python 3 produces the shortest round-trip decimal representation
        raw = repr(value)
        if "e" not in raw and "E" not in raw:
            if raw.endswith(".0"):
                return raw[:-2]
            return raw
        # Expand fixed-point for values in [1e-6, 1e21)
        sign = "-" if value < 0 else ""
        mantissa_str, exp_str = raw.lower().split("e")
        mantissa_str = mantissa_str.lstrip("-")
        exp = int(exp_str)
        digits = mantissa_str.replace(".", "")
        dot_pos = mantissa_str.find(".")
        if dot_pos == -1:
            int_len = len(mantissa_str)
        else:
            int_len = dot_pos
        new_pos = int_len + exp
        if new_pos <= 0:
            return f"{sign}0.{'0' * (-new_pos)}{digits}"
        if new_pos >= len(digits):
            return f"{sign}{digits}{'0' * (new_pos - len(digits))}"
        return f"{sign}{digits[:new_pos]}.{digits[new_pos:]}"
    # Scientific notation matching ECMAScript (`1e+21`, `1e-7`, no leading zero in exponent)
    raw = repr(value).lower()
    if "e" in raw:
        mant, exp_part = raw.split("e")
        exp_val = int(exp_part)
        if mant.endswith(".0"):
            mant = mant[:-2]
        exp_sign = "+" if exp_val >= 0 else "-"
        return f"{mant}e{exp_sign}{abs(exp_val)}"
    return raw


def _serialize_string(value: str) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _serialize_value(value: Any, ancestors: set[int]) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _format_js_number(value)
    if isinstance(value, str):
        return _serialize_string(value)

    obj_id = id(value)
    if obj_id in ancestors:
        raise TypeError("RFC 8785 JCS detected circular reference")

    if isinstance(value, (list, tuple)):
        ancestors.add(obj_id)
        try:
            return "[" + ",".join(_serialize_value(item, ancestors) for item in value) + "]"
        finally:
            ancestors.remove(obj_id)

    if isinstance(value, dict):
        ancestors.add(obj_id)
        try:
            # RFC 8785 §3.2.3: sort object keys lexicographically by UTF-16 code unit order
            sorted_keys = sorted(value.keys(), key=lambda k: str(k).encode("utf-16-be"))
            parts: list[str] = []
            for k in sorted_keys:
                if not isinstance(k, str):
                    raise TypeError(f"RFC 8785 JCS requires string object keys, got {type(k).__name__}")
                parts.append(f"{_serialize_string(k)}:{_serialize_value(value[k], ancestors)}")
            return "{" + ",".join(parts) + "}"
        finally:
            ancestors.remove(obj_id)

    raise TypeError(f"RFC 8785 JCS cannot serialize value of type {type(value).__name__}")


def canonicalize_json(value: Any) -> str:
    """Serialize `value` into RFC 8785 canonical JSON string."""
    return _serialize_value(value, set())
