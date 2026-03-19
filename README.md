# DeepGuard - Deepfake Detector (Monorepo)

DeepGuard is a browser extension and backend service that allows you to scan images and videos to detect deepfakes and AI-generated content. This repository contains both the client-side extension and the server-side backend.

## Project Structure

- `/` (Root): The browser extension files (`manifest.json`, `background.js`, `content.js`).
- `/backend`: The Python backend API powered by FastAPI, Hugging Face models, and the Gemini API.

## Features
- **Right-click Scan**: Scan individual images or videos directly via the context menu.
- **Page-wide Scan**: Automatically discover and scan all images visible on the current page.
- **Visual Overlays**: Places a blur overlay over confirmed AI-generated images.
- **Radar UI**: A cool, non-intrusive radar widget tracks the scanning progress.
- **Multi-layered Detection**: Combines pixel variance analysis, image metadata, Hugging Face model inferences, and Gemini context scoring.

## Backend Setup

1. Navigate to the `backend` folder.
2. Install the requirements: `pip install -r requirements.txt`
3. Create a `.env` file based on `.env.example` and add your Hugging Face and Gemini API keys.
4. Run the backend server: `python main.py`

## Extension Setup (Developer Mode)

1. Open `background.js` and `content.js` in the root folder.
2. Ensure the `BACKEND_URL` points to your running backend (e.g., `http://localhost:8000` or your deployed URL).
3. Open your browser's extension management page (`chrome://extensions/` or `about:debugging#/runtime/this-firefox`).
4. Enable **Developer Mode**.
5. Load the unpacked extension by selecting the root folder of this repository.

## Usage
- Right-click any image or video element on a web page and select **Scan with DeepGuard**.
- To scan the whole page, right-click anywhere and select **Scan All Images on Page**.
- Wait for the Radar to complete the scan and highlight the detected AI media.

## License
MIT
