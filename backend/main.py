"""FastAPI application for ListenSync MP3+PDF synced listening player."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import mimetypes
import os
import re
import shutil
import signal
import threading
import time
from pathlib import Path
from typing import Any, AsyncIterator, Optional
from urllib.parse import quote

from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .aligner import align_audio_and_transcript
from .pdf_parser import parse_pdf_transcript, parse_plain_transcript
from .storage import (
    apply_sentence_translations,
    delete_project,
    ensure_dirs,
    export_lrc,
    export_markdown,
    export_srt,
    list_projects,
    load_project,
    new_project_id,
    project_dir,
    save_project,
    update_project,
)
from .translator import (
    TranslatorError,
    load_settings,
    public_settings,
    save_settings,
    test_connection,
    translate_batch,
)


BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"

ALLOWED_AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".webm", ".mp4"}

# Track running alignment threads to avoid duplicate concurrent jobs per project
_ACTIVE_JOBS: set[str] = set()
_JOBS_LOCK = threading.Lock()

# Browser client lifecycle watchdog (SSE + heartbeat) for auto-exit when all tabs close
HEARTBEAT_TIMEOUT_SEC = 150.0
EMPTY_GRACE_SEC = 3.5
WATCHDOG_INTERVAL_SEC = 1.0

_CLIENTS_LOCK = threading.Lock()
_CLIENTS: dict[str, float] = {}
_SSE_CLIENTS: dict[str, int] = {}
_EVER_HAD_CLIENT = False
_EMPTY_SINCE: Optional[float] = None
_SHUTDOWN_TRIGGERED = False
_WATCHDOG_STOP = threading.Event()


def _auto_exit_enabled() -> bool:
    val = os.environ.get("LISTENSYNC_AUTO_EXIT", "1").strip().lower()
    return val not in {"0", "false", "no", "off"}


def _trigger_shutdown(delay_sec: float = 0.0) -> None:
    global _SHUTDOWN_TRIGGERED
    with _CLIENTS_LOCK:
        if _SHUTDOWN_TRIGGERED:
            return
        _SHUTDOWN_TRIGGERED = True
    _WATCHDOG_STOP.set()

    def _send_sigint() -> None:
        if delay_sec > 0:
            time.sleep(delay_sec)
        try:
            os.kill(os.getpid(), signal.SIGINT)
        except OSError:
            pass
        # Failsafe: if uvicorn is still alive 5s later (e.g., stuck socket), exit cleanly
        time.sleep(5.0)
        os._exit(0)

    threading.Thread(target=_send_sigint, name="listensync-shutdown", daemon=True).start()


def _watchdog_loop() -> None:
    global _EMPTY_SINCE
    while not _WATCHDOG_STOP.wait(WATCHDOG_INTERVAL_SEC):
        if not _auto_exit_enabled():
            continue
        now = time.monotonic()
        should_exit = False
        with _CLIENTS_LOCK:
            stale = [
                cid
                for cid, last_ts in _CLIENTS.items()
                if cid not in _SSE_CLIENTS and now - last_ts > HEARTBEAT_TIMEOUT_SEC
            ]
            for cid in stale:
                _CLIENTS.pop(cid, None)

            if not _EVER_HAD_CLIENT:
                continue

            if _SSE_CLIENTS or _CLIENTS:
                _EMPTY_SINCE = None
                continue

            with _JOBS_LOCK:
                has_jobs = bool(_ACTIVE_JOBS)

            if has_jobs:
                _EMPTY_SINCE = now
                continue

            if _EMPTY_SINCE is None:
                _EMPTY_SINCE = now
            elif now - _EMPTY_SINCE >= EMPTY_GRACE_SEC and not _SHUTDOWN_TRIGGERED:
                should_exit = True

        if should_exit:
            _trigger_shutdown(delay_sec=0.0)
            return


@asynccontextmanager
async def _lifespan(_: FastAPI) -> AsyncIterator[None]:
    global _EVER_HAD_CLIENT, _EMPTY_SINCE, _SHUTDOWN_TRIGGERED
    ensure_dirs()
    _WATCHDOG_STOP.clear()
    with _CLIENTS_LOCK:
        _CLIENTS.clear()
        _SSE_CLIENTS.clear()
        _EVER_HAD_CLIENT = False
        _EMPTY_SINCE = None
        _SHUTDOWN_TRIGGERED = False
    watchdog: Optional[threading.Thread] = None
    if _auto_exit_enabled():
        watchdog = threading.Thread(target=_watchdog_loop, name="listensync-watchdog", daemon=True)
        watchdog.start()
    try:
        yield
    finally:
        _WATCHDOG_STOP.set()
        if watchdog is not None:
            watchdog.join(timeout=1.0)


app = FastAPI(title="ListenSync API", version="1.0.0", lifespan=_lifespan)


@app.middleware("http")
async def _no_cache_frontend_middleware(request: Request, call_next: Any) -> Any:
    response = await call_next(request)
    path = request.url.path
    if path == "/" or path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


class SentenceUpdate(BaseModel):
    text: Optional[str] = None
    speaker: Optional[str] = None
    start: Optional[float] = None
    end: Optional[float] = None
    note: Optional[str] = None


class SentenceSplitRequest(BaseModel):
    split_index: int
    split_time: Optional[float] = None


class RealignRequest(BaseModel):
    model_size: str = "base"
    language: str = "auto"


class SettingsUpdate(BaseModel):
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    clear_api_key: bool = False
    model: Optional[str] = None
    target_lang: Optional[str] = None


class SettingsTestRequest(BaseModel):
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    model: Optional[str] = None
    target_lang: Optional[str] = None


class TranslateRequest(BaseModel):
    sentence_ids: list[int]
    force: bool = False


def _audio_media_type(path: Path) -> str:
    ext = path.suffix.lower()
    mapping = {
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
        ".aac": "audio/aac",
        ".ogg": "audio/ogg",
        ".opus": "audio/ogg",
        ".flac": "audio/flac",
        ".webm": "audio/webm",
        ".mp4": "audio/mp4",
    }
    if ext in mapping:
        return mapping[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


def _run_alignment_job(project_id: str, audio_path: str, model_size: str, language: str) -> None:
    with _JOBS_LOCK:
        if project_id in _ACTIVE_JOBS:
            return
        _ACTIVE_JOBS.add(project_id)

    def on_progress(pct: int, msg: str) -> None:
        update_project(project_id, progress=pct, progress_message=msg)

    try:
        meta = load_project(project_id)
        if meta is None:
            return
        pdir = str(project_dir(project_id))
        items = meta.get("sentences", [])
        # Strip prior timestamps before re-aligning
        clean_items = []
        for it in items:
            copy_it = dict(it)
            copy_it["start"] = 0.0
            copy_it["end"] = 0.0
            copy_it["confidence"] = 0.0 if copy_it.get("kind") != "header" else 1.0
            clean_items.append(copy_it)

        result = align_audio_and_transcript(
            audio_path=audio_path,
            work_dir=pdir,
            items=clean_items,
            model_size=model_size,
            language=language,
            on_progress=on_progress,
        )
        update_project(
            project_id,
            status="ready",
            progress=100,
            progress_message="对齐完成",
            error=None,
            duration=result["duration"],
            detected_language=result["detected_language"],
            waveform=result["waveform"],
            sentences=result["sentences"],
            model_size=model_size,
            language=language,
        )
    except Exception as exc:
        update_project(
            project_id,
            status="error",
            progress_message="对齐失败",
            error=str(exc),
        )
    finally:
        with _JOBS_LOCK:
            _ACTIVE_JOBS.discard(project_id)


def _reindex_and_save(meta: dict[str, Any], new_list: list[dict[str, Any]]) -> dict[str, Any]:
    for new_id, item in enumerate(new_list):
        item["id"] = new_id
    meta["sentences"] = new_list
    save_project(meta)
    return {"sentences": new_list}


def _frontend_asset_version() -> str:
    mtimes: list[int] = []
    for name in ("style.css", "app.js", "index.html"):
        p = FRONTEND_DIR / name
        try:
            mtimes.append(int(p.stat().st_mtime))
        except OSError:
            mtimes.append(0)
    return "-".join(str(m) for m in mtimes)


@app.get("/")
def serve_index() -> HTMLResponse:
    html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    ver = _frontend_asset_version()
    html = re.sub(r'(/static/style\.css)(?:\?[^"]*)?', rf"\1?v={ver}", html)
    html = re.sub(r'(/static/app\.js)(?:\?[^"]*)?', rf"\1?v={ver}", html)
    return HTMLResponse(
        content=html,
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
            "Clear-Site-Data": '"cache"',
        },
    )


@app.get("/favicon.ico")
def serve_favicon() -> Response:
    return Response(status_code=204)


async def _parse_json_body(request: Request) -> dict[str, Any]:
    raw = await request.body()
    if not raw:
        return {}
    try:
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


@app.get("/api/lifecycle")
async def api_lifecycle(request: Request, client_id: str = Query(..., min_length=1)) -> StreamingResponse:
    """Server-Sent Events stream for instant browser-tab disconnect detection."""
    cid = client_id.strip()

    async def _stream() -> AsyncIterator[str]:
        global _EVER_HAD_CLIENT, _EMPTY_SINCE
        with _CLIENTS_LOCK:
            _SSE_CLIENTS[cid] = _SSE_CLIENTS.get(cid, 0) + 1
            _EVER_HAD_CLIENT = True
            _EMPTY_SINCE = None
        try:
            yield ": connected\n\n"
            last_ping = time.monotonic()
            while not _WATCHDOG_STOP.is_set() and not _SHUTDOWN_TRIGGERED:
                if await request.is_disconnected():
                    break
                now = time.monotonic()
                if now - last_ping >= 12.0:
                    last_ping = now
                    yield ": ping\n\n"
                await asyncio.sleep(0.35)
        except asyncio.CancelledError:
            raise
        finally:
            with _CLIENTS_LOCK:
                remaining = _SSE_CLIENTS.get(cid, 0) - 1
                if remaining > 0:
                    _SSE_CLIENTS[cid] = remaining
                else:
                    _SSE_CLIENTS.pop(cid, None)
                    _CLIENTS.pop(cid, None)
                if _EVER_HAD_CLIENT and not _SSE_CLIENTS and not _CLIENTS and _EMPTY_SINCE is None:
                    _EMPTY_SINCE = time.monotonic()

    return StreamingResponse(
        _stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/heartbeat")
async def api_heartbeat(request: Request) -> dict[str, Any]:
    global _EVER_HAD_CLIENT, _EMPTY_SINCE
    payload = await _parse_json_body(request)
    client_id = str(payload.get("client_id") or "").strip()
    if not client_id:
        raise HTTPException(status_code=400, detail="缺少 client_id")
    now = time.monotonic()
    with _CLIENTS_LOCK:
        _CLIENTS[client_id] = now
        _EVER_HAD_CLIENT = True
        _EMPTY_SINCE = None
        active_count = len(set(_CLIENTS.keys()) | set(_SSE_CLIENTS.keys()))
    return {"ok": True, "active_clients": active_count}


@app.post("/api/client-closed")
async def api_client_closed(request: Request) -> dict[str, Any]:
    global _EMPTY_SINCE
    payload = await _parse_json_body(request)
    client_id = str(payload.get("client_id") or "").strip()
    with _CLIENTS_LOCK:
        if client_id:
            _CLIENTS.pop(client_id, None)
            _SSE_CLIENTS.pop(client_id, None)
        if _EVER_HAD_CLIENT and not _SSE_CLIENTS and not _CLIENTS and _EMPTY_SINCE is None:
            _EMPTY_SINCE = time.monotonic()
        active_count = len(set(_CLIENTS.keys()) | set(_SSE_CLIENTS.keys()))
    return {"ok": True, "active_clients": active_count}


@app.post("/api/shutdown")
def api_shutdown() -> dict[str, Any]:
    _trigger_shutdown(delay_sec=0.15)
    return {"ok": True, "status": "shutting_down"}


@app.get("/api/settings")
def api_get_settings() -> dict[str, Any]:
    return public_settings(load_settings())


@app.put("/api/settings")
def api_update_settings(body: SettingsUpdate) -> dict[str, Any]:
    saved = save_settings(body.model_dump())
    return public_settings(saved)


@app.post("/api/settings/test")
def api_test_settings(body: Optional[SettingsTestRequest] = None) -> dict[str, Any]:
    merged = load_settings()
    if body is not None:
        if body.base_url is not None and body.base_url.strip():
            merged["base_url"] = body.base_url.strip().rstrip("/")
        if body.api_key is not None and body.api_key.strip():
            merged["api_key"] = body.api_key.strip()
        if body.model is not None and body.model.strip():
            merged["model"] = body.model.strip()
        if body.target_lang is not None and body.target_lang.strip():
            merged["target_lang"] = body.target_lang.strip()
    try:
        sample = test_connection(merged)
    except TranslatorError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return {"ok": True, "sample": sample}


@app.get("/api/projects")
def api_list_projects() -> list[dict[str, Any]]:
    return list_projects()


@app.get("/api/projects/{project_id}")
def api_get_project(project_id: str) -> dict[str, Any]:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到该听力项目")
    return meta


@app.post("/api/projects")
async def api_create_project(
    background_tasks: BackgroundTasks,
    audio: UploadFile = File(...),
    pdf: Optional[UploadFile] = File(None),
    transcript_text: str = Form(""),
    title: str = Form(""),
    language: str = Form("auto"),
    model_size: str = Form("base"),
) -> dict[str, Any]:
    audio_name = audio.filename or "audio.mp3"
    audio_ext = Path(audio_name).suffix.lower() or ".mp3"
    if audio_ext not in ALLOWED_AUDIO_EXTS:
        raise HTTPException(status_code=400, detail=f"不支持的音频格式: {audio_ext}")

    has_pdf = pdf is not None and bool(pdf.filename)
    has_text = bool(transcript_text and transcript_text.strip())
    if not has_pdf and not has_text:
        raise HTTPException(status_code=400, detail="请上传 PDF 原文文件，或输入听力原文文本")

    pid = new_project_id()
    pdir = project_dir(pid)
    pdir.mkdir(parents=True, exist_ok=True)

    try:
        audio_path = pdir / f"audio{audio_ext}"
        with open(audio_path, "wb") as f:
            shutil.copyfileobj(audio.file, f)

        transcript_filename = "pasted_text.txt"
        items: list[dict[str, Any]] = []

        if has_pdf and pdf is not None:
            transcript_filename = pdf.filename or "transcript.pdf"
            t_ext = Path(transcript_filename).suffix.lower()
            if t_ext == ".txt":
                raw_bytes = await pdf.read()
                txt = raw_bytes.decode("utf-8", errors="replace")
                (pdir / "transcript.txt").write_text(txt, encoding="utf-8")
                items = parse_plain_transcript(txt)
            elif t_ext == ".pdf":
                pdf_path = pdir / "transcript.pdf"
                with open(pdf_path, "wb") as f:
                    shutil.copyfileobj(pdf.file, f)
                items = parse_pdf_transcript(str(pdf_path))
            else:
                raise HTTPException(status_code=400, detail="原文文件请上传 .pdf 或 .txt 格式")
        else:
            (pdir / "transcript.txt").write_text(transcript_text, encoding="utf-8")
            items = parse_plain_transcript(transcript_text)

        spoken_count = sum(1 for it in items if it.get("kind") != "header")
        if spoken_count == 0:
            raise HTTPException(
                status_code=400,
                detail="未能从原文中提取到句子。如果是扫描版图片 PDF，请先 OCR 转为文字版，或直接粘贴原文文本。",
            )

        clean_title = title.strip() or Path(audio_name).stem
        meta: dict[str, Any] = {
            "id": pid,
            "title": clean_title,
            "created_at": time.time(),
            "audio_filename": audio_name,
            "audio_relpath": audio_path.name,
            "transcript_filename": transcript_filename,
            "language": language,
            "model_size": model_size,
            "detected_language": language,
            "duration": 0.0,
            "status": "processing",
            "progress": 5,
            "progress_message": f"已提取 {spoken_count} 个句子，准备开始时间轴对齐...",
            "error": None,
            "waveform": [],
            "sentences": items,
        }
        save_project(meta)
        background_tasks.add_task(_run_alignment_job, pid, str(audio_path), model_size, language)
        return {"id": pid, "status": "processing", "sentence_count": spoken_count}
    except HTTPException:
        shutil.rmtree(pdir, ignore_errors=True)
        raise
    except Exception as exc:
        shutil.rmtree(pdir, ignore_errors=True)
        raise HTTPException(status_code=500, detail=f"创建项目失败: {exc}") from exc


@app.get("/api/projects/{project_id}/audio")
def api_stream_audio(project_id: str) -> FileResponse:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到该听力项目")
    audio_rel = meta.get("audio_relpath", "audio.mp3")
    audio_path = project_dir(project_id) / audio_rel
    if not audio_path.exists():
        raise HTTPException(status_code=404, detail="音频文件不存在")
    return FileResponse(
        path=audio_path,
        media_type=_audio_media_type(audio_path),
        filename=meta.get("audio_filename", audio_path.name),
    )


@app.post("/api/projects/{project_id}/realign")
def api_realign_project(
    project_id: str,
    req: RealignRequest,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到该听力项目")
    with _JOBS_LOCK:
        if project_id in _ACTIVE_JOBS:
            raise HTTPException(status_code=409, detail="该项目正在对齐中，请稍候")

    audio_path = project_dir(project_id) / meta.get("audio_relpath", "audio.mp3")
    if not audio_path.exists():
        raise HTTPException(status_code=404, detail="音频文件不存在")

    update_project(
        project_id,
        status="processing",
        progress=5,
        progress_message="正在准备重新对齐...",
        error=None,
    )
    background_tasks.add_task(_run_alignment_job, project_id, str(audio_path), req.model_size, req.language)
    return {"id": project_id, "status": "processing"}


@app.post("/api/projects/{project_id}/translate")
def api_translate_project(project_id: str, req: TranslateRequest) -> dict[str, Any]:
    settings = load_settings()
    if not (settings.get("api_key") or "").strip():
        raise HTTPException(status_code=400, detail="请先在设置中配置翻译 API")

    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到项目")

    unique_ids: list[int] = []
    seen: set[int] = set()
    for sid in req.sentence_ids:
        if sid not in seen:
            seen.add(sid)
            unique_ids.append(sid)

    if len(unique_ids) > 30:
        raise HTTPException(status_code=400, detail="单次最多翻译 30 句")
    if not unique_ids:
        return {"translations": {}}

    sentences = meta.get("sentences", [])
    by_id: dict[int, tuple[int, dict[str, Any]]] = {
        s["id"]: (idx, s) for idx, s in enumerate(sentences) if s.get("kind") != "header"
    }

    already_translated: dict[int, str] = {}
    to_translate: list[dict[str, Any]] = []
    earliest_idx: Optional[int] = None

    for sid in unique_ids:
        found = by_id.get(sid)
        if not found:
            continue
        idx, sent = found
        existing = (sent.get("translation") or "").strip()
        if not req.force and existing:
            already_translated[sid] = existing
            continue
        to_translate.append(
            {
                "id": sid,
                "speaker": sent.get("speaker") or "",
                "text": sent.get("text") or "",
            }
        )
        if earliest_idx is None or idx < earliest_idx:
            earliest_idx = idx

    if not to_translate:
        return {"translations": {str(k): v for k, v in already_translated.items()}}

    context: list[str] = []
    if earliest_idx is not None and earliest_idx > 0:
        for prev in reversed(sentences[:earliest_idx]):
            if prev.get("kind") == "header":
                continue
            sp = (prev.get("speaker") or "").strip()
            txt = (prev.get("text") or "").strip()
            if txt:
                context.append(f"{sp}: {txt}" if sp else txt)
            if len(context) >= 3:
                break
        context.reverse()

    try:
        translated = translate_batch(to_translate, settings=settings, context=context or None)
    except TranslatorError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    expected_texts = {it["id"]: it["text"] for it in to_translate}
    applied = apply_sentence_translations(project_id, translated, expected_texts)
    if applied is None:
        raise HTTPException(status_code=404, detail="未找到项目")

    merged_out = dict(already_translated)
    merged_out.update(applied)
    return {"translations": {str(k): v for k, v in merged_out.items()}}


@app.patch("/api/projects/{project_id}/sentences/{sentence_id}")
def api_update_sentence(project_id: str, sentence_id: int, body: SentenceUpdate) -> dict[str, Any]:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到项目")
    sentences = meta.get("sentences", [])
    target = next((s for s in sentences if s["id"] == sentence_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="未找到对应句子")

    if body.text is not None:
        new_text = body.text.strip()
        if new_text != target.get("text"):
            target["text"] = new_text
            target.pop("translation", None)
    if body.speaker is not None:
        target["speaker"] = body.speaker.strip()
    if body.note is not None:
        cleaned_note = body.note.strip()
        if cleaned_note:
            target["note"] = cleaned_note
        else:
            target.pop("note", None)
    duration = float(meta.get("duration") or 0.0)
    if body.start is not None:
        target["start"] = round(max(0.0, min(duration or 99999.0, body.start)), 3)
    if body.end is not None:
        target["end"] = round(max(target["start"] + 0.1, min(duration or 99999.0, body.end)), 3)
    if target["end"] <= target["start"]:
        target["end"] = round(target["start"] + 0.25, 3)

    save_project(meta)
    return target


@app.post("/api/projects/{project_id}/sentences/{sentence_id}/split")
def api_split_sentence(project_id: str, sentence_id: int, body: SentenceSplitRequest) -> dict[str, Any]:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到项目")
    sentences = meta.get("sentences", [])
    idx = next((i for i, s in enumerate(sentences) if s["id"] == sentence_id), None)
    if idx is None or sentences[idx].get("kind") == "header":
        raise HTTPException(status_code=404, detail="未找到可拆分的句子")

    cur = sentences[idx]
    text = cur["text"]
    pos = max(1, min(len(text) - 1, body.split_index))
    left_txt = text[:pos].strip()
    right_txt = text[pos:].strip()
    if not left_txt or not right_txt:
        raise HTTPException(status_code=400, detail="拆分位置两侧均不能为空")

    s_start = float(cur["start"])
    s_end = float(cur["end"])
    if body.split_time is not None and s_start + 0.1 < body.split_time < s_end - 0.1:
        mid_t = round(float(body.split_time), 3)
    else:
        ratio = len(left_txt) / max(1, len(left_txt) + len(right_txt))
        mid_t = round(s_start + (s_end - s_start) * ratio, 3)

    first = dict(cur)
    first["text"] = left_txt
    first["end"] = mid_t
    first.pop("translation", None)

    second = dict(cur)
    second["text"] = right_txt
    second["start"] = mid_t
    second["end"] = max(mid_t + 0.15, s_end)
    second.pop("translation", None)
    second.pop("note", None)

    new_list = sentences[:idx] + [first, second] + sentences[idx + 1 :]
    return _reindex_and_save(meta, new_list)


@app.post("/api/projects/{project_id}/sentences/{sentence_id}/merge-next")
def api_merge_next_sentence(project_id: str, sentence_id: int) -> dict[str, Any]:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到项目")
    sentences = meta.get("sentences", [])
    idx = next((i for i, s in enumerate(sentences) if s["id"] == sentence_id), None)
    if idx is None or sentences[idx].get("kind") == "header":
        raise HTTPException(status_code=404, detail="未找到对应句子")

    next_idx = next((i for i in range(idx + 1, len(sentences)) if sentences[i].get("kind") != "header"), None)
    if next_idx is None:
        raise HTTPException(status_code=400, detail="后面没有可合并的句子")

    cur = sentences[idx]
    nxt = sentences[next_idx]
    cur["text"] = f"{cur['text']} {nxt['text']}".strip()
    cur["end"] = max(float(cur["end"]), float(nxt["end"]))
    cur["confidence"] = round(0.5 * (float(cur.get("confidence", 0.5)) + float(nxt.get("confidence", 0.5))), 2)
    cur.pop("translation", None)
    merged_notes = [n.strip() for n in (cur.get("note", ""), nxt.get("note", "")) if n and n.strip()]
    if merged_notes:
        cur["note"] = "\n".join(merged_notes)
    else:
        cur.pop("note", None)

    new_list = sentences[:next_idx] + sentences[next_idx + 1 :]
    return _reindex_and_save(meta, new_list)


def _content_disposition(filename: str) -> str:
    ascii_name = re.sub(r"[^A-Za-z0-9._\- ]+", "_", filename).strip() or "listening"
    encoded = quote(filename)
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded}"


@app.get("/api/projects/{project_id}/export")
def api_export(project_id: str, format: str = Query("lrc")) -> PlainTextResponse:
    meta = load_project(project_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="未找到项目")
    title = meta.get("title", "listening").replace('"', "").strip() or "listening"
    fmt = format.lower()
    exporters = {
        "lrc": (export_lrc, "text/plain"),
        "srt": (export_srt, "text/plain"),
        "json": (lambda m: json.dumps(m.get("sentences", []), ensure_ascii=False, indent=2), "application/json"),
        "md": (export_markdown, "text/markdown"),
    }
    if fmt not in exporters:
        raise HTTPException(status_code=400, detail="不支持的导出格式，请选择 lrc / srt / json / md")
    builder, media_type = exporters[fmt]
    return PlainTextResponse(
        builder(meta),
        media_type=media_type,
        headers={"Content-Disposition": _content_disposition(f"{title}.{fmt}")},
    )


@app.delete("/api/projects/{project_id}")
def api_delete_project(project_id: str) -> dict[str, bool]:
    ok = delete_project(project_id)
    if not ok:
        raise HTTPException(status_code=404, detail="未找到项目")
    return {"deleted": True}


if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")
