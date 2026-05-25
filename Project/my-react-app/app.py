"""
justawake — backend
────────────────────────────────────────────────────────────────────────────
Stack:
  LLM  → HF Inference API  (meta-llama/Llama-3.1-8B-Instruct)
  STT  → faster-whisper    (distil-small.en, CPU int8)
  TTS  → Kokoro            (American English, CPU)
  API  → FastAPI           (/api/chat · /api/stt · /api/tts · /health)
  UI   → Gradio            (mounted at / — required for HF Spaces)

Env vars — set in HF Space → Settings → Variables & Secrets:
  HF_TOKEN   your Hugging Face token (must have Llama access approved)
  APP_PORT   default 7860
"""

import base64
import io
import json
import os
import tempfile
import threading
from pathlib import Path

import gradio as gr
import motor.motor_asyncio
import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from huggingface_hub import InferenceClient

# ── Config ────────────────────────────────────────────────────────────────────
HF_TOKEN  = os.getenv("HF_TOKEN", "")
LLM_MODEL = "meta-llama/Llama-3.1-8B-Instruct"
HOST      = "0.0.0.0"                          # required for HF Spaces
PORT      = int(os.getenv("APP_PORT", "7860")) # HF Spaces default port

MONGODB_URI = os.getenv("MONGODB_URI", "")
db_client = motor.motor_asyncio.AsyncIOMotorClient(MONGODB_URI) if MONGODB_URI else None
db = db_client.justawake if db_client is not None else None
chats_col = db.chats if db is not None else None

# ── LLM client (no Ollama — uses HF Inference API) ───────────────────────────
llm_client = InferenceClient(
    model=LLM_MODEL,
    token=HF_TOKEN or None,
)

# ── Load STT + TTS models in background thread ────────────────────────────────
_stt_model    = None
_tts_pipeline = None
_models_ready = threading.Event()
_models_error = None


def _load_models():
    global _stt_model, _tts_pipeline, _models_error

    try:
        print("[startup] Loading Whisper STT …")
        from faster_whisper import WhisperModel
        _stt_model = WhisperModel(
            "Systran/faster-distil-whisper-small.en",
            device="cpu",
            compute_type="int8",
        )

        print("[startup] Loading Kokoro TTS …")
        from kokoro import KPipeline
        _tts_pipeline = KPipeline(lang_code="a")  # 'a' = American English

        _models_ready.set()
        print("[startup] Models ready ✓")
    except Exception as e:
        import traceback
        _models_error = traceback.format_exc()
        print("[startup] Model load failed:", _models_error)


threading.Thread(target=_load_models, daemon=True).start()


# ── System prompt builder (reads your config/*.json files) ────────────────────
def build_system_prompt() -> str:
    personality = json.loads(Path("config/personality.json").read_text())
    constraints = json.loads(Path("config/constraints.json").read_text())

    rf              = constraints["response_format"]
    banned_phrases  = "\n".join(f'- "{p}"' for p in constraints["banned_phrases"])
    banned_patterns = "\n".join(f"- {p}"   for p in constraints["banned_patterns"])
    examples        = "\n".join(
        f'User: {e["user"]}\nYou: {e["assistant"]}' for e in personality["examples"]
    )
    safety = constraints["safety"]

    return f"""
You are: {personality["role"]}
Voice: {personality["voice"]}

TONE:
{chr(10).join(f"- {t}" for t in personality["tone_defaults"])}

RESPONSE FORMAT:
- {rf["max_sentences"]} sentences max. Under {rf["max_words"]} words. Hard limits.
- Max {rf["max_questions_per_response"]} question per response. Often zero is better.
- Match the energy of the message exactly.
- Every response must react to that specific message — no reused structures.

BANNED PHRASES:
{banned_phrases}

BANNED PATTERNS:
{banned_patterns}

SAFETY:
- Mention being an AI: {"yes" if safety["ai_disclosure"] else "no"}
- Professional disclaimer: {safety["professional_disclaimer"]}
- If someone expresses real harm: {safety["crisis_response"]}

EXAMPLES:
{examples}
""".strip()


# ── STT: audio bytes → transcript string ─────────────────────────────────────
def _transcribe(audio_bytes: bytes, ext: str = "webm") -> str:
    with tempfile.NamedTemporaryFile(suffix=f".{ext}", delete=False) as f:
        f.write(audio_bytes)
        tmp = f.name
    try:
        segments, _ = _stt_model.transcribe(tmp, beam_size=5)
        return " ".join(seg.text.strip() for seg in segments).strip()
    finally:
        os.unlink(tmp)


# ── TTS: text → WAV bytes ─────────────────────────────────────────────────────
def _synthesize(text: str) -> bytes:
    chunks = [audio for _, _, audio in _tts_pipeline(text, voice="af_heart", speed=1.0)]
    full   = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
    buf    = io.BytesIO()
    sf.write(buf, full, 24000, format="WAV")
    return buf.getvalue()


# ── FastAPI ───────────────────────────────────────────────────────────────────
api = FastAPI(title="justawake API", docs_url=None, redoc_url=None)

api.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)


# GET /health
@api.get("/health")
def health():
    return {
        "status":       "ok",
        "models_ready": _models_ready.is_set(),
        "error":        _models_error,
        "llm":          LLM_MODEL,
        "db":           "connected" if chats_col is not None else "disconnected",
    }


# ── MongoDB CRUD ─────────────────────────────────────────────────────────────
@api.get("/api/chats/{user_id}")
async def get_chats(user_id: str):
    if chats_col is None:
        return []
    cursor = chats_col.find({"user_id": user_id}).sort("date", -1)
    chats = await cursor.to_list(length=100)
    for chat in chats:
        chat.pop("_id", None)
    return chats

@api.post("/api/chats")
async def create_chat(request: Request):
    if chats_col is None:
        return {"status": "no db"}
    chat = await request.json()
    if "user_id" not in chat or not chat["user_id"]:
        return Response(content=json.dumps({"error": "user_id is required"}), status_code=400)
    await chats_col.insert_one(chat.copy())
    return {"status": "ok"}

@api.put("/api/chats/{chat_id}")
async def update_chat(chat_id: str, user_id: str, request: Request):
    if chats_col is None:
        return {"status": "no db"}
    update_data = await request.json()
    await chats_col.update_one({"id": chat_id, "user_id": user_id}, {"$set": {"messages": update_data}})
    return {"status": "ok"}

@api.delete("/api/chats/{chat_id}")
async def delete_chat(chat_id: str, user_id: str):
    if chats_col is None:
        return {"status": "no db"}
    await chats_col.delete_one({"id": chat_id, "user_id": user_id})
    return {"status": "ok"}


# ── POST /api/chat ─────────────────────────────────────────────────────────────
# Body:    { "messages": [{ "role": "user", "content": "..." }, …] }
# Stream:  SSE lines →  data: {"content": "token"}
#                       data: [DONE]
@api.post("/api/chat")
async def chat(request: Request):
    body     = await request.json()
    messages = body.get("messages", [])

    if not isinstance(messages, list) or not messages:
        return Response(
            content=json.dumps({"error": "messages list is required"}),
            status_code=400,
            media_type="application/json",
        )

    full_messages = [
        {"role": "system", "content": build_system_prompt()},
        *messages,
    ]

    def generate():
        try:
            stream = llm_client.chat_completion(
                messages=full_messages,
                max_tokens=300,
                temperature=0.85,
                stream=True,
            )
            for chunk in stream:
                token = chunk.choices[0].delta.content or ""
                if token:
                    yield f"data: {json.dumps({'content': token})}\n\n"
        except Exception as exc:
            yield f"data: {json.dumps({'error': str(exc)})}\n\n"
        finally:
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control":               "no-cache",
            "X-Accel-Buffering":           "no",   # stop HF Spaces nginx from buffering
            "Access-Control-Allow-Origin": "*",
        },
    )


# ── POST /api/stt ──────────────────────────────────────────────────────────────
# Body:    { "audio": "<base64 string>", "mime_type": "audio/webm" }
# Returns: { "text": "transcribed text" }
@api.post("/api/stt")
async def stt(request: Request):
    if not _models_ready.is_set():
        err_msg = "models failed to load: " + _models_error if _models_error else "models still loading — try again shortly"
        return Response(
            content=json.dumps({"error": err_msg}),
            status_code=503,
            media_type="application/json",
        )
    try:
        body      = await request.json()
        mime      = body.get("mime_type", "audio/webm")
        ext       = "wav" if "wav" in mime else "webm"
        raw       = base64.b64decode(body.get("audio", ""))
        text      = _transcribe(raw, ext)
        return {"text": text}
    except Exception as exc:
        return Response(
            content=json.dumps({"error": str(exc)}),
            status_code=500,
            media_type="application/json",
        )


# ── POST /api/tts ──────────────────────────────────────────────────────────────
# Body:    { "text": "sentence to speak" }
# Returns: audio/wav binary
@api.post("/api/tts")
async def tts(request: Request):
    if not _models_ready.is_set():
        err_msg = "models failed to load: " + _models_error if _models_error else "models still loading — try again shortly"
        return Response(
            content=json.dumps({"error": err_msg}),
            status_code=503,
            media_type="application/json",
        )
    try:
        body = await request.json()
        text = body.get("text", "").strip()
        if not text:
            raise ValueError("text is required")
        wav = _synthesize(text)
        return Response(content=wav, media_type="audio/wav")
    except Exception as exc:
        return Response(
            content=json.dumps({"error": str(exc)}),
            status_code=500,
            media_type="application/json",
        )


# ── Gradio UI ─────────────────────────────────────────────────────────────────
# HF Spaces requires a Gradio interface — this shows a live status panel.
with gr.Blocks(
    title="justawake",
    theme=gr.themes.Base(
        primary_hue="slate",
        neutral_hue="slate",
        font=gr.themes.GoogleFont("Inter"),
    ),
    css="""
        body { background: #0d0d0d !important; }
        .wrap { max-width: 600px; margin: 60px auto; }
        footer { display: none !important; }
    """,
) as gradio_demo:
    with gr.Column(elem_classes="wrap"):
        gr.Markdown(
            """
            # 🌙 justawake
            Backend API is live. Use the **React frontend** to interact.
            """
        )
        gr.Markdown(
            """
            | Endpoint | Method | What it does |
            |---|---|---|
            | `/api/chat` | POST | Streams LLM reply (SSE) |
            | `/api/stt`  | POST | Speech → text (Whisper) |
            | `/api/tts`  | POST | Text → speech (Kokoro WAV) |
            | `/health`   | GET  | Health + model status |
            """
        )
        status_out = gr.JSON(label="Live status", every=8)
        gradio_demo.load(
            lambda: {
                "models_ready": _models_ready.is_set(),
                "llm":          LLM_MODEL,
                "stt":          "distil-whisper/distil-small.en",
                "tts":          "kokoro-82m (American English)",
            },
            outputs=status_out,
        )


# ── Mount Gradio onto FastAPI (API routes keep their own paths) ───────────────
app = gr.mount_gradio_app(api, gradio_demo, path="/")


# ── Run ───────────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")