import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import logging
import os
import secrets
from typing import Literal

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from google.api_core.exceptions import GoogleAPIError
from google.cloud import texttospeech
from pydantic import BaseModel, ConfigDict, Field, ValidationError


LOGGER = logging.getLogger("mizan.chirp")
SAMPLE_RATE = 24_000
AUDIO_TYPE = "application/octet-stream"


class SpeechRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    text: str = Field(min_length=1, max_length=1024)
    language: Literal["ar", "en"]


@dataclass(frozen=True)
class Settings:
    token: str
    endpoint: str
    ar_voice: str
    en_voice: str


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = Settings(
        token=os.environ.get("MIZAN_CHIRP_TOKEN", ""),
        endpoint=os.environ.get("GOOGLE_TTS_ENDPOINT", "texttospeech.googleapis.com"),
        ar_voice=os.environ.get("GOOGLE_CHIRP_AR_VOICE", "ar-XA-Chirp3-HD-Kore"),
        en_voice=os.environ.get("GOOGLE_CHIRP_EN_VOICE", "en-US-Chirp3-HD-Kore"),
    )
    if len(settings.token) < 32 or not settings.token.isascii():
        raise RuntimeError("MIZAN_CHIRP_TOKEN must be at least 32 ASCII characters")
    client = texttospeech.TextToSpeechAsyncClient(
        client_options={"api_endpoint": settings.endpoint}
    )
    app.state.settings = settings
    app.state.tts = client
    try:
        yield
    finally:
        await client.transport.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/healthz")
async def health():
    return {"status": "ok"}


@app.post("/v1/speech")
async def speak(request: Request, authorization: str = Header(default="")):
    settings = request.app.state.settings
    if not secrets.compare_digest(
        authorization.encode(), ("Bearer " + settings.token).encode()
    ):
        raise HTTPException(status_code=401, detail="Unauthorized")

    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > 8192:
            raise HTTPException(status_code=413, detail="Request too large")
        payload.extend(chunk)
    try:
        body = SpeechRequest.model_validate_json(payload)
    except ValidationError:
        raise HTTPException(status_code=400, detail="Invalid speech request") from None

    async def inputs():
        language_code = "ar-XA" if body.language == "ar" else "en-US"
        voice = settings.ar_voice if body.language == "ar" else settings.en_voice
        yield texttospeech.StreamingSynthesizeRequest(
            streaming_config=texttospeech.StreamingSynthesizeConfig(
                voice=texttospeech.VoiceSelectionParams(language_code=language_code, name=voice),
                streaming_audio_config=texttospeech.StreamingAudioConfig(
                    audio_encoding=texttospeech.AudioEncoding.PCM, sample_rate_hertz=SAMPLE_RATE
                ),
            )
        )
        yield texttospeech.StreamingSynthesizeRequest(
            input=texttospeech.StreamingSynthesisInput(text=body.text)
        )

    call = None
    try:
        async with asyncio.timeout(2):
            call = await request.app.state.tts.streaming_synthesize(inputs(), retry=None, timeout=27)
            audio = (item.audio_content async for item in call if item.audio_content)
            first = await anext(audio)
    except (GoogleAPIError, StopAsyncIteration, TimeoutError) as error:
        if call is not None:
            call.cancel()
        LOGGER.warning("Chirp request failed before audio (%s)", type(error).__name__)
        raise HTTPException(status_code=502, detail="Speech synthesis unavailable") from None
    except BaseException:
        if call is not None:
            call.cancel()
        raise

    async def stream():
        try:
            yield first
            async for chunk in audio:
                yield chunk
        except GoogleAPIError:
            raise RuntimeError("Chirp stream interrupted") from None
        finally:
            call.cancel()

    return StreamingResponse(
        stream(), media_type=AUDIO_TYPE, headers={"Cache-Control": "no-store"}
    )
