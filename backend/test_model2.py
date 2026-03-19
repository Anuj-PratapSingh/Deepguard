"""Quick smoke-test for prithivMLmods/deepfake-detector-model-v1 via HF Inference API."""
import requests, sys

import os
from dotenv import load_dotenv
load_dotenv()
HF_TOKEN = os.environ.get("HUGGING_FACE_TOKEN", "")
MODEL    = "prithivMLmods/deepfake-detector-model-v1"
HF_URL   = f"https://router.huggingface.co/hf-inference/models/{MODEL}"

# Use a reliable public image (picsum gives stable JPEGs)
TEST_IMG_URL = "https://picsum.photos/id/1/400/400.jpg"
print(f"Downloading test image from {TEST_IMG_URL}...")
img_resp = requests.get(TEST_IMG_URL, timeout=15, headers={"User-Agent": "Mozilla/5.0"})
print(f"Image fetch status: {img_resp.status_code}, size: {len(img_resp.content)} bytes")
image_bytes = img_resp.content

headers = {
    "Authorization": f"Bearer {HF_TOKEN}",
    "Content-Type": "image/jpeg",
}

print(f"\nCalling model: {HF_URL}")
resp = requests.post(HF_URL, headers=headers, data=image_bytes, timeout=60)
print(f"Status : {resp.status_code}")
print(f"Body   : {resp.text[:600]}")

if resp.status_code == 200:
    print("\n✅ LIVE — model responding correctly.")
elif resp.status_code == 503:
    print("\n⚠️  Model loading (503) — alive but cold.")
elif resp.status_code == 410:
    print("\n❌ GONE (410) — do not use.")
else:
    print(f"\n⚠️  Unexpected status {resp.status_code}")

sys.exit(0 if resp.status_code in (200, 503) else 1)
