(() => {
    'use strict';

    if (window.__GEMINI_AUTO_EXT_LOADED__) return;
    window.__GEMINI_AUTO_EXT_LOADED__ = true;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    let keepAliveTimer = null;
    let cancelRequested = false;
    let currentGeminiJob = null;
    const setKeepAlive = (on) => {
        if (on && !keepAliveTimer) {
            keepAliveTimer = setInterval(() => {
                if (!chrome?.runtime?.id) {
                    setKeepAlive(false);
                    return;
                }
                try {
                    const p = chrome.runtime.sendMessage({ type: 'KEEPALIVE' });
                    if (p && typeof p.catch === 'function') {
                        p.catch(() => {});
                    }
                } catch (_) {
                    setKeepAlive(false);
                }
            }, 15000);
        } else if (!on && keepAliveTimer) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = null;
        }
    };

    const waitForPreview = async (timeoutMs = 5000) => {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            if (hasAttachmentPreview()) return true;
            await sleep(250);
        }
        return false;
    };

    // In-memory video chunk reassembly & verified cache (keyed by videoUrl + sessionKey)
    const activeTransfers = new Map();
    let cachedVideo = null; // { videoUrl, sessionKey, filename, file }

    const clearTransferEntry = (entry) => {
        if (entry && Array.isArray(entry.chunks)) {
            entry.chunks.length = 0;
        }
    };

    const clearAllTransfers = () => {
        for (const entry of activeTransfers.values()) {
            clearTransferEntry(entry);
        }
        activeTransfers.clear();
    };

    const base64ToUint8 = (b64) => {
        const bin = atob(b64);
        const len = bin.length;
        const out = new Uint8Array(len);
        for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
        return out;
    };

    const isElementTrulyVisible = (el) => {
        if (!el || !el.isConnected) return false;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-hidden') === 'true') {
            return false;
        }
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
            return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    };

    const getResponseNodes = () => {
        const raw = Array.from(
            document.querySelectorAll('model-response, [data-message-author-role="model"], [data-test-id="model-response"]')
        );
        return raw.filter((el) => !raw.some((other) => other !== el && other.contains(el)));
    };

    const getResponseText = (node) => {
        if (!node) return '';
        const content = node.querySelector('message-content, .markdown, .model-response-text');
        const target = content || node;
        if (target.querySelector && target.querySelector('model-thoughts, .thoughts-container, [data-test-id*="thought" i]')) {
            const clone = target.cloneNode(true);
            clone.querySelectorAll('model-thoughts, .thoughts-container, [data-test-id*="thought" i]').forEach((el) => el.remove());
            const cleaned = (clone.innerText || clone.textContent || '').trim();
            if (cleaned) return cleaned;
        }
        return (target.innerText || target.textContent || '').trim();
    };

    const matchesGeminiModel = (text, targetMode) => {
        const t = String(text || '').toLowerCase();
        if (targetMode === 'thinking') {
            return /\b(thinking|reasoning|deep\s*think|pro)\b/i.test(t);
        }
        if (targetMode === 'fast') {
            return /\b(fast|flash|quickly)\b/i.test(t) && !/\bthinking\b/i.test(t);
        }
        return false;
    };

    const findModelPickerBtn = () => {
        const explicit = [
            'button[data-test-id*="bard-mode-menu-button" i]',
            'bard-mode-switcher button',
            'button.input-area-switch',
            'button[aria-label*="switch model" i]',
            'button[aria-label*="select model" i]',
            'button[aria-label*="mode picker" i]',
            'button[aria-label*="model picker" i]',
        ];
        for (const sel of explicit) {
            const hit = Array.from(document.querySelectorAll(sel)).find((el) => isElementTrulyVisible(el));
            if (hit) return hit;
        }
        // Fallback: short visible model button inside composer or top bar
        const allBtns = Array.from(document.querySelectorAll('button')).filter((el) => {
            if (!isElementTrulyVisible(el)) return false;
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt || txt.length > 32) return false;
            return /^(fast|thinking|pro|flash|2\.\d\s*(flash|pro)|3(?:\.\d)?\s*(fast|thinking|pro))$/i.test(txt);
        });
        return allBtns[0] || null;
    };

    const ensureGeminiModel = async (targetMode) => {
        const mode = String(targetMode || '').trim().toLowerCase();
        if (mode !== 'fast' && mode !== 'thinking') {
            return { ok: true, skipped: true };
        }
        const pickerBtn = findModelPickerBtn();
        if (!pickerBtn) {
            return { ok: false, fallback: true, reason: 'model dropdown nahi mila' };
        }

        const currentLabel = (pickerBtn.innerText || pickerBtn.textContent || '').replace(/\s+/g, ' ').trim();
        if (matchesGeminiModel(currentLabel, mode)) {
            return { ok: true, switched: false, from: currentLabel, to: currentLabel };
        }

        pickerBtn.click();
        const menuItems = await new Promise((resolve) => {
            const end = Date.now() + 2500;
            const check = () => {
                const items = Array.from(
                    document.querySelectorAll(
                        '[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, bard-mode-switcher-item, button.mode-option'
                    )
                ).filter((el) => {
                    if (!el || !el.isConnected) return false;
                    const st = window.getComputedStyle(el);
                    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                });
                if (items.length > 0) return resolve(items);
                if (Date.now() >= end) return resolve([]);
                setTimeout(check, 80);
            };
            check();
        });

        if (!menuItems.length) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            return { ok: false, fallback: true, reason: 'model menu khula nahi', from: currentLabel };
        }

        const isDisabledOrQuota = (el, txt) =>
            Boolean(
                el.disabled ||
                el.getAttribute('aria-disabled') === 'true' ||
                /\b(upgrade|limit\s*reached|quota|reached\s*your\s*limit|unavailable|subscribe)\b/i.test(txt)
            );

        const primaryRe = mode === 'thinking' ? /\bthinking\b/i : /\bfast\b/i;
        const secondaryRe = mode === 'thinking' ? /\b(pro|reasoning|deep\s*think)\b/i : /\bflash\b/i;

        const candidates = menuItems.map((el) => ({
            el,
            txt: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
        }));

        const chosen =
            candidates.find((c) => primaryRe.test(c.txt) && !isDisabledOrQuota(c.el, c.txt)) ||
            candidates.find((c) => secondaryRe.test(c.txt) && !isDisabledOrQuota(c.el, c.txt)) ||
            null;

        if (!chosen) {
            const blocked = candidates.some((c) => (primaryRe.test(c.txt) || secondaryRe.test(c.txt)) && isDisabledOrQuota(c.el, c.txt));
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            return {
                ok: false,
                fallback: true,
                reason: blocked ? `${mode} quota/limit hit` : `${mode} option menu me nahi mila`,
                from: currentLabel,
            };
        }

        chosen.el.click();
        await sleep(600);
        // Close overlay if still open
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await sleep(200);
        const afterBtn = findModelPickerBtn() || pickerBtn;
        const afterLabel = (afterBtn.innerText || afterBtn.textContent || '').replace(/\s+/g, ' ').trim();
        return {
            ok: true,
            switched: true,
            from: currentLabel,
            to: afterLabel || chosen.txt.slice(0, 24),
        };
    };

    const isGeminiGenerating = () => {
        const composer = getComposer();
        const isUnrelatedStop = (el) => {
            const meta = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('mattooltip') || ''} ${el.getAttribute('title') || ''}`;
            return /\b(listen|audio|speech|speak|read|tts|mic|voice|dictat|record|camera|screen|video|live|share)\b/i.test(meta);
        };

        // Primary: explicit response-generation stop selectors anywhere in Gemini
        const explicitSelectors = [
            'button[aria-label*="stop response" i]',
            'button[aria-label*="stop generating" i]',
            'button[aria-label*="stop streaming" i]',
            'button[mattooltip*="stop response" i]',
            'button[mattooltip*="stop generating" i]',
            'button[data-test-id*="stop-button" i]',
            'button[data-test-id*="stop-generating" i]',
        ];
        for (const sel of explicitSelectors) {
            const matches = Array.from(document.querySelectorAll(sel));
            if (matches.some((el) => isElementTrulyVisible(el) && !isUnrelatedStop(el))) {
                return true;
            }
        }

        // Fallback: composer-scoped generic "Stop" button (ignores unrelated page/extension buttons)
        const composerBtns = Array.from(
            composer.querySelectorAll('button[aria-label*="stop" i], button[mattooltip*="stop" i], button.stop-button')
        );
        return composerBtns.some((el) => isElementTrulyVisible(el) && !isUnrelatedStop(el));
    };

    const hasCompleteLookingReply = (tableHtml, text) => {
        if (tableHtml) {
            const trCount = (tableHtml.match(/<tr\b/gi) || []).length;
            if (trCount >= 2) return true;
        }
        const trimmed = (text || '').trim();
        if (/^READY[.!]?$/i.test(trimmed)) return true;
        const pipeLines = trimmed.split('\n').filter((l) => l.includes('|') && l.trim().length > 3);
        if (pipeLines.length >= 2) return true;
        return false;
    };

    const getComposer = () =>
        document.querySelector('input-area-v2') ||
        document.querySelector('rich-textarea')?.closest('form') ||
        document.querySelector('.input-area-container') ||
        document.querySelector('.input-area') ||
        document.body;

    const hasAttachmentPreview = () => {
        const composer = getComposer();
        return Boolean(
            composer.querySelector(
                'uploader-file-preview, file-preview, video, img[src^="blob:"], img[src^="data:"], [class*="file-preview"], [class*="attachment"], mat-chip'
            )
        );
    };

    const findVisibleButton = (selectors) => {
        for (const sel of selectors) {
            const list = Array.from(document.querySelectorAll(sel));
            const visible = list.find((el) => isElementTrulyVisible(el));
            if (visible) return visible;
        }
        return null;
    };

    const attachFileObject = async (file) => {
        const dt = new DataTransfer();
        dt.items.add(file);

        // Method 1: Existing <input type="file">
        const tryInputs = () => {
            const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
            if (!inputs.length) return false;
            // Prefer input accepting video/* or */*
            const inp =
                inputs.find((i) => /video|\*\/\*/i.test(i.accept || '')) ||
                inputs[0];
            inp.files = dt.files;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        };

        if (tryInputs()) {
            if (await waitForPreview(5000)) return { ok: true, method: 'input[type=file]' };
        }

        // Method 2: Click "+" / Upload menu to make Gemini mount <input type="file">
        const uploadBtn = findVisibleButton([
            'button[aria-label*="upload" i]',
            'button[aria-label*="add files" i]',
            'button[aria-label*="attach" i]',
            'button[mattooltip*="upload" i]',
            'button.upload-card-button',
        ]);
        if (uploadBtn) {
            uploadBtn.click();
            await sleep(700);
            const attached = tryInputs();
            // Close menu overlay
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            if (attached) {
                if (await waitForPreview(5000)) return { ok: true, method: 'menu+input' };
            }
        }

        // Method 3: Drag-and-drop event directly on Gemini composer dropzone
        const composer = getComposer();
        const dropTargets = [
            document.querySelector('rich-textarea div[contenteditable="true"]'),
            document.querySelector('.ql-editor'),
            composer,
        ].filter(Boolean);

        for (const target of dropTargets) {
            const dtDrop = new DataTransfer();
            dtDrop.items.add(file);
            for (const evtName of ['dragenter', 'dragover', 'drop']) {
                const ev = new DragEvent(evtName, {
                    bubbles: true,
                    cancelable: true,
                    dataTransfer: dtDrop,
                });
                target.dispatchEvent(ev);
            }
            if (await waitForPreview(5000)) return { ok: true, method: 'drag-drop' };
        }

        return { ok: false, error: 'Gemini me video attach nahi ho saka (preview appear nahi hua).' };
    };

    const waitForUploadReady = async (timeoutMs = 240000) => {
        const start = Date.now();
        let sawAttachment = false;
        await sleep(1200);

        while (Date.now() - start < timeoutMs) {
            if (cancelRequested) {
                return { ok: false, canceled: true, error: 'Paused/Stopped during upload.' };
            }
            const composer = getComposer();
            const attached = hasAttachmentPreview();
            if (attached) sawAttachment = true;

            const hasSpinner = Boolean(
                composer.querySelector(
                    'mat-progress-spinner, mat-spinner, [role="progressbar"], [aria-busy="true"], [class*="spinner"], [class*="uploading"], [class*="loading"]'
                )
            );
            const sendBtn =
                composer.querySelector('button[aria-label*="send" i], button[aria-label*="submit" i], button.send-button') ||
                document.querySelector('button[aria-label*="send" i], button.send-button');
            const sendReady = Boolean(
                sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true'
            );

            if (sawAttachment && !hasSpinner && sendReady) {
                return { ok: true };
            }
            await sleep(900);
        }
        return { ok: false, error: 'Gemini video upload timeout ho gaya.' };
    };

    const fillPrompt = async (text) => {
        const editor =
            document.querySelector('rich-textarea div[contenteditable="true"]') ||
            document.querySelector('div.ql-editor[contenteditable="true"]') ||
            document.querySelector('div[role="textbox"][contenteditable="true"]');

        if (!editor) return { ok: false, error: 'Gemini prompt box nahi mila.' };

        const clearEditor = async () => {
            editor.focus();
            try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(editor);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('delete', false);
            } catch (_) {}
            await sleep(100);
        };

        const compactLen = (s) => String(s || '').replace(/\s+/g, ' ').trim().length;
        const expectedLen = compactLen(text);
        const isCompleteEnough = () => {
            const actualLen = compactLen(editor.innerText || editor.textContent || '');
            return actualLen > 0 && actualLen >= Math.floor(expectedLen * 0.95);
        };

        const waitMs = text.length > 5000 ? 450 : 250;
        await clearEditor();

        // Method 1: Synthetic paste preserves full text & newlines cleanly without triggering Enter-to-send
        try {
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            const pasteEvt = new ClipboardEvent('paste', {
                clipboardData: dt,
                bubbles: true,
                cancelable: true,
            });
            editor.dispatchEvent(pasteEvt);
            await sleep(waitMs);
        } catch (_) {}

        // Method 2: If empty or truncated, retry with execCommand('insertText')
        if (!isCompleteEnough()) {
            await clearEditor();
            try {
                document.execCommand('insertText', false, text);
                editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
                await sleep(waitMs);
            } catch (_) {}
        }

        // Method 3: If still incomplete, populate paragraph nodes directly so zero characters are lost
        if (!isCompleteEnough()) {
            await clearEditor();
            try {
                editor.innerHTML = '';
                const lines = String(text || '').split(/\r?\n/);
                const frag = document.createDocumentFragment();
                for (const line of lines) {
                    const p = document.createElement('p');
                    if (line) p.textContent = line;
                    else p.appendChild(document.createElement('br'));
                    frag.appendChild(p);
                }
                editor.appendChild(frag);
                editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
                editor.dispatchEvent(new Event('change', { bubbles: true }));
                await sleep(waitMs);
            } catch (_) {}
        }

        const actualFinalLen = compactLen(editor.innerText || editor.textContent || '');
        if (actualFinalLen === 0) {
            return { ok: false, error: 'Prompt box me text insert nahi ho saka.' };
        }
        if (expectedLen > 200 && actualFinalLen < Math.floor(expectedLen * 0.9)) {
            return {
                ok: false,
                error: `Prompt poora paste nahi hua (${actualFinalLen}/${expectedLen} chars). Retry karo.`,
            };
        }
        return { ok: true, length: actualFinalLen };
    };

    const pickBestTableHtml = (container) => {
        const tables = Array.from(container.querySelectorAll('table'));
        if (!tables.length) return '';
        if (tables.length === 1) return tables[0].outerHTML;

        let best = tables[0];
        let bestScore = -1;
        for (const t of tables) {
            const firstRow = t.querySelector('tr');
            const headerTxt = (firstRow ? firstRow.textContent : '').toLowerCase();
            const cols = firstRow ? firstRow.querySelectorAll('th, td').length : 0;
            const rows = t.querySelectorAll('tr').length;
            let score = rows;
            if (/clip/.test(headerTxt)) score += 20;
            if (/time/.test(headerTxt)) score += 10;
            if (/desc|caption/.test(headerTxt)) score += 10;
            if (/\bhand\b/.test(headerTxt)) score += 10;
            if (/action|status|result|decision/.test(headerTxt)) score += 10;
            if (cols >= 5) score += 8;
            if (score > bestScore) {
                bestScore = score;
                best = t;
            }
        }
        return best.outerHTML;
    };

    const waitForNewResponse = async (prevCount, timeoutMs = 240000, allowRetrySend = false, tryClickSend = null) => {
        const start = Date.now();
        let sawNew = false;
        let retriedSend = false;
        let lastStableSig = '';
        let lastText = '';
        let stableSince = 0;

        while (Date.now() - start < timeoutMs) {
            if (cancelRequested) {
                return { ok: false, canceled: true, error: 'Paused/Stopped while waiting for Gemini.' };
            }
            const responses = getResponseNodes();
            if (responses.length > prevCount) sawNew = true;

            const isGenerating = isGeminiGenerating();

            // Retry send ONCE after 12s only if prompt is still unsent AND send button is enabled
            if (allowRetrySend && tryClickSend && !sawNew && !isGenerating && !retriedSend && Date.now() - start > 12000) {
                const editor =
                    document.querySelector('rich-textarea div[contenteditable="true"]') ||
                    document.querySelector('div.ql-editor[contenteditable="true"]');
                const editorLen = editor ? (editor.innerText || '').trim().length : 0;
                const enabledSend = findVisibleButton([
                    'button[aria-label*="send" i]',
                    'button.send-button',
                    'button[mattooltip*="send" i]',
                ]);
                if (editorLen >= 10 && enabledSend) {
                    tryClickSend();
                    retriedSend = true;
                }
            }

            if (sawNew && responses.length > 0) {
                const last = responses[responses.length - 1];
                const text = getResponseText(last);
                const fullTextFallback = (last.innerText || '').trim();
                const effectiveText = text || fullTextFallback;
                const tableHtml = pickBestTableHtml(last);
                const stableSig = tableHtml || effectiveText;

                if (effectiveText || tableHtml) {
                    lastText = effectiveText;
                    if (stableSig !== lastStableSig) {
                        lastStableSig = stableSig;
                        stableSince = Date.now();
                    } else if (stableSince > 0) {
                        const stableFor = Date.now() - stableSince;
                        const doneNormal = !isGenerating && stableFor >= 2800;
                        // Safety fallback: if a stuck Stop button never hides, still complete once a table/READY stays unchanged 12s
                        const doneFallback = isGenerating && stableFor >= 12000 && hasCompleteLookingReply(tableHtml, effectiveText);
                        if (doneNormal || doneFallback) {
                            return {
                                ok: true,
                                tableHtml,
                                plainText: fullTextFallback || effectiveText,
                                hasTable: Boolean(tableHtml),
                                forcedComplete: doneFallback,
                            };
                        }
                    }
                }
            }
            await sleep(800);
        }

        return { ok: false, error: 'Gemini response timeout ho gaya.', plainText: lastText };
    };

    const executeGeminiTask = async ({ videoUrl, sessionKey, promptText, targetModel, uploadTimeoutMs, responseTimeoutMs }, onPhase = null) => {
        if (
            !cachedVideo ||
            cachedVideo.videoUrl !== videoUrl ||
            cachedVideo.sessionKey !== sessionKey
        ) {
            return { ok: false, error: 'Video cache mismatch — upload aborted for safety!' };
        }

        cancelRequested = false;
        setKeepAlive(true);
        try {
            let modelInfo = null;
            if (targetModel) {
                if (onPhase) onPhase('switching_model');
                modelInfo = await ensureGeminiModel(targetModel).catch((e) => ({
                    ok: false,
                    fallback: true,
                    reason: String(e?.message || e),
                }));
            }

            const prevCount = getResponseNodes().length;
            if (onPhase) onPhase('attaching');
            const attachRes = await attachFileObject(cachedVideo.file);
            if (!attachRes.ok) return { ...attachRes, modelInfo };

            if (onPhase) onPhase('uploading');
            const readyRes = await waitForUploadReady(uploadTimeoutMs || 240000);
            if (!readyRes.ok) return { ...readyRes, modelInfo };

            if (onPhase) onPhase('prompting');
            const fillRes = await fillPrompt(promptText);
            if (!fillRes.ok) return { ...fillRes, modelInfo };

            await sleep(350);
            if (onPhase) onPhase('waiting');
            const resp = await sendAndWaitResponse(prevCount, responseTimeoutMs || 240000);
            return { ...resp, attachMethod: attachRes.method, modelInfo };
        } finally {
            setKeepAlive(false);
        }
    };

    const sendAndWaitResponse = async (prevCount, timeoutMs = 240000) => {
        const tryClickSend = () => {
            const sendBtn = findVisibleButton([
                'button[aria-label*="send" i]',
                'button.send-button',
                'button[mattooltip*="send" i]',
            ]);
            if (sendBtn && sendBtn.getAttribute('aria-disabled') !== 'true') {
                sendBtn.click();
                return true;
            }
            const editor =
                document.querySelector('rich-textarea div[contenteditable="true"]') ||
                document.querySelector('div.ql-editor[contenteditable="true"]');
            if (editor) {
                editor.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
                );
                return true;
            }
            return false;
        };

        tryClickSend();
        return waitForNewResponse(prevCount, timeoutMs, true, tryClickSend);
    };

    // -------------------------------------------------------------------------
    // Message bridge with background.js
    // -------------------------------------------------------------------------
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        (async () => {
            try {
                switch (msg.type) {
                    case 'PING':
                        sendResponse({ ok: true, page: 'gemini', url: location.href });
                        break;

                    case 'CANCEL_WAIT':
                        cancelRequested = true;
                        sendResponse({ ok: true });
                        break;

                    case 'GET_GEMINI_COUNT':
                        sendResponse({ ok: true, count: getResponseNodes().length });
                        break;

                    case 'WAIT_GEMINI_RESPONSE': {
                        cancelRequested = false;
                        setKeepAlive(true);
                        try {
                            const responses = getResponseNodes();
                            if (responses.length <= msg.prevCount) {
                                // Check briefly if generation started
                                const waitStart = await waitForNewResponse(msg.prevCount, msg.timeoutMs || 60000, false, null);
                                sendResponse({ ...waitStart, attachMethod: 'resumed' });
                            } else {
                                const resp = await waitForNewResponse(msg.prevCount, msg.timeoutMs || 180000, false, null);
                                sendResponse({ ...resp, attachMethod: 'resumed' });
                            }
                        } finally {
                            setKeepAlive(false);
                        }
                        break;
                    }

                    case 'CHECK_VIDEO_CACHE': {
                        const hit = Boolean(
                            cachedVideo &&
                            msg.videoUrl &&
                            msg.sessionKey &&
                            cachedVideo.videoUrl === msg.videoUrl &&
                            cachedVideo.sessionKey === msg.sessionKey
                        );
                        sendResponse({
                            ok: true,
                            hit,
                            filename: hit ? cachedVideo.filename : '',
                            size: hit ? cachedVideo.file.size : 0,
                        });
                        break;
                    }

                    case 'PREPARE_VIDEO_TRANSFER': {
                        const { transferId, videoUrl, sessionKey, filename, expectedBytes } = msg;
                        clearAllTransfers();
                        // Release old cached video immediately on cache-miss so two videos never coexist in RAM
                        if (
                            cachedVideo &&
                            (cachedVideo.videoUrl !== videoUrl || cachedVideo.sessionKey !== sessionKey)
                        ) {
                            cachedVideo = null;
                        }
                        activeTransfers.set(transferId, {
                            chunks: [],
                            receivedBytes: 0,
                            expectedBytes: Number(expectedBytes || 0),
                            videoUrl,
                            sessionKey,
                            filename,
                        });
                        sendResponse({ ok: true });
                        break;
                    }

                    case 'VIDEO_CHUNK': {
                        const { transferId, chunkIndex, totalChunks, totalBytes, data, videoUrl, sessionKey, filename } = msg;
                        let entry = activeTransfers.get(transferId);
                        if (!entry) {
                            clearAllTransfers();
                            if (
                                cachedVideo &&
                                (cachedVideo.videoUrl !== videoUrl || cachedVideo.sessionKey !== sessionKey)
                            ) {
                                cachedVideo = null;
                            }
                            entry = {
                                chunks: [],
                                receivedBytes: 0,
                                expectedBytes: Number(totalBytes || 0),
                                videoUrl,
                                sessionKey,
                                filename,
                            };
                            activeTransfers.set(transferId, entry);
                        }
                        if (chunkIndex === entry.chunks.length) {
                            const u8 = base64ToUint8(data);
                            entry.chunks.push(u8);
                            entry.receivedBytes += u8.byteLength;
                        } else if (chunkIndex > entry.chunks.length) {
                            sendResponse({ ok: false, error: `Out-of-order chunk ${chunkIndex} (expected ${entry.chunks.length})` });
                            return;
                        }

                        // Backward-compatible auto-finalize if totalChunks was provided
                        if (typeof totalChunks === 'number' && totalChunks > 0 && entry.chunks.length === totalChunks) {
                            const blob = new Blob(entry.chunks, { type: 'video/mp4' });
                            clearTransferEntry(entry);
                            activeTransfers.delete(transferId);
                            if (totalBytes > 0 && blob.size !== totalBytes) {
                                sendResponse({ ok: false, error: `Chunk size mismatch: ${blob.size} != ${totalBytes}` });
                                return;
                            }
                            const file = new File([blob], entry.filename || 'video.mp4', { type: 'video/mp4' });
                            cachedVideo = {
                                videoUrl: entry.videoUrl,
                                sessionKey: entry.sessionKey,
                                filename: entry.filename,
                                file,
                            };
                            sendResponse({ ok: true, complete: true, size: file.size });
                        } else {
                            sendResponse({ ok: true, complete: false, received: entry.chunks.length });
                        }
                        break;
                    }

                    case 'FINALIZE_VIDEO_TRANSFER': {
                        const { transferId, totalChunks, totalBytes, videoUrl, sessionKey, filename } = msg;
                        const entry = activeTransfers.get(transferId);
                        if (!entry) {
                            sendResponse({ ok: false, error: 'Transfer state lost (tab reloaded or cleared).' });
                            return;
                        }
                        if (typeof totalChunks === 'number' && entry.chunks.length !== totalChunks) {
                            clearTransferEntry(entry);
                            activeTransfers.delete(transferId);
                            sendResponse({ ok: false, error: `Chunk count mismatch: ${entry.chunks.length} != ${totalChunks}` });
                            return;
                        }
                        const blob = new Blob(entry.chunks, { type: 'video/mp4' });
                        clearTransferEntry(entry);
                        activeTransfers.delete(transferId);

                        if (totalBytes > 0 && blob.size !== totalBytes) {
                            sendResponse({ ok: false, error: `Chunk size mismatch: ${blob.size} != ${totalBytes}` });
                            return;
                        }
                        const finalName = filename || entry.filename || 'video.mp4';
                        const file = new File([blob], finalName, { type: 'video/mp4' });
                        cachedVideo = {
                            videoUrl: videoUrl || entry.videoUrl,
                            sessionKey: sessionKey || entry.sessionKey,
                            filename: finalName,
                            file,
                        };
                        sendResponse({ ok: true, complete: true, size: file.size });
                        break;
                    }

                    case 'ABORT_TRANSFER': {
                        const entry = activeTransfers.get(msg.transferId);
                        clearTransferEntry(entry);
                        activeTransfers.delete(msg.transferId);
                        sendResponse({ ok: true });
                        break;
                    }

                    case 'OPEN_NEW_CHAT': {
                        clearAllTransfers();
                        cachedVideo = null;

                        // Try Gemini's SPA "New chat" button first
                        const newChatBtn = findVisibleButton([
                            'a[href="/app"]',
                            'a[href^="/app?"]',
                            'button[aria-label*="new chat" i]',
                            'a[aria-label*="new chat" i]',
                            'button[data-test-id*="new-chat" i]',
                        ]);

                        const textNewChatBtn = newChatBtn || Array.from(document.querySelectorAll('button, a')).find((el) => {
                            if (el.offsetParent === null) return false;
                            return /^new chat$/i.test((el.textContent || '').trim());
                        });

                        if (textNewChatBtn) {
                            textNewChatBtn.click();
                            const end = Date.now() + 8000;
                            while (Date.now() < end) {
                                await sleep(300);
                                const editorReady = Boolean(
                                    document.querySelector('rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"]')
                                );
                                if (editorReady && getResponseNodes().length === 0) {
                                    await sleep(500);
                                    sendResponse({ ok: true, navigated: false, method: 'button' });
                                    return;
                                }
                            }
                        }

                        // Fallback: hard navigate to fresh Gemini chat
                        location.href = 'https://gemini.google.com/app?hl=en-IN';
                        sendResponse({ ok: true, navigated: true, method: 'navigate' });
                        break;
                    }

                    case 'SEND_MASTER_PROMPT': {
                        cancelRequested = false;
                        setKeepAlive(true);
                        try {
                            const waitEditorEnd = Date.now() + 15000;
                            while (Date.now() < waitEditorEnd) {
                                if (
                                    document.querySelector(
                                        'rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]'
                                    )
                                ) {
                                    break;
                                }
                                await sleep(300);
                            }

                            const prevCount = getResponseNodes().length;
                            const fillRes = await fillPrompt(msg.promptText || '');
                            if (!fillRes.ok) {
                                sendResponse(fillRes);
                                return;
                            }
                            await sleep(400);
                            const resp = await sendAndWaitResponse(prevCount, msg.timeoutMs || 90000);
                            sendResponse(resp);
                        } finally {
                            setKeepAlive(false);
                        }
                        break;
                    }

                    case 'START_GEMINI_TASK': {
                        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                        const job = {
                            jobId,
                            status: 'running',
                            phase: 'starting',
                            startedAt: Date.now(),
                            result: null,
                            error: null,
                        };
                        currentGeminiJob = job;
                        sendResponse({ ok: true, jobId });

                        executeGeminiTask(msg, (phase) => {
                            if (currentGeminiJob && currentGeminiJob.jobId === jobId) {
                                currentGeminiJob.phase = phase;
                            }
                        }).then(
                            (res) => {
                                if (currentGeminiJob && currentGeminiJob.jobId === jobId) {
                                    currentGeminiJob.status = res && res.ok ? 'done' : 'error';
                                    currentGeminiJob.result = res || { ok: false, error: 'Empty Gemini response' };
                                    currentGeminiJob.error = res && !res.ok ? (res.error || 'Gemini task failed') : null;
                                }
                            },
                            (err) => {
                                if (currentGeminiJob && currentGeminiJob.jobId === jobId) {
                                    const errMsg = String(err && err.message ? err.message : err);
                                    currentGeminiJob.status = 'error';
                                    currentGeminiJob.result = { ok: false, error: errMsg };
                                    currentGeminiJob.error = errMsg;
                                }
                            }
                        );
                        break;
                    }

                    case 'POLL_GEMINI_TASK': {
                        if (!currentGeminiJob || (msg.jobId && currentGeminiJob.jobId !== msg.jobId)) {
                            sendResponse({ ok: false, missing: true, error: 'Gemini job missing (tab reloaded?).' });
                            return;
                        }
                        sendResponse({
                            ok: true,
                            jobId: currentGeminiJob.jobId,
                            status: currentGeminiJob.status,
                            phase: currentGeminiJob.phase,
                            elapsedMs: Date.now() - currentGeminiJob.startedAt,
                            result: currentGeminiJob.status === 'running' ? null : currentGeminiJob.result,
                            error: currentGeminiJob.error,
                        });
                        break;
                    }

                    case 'RUN_GEMINI_TASK': {
                        const res = await executeGeminiTask(msg);
                        sendResponse(res);
                        break;
                    }

                    default:
                        sendResponse({ ok: false, error: `Unknown gemini cmd: ${msg.type}` });
                }
            } catch (err) {
                sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
            }
        })();
        return true;
    });
})();
