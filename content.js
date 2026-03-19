// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║  DeepGuard — content.js  v5                                                  ║
// ║  ✓ Scan ONLY visible images (IntersectionObserver)                           ║
// ║  ✓ Blur ONLY confirmed AI images                                             ║
// ║  ✓ Overlays use position:absolute (scroll-safe, no fixed jank)               ║
// ║  ✓ Fun radar scanner widget while scanning                                   ║
// ║  ✓ Silent fail — no grey blur on scan errors                                 ║
// ╚══════════════════════════════════════════════════════════════════════════════╝

(function () {
    "use strict";

    if (window.__deepguardLoaded) { window.__deepguardToggle && window.__deepguardToggle(); return; }
    window.__deepguardLoaded = true;

    // ── Config ────────────────────────────────────────────────────────────────
    const BACKEND_URL = "YOUR_BACKEND_URL_HERE";
    const MIN_SIZE = 80;
    const MAX_CONCURRENT = 3;  // small — we're doing visible-only, quality over qty

    // ── State ─────────────────────────────────────────────────────────────────
    let scannedElements = new WeakSet();
    const scanQueue = [];
    let activeCount = 0;
    let scannedCount = 0;
    let flaggedCount = 0;
    let totalCount = 0;
    let scanning = false;
    let intersObs = null;
    let mutObs = null;
    let contextBoostMap = new Map(); // Gemini per-image context scores (img → 0-100)
    let contextSentSet = new WeakSet(); // which imgs were actually included in a Gemini batch

    // ── Styles ────────────────────────────────────────────────────────────────
    (function () {
        if (document.getElementById("dg-v5-style")) return;
        const s = document.createElement("style");
        s.id = "dg-v5-style";
        s.textContent = `
/* ── Radar widget ─────────────────────────────── */
#dg-radar {
    position: fixed; bottom: 20px; right: 20px; z-index: 2147483647;
    width: 180px; background: rgba(15,12,41,.92);
    border: 1px solid rgba(99,102,241,.5); border-radius: 14px;
    padding: 14px; font-family: 'Segoe UI', sans-serif;
    color: #e0e7ff; box-shadow: 0 8px 32px rgba(0,0,0,.6);
    backdrop-filter: blur(10px); user-select: none;
}
#dg-radar-title {
    font-size: 11px; font-weight: 700; letter-spacing: 1.5px;
    text-transform: uppercase; color: #818cf8; margin-bottom: 10px;
    display: flex; align-items: center; gap: 6px;
}
#dg-radar-canvas-wrap {
    display: flex; justify-content: center; margin-bottom: 10px;
}
#dg-radar-canvas {
    border-radius: 50%;
    border: 1px solid rgba(99,102,241,.3);
}
#dg-radar-stats {
    font-size: 11px; line-height: 1.7; color: #c7d2fe;
}
#dg-radar-stats span { color: #fff; font-weight: 700; }
#dg-radar-label {
    font-size: 9px; color: #6366f1; margin-top: 8px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    max-width: 100%; min-height: 12px;
}
#dg-radar-btns {
    display: flex; gap: 6px; margin-top: 10px;
}
.dg-btn {
    flex: 1; background: rgba(99,102,241,.2); border: 1px solid rgba(99,102,241,.4);
    color: #a5b4fc; border-radius: 6px; font-size: 10px; padding: 4px 0;
    cursor: pointer; transition: background .2s;
}
.dg-btn:hover { background: rgba(99,102,241,.4); }

/* ── Image overlays ───────────────────────────── */
.dg-img-wrap {
    display: inline-block;
    position: relative !important;
}
.dg-ai-overlay {
    position: absolute; inset: 0;
    backdrop-filter: blur(16px) brightness(.6);
    -webkit-backdrop-filter: blur(16px) brightness(.6);
    display: flex; align-items: center; justify-content: center;
    flex-direction: column; gap: 6px;
    cursor: pointer; z-index: 9999;
    border-radius: 2px;
    transition: opacity .3s;
}
.dg-ai-overlay.dg-fake    { border: 2.5px solid #dc2626; }
.dg-ai-overlay.dg-likely  { border: 2.5px solid #ea580c; }
.dg-ai-badge {
    font-family: sans-serif; font-size: 12px; font-weight: 800;
    color: #fff; border-radius: 6px; padding: 4px 10px;
    letter-spacing: .3px; white-space: nowrap;
    box-shadow: 0 2px 8px rgba(0,0,0,.5);
}
.dg-fake-badge   { background: rgba(220,38,38,.93); }
.dg-likely-badge { background: rgba(234,88,12,.93); }
.dg-reveal-hint {
    font-size: 9px; color: rgba(255,255,255,.6);
    font-family: sans-serif; letter-spacing: .5px;
}

/* ── Scan ring on img ─────────────────────────── */
@keyframes dg-scan-ring {
    0%   { box-shadow: 0 0 0 0 rgba(99,102,241,.8); }
    70%  { box-shadow: 0 0 0 8px rgba(99,102,241,0); }
    100% { box-shadow: 0 0 0 0 rgba(99,102,241,0); }
}
.dg-scanning-img {
    animation: dg-scan-ring 1.2s ease-in-out infinite !important;
    outline: 2px solid rgba(99,102,241,.6) !important;
}
        `;
        (document.head || document.documentElement).appendChild(s);
    })();

    // ═══════════════════════════════════════════════════════════════════════════
    // RADAR WIDGET (fun scanning UI)
    // ═══════════════════════════════════════════════════════════════════════════

    let radarEl = null, radarCtx = null, radarAnim = null;
    let radarAngle = 0;
    let currentLabel = "";

    function createRadar() {
        if (document.getElementById("dg-radar")) {
            radarEl = document.getElementById("dg-radar");
            radarCtx = radarEl.querySelector("canvas").getContext("2d");
            updateRadarStats();
            return;
        }
        radarEl = document.createElement("div");
        radarEl.id = "dg-radar";
        radarEl.className = "deepguard-overlay";
        radarEl.innerHTML = `
            <div id="dg-radar-title">🛡️ DeepGuard</div>
            <div id="dg-radar-canvas-wrap">
                <canvas id="dg-radar-canvas" width="80" height="80"></canvas>
            </div>
            <div id="dg-radar-stats">
                Scanned: <span id="dg-r-scanned">0</span>/<span id="dg-r-total">0</span><br>
                🚨 Flagged: <span id="dg-r-flagged">0</span>
            </div>
            <div id="dg-radar-label">Initialising…</div>
            <div id="dg-radar-btns">
                <button class="dg-btn" id="dg-rescan-btn">🔄 Rescan</button>
                <button class="dg-btn" id="dg-stop-btn">✕ Stop</button>
            </div>
        `;
        document.body.appendChild(radarEl);
        radarCtx = radarEl.querySelector("#dg-radar-canvas").getContext("2d");
        radarEl.querySelector("#dg-rescan-btn").addEventListener("click", () => { removeAllOverlays(); setTimeout(startScan, 150); });
        radarEl.querySelector("#dg-stop-btn").addEventListener("click", stopScan);
        startRadarAnimation();
    }

    function startRadarAnimation() {
        if (radarAnim) return;
        function frame() {
            radarAnim = requestAnimationFrame(frame);
            drawRadar();
        }
        radarAnim = requestAnimationFrame(frame);
    }

    function stopRadarAnimation() {
        if (radarAnim) { cancelAnimationFrame(radarAnim); radarAnim = null; }
    }

    function drawRadar() {
        if (!radarCtx) return;
        const cx = 40, cy = 40, r = 38;
        const ctx = radarCtx;
        ctx.clearRect(0, 0, 80, 80);

        // Background
        ctx.fillStyle = "rgba(15,12,41,1)";
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();

        // Rings
        for (const rr of [12, 24, 36]) {
            ctx.strokeStyle = "rgba(99,102,241,.2)";
            ctx.lineWidth = .8;
            ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI * 2); ctx.stroke();
        }
        // Crosshairs
        ctx.strokeStyle = "rgba(99,102,241,.15)"; ctx.lineWidth = .8;
        ctx.beginPath(); ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r); ctx.stroke();

        // Sweep gradient
        if (scanning) {
            radarAngle = (radarAngle + 0.04) % (Math.PI * 2);
            const grad = ctx.createConicalGradient
                ? null // not widely supported — use manual arc
                : null;
            // Draw sweep as a filled arc wedge
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate(radarAngle);
            const sweepGrad = ctx.createLinearGradient(0, 0, r, 0);
            sweepGrad.addColorStop(0, "rgba(99,102,241,.0)");
            sweepGrad.addColorStop(1, "rgba(99,102,241,.5)");
            ctx.fillStyle = sweepGrad;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.arc(0, 0, r, -Math.PI / 6, 0);
            ctx.closePath();
            ctx.fill();
            ctx.restore();

            // Sweep line
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate(radarAngle);
            ctx.strokeStyle = "rgba(99,102,241,.9)";
            ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r, 0); ctx.stroke();
            ctx.restore();
        }

        // Centre dot
        ctx.fillStyle = scanning ? "#818cf8" : "#4b5563";
        ctx.beginPath(); ctx.arc(cx, cy, 3, 0, Math.PI * 2); ctx.fill();

        // Flagged blips
        if (flaggedCount > 0) {
            // Scatter some red dots deterministically
            for (let i = 0; i < Math.min(flaggedCount, 8); i++) {
                const angle = (i / 8) * Math.PI * 2 + 0.5;
                const dist = 10 + (i * 7) % 24;
                ctx.fillStyle = "rgba(239,68,68,.9)";
                ctx.beginPath();
                ctx.arc(cx + Math.cos(angle) * dist, cy + Math.sin(angle) * dist, 2.5, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }

    function updateRadarStats() {
        if (!radarEl) return;
        const s = radarEl.querySelector("#dg-r-scanned");
        const t = radarEl.querySelector("#dg-r-total");
        const f = radarEl.querySelector("#dg-r-flagged");
        const l = radarEl.querySelector("#dg-radar-label");
        if (s) s.textContent = scannedCount;
        if (t) t.textContent = totalCount;
        if (f) f.textContent = flaggedCount;
        if (l) l.textContent = currentLabel || (scanning ? "Scanning viewport…" : "Done!");
    }

    function setLabel(text) {
        currentLabel = text;
        const l = radarEl && radarEl.querySelector("#dg-radar-label");
        if (l) l.textContent = text;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // HELPERS
    // ═══════════════════════════════════════════════════════════════════════════

    function getBestSrc(img) {
        return img.getAttribute("data-iurl") ||
            img.getAttribute("data-src") ||
            img.getAttribute("data-original") ||
            img.getAttribute("data-lazy-src") ||
            img.src || "";
    }

    function isEligible(img) {
        if (!(img instanceof HTMLImageElement)) return false;
        if (scannedElements.has(img)) return false;
        if (img.closest("#dg-radar")) return false;
        const src = getBestSrc(img);
        if (!src) return false;
        if (src.startsWith("data:") && (img.naturalWidth || 0) < 200) return false;

        const w = img.naturalWidth || img.width || img.getBoundingClientRect().width;
        const h = img.naturalHeight || img.height || img.getBoundingClientRect().height;
        if (w < MIN_SIZE || h < MIN_SIZE) return false;

        const cs = getComputedStyle(img);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // LAYERS 1 & 2 METADATA / PIXEL
    // ═══════════════════════════════════════════════════════════════════════════

    const AI_KEYWORDS = [
        "midjourney", "dall-e", "dalle", "stable-diffusion", "stablediffusion", "stable diffusion",
        "adobe firefly", "canva ai", "bing image creator", "leonardo ai", "stockcake", "freepik",
        "tensor.art", "novelai", "artbreeder", "runway", "ai generated", "ai art", "made with ai",
        "created by ai", "created with ai", "this person does not exist", "thispersondoesnotexist",
        "gan", "deepfake", "aigc", "dreamstudio", "ideogram", "kling", "pika", "civitai", "getimg",
        "nightcafe", "huggingface", "replicate", "invokeai", "comfyui", "automatic1111", "sora",
        "seaart", "pixai", "waifu", "artificial intelligence generated", "ai-generated",
    ];
    const REAL_KEYWORDS = [
        "photo", "photograph", "camera", "nikon", "canon", "iphone", "reuters", "ap photo",
        "getty", "shutterstock", "unsplash", "wikimedia", "nasa", "dslr",
    ];
    const AI_DOMAINS = ["midjourney.com", "civitai.com", "getimg.ai", "nightcafe.studio", "leonardo.ai", "stockcake.com", "freepik.com", "tensor.art", "seaart.ai", "pixai.art", "artbreeder.com"];
    const REAL_DOMAINS = [
        // News & press agencies
        "reuters.com", "bbc.com", "apnews.com", "nasa.gov", "wikimedia.org", "unsplash.com",
        "nytimes.com", "theguardian.com", "washingtonpost.com", "cnn.com", "nbcnews.com",
        "foxnews.com", "abcnews.go.com", "cbsnews.com", "npr.org", "bbc.co.uk",
        // Celebrity / entertainment (real photos of real people)
        "people.com", "tmz.com", "eonline.com", "justjared.com", "dailymail.co.uk",
        "hollywoodreporter.com", "variety.com", "imdb.com", "usmagazine.com",
        "cosmopolitan.com", "vogue.com", "elle.com", "harpersbazaar.com",
        // Stock photo — real cameras, real people
        "gettyimages.com", "shutterstock.com", "istockphoto.com", "pexels.com",
    ];

    const PAGE_AI_BOOST = (function () {
        const sig = (location.href + " " + document.title).toLowerCase();
        let b = 0;
        for (const kw of AI_KEYWORDS) { if (sig.includes(kw)) b += 30; }
        for (const kw of REAL_KEYWORDS) { if (sig.includes(kw)) b -= 20; }
        for (const d of AI_DOMAINS) { if (location.hostname.includes(d)) b += 60; }
        for (const d of REAL_DOMAINS) { if (location.hostname.includes(d)) b -= 20; }
        return Math.max(0, Math.min(70, b));
    })();

    const IS_GOOGLE = location.hostname.includes("google.com") && location.pathname.includes("/search");

    function getMetadataScore(img) {
        const parts = [getBestSrc(img), img.alt || "", img.title || ""];
        const a = img.closest("a"); if (a) parts.push(a.href || "");
        let el = img.parentElement;
        for (let i = 0; i < 3 && el && el !== document.body; i++) {
            for (const attr of el.attributes) { if (attr.name.startsWith("data-")) parts.push(attr.value); }
            parts.push((el.textContent || "").slice(0, 200));
            el = el.parentElement;
        }
        for (const attr of img.attributes) { if (attr.name.startsWith("data-")) parts.push(attr.value); }
        const sig = parts.join(" ").toLowerCase();
        let score = PAGE_AI_BOOST;
        for (const kw of AI_KEYWORDS) { if (sig.includes(kw)) score += 40; }
        for (const kw of REAL_KEYWORDS) { if (sig.includes(kw)) score -= 30; }
        const dom = location.hostname.toLowerCase();
        for (const d of AI_DOMAINS) { if (dom.includes(d)) score += 60; }
        for (const d of REAL_DOMAINS) { if (dom.includes(d)) score -= 30; } // stronger penalty
        return Math.max(0, Math.min(100, score));
    }

    async function getPixelScore(img) {
        try {
            const SZ = 64, c = document.createElement("canvas");
            c.width = c.height = SZ;
            const ctx = c.getContext("2d");
            ctx.drawImage(img, 0, 0, SZ, SZ);
            const { data } = ctx.getImageData(0, 0, SZ, SZ);
            const n = SZ * SZ;
            let rS = 0, gS = 0, bS = 0;
            for (let i = 0; i < data.length; i += 4) { rS += data[i]; gS += data[i + 1]; bS += data[i + 2]; }
            const rM = rS / n, gM = gS / n, bM = bS / n;
            let rV = 0, gV = 0, bV = 0;
            for (let i = 0; i < data.length; i += 4) { rV += (data[i] - rM) ** 2; gV += (data[i + 1] - gM) ** 2; bV += (data[i + 2] - bM) ** 2; }
            const avgVar = (rV + gV + bV) / (3 * n);
            let sm = 0, tot = 0;
            for (let r = 0; r < SZ; r++) for (let c2 = 0; c2 < SZ - 1; c2++) {
                const i = (r * SZ + c2) * 4, j = i + 4;
                if (Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]) < 15) sm++;
                tot++;
            }
            if (avgVar < 400 || sm / tot > 0.6) return 75;
            if (avgVar > 3500) return 15;
            return 45;
        } catch (_) { return -1; }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // API CALL — routed through background.js (avoids CORS, uses browser cookies)
    // background.js:analyzeImage fetches the image bytes then POSTs to /analyze
    // ═══════════════════════════════════════════════════════════════════════════

    function callAPI(src, attempt = 0) {
        return new Promise((resolve) => {
            const timeout = setTimeout(() => resolve("TIMEOUT"), 60000); // ensemble cold-start can take ~40-60s
            try {
                browser.runtime.sendMessage(
                    { action: "analyzeImage", imageUrl: src },
                    (response) => {
                        clearTimeout(timeout);
                        if (browser.runtime.lastError) {
                            console.warn("[DeepGuard] sendMessage error:", browser.runtime.lastError.message);
                            return resolve(null);
                        }
                        if (!response || response.error) {
                            console.warn("[DeepGuard] Bad response:", response);
                            return resolve(null);
                        }
                        resolve(response.fake_probability ?? response.score ?? 0);
                    }
                );
            } catch (e) {
                clearTimeout(timeout);
                resolve(null);
            }
        }).then(async (result) => {
            if (result === "TIMEOUT" || result === null) {
                if (attempt === 0) return callAPI(src, 1);
                return null;
            }
            return result;
        });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // OVERLAYS  (position:absolute inside positioned parent — scroll-safe!)
    // ═══════════════════════════════════════════════════════════════════════════

    function applyBlurOverlay(img, { pct, verdict }) {
        removeImgOverlay(img);
        const isFake = verdict === "FAKE";
        const cssClass = isFake ? "dg-fake" : "dg-likely";
        const badgeCls = isFake ? "dg-fake-badge" : "dg-likely-badge";
        const label = isFake ? `🚨 AI Generated — ${pct}%` : `⚠️ Likely AI / Heavily Manipulated — ${pct}%`;

        // Ensure parent is position:relative so absolute child is contained
        const parent = img.parentElement;
        if (!parent) return;
        const pos = getComputedStyle(parent).position;
        if (pos === "static") parent.style.position = "relative";

        const overlay = document.createElement("div");
        overlay.className = `dg-ai-overlay ${cssClass} deepguard-overlay`;
        overlay.innerHTML = `
            <span class="dg-badge ${badgeCls} deepguard-overlay">${label}</span>
            <span class="dg-reveal-hint deepguard-overlay">click to reveal</span>
        `;
        // Click = remove blur overlay (image revealed)
        overlay.addEventListener("click", (e) => {
            e.stopPropagation();
            overlay.remove();
            img._dgOverlay = null;
        });
        parent.appendChild(overlay);
        img._dgOverlay = overlay;
    }

    function removeImgOverlay(img) {
        if (img._dgOverlay) { img._dgOverlay.remove(); img._dgOverlay = null; }
        img.classList.remove("dg-scanning-img");
    }

    // ── Scanning ring on the image ────────────────────────────────────────────
    function markScanning(img) { img.classList.add("dg-scanning-img"); }
    function unmarkScanning(img) { img.classList.remove("dg-scanning-img"); }

    // ═══════════════════════════════════════════════════════════════════════════
    // SCAN PIPELINE
    // ═══════════════════════════════════════════════════════════════════════════

    function enqueue(img) {
        if (!scanning) return;
        if (!isEligible(img)) return;
        scannedElements.add(img);
        totalCount++;
        scanQueue.push(img);
        updateRadarStats();
        processQueue();
    }

    function processQueue() {
        while (scanQueue.length > 0 && activeCount < MAX_CONCURRENT) {
            const img = scanQueue.shift();
            activeCount++;
            runPipeline(img).finally(() => {
                activeCount--;
                processQueue();
            });
        }
    }

    // ── Context-wait constants ─────────────────────────────────────────────────
    const CTX_WAIT_TIMEOUT_MS = 12000; // max wait per image for Gemini to respond
    const CTX_POLL_INTERVAL_MS = 200;   // polling cadence

    // Promise that resolves with the context score for `img`, or null if:
    //   (a) this image wasn't included in any Gemini batch → resolve immediately
    //   (b) Gemini has responded for this image → resolve immediately
    //   (c) timeout reached → resolve null (model-only verdict)
    function waitForContext(img) {
        // Already have a score → done
        if (contextBoostMap.has(img)) return Promise.resolve(contextBoostMap.get(img));
        // Image was never sent to Gemini (scrolled in after batch) → skip wait entirely
        if (!contextSentSet.has(img)) return Promise.resolve(null);
        // Image IS in a pending batch → poll until it arrives or we time out
        return new Promise((resolve) => {
            const deadline = Date.now() + CTX_WAIT_TIMEOUT_MS;
            const poll = () => {
                if (contextBoostMap.has(img)) return resolve(contextBoostMap.get(img));
                if (Date.now() > deadline || !scanning) return resolve(null);
                setTimeout(poll, CTX_POLL_INTERVAL_MS);
            };
            setTimeout(poll, CTX_POLL_INTERVAL_MS);
        });
    }

    // 60 % visual model + 40 % LLM context → final percentage
    function computeWeightedPct(modelPct, ctxScore) {
        if (ctxScore === null) return modelPct;           // no context → trust model fully
        const ctxPct = Math.max(0, Math.min(100, ctxScore));
        return Math.round(modelPct * 0.6 + ctxPct * 0.4);
    }

    async function runPipeline(img) {
        markScanning(img);
        const src = getBestSrc(img);
        const shortSrc = src.split("/").pop().split("?")[0].slice(0, 30) || "image";
        setLabel(`🔍 ${shortSrc}`);

        let pct, verdict;

        // L1 & L2 are fast heuristics — skip context blend (high-confidence fast-path)
        if (!IS_GOOGLE) {
            const meta = getMetadataScore(img);
            if (meta >= 55) {
                pct = Math.min(meta, 99);
                verdict = pct >= 80 ? "FAKE" : "LIKELY FAKE";
                return finalize(img, pct, verdict);
            }
            if (meta <= 5) return finalize(img, meta, "REAL");

            const px = await getPixelScore(img);
            if (px !== -1 && px >= 70) return finalize(img, px, "LIKELY FAKE");
            if (px !== -1 && px <= 20) return finalize(img, px, "REAL");
        }

        // L3 — visual model (the expensive one; we'll blend with LLM context)
        const score = await callAPI(src);
        if (score === null) {
            unmarkScanning(img);
            setLabel("⚠️ API unreachable");
            scannedCount++;
            updateRadarStats();
            return;
        }
        const modelPct = Math.round(score * 100);

        // Wait for Gemini context score (may already be ready, or may still be computing)
        setLabel("⏳ Waiting for context…");
        const ctxScore = await waitForContext(img);

        // Weighted blend: 60% model + 40% LLM
        pct = computeWeightedPct(modelPct, ctxScore);
        verdict = pct >= 80 ? "FAKE" : pct >= 72 ? "LIKELY FAKE" : "REAL";

        // Debug info in console so you can tune thresholds
        console.log(
            `[DeepGuard] ${shortSrc} → model=${modelPct}% ctx=${ctxScore ?? "n/a"} weighted=${pct}% → ${verdict}`
        );

        finalize(img, pct, verdict);
    }

    function finalize(img, pct, verdict) {
        unmarkScanning(img);
        if (verdict === "FAKE" || verdict === "LIKELY FAKE") {
            applyBlurOverlay(img, { pct, verdict });
            flaggedCount++;
        }
        scannedCount++;
        setLabel(verdict !== "REAL" ? `🚨 ${verdict} — ${pct}%` : `✓ Clean`);
        updateRadarStats();

        if (!scanning && scanQueue.length === 0 && activeCount === 0) {
            stopRadarAnimation();
            setLabel(`Done — ${flaggedCount} AI image${flaggedCount !== 1 ? "s" : ""} found`);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // VIEWPORT DISCOVERY  (IntersectionObserver)
    // ═══════════════════════════════════════════════════════════════════════════

    function startIntersectionObserver() {
        intersObs = new IntersectionObserver((entries) => {
            for (const e of entries) {
                if (e.isIntersecting && e.target instanceof HTMLImageElement) {
                    intersObs.unobserve(e.target); // only process once
                    if (e.target.complete) {
                        enqueue(e.target);
                    } else {
                        e.target.addEventListener("load", () => enqueue(e.target), { once: true });
                    }
                }
            }
        }, { threshold: 0.1 });

        // Observe all current images
        document.querySelectorAll("img").forEach(observeImg);

        // MutationObserver for newly added images
        mutObs = new MutationObserver((mutations) => {
            if (!scanning) return;
            for (const m of mutations) {
                if (m.type === "childList") {
                    for (const node of m.addedNodes) {
                        if (node.nodeType !== 1) continue;
                        if (node.tagName === "IMG") observeImg(node);
                        else if (node.querySelectorAll) node.querySelectorAll("img").forEach(observeImg);
                    }
                } else if (m.type === "attributes" && m.target.tagName === "IMG") {
                    observeImg(m.target);
                }
            }
        });
        mutObs.observe(document.body, {
            childList: true, subtree: true,
            attributes: true, attributeFilter: ["src", "data-src", "data-iurl", "data-original"],
        });
    }

    function observeImg(img) {
        if (!scanning || scannedElements.has(img)) return;
        // Quick size pre-check before handing to intersection observer
        const src = getBestSrc(img);
        if (!src || (src.startsWith("data:") && (img.naturalWidth || 0) < 200)) return;
        intersObs && intersObs.observe(img);
    }

    function stopObservers() {
        if (intersObs) { intersObs.disconnect(); intersObs = null; }
        if (mutObs) { mutObs.disconnect(); mutObs = null; }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // START / STOP
    // ═══════════════════════════════════════════════════════════════════════════

    function removeAllOverlays() {
        document.querySelectorAll(".deepguard-overlay").forEach(el => {
            if (el.id !== "dg-radar") el.remove();
        });
        document.querySelectorAll("img").forEach(img => {
            img._dgOverlay = null;
            img.classList.remove("dg-scanning-img");
        });
        scannedElements = new WeakSet();
        scannedCount = flaggedCount = totalCount = activeCount = 0;
        scanQueue.length = 0;
        contextBoostMap = new Map();
        contextSentSet = new WeakSet();
    }

    // ══════════════════════════════════════════════════════════════════════════
    // GEMINI CONTEXT SCORING  (Layer 0 — runs async, does NOT block scanning)
    // ══════════════════════════════════════════════════════════════════════════
    //
    // Strategy:
    //   1. Wait 5 s after scan start for the page image list to stabilise.
    //   2. Collect ALL eligible images, build metadata objects.
    //   3. Split into token-safe batches (≤ CHAR_THRESHOLD chars of JSON payload).
    //   4. Send one batch to backend → /context-analyze, wait for response,
    //      apply scores to contextBoostMap immediately (incremental).
    //   5. Delay 5 s between consecutive batches to stay under 15 RPM free limit.
    //
    // contextBoostMap is keyed by the img element; getMetadataScore reads it
    // live, so any batch that finishes later still benefits images not yet scanned.

    const CTX_STABILISE_MS = 1000;   // wait 1s for page to settle before first batch
    const CTX_BATCH_DELAY_MS = 4000; // delay between consecutive batches (free tier: 15 RPM)
    const CTX_CHAR_THRESHOLD = 80000; // ~20k tokens — well under Gemini 2.0 Flash limit

    // Collect compact but high-signal metadata per image.
    // Keep strings short — we're batching many images into one prompt.
    const _ogSiteName = document.querySelector('meta[property="og:site_name"]')?.content?.slice(0, 40) || "";
    const _ogType = document.querySelector('meta[property="og:type"]')?.content?.slice(0, 30) || "";

    function buildImageInfo(img, index) {
        // Prefer figcaption > article/card text (more semantically meaningful, shorter)
        const caption = img.closest("figure")?.querySelector("figcaption")?.textContent?.trim().slice(0, 80)
            || (img.closest("article, [class*='caption'], [class*='card']") || img.parentElement)
                ?.textContent?.trim().slice(0, 80)
            || "";
        return {
            index,
            site: _ogSiteName,           // e.g. "TMZ", "Civitai", "Instagram"
            og_type: _ogType,            // e.g. "article", "website"
            alt: (img.alt || "").slice(0, 60),
            src_hint: getBestSrc(img).split("/").slice(-2).join("/").split("?")[0].slice(0, 70),
            caption: caption.slice(0, 80),
        };
    }

    function sendContextBatch(imgs, infos) {
        return new Promise((resolve) => {
            const timeout = setTimeout(resolve, 20000); // hard timeout per batch
            browser.runtime.sendMessage(
                {
                    action: "contextAnalyze",
                    pageUrl: location.href,
                    pageTitle: document.title,
                    images: infos,
                },
                (response) => {
                    clearTimeout(timeout);
                    if (browser.runtime.lastError || !response || !response.scores) return resolve();
                    for (const { index, score } of response.scores) {
                        if (imgs[index]) contextBoostMap.set(imgs[index], score);
                    }
                    resolve(response.scores);
                }
            );
        });
    }

    async function fetchContextScores() {
        // 1. Wait for page to stabilise
        // Collect eligible images immediately — fire Gemini without any delay
        const imgs = Array.from(document.querySelectorAll("img")).filter(isEligible);
        if (imgs.length === 0) return;

        // 3. Split into token-safe batches
        const batches = [];          // each entry: { imgs: img[], infos: object[] }
        let curImgs = [], curInfos = [], curChars = 0;

        imgs.forEach((img, i) => {
            const info = buildImageInfo(img, i);
            const chars = JSON.stringify(info).length;
            if (curChars + chars > CTX_CHAR_THRESHOLD && curImgs.length > 0) {
                batches.push({ imgs: curImgs, infos: curInfos });
                curImgs = []; curInfos = []; curChars = 0;
            }
            // Mark as "sent" so waitForContext knows to poll (not resolve null immediately)
            contextSentSet.add(img);
            curImgs.push(img); curInfos.push(info); curChars += chars;
        });
        if (curImgs.length > 0) batches.push({ imgs: curImgs, infos: curInfos });

        const totalBatches = batches.length;
        let allFlagged = 0;

        // 4. Send batches one at a time with delay between them
        for (let b = 0; b < batches.length; b++) {
            if (!scanning) break;
            const batchLabel = totalBatches > 1 ? ` (${b + 1}/${totalBatches})` : "";
            setLabel(`🤖 Gemini context${batchLabel}…`);

            const scores = await sendContextBatch(batches[b].imgs, batches[b].infos);
            if (scores) allFlagged += scores.filter(s => s.score >= 70).length;

            // 5. Rate-limit gap between batches (skip after last)
            if (b < batches.length - 1) {
                setLabel(`⏳ Rate-limit gap (${CTX_BATCH_DELAY_MS / 1000}s)…`);
                await new Promise(r => setTimeout(r, CTX_BATCH_DELAY_MS));
            }
        }

        if (!scanning) return;
        setLabel(allFlagged > 0
            ? `🤖 Gemini: ${allFlagged} suspicious — scanning…`
            : `🤖 Context clear — scanning…`);
    }

    async function startScan() {
        if (scanning) { stopScan(); return; }
        scanning = true;
        removeAllOverlays();
        createRadar();
        startRadarAnimation();
        updateRadarStats();
        setLabel("Starting scan…");
        // Start the intersection observer immediately — don't wait for Gemini.
        // Context scores trickle in and benefit any image not yet finalized.
        startIntersectionObserver();
        // Fire Gemini context pass async in parallel with scanning.
        fetchContextScores(); // intentionally NOT awaited
    }

    function stopScan() {
        scanning = false;
        stopObservers();
        stopRadarAnimation();
        scanQueue.length = 0;
        // Remove all overlays + radar
        document.querySelectorAll(".deepguard-overlay").forEach(el => el.remove());
        document.querySelectorAll("img").forEach(img => {
            img._dgOverlay = null;
            img.classList.remove("dg-scanning-img");
        });
        scannedElements = new WeakSet();
        scannedCount = flaggedCount = totalCount = activeCount = 0;
        radarEl = radarCtx = null;
    }

    window.__deepguardToggle = startScan;

    // ═══════════════════════════════════════════════════════════════════════════
    // VIDEO FRAME SCANNING
    // ═══════════════════════════════════════════════════════════════════════════

    function setupVideoScanning() {
        const attach = (video) => {
            video.addEventListener("pause", () => {
                if (video._dgVideoScanned || video.videoWidth < 80) return;
                video._dgVideoScanned = true;
                const c = document.createElement("canvas");
                c.width = video.videoWidth; c.height = video.videoHeight;
                try { c.getContext("2d").drawImage(video, 0, 0); } catch (_) { video._dgVideoScanned = false; return; }
                const frameData = c.toDataURL("image/jpeg", .8).split(",")[1];
                browser.runtime.sendMessage(
                    { action: "analyzeVideoFrame", frameData, url: video.src || location.href },
                    (res) => {
                        if (browser.runtime.lastError || !res || res.error) return;
                        const pct = Math.round((res.fake_probability ?? 0) * 100);
                        const verdict = pct >= 80 ? "FAKE" : pct >= 65 ? "LIKELY FAKE" : "REAL";
                        if (verdict !== "REAL") applyBlurOverlay(video, { pct, verdict });
                        setTimeout(() => removeImgOverlay(video), 6000);
                    }
                );
            }, { once: true });
        };
        document.querySelectorAll("video").forEach(attach);
        new MutationObserver((muts) => {
            for (const m of muts) for (const n of m.addedNodes) {
                if (n.nodeType !== 1) continue;
                if (n.tagName === "VIDEO") attach(n);
                else if (n.querySelectorAll) n.querySelectorAll("video").forEach(attach);
            }
        }).observe(document.body, { childList: true, subtree: true });
    }

    // ── Message listener ──────────────────────────────────────────────────────
    browser.runtime.onMessage.addListener((msg) => {
        if (msg.action === "startPageScan" || msg.action === "deepguard-scan-page") startScan();
        if (msg.action === "deepguard-stop-scan") stopScan();
    });

    // ── Init ──────────────────────────────────────────────────────────────────
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", setupVideoScanning);
    } else {
        setupVideoScanning();
    }

})();
