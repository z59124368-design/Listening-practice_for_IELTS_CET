"""OpenAI-compatible chat/completions translation helper and settings store."""

from __future__ import annotations

import json
import os
import re
import socket
import ssl
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Optional

from .storage import DATA_DIR


SETTINGS_PATH = DATA_DIR / "settings.json"
_SETTINGS_LOCK = threading.RLock()
_SSL_CONTEXT: Optional[ssl.SSLContext] = None
_SSL_LOCK = threading.Lock()


def _get_ssl_context() -> ssl.SSLContext:
    """Build an SSLContext that trusts macOS/system root certificates (fixes python.org & proxy CAs)."""
    global _SSL_CONTEXT
    if _SSL_CONTEXT is not None:
        return _SSL_CONTEXT
    with _SSL_LOCK:
        if _SSL_CONTEXT is not None:
            return _SSL_CONTEXT
        try:
            import truststore  # type: ignore[import-not-found]

            _SSL_CONTEXT = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            return _SSL_CONTEXT
        except Exception:
            pass
        try:
            import certifi  # type: ignore[import-not-found]

            _SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())
            return _SSL_CONTEXT
        except Exception:
            pass
        _SSL_CONTEXT = ssl.create_default_context()
        return _SSL_CONTEXT

DEFAULT_SETTINGS: dict[str, str] = {
    "base_url": "https://api.deepseek.com/v1",
    "api_key": "",
    "model": "deepseek-chat",
    "target_lang": "简体中文",
}


class TranslatorError(RuntimeError):
    """Readable translation/configuration error with an HTTP status code."""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


def load_settings() -> dict[str, str]:
    """Load persisted translation API settings merged with defaults."""
    merged = dict(DEFAULT_SETTINGS)
    with _SETTINGS_LOCK:
        if SETTINGS_PATH.exists():
            try:
                with open(SETTINGS_PATH, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                if isinstance(raw, dict):
                    for key in DEFAULT_SETTINGS:
                        val = raw.get(key)
                        if isinstance(val, str):
                            merged[key] = val
            except (OSError, json.JSONDecodeError):
                pass
    return merged


def save_settings(updates: dict[str, Any]) -> dict[str, str]:
    """Atomically update translation API settings in data/settings.json."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with _SETTINGS_LOCK:
        current = load_settings()

        if "base_url" in updates and updates["base_url"] is not None:
            current["base_url"] = str(updates["base_url"]).strip().rstrip("/")
        if "model" in updates and updates["model"] is not None:
            current["model"] = str(updates["model"]).strip()
        if "target_lang" in updates and updates["target_lang"] is not None:
            lang = str(updates["target_lang"]).strip()
            current["target_lang"] = lang or DEFAULT_SETTINGS["target_lang"]

        if updates.get("clear_api_key"):
            current["api_key"] = ""
        elif "api_key" in updates and updates["api_key"] is not None:
            new_key = str(updates["api_key"]).strip()
            if new_key:
                current["api_key"] = new_key

        tmp_path = DATA_DIR / f"settings.json.{threading.get_ident()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(current, f, ensure_ascii=False, indent=2)
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        os.replace(tmp_path, SETTINGS_PATH)
        return dict(current)


def public_settings(settings: dict[str, str]) -> dict[str, Any]:
    """Return safe settings payload without exposing the plaintext API key."""
    key = (settings.get("api_key") or "").strip()
    if len(key) >= 4:
        hint = f"••••{key[-4:]}"
    elif key:
        hint = "••••"
    else:
        hint = ""
    return {
        "base_url": settings.get("base_url") or DEFAULT_SETTINGS["base_url"],
        "model": settings.get("model") or DEFAULT_SETTINGS["model"],
        "target_lang": settings.get("target_lang") or DEFAULT_SETTINGS["target_lang"],
        "has_api_key": bool(key),
        "api_key_hint": hint,
    }


def _build_completions_url(base_url: str) -> str:
    url = (base_url or "").strip().rstrip("/")
    if not url or not (url.startswith("http://") or url.startswith("https://")):
        raise TranslatorError("API 地址（Base URL）无效，请以 http:// 或 https:// 开头", status_code=400)
    if url.endswith("/chat/completions"):
        return url
    return f"{url}/chat/completions"


def _strip_code_fences(text: str) -> str:
    cleaned = text.strip()
    # Strip reasoning blocks such as <think>...</think> emitted by thinking models
    cleaned = re.sub(r"<think>[\s\S]*?</think>\s*", "", cleaned, flags=re.IGNORECASE).strip()
    fence_match = re.match(r"^```(?:json|JSON)?\s*\n?(.*?)\n?```\s*$", cleaned, flags=re.DOTALL)
    if fence_match:
        return fence_match.group(1).strip()
    cleaned = re.sub(r"^```(?:json|JSON)?\s*", "", cleaned)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    return cleaned.strip()


def _parse_translation_json(content: str, expected_ids: list[int]) -> dict[int, str]:
    cleaned = _strip_code_fences(content)
    parsed: Any = None
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(cleaned[start : end + 1])
            except json.JSONDecodeError as exc:
                raise TranslatorError(f"模型返回的翻译结果不是有效 JSON：{exc}", status_code=502) from exc
        else:
            raise TranslatorError("模型返回的翻译结果不是有效 JSON，请更换模型或重试", status_code=502)

    entries: Any = None
    if isinstance(parsed, dict) and isinstance(parsed.get("translations"), list):
        entries = parsed["translations"]
    elif isinstance(parsed, list):
        entries = parsed
    else:
        raise TranslatorError("模型返回格式缺少 translations 数组，请重试", status_code=502)

    expected_set = set(expected_ids)
    result: dict[int, str] = {}
    for entry in entries:
        if not isinstance(entry, dict) or "id" not in entry:
            continue
        try:
            sid = int(entry["id"])
        except (TypeError, ValueError):
            continue
        if sid not in expected_set:
            continue
        val = entry.get("t")
        if val is None:
            val = entry.get("translation")
        if val is None:
            val = entry.get("text")
        if isinstance(val, str) and val.strip():
            result[sid] = val.strip()

    if len(result) != len(expected_set) or set(result.keys()) != expected_set:
        missing = [sid for sid in expected_ids if sid not in result]
        raise TranslatorError(
            f"翻译结果与原句数量或编号不匹配（期望 {len(expected_set)} 句，成功匹配 {len(result)} 句，缺失 {missing[:5]}），请重试",
            status_code=502,
        )
    return result


def _extract_http_error_message(code: int, raw_body: str) -> str:
    detail = ""
    if raw_body:
        try:
            obj = json.loads(raw_body)
            if isinstance(obj, dict):
                err = obj.get("error")
                if isinstance(err, dict) and err.get("message"):
                    detail = str(err["message"])
                elif isinstance(err, str):
                    detail = err
                elif obj.get("message"):
                    detail = str(obj["message"])
        except json.JSONDecodeError:
            detail = raw_body.strip()[:200]

    prefix_map = {
        400: "翻译 API 请求参数错误 (400)",
        401: "API Key 无效或未授权 (401)",
        403: "API 访问被拒绝或权限不足 (403)",
        404: "API 地址或模型不存在 (404)",
        429: "API 请求频率超限或余额不足 (429)",
    }
    prefix = prefix_map.get(code, f"翻译服务返回错误 (HTTP {code})")
    if detail:
        return f"{prefix}：{detail[:180]}"
    return prefix


def translate_batch(
    items: list[dict[str, Any]],
    settings: dict[str, str],
    context: Optional[list[str]] = None,
    timeout: float = 60.0,
) -> dict[int, str]:
    """Translate a batch of sentences via OpenAI-compatible /chat/completions."""
    if not items:
        return {}

    api_key = (settings.get("api_key") or "").strip()
    if not api_key:
        raise TranslatorError("请先在设置中配置翻译 API", status_code=400)

    model = (settings.get("model") or "").strip()
    if not model:
        raise TranslatorError("请先在设置中填写翻译模型名称", status_code=400)

    target_lang = (settings.get("target_lang") or DEFAULT_SETTINGS["target_lang"]).strip()
    endpoint = _build_completions_url(settings.get("base_url") or "")

    system_prompt = (
        f"你是一位专业的听力对话翻译助手。请将用户提供的听力对话原文逐句翻译成{target_lang}。\n"
        "要求：\n"
        "1. 结合说话人身份和上下文语境，使译文口语自然、准确地道。\n"
        "2. 必须与输入的每一句严格一一对应，保留完全相同的 id，不可合并、拆分、遗漏或新增句子。\n"
        "3. 译文中不要重复添加说话人标签（如 MAN:）。\n"
        '4. 只输出严格合法的 JSON，格式为：{"translations":[{"id":0,"t":"译文内容"}]}，不要输出任何额外说明或 Markdown 代码块。'
    )

    payload_items = [
        {
            "id": int(it["id"]),
            "speaker": str(it.get("speaker") or ""),
            "text": str(it.get("text") or ""),
        }
        for it in items
    ]
    user_obj: dict[str, Any] = {"items": payload_items}
    if context:
        user_obj["context_before"] = [c for c in context if c and c.strip()]

    payload_obj: dict[str, Any] = {
        "model": model,
        "temperature": 0.2,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": json.dumps(user_obj, ensure_ascii=False)},
        ],
    }

    ssl_ctx = _get_ssl_context() if endpoint.startswith("https://") else None

    def _send(body_dict: dict[str, Any]) -> str:
        req = urllib.request.Request(
            endpoint,
            data=json.dumps(body_dict, ensure_ascii=False).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "ListenSync/1.0",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout, context=ssl_ctx) as resp:
            return resp.read().decode("utf-8", errors="replace")

    try:
        raw_resp = _send(payload_obj)
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read(4096).decode("utf-8", errors="replace")
        except Exception:
            pass
        # Some reasoning models reject the temperature parameter; retry once without it
        if exc.code == 400 and "temperature" in err_body.lower() and "temperature" in payload_obj:
            retry_obj = {k: v for k, v in payload_obj.items() if k != "temperature"}
            try:
                raw_resp = _send(retry_obj)
            except urllib.error.HTTPError as exc2:
                err_body2 = ""
                try:
                    err_body2 = exc2.read(4096).decode("utf-8", errors="replace")
                except Exception:
                    pass
                raise TranslatorError(_extract_http_error_message(exc2.code, err_body2), status_code=502) from exc2
            except (TimeoutError, socket.timeout) as exc2:
                raise TranslatorError("翻译请求超时，请检查网络连接或稍后重试", status_code=504) from exc2
            except urllib.error.URLError as exc2:
                reason2 = getattr(exc2, "reason", exc2)
                raise TranslatorError(f"无法连接到翻译服务，请检查 Base URL 或网络设置（{reason2}）", status_code=502) from exc2
            except OSError as exc2:
                raise TranslatorError(f"网络请求失败：{exc2}", status_code=502) from exc2
        else:
            raise TranslatorError(_extract_http_error_message(exc.code, err_body), status_code=502) from exc
    except (TimeoutError, socket.timeout) as exc:
        raise TranslatorError("翻译请求超时，请检查网络连接或稍后重试", status_code=504) from exc
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(reason, (TimeoutError, socket.timeout)):
            raise TranslatorError("翻译请求超时，请检查网络连接或稍后重试", status_code=504) from exc
        raise TranslatorError(f"无法连接到翻译服务，请检查 Base URL 或网络设置（{reason}）", status_code=502) from exc
    except OSError as exc:
        raise TranslatorError(f"网络请求失败：{exc}", status_code=502) from exc

    try:
        resp_json = json.loads(raw_resp)
    except json.JSONDecodeError as exc:
        raise TranslatorError("翻译服务返回了无法解析的响应内容", status_code=502) from exc

    try:
        raw_content = resp_json["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise TranslatorError("翻译服务响应缺少有效译文内容（choices[0].message.content）", status_code=502) from exc

    if isinstance(raw_content, list):
        parts = [
            str(part.get("text") or "")
            for part in raw_content
            if isinstance(part, dict) and part.get("text")
        ]
        content = "".join(parts)
    else:
        content = raw_content if isinstance(raw_content, str) else ""

    if not content.strip():
        raise TranslatorError("翻译模型返回了空内容，请重试", status_code=502)

    expected_ids = [it["id"] for it in payload_items]
    return _parse_translation_json(content, expected_ids)


def test_connection(settings: dict[str, str]) -> str:
    """Verify translation API connectivity using a single greeting sentence."""
    res = translate_batch(
        [{"id": 0, "speaker": "", "text": "Hello, how are you?"}],
        settings=settings,
        context=None,
        timeout=30.0,
    )
    return res[0]
