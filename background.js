const BACKEND_URL = "YOUR_BACKEND_URL_HERE";

// ── Confidence thresholds ─────────────────────────────────────────────────────
// Below 65%  → REAL (ignore, too uncertain to flag)
// 65% – 80%  → LIKELY FAKE ⚠️
// Above 80%  → FAKE 🚨

function getVerdictFromScore(percentage) {
    if (percentage >= 80) return "FAKE";
    if (percentage >= 65) return "LIKELY FAKE";
    if (percentage >= 45) return "UNCERTAIN";
    return "LIKELY REAL";
}

// ── Context menu setup ────────────────────────────────────────────────────────

browser.runtime.onInstalled.addListener(() => {
    browser.contextMenus.create({
        id: "deepguard-scan",
        title: "🛡️ Scan with DeepGuard",
        contexts: ["image", "video"],
    });

    browser.contextMenus.create({
        id: "deepguard-scan-page",
        title: "🔍 Scan All Images on Page",
        contexts: ["all"],
    });

    browser.contextMenus.create({
        id: "deepguard-stop-scan",
        title: "🛑 Stop DeepGuard Scan",
        contexts: ["all"],
    });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function getEmoji(verdict) {
    switch (verdict) {
        case "FAKE": return "🚨";
        case "LIKELY FAKE": return "⚠️";
        case "UNCERTAIN": return "🤔";
        case "LIKELY REAL": return "✅";
        default: return "🔍";
    }
}

function getExplanation(verdict, percentage) {
    switch (verdict) {
        case "FAKE":
            return `High confidence (${percentage}%) this media is AI-generated or manipulated.`;
        case "LIKELY FAKE":
            return `Moderate confidence (${percentage}%) this media may be AI-generated. Treat with caution.`;
        case "UNCERTAIN":
            return `Score of ${percentage}% — inconclusive. Could be real or AI-generated.`;
        case "LIKELY REAL":
            return `Low AI score (${percentage}%) — this media appears to be authentic.`;
        default:
            return `Analysis score: ${percentage}%.`;
    }
}

/**
 * Fetch a URL from within the browser (uses browser cookies/session,
 * bypasses hotlink protection) and return a base64-encoded data string.
 */
async function fetchAsBase64(url) {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) {
        throw new Error(`Failed to fetch media (HTTP ${response.status})`);
    }
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

// ── onMessage: handle requests from content.js ────────────────────────────────

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {

    // ── Ping: health-check the backend ───────────────────────────────────────
    if (message.action === "ping") {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        fetch(`${BACKEND_URL}/health`, { method: "GET", signal: controller.signal })
            .then(() => { clearTimeout(timer); sendResponse({ ok: true }); })
            .catch((err) => { clearTimeout(timer); sendResponse({ error: err.message }); });
        return true;
    }

    // ── analyzeImage: fetch image as base64, POST to /analyze ─────────────────
    // Used by Layer 3 of the 3-layer detection system in content.js
    if (message.action === "analyzeImage") {
        const { imageUrl } = message;
        fetchAsBase64(imageUrl)
            .then(base64Data =>
                fetch(`${BACKEND_URL}/analyze`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ url: imageUrl, image_data: base64Data, is_video: false }),
                })
            )
            .then(async (res) => {
                if (!res.ok) {
                    const t = await res.text().catch(() => "");
                    let msg = `HTTP ${res.status}`;
                    try { const j = JSON.parse(t); if (j.detail) msg = j.detail; } catch (_) { }
                    sendResponse({ error: msg });
                    return;
                }
                sendResponse(await res.json());
            })
            .catch(err => sendResponse({ error: err.message }));
        return true;
    }

    // ── analyzeVideoFrame: POST pre-encoded frame data to /analyze ────────────
    if (message.action === "analyzeVideoFrame") {
        const { frameData, url } = message;
        fetch(`${BACKEND_URL}/analyze`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: url || "", image_data: frameData, is_video: true }),
        })
            .then(async (res) => {
                if (!res.ok) {
                    sendResponse({ error: `HTTP ${res.status}` });
                    return;
                }
                sendResponse(await res.json());
            })
            .catch(err => sendResponse({ error: err.message }));
        return true;
    }

    // ── contextAnalyze: forward image metadata to backend → /context-analyze ────
    // Backend uses its own GEMINI_API_KEY from .env — no key needed in the extension.
    if (message.action === "contextAnalyze") {
        const { pageUrl, pageTitle, images } = message;
        fetch(`${BACKEND_URL}/context-analyze`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true" },
            body: JSON.stringify({ page_url: pageUrl, page_title: pageTitle, images }),
        })
            .then(async (res) => {
                if (!res.ok) { sendResponse({ scores: [] }); return; }
                const data = await res.json();
                sendResponse({ scores: data.scores || [] });
            })
            .catch(() => sendResponse({ scores: [] }));
        return true;
    }

    // ── Legacy single-image analyze (used by right-click scan) ────────────────
    if (message.action !== "analyze") return false;

    const { imageData, url } = message;
    fetch(`${BACKEND_URL}/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, image_data: imageData, is_video: false }),
    })
        .then(async (res) => {
            if (!res.ok) {
                const t = await res.text().catch(() => "");
                let msg = `HTTP ${res.status}`;
                try { const j = JSON.parse(t); if (j.detail) msg = j.detail; } catch (_) { }
                sendResponse({ error: msg });
                return;
            }
            sendResponse(await res.json());
        })
        .catch(err => sendResponse({ error: err.message }));
    return true;
});

// ── Context menu click handler ────────────────────────────────────────────────

browser.contextMenus.onClicked.addListener(async (info, tab) => {
    // ── Page scan commands → forward to content.js ────────────────────────────
    if (info.menuItemId === "deepguard-scan-page" || info.menuItemId === "deepguard-stop-scan") {
        const action = info.menuItemId === "deepguard-stop-scan"
            ? "deepguard-stop-scan"
            : "startPageScan";
        console.log("[DeepGuard BG] Sending", action, "to tab", tab.id);
        try {
            await browser.tabs.sendMessage(tab.id, { action });
        } catch (err) {
            // Content script not yet injected — inject it now, then retry
            console.log("[DeepGuard BG] Content script missing, injecting dynamically…");
            try {
                await browser.tabs.executeScript(tab.id, { file: "content.js" });
                await new Promise(r => setTimeout(r, 350));
                await browser.tabs.sendMessage(tab.id, { action });
            } catch (injectErr) {
                console.error("[DeepGuard BG] Injection failed:", injectErr.message);
                browser.notifications.create({
                    type: "basic",
                    iconUrl: "icon.png",
                    title: "❌ DeepGuard: Could not inject script",
                    message: `Could not load scanner: ${injectErr.message}`,
                });
            }
        }
        return;
    }

    if (info.menuItemId !== "deepguard-scan") return;

    const mediaUrl = info.srcUrl;
    if (!mediaUrl) {
        browser.notifications.create({
            type: "basic",
            iconUrl: "icon128.png",
            title: "❌ DeepGuard: Error",
            message: "Could not determine the media URL.",
        });
        return;
    }

    // 1. Show immediate "scanning" notification
    const scanningId = `deepguard-scanning-${Date.now()}`;
    await browser.notifications.create(scanningId, {
        type: "basic",
        iconUrl: "icon128.png",
        title: "🔍 DeepGuard: Scanning…",
        message: "Fetching and analysing media for deepfake manipulation…",
    });

    try {
        // 2. Fetch the media bytes in the browser (has session cookies, bypasses hotlinks)
        let body;
        const urlLower = mediaUrl.toLowerCase().split("?")[0];
        const videoExts = [".mp4", ".mov", ".avi", ".webm"];
        const isVideo = videoExts.some(ext => urlLower.endsWith(ext));

        try {
            const base64Data = await fetchAsBase64(mediaUrl);
            body = JSON.stringify({
                url: mediaUrl,
                image_data: base64Data,
                is_video: isVideo,
            });
        } catch (_fetchErr) {
            // If browser fetch also fails (e.g. CORS on video), fall back to URL-only
            body = JSON.stringify({ url: mediaUrl });
        }

        // 3. POST to backend
        const response = await fetch(`${BACKEND_URL}/analyze`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
        });

        if (!response.ok) {
            const errText = await response.text().catch(() => "");
            let userMsg = `Server responded with status ${response.status}`;
            try {
                const errJson = JSON.parse(errText);
                if (errJson.detail) userMsg = errJson.detail;
            } catch (_) { }
            throw new Error(userMsg);
        }

        const data = await response.json();

        // 4. Clear scanning notification
        await browser.notifications.clear(scanningId);

        // 5. Override verdict client-side based on our confidence thresholds
        //    This prevents the backend from flagging low-confidence results
        const percentage = Math.round((data.fake_probability ?? data.probability ?? 0) * 100);
        const verdict = getVerdictFromScore(percentage);
        const emoji = getEmoji(verdict);

        // Use our explanation if backend didn't give a useful one
        const explanation = (data.explanation && data.explanation !== "No explanation provided.")
            ? data.explanation
            : getExplanation(verdict, percentage);

        // 6. Show result notification
        await browser.notifications.create({
            type: "basic",
            iconUrl: "icon128.png",
            title: `${emoji} DeepGuard: ${percentage}% — ${verdict}`,
            message: explanation,
        });

    } catch (err) {
        await browser.notifications.clear(scanningId);

        await browser.notifications.create({
            type: "basic",
            iconUrl: "icon128.png",
            title: "❌ DeepGuard: Error",
            message: `Failed to analyse media: ${err.message}`,
        });
    }
});
