import os
import base64
import cv2
import numpy as np
import requests
import tempfile
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional
from google import genai
from dotenv import load_dotenv

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Find .env relative to this file
ENV_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
load_dotenv(dotenv_path=ENV_PATH)

# ── App setup ────────────────────────────────────────────────────────────────
app = FastAPI(title="DeepGuard API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Config ───────────────────────────────────────────────────────────────────
HF_TOKEN = os.environ["HUGGING_FACE_TOKEN"]
GEMINI_API_KEY = os.environ["GEMINI_API_KEY"]

# Primary model  (umm-maybe — general AI vs human)
HF_MODEL_URL = (
    "https://router.huggingface.co/hf-inference/models/"
    "umm-maybe/AI-image-detector"
)
# Secondary model (prithivMLmods — SigLIP2, trained May 2025, 94.44% acc)
HF_MODEL_URL_2 = (
    "https://router.huggingface.co/hf-inference/models/"
    "prithivMLmods/deepfake-detector-model-v1"
)

VIDEO_EXTENSIONS = {".mp4", ".mov", ".avi", ".webm"}

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.google.com/",
}


# ── Request model ─────────────────────────────────────────────────────────────
class AnalyzeRequest(BaseModel):
    url: str
    image_data: Optional[str] = None   # base64-encoded bytes sent by the extension
    is_video: Optional[bool] = False


# ── Helpers ───────────────────────────────────────────────────────────────────
def _hf_fake_score(image_bytes: bytes, model_url: str) -> float:
    """Send raw JPEG bytes to a HuggingFace model and return the fake probability (0-1)."""
    response = requests.post(
        model_url,
        headers={
            "Authorization": f"Bearer {HF_TOKEN}",
            "Content-Type": "image/jpeg",
        },
        data=image_bytes,
        timeout=30,
    )
    print(f"[HF] {model_url.split('/')[-1]} status={response.status_code}")
    response.raise_for_status()
    results = response.json()

    if isinstance(results, dict):
        results = results.get("outputs", results.get("scores", [results]))
    if not isinstance(results, list):
        raise ValueError(f"Unexpected HF response format: {results}")

    # Works for both models: look for fake/artificial label first
    for item in results:
        label = item.get("label", "").lower()
        if "artificial" in label or "ai" in label or "fake" in label:
            return float(item["score"])
    # Fallback: invert real/human score
    for item in results:
        label = item.get("label", "").lower()
        if "human" in label or "real" in label:
            return 1.0 - float(item["score"])
    return 0.0


def _analyze_image(image_bytes: bytes) -> float:
    """
    Run both HF models in parallel and return their average fake score.
    If one model fails, the other carries full weight (no crash).
    """
    scores = []
    with ThreadPoolExecutor(max_workers=2) as ex:
        futures = {
            ex.submit(_hf_fake_score, image_bytes, HF_MODEL_URL):  "model1",
            ex.submit(_hf_fake_score, image_bytes, HF_MODEL_URL_2): "model2",
        }
        for future in as_completed(futures):
            name = futures[future]
            try:
                score = future.result()
                print(f"[ensemble] {name} => {score:.3f}")
                scores.append(score)
            except Exception as e:
                print(f"[ensemble] {name} failed: {e}")

    if not scores:
        raise ValueError("Both HF models failed")
    avg = sum(scores) / len(scores)
    print(f"[ensemble] average fake score => {avg:.3f} (from {len(scores)} model(s))")
    return avg


def _analyze_video(video_bytes: bytes) -> float:
    """Extract 8 evenly-spaced frames from video bytes and average fake scores."""
    with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tmp:
        tmp.write(video_bytes)
        tmp_path = tmp.name

    try:
        cap = cv2.VideoCapture(tmp_path)
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if total_frames <= 0:
            raise ValueError("Could not read video frames.")

        num_samples = 8
        indices = np.linspace(0, total_frames - 1, num=num_samples, dtype=int)

        scores = []
        for idx in indices:
            cap.set(cv2.CAP_PROP_POS_FRAMES, int(idx))
            ret, frame = cap.read()
            if not ret:
                continue
            success, buf = cv2.imencode(".jpg", frame)
            if not success:
                continue
            score = _hf_fake_score(buf.tobytes(), HF_MODEL_URL)  # primary model only for video frames
            scores.append(score)

        cap.release()
    finally:
        os.unlink(tmp_path)

    if not scores:
        raise ValueError("No frames could be extracted from the video.")

    return float(np.mean(scores))


def _verdict(fake_probability: float) -> str:
    if fake_probability > 0.7:
        return "FAKE"
    elif fake_probability > 0.5:
        return "LIKELY FAKE"
    elif fake_probability > 0.3:
        return "UNCERTAIN"
    else:
        return "LIKELY REAL"


def _gemini_explanation(fake_probability: float) -> str:
    client = genai.Client(api_key=GEMINI_API_KEY)
    prompt = (
        f"You are a digital forensics expert. An AI deepfake detector found "
        f"{fake_probability:.0%} probability of AI manipulation. Write exactly "
        f"3 sentences in plain English: what this score means to an everyday "
        f"person, what visual artifacts might be present, and what action they "
        f"should take. Be direct. No bullet points."
    )
    for model_name in ["gemini-2.0-flash", "gemini-1.5-flash-latest"]:
        try:
            response = client.models.generate_content(model=model_name, contents=prompt)
            return response.text.strip()
        except Exception as e:
            print(f"[Gemini] {model_name} failed: {e}")
    return f"Analysis score: {fake_probability:.0%}. Please interpret this result with caution."


def _get_media_bytes(body: AnalyzeRequest) -> tuple[bytes, bool]:
    if body.image_data:
        print(f"[analyze] Using base64 data from extension ({len(body.image_data)} chars)")
        try:
            media_bytes = base64.b64decode(body.image_data)
        except Exception as e:
            raise HTTPException(status_code=422, detail=f"Invalid base64 image_data: {e}")
        url_lower = body.url.lower().split("?")[0]
        ext = os.path.splitext(url_lower)[1]
        is_video = body.is_video or ext in VIDEO_EXTENSIONS
        return media_bytes, is_video

    print(f"[analyze] Downloading URL server-side: {body.url}")
    try:
        r = requests.get(body.url, headers=BROWSER_HEADERS, timeout=15, allow_redirects=True)
        r.raise_for_status()
    except requests.HTTPError as e:
        raise HTTPException(
            status_code=422,
            detail=f"Could not download media (HTTP {e.response.status_code}). "
                   "The site may block direct access."
        )
    except requests.RequestException as e:
        raise HTTPException(status_code=422, detail=f"Could not reach media URL: {e}")

    url_lower = body.url.lower().split("?")[0]
    ext = os.path.splitext(url_lower)[1]
    content_type = r.headers.get("Content-Type", "")
    is_video = ext in VIDEO_EXTENSIONS or "video" in content_type
    print(f"[analyze] Downloaded {len(r.content)} bytes, is_video={is_video}")
    return r.content, is_video


# ── Endpoints ─────────────────────────────────────────────────────────────────
@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/analyze")
def analyze(body: AnalyzeRequest):
    print(f"[analyze] URL received: {body.url}, has_image_data={bool(body.image_data)}")
    try:
        media_bytes, is_video = _get_media_bytes(body)

        fake_probability = _analyze_video(media_bytes) if is_video else _analyze_image(media_bytes)
        print(f"[analyze] fake_probability={fake_probability:.4f}")

        explanation = _gemini_explanation(fake_probability)

        return {
            "fake_probability": round(fake_probability, 4),
            "verdict": _verdict(fake_probability),
            "explanation": explanation,
        }

    except HTTPException:
        raise
    except Exception as exc:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


# ── Context analysis endpoint ──────────────────────────────────────────────────

class ImageMeta(BaseModel):
    index: int
    alt: str = ""
    src_hint: str = ""
    surrounding: str = ""

class ContextAnalyzeRequest(BaseModel):
    page_url: str
    page_title: str = ""
    images: list[ImageMeta]


@app.post("/context-analyze")
def context_analyze(body: ContextAnalyzeRequest):
    """
    Receives batched image metadata from the extension, asks Gemini to score
    each image's likelihood of being AI-generated (0-100), and returns scores.
    One call per batch — the extension is responsible for rate-limiting.
    """
    if not body.images:
        return {"scores": []}

    print(f"[context-analyze] {len(body.images)} images from {body.page_url}")

    prompt_lines = [
        "You are a forensic image analyst helping detect AI-generated images.",
        f'Webpage: "{body.page_title}" — {body.page_url}',
        "",
        "Each image object below has: index, site (og:site_name), og_type, alt text, src_hint, caption.",
        "Images JSON:",
        body.model_dump_json(include={"images"}),
        "",
        "For EACH image give a score 0-100 = probability it is AI-generated or heavily AI-manipulated.",
        "Key signals (use ALL of them):",
        "  site field: 'Civitai','MidJourney','DeviantArt' → high (70-95). 'TMZ','BBC','Reuters','IMDB','Wikipedia','The Economic Times' → low (5-25).",
        "  og_type 'article' on a news/entertainment domain → lean low.",
        "  src_hint containing 'midjourney','stablediffusion','dall-e','ai','generated' → high.",
        "  alt/caption with real person names in editorial context → low.",
        "  No site info + generic src → neutral (45-55).",
        "",
        'Return ONLY valid JSON, no markdown:',
        '{"scores":[{"index":0,"score":50},{"index":1,"score":80},...]}',
    ]
    prompt = "\n".join(prompt_lines)

    client = genai.Client(api_key=GEMINI_API_KEY)
    for model_name in ["gemini-2.0-flash", "gemini-1.5-flash-latest"]:
        try:
            response = client.models.generate_content(
                model=model_name,
                contents=prompt,
                config={"response_mime_type": "application/json", "temperature": 0.1},
            )
            import json
            data = json.loads(response.text.strip())
            scores = data.get("scores", [])
            print(f"[context-analyze] Got {len(scores)} scores from {model_name}")
            return {"scores": scores}
        except Exception as e:
            print(f"[context-analyze] {model_name} failed: {e}")

    # Fallback: neutral scores so scan proceeds without context boost
    return {"scores": [{"index": img.index, "score": 50} for img in body.images]}


# ── Entry point ───────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
