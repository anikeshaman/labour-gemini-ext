importScripts('master_prompt.js');

const LABOUR_HOST = '120.79.192.226';
const GEMINI_HOST = 'gemini.google.com';
const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks (well below Chrome's 64 MB message limit)
const AUTH_SITE_URL = 'https://denseai-rater-tracker.vercel.app';
const AUTH_API_BASE = `${AUTH_SITE_URL}/api`;
const TASK_FAIL_PIN_SHA256 = '253902860d09d7bb700c9a5d74a26cf406399d3a439551adac742ca1fe9ea91c';

let deviceId = '';
let extAuth = {
    accessToken: '',
    refreshToken: '',
    user: null,
    sessionToken: '',
    validDate: '',
    expiresAtIst: '',
    deviceLabel: '',
    lastCheckOk: false,
    lastError: '',
    blockCode: '',
    latestVersion: '',
    minRequiredVersion: '',
    downloadUrl: `${AUTH_SITE_URL}/`,
    hasUpdate: false,
};
let heartbeatTimer = null;
let activeLabourId = '';

const getExtVersion = () => {
    try {
        return chrome.runtime.getManifest().version || '2.0.0';
    } catch (_) {
        return '2.0.0';
    }
};

const getIstTodayStr = () =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

const saveExtAuth = async () => {
    await chrome.storage.local.set({ extAuth, deviceId }).catch(() => {});
};

const getPublicAuthState = () => ({
    loggedIn: Boolean(extAuth.accessToken && extAuth.user),
    activated: Boolean(extAuth.accessToken && extAuth.sessionToken && extAuth.validDate === getIstTodayStr() && !extAuth.blockCode),
    user: extAuth.user ? { name: extAuth.user.name, email: extAuth.user.email, role: extAuth.user.role, max_devices: extAuth.user.max_devices } : null,
    deviceIdShort: deviceId ? deviceId.slice(0, 10) : '',
    deviceLabel: extAuth.deviceLabel || '',
    validDate: extAuth.validDate || '',
    expiresAtIst: extAuth.expiresAtIst || '',
    lastCheckOk: Boolean(extAuth.lastCheckOk),
    lastError: extAuth.lastError || '',
    blockCode: extAuth.blockCode || '',
    latestVersion: extAuth.latestVersion || '',
    minRequiredVersion: extAuth.minRequiredVersion || '',
    downloadUrl: extAuth.downloadUrl || AUTH_SITE_URL,
    hasUpdate: Boolean(extAuth.hasUpdate),
    siteUrl: AUTH_SITE_URL,
});

const authPost = async (endpoint, body, accessToken = '') => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Auth server timeout (15s)')), 15000);
    try {
        const headers = { 'Content-Type': 'application/json' };
        if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
        const res = await fetch(`${AUTH_API_BASE}/${endpoint}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body || {}),
            signal: controller.signal,
        });
        const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        return { httpStatus: res.status, data };
    } finally {
        clearTimeout(timer);
    }
};

let refreshInFlight = null;
let lastTokenRefreshedAt = 0;

const refreshAuthTokenIfNeeded = async (force = false) => {
    if (!extAuth.refreshToken) return false;
    // Reuse token if another call just refreshed it within the last 5 seconds
    if (!force && lastTokenRefreshedAt && Date.now() - lastTokenRefreshedAt < 5000 && extAuth.accessToken) {
        return true;
    }
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
        try {
            const { httpStatus, data } = await authPost('ext-login', {
                mode: 'refresh',
                refresh_token: extAuth.refreshToken,
            });
            if (httpStatus === 200 && data && data.ok && data.access_token) {
                extAuth.accessToken = data.access_token;
                if (data.refresh_token) extAuth.refreshToken = data.refresh_token;
                if (data.expires_at) extAuth.tokenExpiresAt = Number(data.expires_at) || 0;
                lastTokenRefreshedAt = Date.now();
                await saveExtAuth();
                return true;
            }
        } catch (_) {}
        return false;
    })();

    try {
        return await refreshInFlight;
    } finally {
        refreshInFlight = null;
    }
};

const isTokenExpiringSoon = () => {
    const exp = Number(extAuth.tokenExpiresAt || 0);
    if (!exp) return false;
    return Date.now() / 1000 >= exp - 180; // refresh 3 min before 1h expiry
};

const setActiveLabourId = (id) => {
    const clean = String(id || '').replace(/\s{2,}/g, ' ').trim().slice(0, 80);
    if (clean && clean !== activeLabourId) {
        activeLabourId = clean;
        chrome.storage.local.set({ activeLabourId }).catch(() => {});
    }
};

const probeActiveLabourId = async () => {
    try {
        const tabs = await chrome.tabs.query({});
        const lTab = tabs.find((t) => (t.url || '').includes(LABOUR_HOST));
        if (lTab) {
            const res = await sendToTabWithTimeout(lTab.id, { type: 'GET_LABOUR_ID' }, 4000).catch(() => null);
            if (res && res.ok && res.labourId) {
                setActiveLabourId(res.labourId);
                return activeLabourId;
            }
        }
    } catch (_) {}
    const qActive = accountQueue.find((a) => a.status === 'active');
    if (qActive && qActive.username) {
        setActiveLabourId(normalizeLabourUsername(qActive.username));
    }
    return activeLabourId;
};

const checkExtensionAccess = async (silentOnNetworkError = false) => {
    if (!extAuth.accessToken || !extAuth.sessionToken) {
        extAuth.lastCheckOk = false;
        if (!extAuth.blockCode) extAuth.blockCode = extAuth.accessToken ? 'NEED_CODE' : 'NEED_LOGIN';
        return { ok: false, code: extAuth.blockCode, error: extAuth.lastError || 'Login & Daily Code required.' };
    }

    // Fast local midnight check for non-bypass users (admins/bypass never expire!)
    const isLocalBypass = Boolean(extAuth.user && (extAuth.user.bypass_code || extAuth.user.role === 'admin'));
    if (!isLocalBypass && extAuth.validDate && extAuth.validDate !== getIstTodayStr()) {
        extAuth.sessionToken = '';
        extAuth.lastCheckOk = false;
        extAuth.blockCode = 'EXPIRED_MIDNIGHT';
        extAuth.lastError = 'Daily code expired (12:00 AM IST). Enter today\'s new code from dashboard.';
        await saveExtAuth();
        return { ok: false, code: 'EXPIRED_MIDNIGHT', error: extAuth.lastError };
    }

    // Proactively refresh JWT 3 minutes before expiry so 401 "JWT expired." never interrupts work!
    if (isTokenExpiringSoon()) {
        await refreshAuthTokenIfNeeded(false);
    }

    try {
        const currentLabourId = await probeActiveLabourId();
        let resp = await authPost('ext-heartbeat', {
            session_token: extAuth.sessionToken,
            device_id: deviceId,
            ext_version: getExtVersion(),
            labour_id: currentLabourId || '',
        }, extAuth.accessToken);

        if (resp.httpStatus === 401 || resp.data?.code === 'UNAUTHORIZED') {
            const prevTok = extAuth.accessToken;
            const refreshed = await refreshAuthTokenIfNeeded(false);
            if (refreshed && extAuth.accessToken && extAuth.accessToken !== prevTok) {
                resp = await authPost('ext-heartbeat', {
                    session_token: extAuth.sessionToken,
                    device_id: deviceId,
                    ext_version: getExtVersion(),
                    labour_id: currentLabourId || '',
                }, extAuth.accessToken);
            } else if (refreshed) {
                resp = await authPost('ext-heartbeat', {
                    session_token: extAuth.sessionToken,
                    device_id: deviceId,
                    ext_version: getExtVersion(),
                    labour_id: currentLabourId || '',
                }, extAuth.accessToken);
            }
        }

        const data = resp.data || {};
        if (data.latest_version) extAuth.latestVersion = data.latest_version;
        if (data.min_required_version) extAuth.minRequiredVersion = data.min_required_version;
        if (data.download_url) extAuth.downloadUrl = data.download_url;
        if (typeof data.has_update === 'boolean') extAuth.hasUpdate = data.has_update;

        if (data.ok) {
            extAuth.lastCheckOk = true;
            extAuth.lastError = '';
            extAuth.blockCode = '';
            if (data.valid_date) extAuth.validDate = data.valid_date;
            if (data.expires_at_ist) extAuth.expiresAtIst = data.expires_at_ist;
            await saveExtAuth();
            if (data.has_update && data.latest_version) {
                updateInfo = {
                    hasUpdate: true,
                    latestVersion: data.latest_version,
                    notes: 'New update available!',
                    downloadUrl: data.download_url || updateInfo.downloadUrl,
                    checkedAt: Date.now(),
                };
            }
            return { ok: true };
        }

        const code = data.code || 'ACCESS_DENIED';
        extAuth.lastCheckOk = false;
        extAuth.blockCode = code;
        extAuth.lastError = data.error || 'Access denied by server.';

        if (['SESSION_KICKED', 'EXPIRED_MIDNIGHT', 'DEVICE_MISMATCH', 'INVALID_SESSION', 'CODE_REVOKED'].includes(code)) {
            extAuth.sessionToken = '';
        }
        if (['USER_REMOVED', 'REFRESH_FAILED', 'UNAUTHORIZED'].includes(code)) {
            extAuth.accessToken = '';
            extAuth.refreshToken = '';
            extAuth.tokenExpiresAt = 0;
            extAuth.sessionToken = '';
            extAuth.user = null;
            if (code === 'UNAUTHORIZED' || code === 'REFRESH_FAILED') {
                extAuth.blockCode = 'NEED_LOGIN';
                extAuth.lastError = 'Login session expired — please Sign In again.';
            }
        }
        await saveExtAuth();

        if (isRunning) {
            pauseRequested = true;
            await addLog(`AUTH LOCK (${code}): ${extAuth.lastError}`);
            await notifyUser('Dense AI Access Locked', extAuth.lastError, 2);
        }
        return { ok: false, code, error: extAuth.lastError };
    } catch (err) {
        if (silentOnNetworkError && extAuth.lastCheckOk) {
            return { ok: true, offlineGrace: true };
        }
        return { ok: false, code: 'NETWORK_ERROR', error: `License server unreachable: ${err?.message || err}` };
    }
};

const ensureHeartbeatRunning = () => {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
        if (extAuth.accessToken && extAuth.sessionToken) {
            checkExtensionAccess(true).catch(() => {});
        }
    }, 60000);
};

const requireAuthorizedOrFail = async () => {
    const authRes = await checkExtensionAccess(false);
    if (!authRes.ok) {
        throw new Error(authRes.error || 'Login and enter today\'s access code first.');
    }
    return true;
};

const sha256Hex = async (text) => {
    const buf = new TextEncoder().encode(String(text || ''));
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hash))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
};

const DEFAULT_SETTINGS = {
    autoSubmitActions: true,
    autoSubmitNext: true,
    skipEmptyTasks: true,
    autoRotateChat: true,
    rotateChatEvery: 50, // Auto open New Gemini Chat + send Master Prompt every 50 videos
    autoSwitchAccount: true, // Auto logout & login next queued LABOUR ID when current ID has no tasks
    autoThinkingOnFail: true, // Auto switch Gemini to Thinking on Task fail / Marked wrong / Insufficient edit (Fast for normal)
    desktopAlerts: true,     // Chrome OS desktop popup notifications
    delayBetweenTasksMs: 2000,
    maxTasks: 0, // 0 = unlimited
};

let isRunning = false;
let stopRequested = false;
let pauseRequested = false;
let keepAwakeEnabled = false;
let checkpoint = null;
let runtimeLogs = [];
let accountQueue = []; // [{ id, username, password, status: 'pending'|'active'|'done'|'failed' }]
let stats = {
    status: 'idle', // idle | running | paused | error | done
    message: 'Ready',
    submitted: 0,
    skipped: 0,
    chatVideos: 0,
    lastChatVideoUrl: '',
    lastTask: '-',
    lastResult: '-',
    videoCache: '-',
};

// Track ongoing labour-side fallback transfer metadata & active fetch abort controller
let pendingLabourTransferMeta = null;
let activeDownloadController = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const addLog = async (msg) => {
    const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
    runtimeLogs.push(`[${ts}] ${msg}`);
    if (runtimeLogs.length > 80) runtimeLogs = runtimeLogs.slice(-80);
    await chrome.storage.local.set({ runtimeLogs, stats }).catch(() => {});
};

const setStats = async (patch) => {
    stats = { ...stats, ...patch };
    await chrome.storage.local.set({ stats, runtimeLogs }).catch(() => {});
};

const getSettings = async () => {
    const stored = await chrome.storage.local.get('settings');
    return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
};

const applyKeepAwake = (on) => {
    try {
        if (!chrome.power) return false;
        if (on) chrome.power.requestKeepAwake('display');
        else chrome.power.releaseKeepAwake();
        return true;
    } catch (_) {
        return false;
    }
};

const notifyUser = async (title, message, priority = 2) => {
    try {
        const s = await getSettings();
        if (s.desktopAlerts === false) return;
        chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/icon128.png',
            title: String(title || 'Dense AI').slice(0, 80),
            message: String(message || '').slice(0, 300),
            priority,
        });
    } catch (_) {}
};

const findTabs = async () => {
    const tabs = await chrome.tabs.query({});
    const labourTab = tabs.find((t) => (t.url || '').includes(LABOUR_HOST)) || null;
    const geminiTab = tabs.find((t) => (t.url || '').includes(GEMINI_HOST)) || null;
    return { labourTab, geminiTab };
};

const ensureInjected = async (tabId, scriptFile) => {
    if (scriptFile === 'labour.js') {
        try {
            await chrome.scripting.executeScript({
                target: { tabId },
                files: ['autoplay_guard.js'],
                world: 'MAIN',
            });
        } catch (_) {}
    }
    try {
        const res = await sendToTabWithTimeout(tabId, { type: 'PING' }, 5000);
        if (res && res.ok) return true;
    } catch (_) {}
    await chrome.scripting.executeScript({
        target: { tabId },
        files: [scriptFile],
    });
    await sleep(300);
    return true;
};

const sendToTab = async (tabId, msg) => {
    return chrome.tabs.sendMessage(tabId, msg);
};

const sendToTabWithTimeout = (tabId, msg, timeoutMs = 30000) => {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                reject(new Error(`Tab message timeout (${msg.type}, ${Math.round(timeoutMs / 1000)}s)`));
            }
        }, timeoutMs);
        chrome.tabs.sendMessage(tabId, msg).then(
            (res) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(res);
                }
            },
            (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            }
        );
    });
};

const setLabourBadge = async (tabId, text, color = '#1e293b', keepAlive = true, hide = false) => {
    if (!tabId) return;
    await sendToTab(tabId, { type: 'SET_BADGE', text, color, keepAlive, hide }).catch(() => {});
};

const bytesToBase64 = (u8) => {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    }
    return btoa(bin);
};

const filenameFromUrl = (url, taskId) => {
    try {
        const u = new URL(url);
        const last = u.pathname.split('/').filter(Boolean).pop() || '';
        if (/\.(mp4|mov|webm|mkv)$/i.test(last)) return decodeURIComponent(last);
    } catch (_) {}
    return `${taskId.replace(/[^a-zA-Z0-9._-]+/g, '_')}.mp4`;
};

const extractSessionPattern = (str) => {
    const m = (str || '').match(/\d{8,}_\d{8}_\d{6}_\d{5}/);
    return m ? m[0] : '';
};

const streamVideoFromBackground = async (labourTabId, geminiTabId, videoUrl, sessionKey, filename, transferId) => {
    const controller = new AbortController();
    activeDownloadController = controller;
    let stallTimer = null;

    const resetStallTimer = (ms, label) => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
            controller.abort(new Error(label));
        }, ms);
    };
    const clearStallTimer = () => {
        if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
        }
    };

    let completed = false;
    try {
        resetStallTimer(30000, 'Download header timeout (30s)');
        const resp = await fetch(videoUrl, { credentials: 'include', signal: controller.signal });
        clearStallTimer();
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

        const expectedLen = Number(resp.headers.get('content-length') || '0');
        await sendToTabWithTimeout(
            geminiTabId,
            {
                type: 'PREPARE_VIDEO_TRANSFER',
                transferId,
                videoUrl,
                sessionKey,
                filename,
                expectedBytes: expectedLen,
            },
            20000
        );

        let totalBytes = 0;
        let chunkIndex = 0;
        let lastBadgeAt = 0;

        const updateProgressBadge = async (force = false) => {
            const now = Date.now();
            if (!force && now - lastBadgeAt < 700) return;
            lastBadgeAt = now;
            const mb = (totalBytes / 1048576).toFixed(1);
            const label =
                expectedLen > 0
                    ? `⬇ Video ${Math.min(99, Math.round((totalBytes / expectedLen) * 100))}% (${mb}/${(expectedLen / 1048576).toFixed(1)} MB)`
                    : `⬇ Video ${mb} MB...`;
            await setLabourBadge(labourTabId, label, '#0369a1', true);
        };

        const pushChunkToGemini = async (u8) => {
            if (stopRequested || pauseRequested) {
                throw new Error(pauseRequested ? 'Paused by user' : 'Stopped by user');
            }
            const chunkRes = await sendToTabWithTimeout(
                geminiTabId,
                {
                    type: 'VIDEO_CHUNK',
                    transferId,
                    chunkIndex,
                    videoUrl,
                    sessionKey,
                    filename,
                    data: bytesToBase64(u8),
                },
                30000
            );
            if (!chunkRes || !chunkRes.ok) {
                throw new Error(chunkRes?.error || `Chunk ${chunkIndex} failed`);
            }
            chunkIndex++;
        };

        if (resp.body && typeof resp.body.getReader === 'function') {
            const reader = resp.body.getReader();
            const pendingParts = [];
            let pendingBytes = 0;

            const takeChunk = (size) => {
                const out = new Uint8Array(size);
                let offset = 0;
                while (offset < size && pendingParts.length > 0) {
                    const head = pendingParts[0];
                    const need = size - offset;
                    if (head.byteLength <= need) {
                        out.set(head, offset);
                        offset += head.byteLength;
                        pendingParts.shift();
                    } else {
                        out.set(head.subarray(0, need), offset);
                        pendingParts[0] = head.subarray(need);
                        offset += need;
                    }
                }
                pendingBytes -= size;
                return out;
            };

            while (true) {
                if (stopRequested || pauseRequested) {
                    throw new Error(pauseRequested ? 'Paused by user' : 'Stopped by user');
                }
                resetStallTimer(20000, 'Download stalled (no data for 20s)');
                const { done, value } = await reader.read();
                clearStallTimer();
                if (done) break;
                if (value && value.byteLength > 0) {
                    pendingParts.push(value);
                    pendingBytes += value.byteLength;
                    totalBytes += value.byteLength;
                    await updateProgressBadge();
                    while (pendingBytes >= CHUNK_SIZE) {
                        const slice = takeChunk(CHUNK_SIZE);
                        await pushChunkToGemini(slice);
                    }
                }
            }
            if (pendingBytes > 0) {
                const slice = takeChunk(pendingBytes);
                await pushChunkToGemini(slice);
            }
        } else {
            resetStallTimer(120000, 'Download buffer timeout (120s)');
            const buf = await resp.arrayBuffer();
            clearStallTimer();
            const bytes = new Uint8Array(buf);
            totalBytes = bytes.byteLength;
            await updateProgressBadge(true);
            for (let start = 0; start < bytes.byteLength; start += CHUNK_SIZE) {
                const end = Math.min(start + CHUNK_SIZE, bytes.byteLength);
                await pushChunkToGemini(bytes.subarray(start, end));
            }
        }

        if (expectedLen > 0 && totalBytes !== expectedLen) {
            throw new Error(`Incomplete download (${totalBytes} != ${expectedLen} bytes)`);
        }
        if (totalBytes < 50_000) {
            throw new Error(`Video too small (${totalBytes} bytes)`);
        }

        const finRes = await sendToTabWithTimeout(
            geminiTabId,
            {
                type: 'FINALIZE_VIDEO_TRANSFER',
                transferId,
                totalChunks: chunkIndex,
                totalBytes,
                videoUrl,
                sessionKey,
                filename,
            },
            30000
        );
        if (!finRes || !finRes.ok) {
            throw new Error(finRes?.error || 'Finalize transfer failed');
        }

        await updateProgressBadge(true);
        completed = true;
        return { ok: true, totalBytes, totalChunks: chunkIndex };
    } catch (err) {
        const reason = controller.signal.aborted && controller.signal.reason instanceof Error
            ? controller.signal.reason.message
            : (err && err.message ? err.message : String(err));
        throw new Error(reason);
    } finally {
        clearStallTimer();
        if (!completed) {
            try {
                controller.abort();
            } catch (_) {}
        }
        if (activeDownloadController === controller) {
            activeDownloadController = null;
        }
    }
};

const streamVideoToGemini = async (labourTabId, geminiTabId, videoUrl, sessionKey, taskId) => {
    await ensureInjected(geminiTabId, 'gemini.js');

    // 1. Reuse Gemini-side cached File ONLY if exact videoUrl AND sessionKey match
    const cacheCheck = await sendToTabWithTimeout(
        geminiTabId,
        {
            type: 'CHECK_VIDEO_CACHE',
            videoUrl,
            sessionKey,
        },
        15000
    );
    if (cacheCheck && cacheCheck.hit) {
        await addLog(`Video cache HIT (${cacheCheck.filename}, ${(cacheCheck.size / 1048576).toFixed(1)} MB)`);
        await setStats({ videoCache: `${cacheCheck.filename} (cached)` });
        return { ok: true, filename: cacheCheck.filename, cached: true };
    }

    const filename = filenameFromUrl(videoUrl, taskId);

    // 2. Strict session cross-check between Task Title and Video Filename (when both carry session ID)
    const taskSess = extractSessionPattern(sessionKey);
    const fileSess = extractSessionPattern(filename);
    if (taskSess && fileSess && taskSess !== fileSess) {
        return {
            ok: false,
            error: `VIDEO↔TASK MISMATCH! Task session=${taskSess}, Video file=${fileSess}`,
        };
    }

    await addLog(`Downloading video: ${filename}...`);
    await setLabourBadge(labourTabId, '⬇ Downloading video...', '#0369a1', true);

    // 3. Streaming background fetch with stall timeout + retries (low RAM footprint)
    const MAX_BG_ATTEMPTS = 3;
    let lastBgErr = null;
    for (let attempt = 1; attempt <= MAX_BG_ATTEMPTS; attempt++) {
        if (stopRequested || pauseRequested) {
            return { ok: false, error: pauseRequested ? 'Paused by user' : 'Stopped by user' };
        }
        const transferId = `${taskId}_${Date.now()}_bg${attempt}`;
        try {
            if (attempt > 1) {
                await ensureInjected(geminiTabId, 'gemini.js');
                await setLabourBadge(labourTabId, `⬇ Retry ${attempt}/${MAX_BG_ATTEMPTS}...`, '#0369a1', true);
            }
            const bgRes = await streamVideoFromBackground(
                labourTabId,
                geminiTabId,
                videoUrl,
                sessionKey,
                filename,
                transferId
            );
            await addLog(`Streamed ${(bgRes.totalBytes / 1048576).toFixed(1)} MB (${bgRes.totalChunks} chunks) → Gemini.`);
            await setStats({ videoCache: `${filename} (${(bgRes.totalBytes / 1048576).toFixed(1)} MB)` });
            return { ok: true, filename, cached: false };
        } catch (bgErr) {
            lastBgErr = bgErr;
            await sendToTabWithTimeout(geminiTabId, { type: 'ABORT_TRANSFER', transferId }, 10000).catch(() => {});
            if (stopRequested || pauseRequested) {
                return { ok: false, error: pauseRequested ? 'Paused by user' : 'Stopped by user' };
            }
            await addLog(`Background download attempt ${attempt}/${MAX_BG_ATTEMPTS} failed: ${bgErr.message}`);
            if (attempt < MAX_BG_ATTEMPTS) {
                await sleep(1500 * attempt);
            }
        }
    }

    // 4. LABOUR tab fallback (streaming + stall timeout, up to 2 attempts)
    await addLog(`Background fetch failed (${lastBgErr?.message || 'unknown'}), LABOUR tab fallback try kar raha hoon...`);
    const MAX_FB_ATTEMPTS = 2;
    let lastFbErr = lastBgErr;

    for (let attempt = 1; attempt <= MAX_FB_ATTEMPTS; attempt++) {
        if (stopRequested || pauseRequested) {
            return { ok: false, error: pauseRequested ? 'Paused by user' : 'Stopped by user' };
        }
        const transferId = `${taskId}_${Date.now()}_fb${attempt}`;
        try {
            await ensureInjected(geminiTabId, 'gemini.js');
            await sendToTabWithTimeout(
                geminiTabId,
                {
                    type: 'PREPARE_VIDEO_TRANSFER',
                    transferId,
                    videoUrl,
                    sessionKey,
                    filename,
                    expectedBytes: 0,
                },
                20000
            );
            pendingLabourTransferMeta = { geminiTabId, videoUrl, sessionKey, filename };
            const fbRes = await sendToTabWithTimeout(
                labourTabId,
                {
                    type: 'FETCH_VIDEO_FALLBACK',
                    videoUrl,
                    transferId,
                },
                600000
            );
            pendingLabourTransferMeta = null;

            if (!fbRes || !fbRes.ok) {
                throw new Error(fbRes?.error || 'Fallback fetch failed');
            }

            const finRes = await sendToTabWithTimeout(
                geminiTabId,
                {
                    type: 'FINALIZE_VIDEO_TRANSFER',
                    transferId,
                    totalChunks: fbRes.totalChunks,
                    totalBytes: fbRes.totalBytes,
                    videoUrl,
                    sessionKey,
                    filename,
                },
                30000
            );
            if (!finRes || !finRes.ok) {
                throw new Error(finRes?.error || 'Fallback finalize failed');
            }

            await setStats({ videoCache: `${filename} (${(fbRes.totalBytes / 1048576).toFixed(1)} MB)` });
            return { ok: true, filename, cached: false };
        } catch (fbErr) {
            pendingLabourTransferMeta = null;
            lastFbErr = fbErr;
            await sendToTabWithTimeout(geminiTabId, { type: 'ABORT_TRANSFER', transferId }, 10000).catch(() => {});
            if (stopRequested || pauseRequested) {
                return { ok: false, error: pauseRequested ? 'Paused by user' : 'Stopped by user' };
            }
            await addLog(`Fallback attempt ${attempt}/${MAX_FB_ATTEMPTS} failed: ${fbErr.message}`);
            if (attempt < MAX_FB_ATTEMPTS) {
                await sleep(1500);
            }
        }
    }

    return { ok: false, error: `Video fetch failed: ${lastFbErr?.message || lastFbErr}` };
};

const waitForTabComplete = async (tabId, timeoutMs = 25000) => {
    const end = Date.now() + timeoutMs;
    await sleep(600);
    while (Date.now() < end) {
        try {
            const t = await chrome.tabs.get(tabId);
            if (t && t.status === 'complete') {
                await sleep(1200);
                return true;
            }
        } catch (_) {}
        await sleep(350);
    }
    return false;
};

const openNewChatAndSendMasterPrompt = async (geminiTabId, labourTabId = null) => {
    const masterPrompt = (globalThis.DEFAULT_MASTER_PROMPT || '').trim();
    if (!masterPrompt) {
        return { ok: false, error: 'master_prompt.js missing or empty.' };
    }

    await chrome.tabs.update(geminiTabId, { active: true });
    await sleep(300);
    if (labourTabId) {
        await setLabourBadge(labourTabId, '🆕 Opening new Gemini chat...', '#6d28d9', true);
    }
    await addLog('Opening new Gemini chat + sending Master Prompt...');

    await ensureInjected(geminiTabId, 'gemini.js');
    const openRes = await sendToTabWithTimeout(geminiTabId, { type: 'OPEN_NEW_CHAT' }, 25000);
    if (!openRes || !openRes.ok) {
        // Fallback: force chrome.tabs.update
        await chrome.tabs.update(geminiTabId, { url: 'https://gemini.google.com/app?hl=en-IN' });
        await waitForTabComplete(geminiTabId, 25000);
    } else if (openRes.navigated) {
        await waitForTabComplete(geminiTabId, 25000);
    }

    await ensureInjected(geminiTabId, 'gemini.js');
    const promptWithAck = /ONLY:\s*READY\s*$/i.test(masterPrompt)
        ? masterPrompt
        : `${masterPrompt}\n\nConfirm you have read and understood all rules above by replying with ONLY: READY`;
    const sendRes = await sendToTabWithTimeout(
        geminiTabId,
        {
            type: 'SEND_MASTER_PROMPT',
            promptText: promptWithAck,
            timeoutMs: 90000,
        },
        110000
    );
    if (sendRes && sendRes.canceled) {
        return { ok: false, canceled: true, error: 'Canceled while sending Master Prompt.' };
    }
    if (!sendRes || !sendRes.ok) {
        return { ok: false, error: sendRes?.error || 'Master Prompt send failed.' };
    }

    await setStats({ chatVideos: 0, lastChatVideoUrl: '', videoCache: '-' });
    await addLog('New Gemini chat ready (Master Prompt sent)!');
    await notifyUser('Gemini New Chat Ready', 'New chat opened & Master Prompt sent.', 1);
    return { ok: true };
};

const saveAccounts = async () => {
    await chrome.storage.local.set({ accountQueue }).catch(() => {});
};

const normalizeLabourUsername = (raw) => String(raw || '').trim();

const getMaskedAccounts = () =>
    accountQueue.map((a) => ({ id: a.id, username: normalizeLabourUsername(a.username), status: a.status }));

const UPDATE_JSON_URL = 'https://gist.githubusercontent.com/anikeshaman/773aefc76d522dc091c8fa143b0c7e81/raw/version.json';
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

let updateInfo = null; // { latestVersion, currentVersion, notes, downloadUrl, checkedAt, hasUpdate }

const compareVersions = (a, b) => {
    const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const na = pa[i] || 0;
        const nb = pb[i] || 0;
        if (na > nb) return 1;
        if (na < nb) return -1;
    }
    return 0;
};

const checkForUpdates = async (force = false) => {
    try {
        const stored = await chrome.storage.local.get(['updateInfo', 'lastNotifiedVersion']);
        const cached = stored.updateInfo || null;
        if (!force && cached && Date.now() - Number(cached.checkedAt || 0) < UPDATE_CHECK_INTERVAL_MS) {
            updateInfo = cached;
            return cached;
        }
        const currentVersion = chrome.runtime.getManifest().version || '0.0.0';
        const resp = await fetch(`${UPDATE_JSON_URL}?t=${Date.now()}`, { cache: 'no-store' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        const latestVersion = String(data.version || currentVersion).trim();
        const hasUpdate = compareVersions(latestVersion, currentVersion) > 0;
        const info = {
            currentVersion,
            latestVersion,
            hasUpdate,
            notes: String(data.notes || '').slice(0, 220),
            downloadUrl: String(data.download_url || 'https://github.com/anikeshaman/labour-gemini-ext/releases/latest'),
            checkedAt: Date.now(),
        };
        updateInfo = info;
        await chrome.storage.local.set({ updateInfo: info }).catch(() => {});

        if (hasUpdate && stored.lastNotifiedVersion !== latestVersion) {
            await chrome.storage.local.set({ lastNotifiedVersion: latestVersion }).catch(() => {});
            await notifyUser(
                `Update v${latestVersion} Available!`,
                'Run install_or_update.bat and reload the extension in chrome://extensions.',
                1
            );
        }
        return info;
    } catch (_) {
        return updateInfo;
    }
};

const restoreState = async () => {
    const res = await chrome.storage.local.get(['stats', 'runtimeLogs', 'checkpoint', 'accountQueue', 'updateInfo', 'keepAwakeEnabled', 'deviceId', 'extAuth', 'activeLabourId']);
    if (res.activeLabourId && typeof res.activeLabourId === 'string') activeLabourId = res.activeLabourId;
    if (res.stats) stats = { ...stats, ...res.stats };
    if (Array.isArray(res.runtimeLogs)) runtimeLogs = res.runtimeLogs;
    if (res.checkpoint) checkpoint = res.checkpoint;
    if (Array.isArray(res.accountQueue)) accountQueue = res.accountQueue;
    if (res.updateInfo) updateInfo = res.updateInfo;
    if (res.deviceId && typeof res.deviceId === 'string') {
        deviceId = res.deviceId;
    } else {
        deviceId = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`);
        await chrome.storage.local.set({ deviceId }).catch(() => {});
    }
    if (res.extAuth && typeof res.extAuth === 'object') {
        extAuth = { ...extAuth, ...res.extAuth };
    }
    keepAwakeEnabled = Boolean(res.keepAwakeEnabled);
    applyKeepAwake(keepAwakeEnabled);
    ensureHeartbeatRunning();
    if (extAuth.accessToken && extAuth.sessionToken) {
        checkExtensionAccess(true).catch(() => {});
    }
    checkForUpdates(false).catch(() => {});

    // Recover cleanly if MV3 service worker was terminated/restarted while running
    if (!isRunning && stats.status === 'running') {
        stats.status = checkpoint ? 'paused' : 'error';
        stats.message = checkpoint
            ? `Interrupted @ ${checkpoint.taskId} — Resume dabao`
            : 'Background worker restarted — Start dubara dabao';
        const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
        runtimeLogs.push(`[${ts}] Service worker restarted while running — auto-recovered (${stats.status}).`);
        if (runtimeLogs.length > 80) runtimeLogs = runtimeLogs.slice(-80);
        await chrome.storage.local.set({ stats, runtimeLogs }).catch(() => {});

        try {
            const { labourTab } = await findTabs();
            if (labourTab) {
                await setLabourBadge(
                    labourTab.id,
                    checkpoint ? '⏸ Interrupted (Resume in popup)' : '⚠ Interrupted (check popup)',
                    '#b45309',
                    false
                );
            }
        } catch (_) {}
    }
};
const saveCheckpoint = async (cp) => {
    checkpoint = cp;
    await chrome.storage.local.set({ checkpoint }).catch(() => {});
};
const clearCheckpoint = async () => {
    checkpoint = null;
    await chrome.storage.local.remove('checkpoint').catch(() => {});
};
const stateReady = restoreState();
chrome.runtime.onStartup?.addListener(() => {
    stateReady.then(() => applyKeepAwake(keepAwakeEnabled)).catch(() => {});
});

const trySwitchToNextAccount = async (labourTabId, alreadyOnLogin = false) => {
    // Mark current active account (AND any pending queue entry matching currently logged-in LABOUR ID) done
    const curNorm = String(activeLabourId || '').trim().toLowerCase();
    for (const a of accountQueue) {
        if (a.status === 'active') a.status = 'done';
        if (curNorm && a.status === 'pending' && normalizeLabourUsername(a.username).toLowerCase() === curNorm) {
            a.status = 'done';
        }
    }
    await saveAccounts();

    const nextAcc = accountQueue.find((a) => a.status === 'pending');
    if (!nextAcc) {
        return { ok: false, noMoreAccounts: true, error: 'Queue me koi pending LABOUR ID nahi hai.' };
    }

    await chrome.tabs.update(labourTabId, { active: true });
    await sleep(250);
    await ensureInjected(labourTabId, 'labour.js');

    if (!alreadyOnLogin) {
        await setLabourBadge(labourTabId, '🔄 Logging out...', '#475569', true);
        await addLog('Current ID done — logging out for next LABOUR ID...');
        const outRes = await sendToTabWithTimeout(labourTabId, { type: 'LOGOUT_LABOUR' }, 25000);
        if (!outRes || !outRes.ok) {
            return { ok: false, error: outRes?.error || 'Logout failed.' };
        }
    }

    const loginUser = normalizeLabourUsername(nextAcc.username);
    nextAcc.username = loginUser;
    await saveAccounts();
    await setLabourBadge(labourTabId, `🔑 Logging in ${loginUser}...`, '#0369a1', true);
    await addLog(`Logging into next LABOUR ID: ${loginUser}...`);
    const loginRes = await sendToTabWithTimeout(
        labourTabId,
        {
            type: 'LOGIN_LABOUR',
            payload: { username: loginUser, password: nextAcc.password },
        },
        40000
    );
    if (!loginRes || !loginRes.ok) {
        nextAcc.status = 'failed';
        await saveAccounts();
        return { ok: false, error: `Login failed (${nextAcc.username}): ${loginRes?.error || 'unknown'}` };
    }

    nextAcc.status = 'active';
    await saveAccounts();
    setActiveLabourId(nextAcc.username);
    checkExtensionAccess(true).catch(() => {});
    await clearCheckpoint();
    await addLog(`Switched successfully to LABOUR ID: ${nextAcc.username}!`);
    await setStats({ message: `Active ID: ${nextAcc.username}` });
    await notifyUser('LABOUR ID Switched', `Now logged in: ${nextAcc.username}`, 1);
    return { ok: true, username: nextAcc.username };
};

const runLoop = async (overrideMaxTasks = null, resumeMode = false, autoLaunch = false, modeOpts = {}) => {
    await stateReady;
    if (isRunning) return;
    isRunning = true;
    stopRequested = false;
    pauseRequested = false;

    let labourTab = null;
    let geminiTab = null;

    try {
        const settings = await getSettings();
        const savedCp = resumeMode && checkpoint ? { ...checkpoint } : null;
        if (!resumeMode) await clearCheckpoint();

        const onlyTaskFailMode = Boolean(modeOpts.onlyTaskFailMode || (savedCp && savedCp.onlyTaskFailMode));
        let taskFailPhase = savedCp && savedCp.taskFailPhase ? savedCp.taskFailPhase : 'fail_only';
        let justOpenedTaskFail = Boolean(savedCp && savedCp.onlyTaskFailMode && savedCp.taskFailPhase !== 'submit_rest');
        let forceGeminiThisTask = false;
        let batchReturnSentForAccount = savedCp && savedCp.batchReturnSentForAccount ? savedCp.batchReturnSentForAccount : '';

        const maxTasks =
            overrideMaxTasks !== null
                ? overrideMaxTasks
                : savedCp && typeof savedCp.overrideMaxTasks === 'number'
                    ? savedCp.overrideMaxTasks
                    : Number(settings.maxTasks || 0);

        let found = await findTabs();
        labourTab = found.labourTab;
        geminiTab = found.geminiTab;
        let createdNewGemini = false;

        if (autoLaunch) {
            await setStats({ status: 'running', message: 'Launching LABOUR & Gemini...' });
            if (!labourTab) {
                await addLog('LABOUR tab open nahi tha — naya tab khol raha hoon...');
                labourTab = await chrome.tabs.create({ url: `http://${LABOUR_HOST}/tasks/assigned`, active: true });
                await waitForTabComplete(labourTab.id, 30000);
            }
            if (!geminiTab) {
                await addLog('Gemini tab open nahi tha — naya tab khol raha hoon...');
                geminiTab = await chrome.tabs.create({ url: 'https://gemini.google.com/app?hl=en-IN', active: false });
                createdNewGemini = true;
                await waitForTabComplete(geminiTab.id, 30000);
            }
        }

        if (!labourTab) {
            throw new Error(`LABOUR tab (${LABOUR_HOST}) open nahi hai. "🚀 Launch & Start All" dabao.`);
        }
        if (!geminiTab) {
            throw new Error(`Gemini tab (${GEMINI_HOST}) open nahi hai. "🚀 Launch & Start All" dabao.`);
        }

        await ensureInjected(labourTab.id, 'labour.js');
        await ensureInjected(geminiTab.id, 'gemini.js');

        // If Launch opened a brand-new Gemini tab, prime it with Master Prompt first
        // (For Only Task Fail Fix, priming happens right after reading Batch Returns on /tasks/assigned so it isn't sent twice!)
        if (createdNewGemini && !onlyTaskFailMode && !stopRequested && !pauseRequested) {
            await addLog('Naye Gemini tab ko Master Prompt se ready kar raha hoon...');
            const masterPrompt = (globalThis.DEFAULT_MASTER_PROMPT || '').trim();
            if (masterPrompt) {
                await chrome.tabs.update(geminiTab.id, { active: true });
                await sleep(500);
                const promptWithAck = /ONLY:\s*READY\s*$/i.test(masterPrompt)
                    ? masterPrompt
                    : `${masterPrompt}\n\nConfirm you have read and understood all rules above by replying with ONLY: READY`;
                const primeRes = await sendToTabWithTimeout(
                    geminiTab.id,
                    { type: 'SEND_MASTER_PROMPT', promptText: promptWithAck, timeoutMs: 90000 },
                    110000
                );
                if (!primeRes || !primeRes.ok) {
                    await addLog(`Master Prompt auto-send skipped/failed: ${primeRes?.error || 'unknown'}`);
                } else {
                    await setStats({ chatVideos: 0, lastChatVideoUrl: '', videoCache: '-' });
                    await addLog('Fresh Gemini chat Master Prompt se ready hai!');
                }
            }
        }

        await setStats({
            status: 'running',
            message: savedCp
                ? `Resuming ${savedCp.taskId}...`
                : onlyTaskFailMode
                    ? '🛠 Only Task Fail Fix: scanning...'
                    : 'Running...',
        });
        await addLog(
            savedCp
                ? `Resumed from ${savedCp.taskId} @ ${savedCp.step}${onlyTaskFailMode ? ` [TaskFail:${taskFailPhase}]` : ''}!`
                : onlyTaskFailMode
                    ? '🛠 Only Task Fail / Marked Wrong Fix started! (New Chat + Master Prompt + Batch Returns → Phase 1 → Phase 2)'
                    : autoLaunch
                        ? '🚀 Launch & Start All started!'
                        : `Started! (maxTasks=${maxTasks === 0 ? 'Unlimited' : maxTasks}, AutoSubmitNext=${settings.autoSubmitNext})`
        );

        let doneCount = savedCp ? Number(savedCp.doneCount || 0) : 0;
        let pendingResumeCp = savedCp;

        const handleInterrupt = async (cp, label) => {
            if (pauseRequested) {
                if (cp) {
                    await saveCheckpoint({
                        ...cp,
                        overrideMaxTasks: maxTasks,
                        doneCount,
                        onlyTaskFailMode,
                        taskFailPhase,
                        batchReturnSentForAccount,
                    });
                }
                await addLog(`PAUSED @ ${label} (${cp?.taskId || '-'}) — Resume se wahin se chalega.`);
                await setStats({
                    status: 'paused',
                    message: `Paused @ ${label} (${cp?.taskId || '-'})`,
                });
                if (labourTab) await setLabourBadge(labourTab.id, '⏸ Paused (Resume in popup)', '#b45309', false);
                return true;
            }
            if (stopRequested) {
                await clearCheckpoint();
                await addLog('Stopped by user.');
                await setStats({ status: 'idle', message: 'Stopped' });
                if (labourTab) await setLabourBadge(labourTab.id, '⏹ Stopped', '#475569', false);
                return true;
            }
            return false;
        };

        while (!stopRequested && !pauseRequested) {
            // Re-verify daily code, single-device session, kill switch & force-update before EVERY task!
            const taskAuth = await checkExtensionAccess(true);
            if (!taskAuth.ok) {
                await addLog(`Stopped — Auth check failed (${taskAuth.code}): ${taskAuth.error}`);
                await setStats({ status: 'paused', message: taskAuth.error });
                await setLabourBadge(labourTab.id, '🔒 Auth Required', '#b91c1c', false);
                await notifyUser('Dense AI Access Locked', taskAuth.error, 2);
                break;
            }
            if (maxTasks > 0 && doneCount >= maxTasks) {
                await clearCheckpoint();
                await addLog(`Done! ${doneCount} task(s) complete.`);
                await setStats({ status: 'done', message: `Completed ${doneCount} task(s)` });
                await setLabourBadge(labourTab.id, `✅ Done (${doneCount})`, '#15803d', false);
                await notifyUser('Tasks Complete', `Completed ${doneCount} task(s)!`, 1);
                break;
            }

            await chrome.tabs.update(labourTab.id, { active: true });
            await sleep(250);

            const stResp = await sendToTab(labourTab.id, { type: 'GET_STATE' });
            if (!stResp || !stResp.ok) throw new Error(stResp?.error || 'LABOUR state read fail');
            let state = stResp.state;
            if (state.labourId && state.labourId !== activeLabourId) {
                setActiveLabourId(state.labourId);
                checkExtensionAccess(true).catch(() => {});
            }

            if (state.onLoginPage) {
                if (settings.autoSwitchAccount && accountQueue.some((a) => a.status === 'pending')) {
                    const swRes = await trySwitchToNextAccount(labourTab.id, true);
                    if (!swRes.ok) throw new Error(swRes.error);
                    taskFailPhase = 'fail_only';
                    justOpenedTaskFail = false;
                    batchReturnSentForAccount = '';
                    await sleep(1200);
                    continue;
                }
                throw new Error('LABOUR login page open hai — Queue me pending ID add karo ya manually login karo.');
            } else if (state.onTasksList) {
                pendingResumeCp = null;
                await ensureInjected(labourTab.id, 'labour.js');
                const readyList = await sendToTabWithTimeout(labourTab.id, { type: 'WAIT_TASKS_READY', timeoutMs: 25000 }, 30000);
                if (readyList && readyList.onLoginPage) continue;

                if (onlyTaskFailMode && taskFailPhase === 'fail_only') {
                    const acctKey = (state.labourId || activeLabourId || '__current__').trim();
                    if (batchReturnSentForAccount !== acctKey) {
                        await setLabourBadge(labourTab.id, '📋 Reading Batch Returns...', '#6d28d9', true);
                        const brRes = await sendToTabWithTimeout(labourTab.id, { type: 'GET_BATCH_RETURNS' }, 15000).catch(() => null);
                        await addLog(
                            brRes && brRes.found
                                ? `Batch Returns mila (${brRes.batch}) — New Chat + Master Prompt → Batch Returns Gemini me paste kar raha hoon...`
                                : 'Batch Returns card nahi mila — New Chat + Master Prompt open kar raha hoon...'
                        );

                        const rotRes = await openNewChatAndSendMasterPrompt(geminiTab.id, labourTab.id);
                        if (rotRes && rotRes.canceled) {
                            if (await handleInterrupt(null, 'BATCH_RETURN_PRIME')) break;
                        }
                        if (!rotRes || !rotRes.ok) {
                            throw new Error(rotRes?.error || 'New Gemini chat + Master Prompt failed.');
                        }

                        if (brRes && brRes.found && brRes.text) {
                            const brPrompt =
                                `LATEST BATCH RETURN FEEDBACK (FROM LABOUR REVIEWER — PAY EXTRA ATTENTION TO THESE ERRORS):\n` +
                                `${brRes.text}\n\n` +
                                `Acknowledge you have noted this feedback by replying with ONLY: READY`;
                            await setLabourBadge(labourTab.id, '📋 Pasting Batch Returns...', '#6d28d9', true);
                            const brSendRes = await sendToTabWithTimeout(
                                geminiTab.id,
                                { type: 'SEND_MASTER_PROMPT', promptText: brPrompt, timeoutMs: 90000 },
                                110000
                            );
                            if (brSendRes && brSendRes.canceled) {
                                if (await handleInterrupt(null, 'BATCH_RETURN_PASTE')) break;
                            }
                            if (!brSendRes || !brSendRes.ok) {
                                await addLog(`Batch Returns paste warn: ${brSendRes?.error || 'unknown'}`);
                            } else {
                                await addLog(`Batch Returns (${brRes.batch}) Gemini me paste ho gaya!`);
                            }
                        }

                        batchReturnSentForAccount = acctKey;
                        await chrome.tabs.update(labourTab.id, { active: true });
                        await sleep(300);
                    }

                    await addLog(
                        `🛠 Phase 1: Scan (${readyList?.captionCount ?? '?'} Caption, ${readyList?.failCount ?? 0} Task fail, ${readyList?.wrongCount ?? 0} Marked wrong visible)...`
                    );
                    const failRes = await sendToTabWithTimeout(labourTab.id, { type: 'CLICK_TASK_FAIL_FIRST' }, 90000);
                    if (failRes && failRes.ok) {
                        justOpenedTaskFail = true;
                        await addLog(`${failRes.flagLabel || 'Task fail'} mila — Gemini se fix kar raha hoon: ${failRes.rowText || ''}`);
                    } else if (failRes && failRes.onLoginPage) {
                        continue;
                    } else if (failRes && failRes.noTaskFailLeft) {
                        taskFailPhase = 'submit_rest';
                        justOpenedTaskFail = false;
                        await addLog(
                            `${failRes.error || 'Saare Task fail / Marked wrong khatam!'} → Phase 2: Page 1 par jakar baaki tasks fast submit kar raha hoon...`
                        );
                        await setStats({ message: 'Phase 2: Submitting remaining tasks (no Gemini)...' });
                        await chrome.tabs.update(labourTab.id, { url: `http://${LABOUR_HOST}/tasks/assigned` });
                        await waitForTabComplete(labourTab.id, 30000);
                        await ensureInjected(labourTab.id, 'labour.js');
                        await sendToTabWithTimeout(labourTab.id, { type: 'WAIT_TASKS_READY', timeoutMs: 25000 }, 30000);
                        continue;
                    } else {
                        throw new Error(failRes?.error || 'Task fail / Marked wrong scan fail hua.');
                    }
                } else {
                    await addLog(
                        onlyTaskFailMode
                            ? `Phase 2: Agla remaining Caption task khol raha hoon (${readyList?.captionCount ?? '?'} visible, no Gemini)...`
                            : 'Tasks list par hoon — pehla Caption task open kar raha hoon...'
                    );
                    const openRes = await sendToTabWithTimeout(
                        labourTab.id,
                        {
                            type: 'CLICK_FIRST_CAPTION',
                            opts: { forbidFailOrWrong: Boolean(onlyTaskFailMode && taskFailPhase === 'submit_rest') },
                        },
                        90000
                    );
                    if (!openRes || !openRes.ok) {
                        if (settings.autoSwitchAccount && accountQueue.some((a) => a.status === 'pending')) {
                            await addLog('Is ID ke saare Caption tasks khatam — next ID switch kar raha hoon...');
                            const swRes = await trySwitchToNextAccount(labourTab.id, false);
                            if (!swRes.ok) throw new Error(swRes.error);
                            taskFailPhase = 'fail_only';
                            justOpenedTaskFail = false;
                            forceGeminiThisTask = false;
                            batchReturnSentForAccount = '';
                            await sleep(1200);
                            continue;
                        }
                        await clearCheckpoint();
                        await addLog(openRes?.error || 'Koi pending task nahi mila.');
                        await setStats({ status: 'done', message: 'No more Caption tasks (all IDs done)' });
                        await setLabourBadge(labourTab.id, `✅ Done (${doneCount})`, '#15803d', false);
                        await notifyUser('All IDs Done', 'No more pending Caption tasks left.', 2);
                        break;
                    }
                    if (openRes.isFlaggedFail) {
                        forceGeminiThisTask = true;
                        justOpenedTaskFail = true;
                        await addLog(`🛡 SAFETY GUARD: ${openRes.flagLabel || 'Task fail/Marked wrong'} mila Phase 2 me — direct submit roka! Normal Gemini flow chala raha hoon...`);
                    }
                }
            } else if (!state.onWorkspace) {
                throw new Error(`LABOUR tab /workspace/label ya /tasks/assigned par nahi hai: ${state.url}`);
            } else if (onlyTaskFailMode && taskFailPhase === 'fail_only' && !justOpenedTaskFail && !pendingResumeCp) {
                // Started from inside an unknown workspace task — go back to /tasks/assigned first!
                await addLog('Only Task Fail Fix: pehle Tasks list par wapas ja raha hoon...');
                const backRes = await sendToTab(labourTab.id, { type: 'RETURN_TO_TASK_LIST' });
                if (!backRes || !backRes.ok) {
                    await chrome.tabs.update(labourTab.id, { url: `http://${LABOUR_HOST}/tasks/assigned` });
                    await waitForTabComplete(labourTab.id, 30000);
                    await ensureInjected(labourTab.id, 'labour.js');
                }
                await sleep(700);
                continue;
            }

            await setLabourBadge(labourTab.id, '⏳ Loading task...', '#334155', true);
            const readyResp = await sendToTab(labourTab.id, { type: 'WAIT_TASK_READY', timeoutMs: 45000 });
            if (!readyResp || !readyResp.ok) throw new Error(readyResp?.error || 'WAIT_TASK_READY failed');
            state = readyResp.state;

            const taskId = state.taskId;
            await setStats({ lastTask: taskId });

            // Secondary workspace guard: if opened task itself shows a Task fail / Marked wrong badge, NEVER fast-submit!
            if (onlyTaskFailMode && taskFailPhase === 'submit_rest' && !forceGeminiThisTask && state.hasFailOrWrongBadge) {
                forceGeminiThisTask = true;
                justOpenedTaskFail = true;
                await addLog(`🛡 SAFETY GUARD (Workspace): "${state.hasFailOrWrongBadge}" badge dikha — direct submit roka! Normal Gemini flow chala raha hoon...`);
            }

            // Phase 2 of Only Task Fail Fix: fast submit WITHOUT Gemini (leave Returned clips untouched!)
            if (onlyTaskFailMode && taskFailPhase === 'submit_rest' && !forceGeminiThisTask) {
                if (state.noClips || state.totalCards === 0) {
                    await addLog(`Phase 2 skipping empty task: ${taskId} ("No action clips yet")`);
                    const navRes = await sendToTab(labourTab.id, {
                        type: 'CLICK_NAV',
                        pattern: '^Next$',
                        prevTaskId: taskId,
                        prevFirstClipSig: state.firstClipSig || '',
                    });
                    if (!navRes || !navRes.ok) {
                        await sendToTab(labourTab.id, { type: 'RETURN_TO_TASK_LIST' }).catch(() => {});
                    }
                    await setStats({ skipped: stats.skipped + 1 });
                    await sleep(600);
                    continue;
                }
                await setLabourBadge(labourTab.id, '⚡ Fast Submit (no Gemini)...', '#0284c7', true);
                await addLog(`Phase 2 fast submit (no Gemini): ${taskId}`);
                const fastRes = await sendToTabWithTimeout(
                    labourTab.id,
                    {
                        type: 'FAST_SUBMIT_TASK',
                        payload: {
                            prevTaskId: taskId,
                            prevFirstClipSig: state.firstClipSig || '',
                            timeoutMs: 25000,
                        },
                    },
                    120000
                );
                if (!fastRes || !fastRes.ok) {
                    throw new Error(fastRes?.error || `Fast submit fail hua: ${taskId}`);
                }
                if (fastRes.needHardNav) {
                    await addLog(`Back button stuck after Submit labels — reloading /tasks/assigned...`);
                    await chrome.tabs.update(labourTab.id, { url: `http://${LABOUR_HOST}/tasks/assigned` });
                    await waitForTabComplete(labourTab.id, 30000);
                    await ensureInjected(labourTab.id, 'labour.js');
                    await sendToTabWithTimeout(labourTab.id, { type: 'WAIT_TASKS_READY', timeoutMs: 25000 }, 30000);
                }
                doneCount++;
                await clearCheckpoint();
                await setStats({
                    submitted: stats.submitted + 1,
                    lastResult: `Fast: ${fastRes.method}${fastRes.skippedReturned ? ` (R skipped=${fastRes.skippedReturned})` : ''}`,
                });
                await addLog(
                    `Fast submitted ${taskId} via ${fastRes.method}` +
                        (fastRes.skippedReturned ? ` (returned untouched=${fastRes.skippedReturned})` : '')
                );
                await sleep(Number(settings.delayBetweenTasksMs || 1500));
                continue;
            }

            // Validate checkpoint only if task & video match exactly
            let cp = null;
            if (pendingResumeCp) {
                if (
                    pendingResumeCp.taskId === taskId &&
                    pendingResumeCp.videoUrl === state.videoUrl
                ) {
                    cp = pendingResumeCp;
                    await addLog(`Checkpoint matched (${taskId} @ ${cp.step}) — continuing!`);
                } else {
                    await addLog(`Task badal gaya (${pendingResumeCp.taskId} → ${taskId}) — fresh start!`);
                    await clearCheckpoint();
                }
                pendingResumeCp = null;
            }

            // Handle empty tasks ("No action clips yet")
            if (state.noClips || state.totalCards === 0) {
                if (settings.skipEmptyTasks) {
                    await addLog(`Skipping empty task: ${taskId} ("No action clips yet")`);
                    const navRes = await sendToTab(labourTab.id, {
                        type: 'CLICK_NAV',
                        pattern: '^Next$',
                        prevTaskId: taskId,
                        prevFirstClipSig: state.firstClipSig || '',
                    });
                    if (!navRes || !navRes.ok) {
                        throw new Error(navRes?.error || 'Empty task skip karne ke liye Next click fail hua.');
                    }
                    await setStats({ skipped: stats.skipped + 1 });
                    continue;
                } else {
                    await saveCheckpoint({
                        taskId, videoUrl: state.videoUrl, sessionKey: state.sessionKey,
                        firstClipSig: state.firstClipSig || '', step: 'START',
                        overrideMaxTasks: maxTasks, doneCount,
                    });
                    await setStats({ status: 'paused', message: `Empty task: ${taskId}` });
                    await setLabourBadge(labourTab.id, '⏸ Empty task', '#b45309', false);
                    break;
                }
            }

            // Duration vs Clip timestamp sanity check
            if (state.videoDuration > 0 && state.maxClipEndSec > state.videoDuration + 3) {
                throw new Error(
                    `VIDEO DURATION MISMATCH! Video=${state.videoDuration.toFixed(1)}s, MaxClipEnd=${state.maxClipEndSec.toFixed(1)}s`
                );
            }

            if (!state.videoUrl || state.videoUrl.startsWith('blob:') || /\.m3u8/i.test(state.videoUrl)) {
                throw new Error(`Direct .mp4 URL nahi mila (videoUrl=${state.videoUrl || 'empty'}).`);
            }

            if (!cp) {
                cp = {
                    taskId,
                    videoUrl: state.videoUrl,
                    sessionKey: state.sessionKey,
                    onlyTaskFailMode,
                    taskFailPhase,
                    batchReturnSentForAccount,
                    firstClipSig: state.firstClipSig || '',
                    step: 'START',
                    promptText: '',
                    cardCount: state.totalCards,
                    filename: '',
                    prevGeminiCount: 0,
                    gemRes: null,
                    overrideMaxTasks: maxTasks,
                    doneCount,
                };
                await saveCheckpoint(cp);
            }

            if (await handleInterrupt(cp, cp.step)) break;

            // STEP 1: Extract clips
            if (!cp.promptText) {
                await addLog(
                    `MATCH CHECK: ${taskId} | Sess=${state.sessionKey} | Dur=${state.videoDuration.toFixed(1)}s | Clips=[${state.clipNums.join(',')}]`
                );
                const clipResp = await sendToTab(labourTab.id, { type: 'EXTRACT_CLIPS' });
                if (!clipResp || !clipResp.ok || !clipResp.count || !clipResp.text.trim()) {
                    throw new Error(clipResp?.error || 'Clip text extract nahi ho saka.');
                }
                cp.promptText = clipResp.text;
                cp.cardCount = clipResp.count;
                cp.step = 'EXTRACTED';
                await saveCheckpoint(cp);
                await addLog(`Extracted ${clipResp.count} clips (${clipResp.text.length} chars).`);
            }

            if (await handleInterrupt(cp, 'EXTRACTED')) break;

            // STEP 2 & 3: Video + Gemini (skip if already GEMINI_DONE or APPLIED!)
            if (cp.step !== 'GEMINI_DONE' && cp.step !== 'APPLIED') {
                let gemRes = null;

                // If paused while waiting for Gemini response, check existing response FIRST!
                if (cp.step === 'GEMINI_WAITING' && typeof cp.prevGeminiCount === 'number') {
                    await setLabourBadge(labourTab.id, '🤖 Resuming Gemini wait...', '#6d28d9', true);
                    await chrome.tabs.update(geminiTab.id, { active: true });
                    await sleep(250);
                    await addLog(`Gemini response resume-check (prevCount=${cp.prevGeminiCount})...`);
                    const waitRes = await sendToTabWithTimeout(geminiTab.id, {
                        type: 'WAIT_GEMINI_RESPONSE',
                        prevCount: cp.prevGeminiCount,
                        timeoutMs: 180000,
                    }, 210000);
                    if (waitRes && waitRes.canceled) {
                        if (await handleInterrupt(cp, 'GEMINI_WAITING')) break;
                    }
                    if (waitRes && waitRes.ok) {
                        gemRes = waitRes;
                    } else {
                        await addLog('Pending Gemini response nahi mila — dubara bhej raha hoon...');
                    }
                }

                if (!gemRes) {
                    // Auto rotate to a New Gemini Chat + Master Prompt every N unique videos
                    const rotateEvery = Math.max(0, Number(settings.rotateChatEvery ?? 50));
                    const isNewVideo = Boolean(state.videoUrl && state.videoUrl !== stats.lastChatVideoUrl);
                    if (
                        settings.autoRotateChat &&
                        rotateEvery > 0 &&
                        isNewVideo &&
                        Number(stats.chatVideos || 0) >= rotateEvery
                    ) {
                        await addLog(`Chat limit reached (${stats.chatVideos}/${rotateEvery} videos) — rotating Gemini chat!`);
                        const rotRes = await openNewChatAndSendMasterPrompt(geminiTab.id, labourTab.id);
                        if (rotRes && rotRes.canceled) {
                            if (await handleInterrupt(cp, 'EXTRACTED')) break;
                        }
                        if (!rotRes || !rotRes.ok) {
                            throw new Error(rotRes?.error || 'New Gemini chat rotate failed.');
                        }
                    }

                    const vidRes = await streamVideoToGemini(
                        labourTab.id,
                        geminiTab.id,
                        state.videoUrl,
                        state.sessionKey,
                        taskId
                    );
                    if (!vidRes.ok) {
                        if (await handleInterrupt(cp, 'EXTRACTED')) break;
                        throw new Error(vidRes.error);
                    }
                    cp.filename = vidRes.filename;
                    cp.step = 'VIDEO_READY';
                    await saveCheckpoint(cp);

                    if (await handleInterrupt(cp, 'VIDEO_READY')) break;

                    await setLabourBadge(labourTab.id, '🤖 Waiting for Gemini...', '#6d28d9', true);
                    await chrome.tabs.update(geminiTab.id, { active: true });
                    await sleep(300);

                    const cntRes = await sendToTabWithTimeout(geminiTab.id, { type: 'GET_GEMINI_COUNT' }, 15000);
                    cp.prevGeminiCount = cntRes && cntRes.ok ? Number(cntRes.count || 0) : 0;
                    cp.step = 'GEMINI_WAITING';
                    await saveCheckpoint(cp);

                    const targetModel = settings.autoThinkingOnFail === false
                        ? ''
                        : (
                            (onlyTaskFailMode && (taskFailPhase === 'fail_only' || forceGeminiThisTask)) ||
                            Boolean(state.hasFailOrWrongBadge)
                        )
                            ? 'thinking'
                            : 'fast';
                    const respTimeoutMs = targetModel === 'thinking' ? 360000 : 240000;
                    const pollMaxMs = targetModel === 'thinking' ? 660000 : 540000;

                    await addLog(
                        targetModel === 'thinking'
                            ? `🧠 Thinking mode target (Task fail / Marked wrong) — Gemini par bhej raha hoon (${vidRes.filename})...`
                            : targetModel === 'fast'
                                ? `⚡ Fast mode target — Gemini par bhej raha hoon (${vidRes.filename})...`
                                : `Gemini par bhej raha hoon (${vidRes.filename})...`
                    );
                    const startRes = await sendToTabWithTimeout(
                        geminiTab.id,
                        {
                            type: 'START_GEMINI_TASK',
                            videoUrl: state.videoUrl,
                            sessionKey: state.sessionKey,
                            promptText: cp.promptText,
                            targetModel,
                            uploadTimeoutMs: 240000,
                            responseTimeoutMs: respTimeoutMs,
                        },
                        20000
                    );
                    if (!startRes || !startRes.ok || !startRes.jobId) {
                        throw new Error(startRes?.error || 'Gemini task start failed.');
                    }

                    const pollStart = Date.now();
                    let consecutivePollErrs = 0;
                    let lastLoggedPhase = '';
                    while (Date.now() - pollStart < pollMaxMs) {
                        if (stopRequested || pauseRequested) {
                            await sendToTab(geminiTab.id, { type: 'CANCEL_WAIT' }).catch(() => {});
                            gemRes = { ok: false, canceled: true, error: 'Paused/Stopped while waiting for Gemini.' };
                            break;
                        }
                        await sleep(1500);
                        let pollRes = null;
                        try {
                            pollRes = await sendToTabWithTimeout(
                                geminiTab.id,
                                { type: 'POLL_GEMINI_TASK', jobId: startRes.jobId },
                                15000
                            );
                            consecutivePollErrs = 0;
                        } catch (pollErr) {
                            consecutivePollErrs++;
                            if (consecutivePollErrs >= 5) {
                                throw new Error(`Gemini polling failed (5x): ${pollErr.message}`);
                            }
                            continue;
                        }

                        if (!pollRes || pollRes.missing) {
                            throw new Error(pollRes?.error || 'Gemini tab reload/reset ho gaya.');
                        }
                        if (pollRes.phase && pollRes.phase !== lastLoggedPhase) {
                            lastLoggedPhase = pollRes.phase;
                            const phaseMap = {
                                switching_model: targetModel === 'thinking' ? '🧠 Switching to Thinking...' : '⚡ Switching to Fast...',
                                attaching: '📎 Attaching video...',
                                uploading: '⬆ Uploading to Gemini...',
                                prompting: '💬 Sending clips...',
                                waiting: targetModel === 'thinking' ? '🧠 Thinking (Gemini)...' : '🤖 Waiting for Gemini...',
                            };
                            if (phaseMap[pollRes.phase]) {
                                await setLabourBadge(labourTab.id, phaseMap[pollRes.phase], '#6d28d9', true);
                            }
                        }
                        if (pollRes.status === 'done' || pollRes.status === 'error') {
                            gemRes = pollRes.result || { ok: false, error: pollRes.error || 'Gemini task failed.' };
                            break;
                        }
                    }
                    if (!gemRes) {
                        await sendToTab(geminiTab.id, { type: 'CANCEL_WAIT' }).catch(() => {});
                        throw new Error(`Gemini task polling timeout (${Math.round(pollMaxMs / 60000)}m).`);
                    }
                    if (gemRes.modelInfo && !gemRes.modelInfo.skipped) {
                        if (gemRes.modelInfo.ok && gemRes.modelInfo.switched) {
                            await addLog(`Gemini model switched: ${gemRes.modelInfo.from || '?'} → ${gemRes.modelInfo.to || targetModel}`);
                        } else if (gemRes.modelInfo.fallback) {
                            await addLog(`⚠ Model switch fallback (${gemRes.modelInfo.reason}) — current model me continue kiya.`);
                        }
                    }
                    if (gemRes && gemRes.canceled) {
                        if (await handleInterrupt(cp, 'GEMINI_WAITING')) break;
                    }
                    if (!gemRes || !gemRes.ok) {
                        throw new Error(gemRes?.error || 'Gemini run failed.');
                    }

                    // Increment chat video count only when a new video URL was sent to this chat
                    if (state.videoUrl && state.videoUrl !== stats.lastChatVideoUrl) {
                        await setStats({
                            chatVideos: Number(stats.chatVideos || 0) + 1,
                            lastChatVideoUrl: state.videoUrl,
                        });
                    }
                }

                cp.gemRes = {
                    tableHtml: gemRes.tableHtml || '',
                    plainText: gemRes.plainText || '',
                    hasTable: Boolean(gemRes.hasTable),
                    attachMethod: gemRes.attachMethod || 'unknown',
                };
                cp.step = 'GEMINI_DONE';
                await saveCheckpoint(cp);
                await addLog(
                    `Gemini reply received (table=${cp.gemRes.hasTable}, via=${cp.gemRes.attachMethod}${gemRes.forcedComplete ? ', fallback-complete' : ''}).`
                );
            }

            if (await handleInterrupt(cp, 'GEMINI_DONE')) break;

            // STEP 4: Apply to LABOUR (skip if already APPLIED on this checkpoint)
            if (cp.step !== 'APPLIED') {
                await chrome.tabs.update(labourTab.id, { active: true });
                await sleep(300);
                await setLabourBadge(labourTab.id, '✍️ Filling clips...', '#0f766e', true);

                const applyResp = await sendToTabWithTimeout(
                    labourTab.id,
                    {
                        type: 'APPLY_BATCH',
                        payload: {
                            tableHtml: cp.gemRes?.tableHtml || '',
                            plainText: cp.gemRes?.plainText || '',
                            autoSubmitActions: settings.autoSubmitActions,
                            expectedTaskId: taskId,
                        },
                    },
                    180000
                );
                if (!applyResp || !applyResp.ok) {
                    throw new Error(applyResp?.error || 'Apply batch failed.');
                }
                const r = applyResp.result;
                const unlockPart = r.unlocked ? ` | U=${r.unlocked}` : '';
                const qaPart = r.qaFixedCount ? ` | QA=${r.qaFixedCount}` : '';
                const summary = `Total=${r.totalCards} | C=${r.confirmed} | R=${r.returned}${unlockPart}${qaPart} | FillOnly=${r.filledOnly} | Miss=${r.missed}`;
                await addLog(`Apply: ${summary}${r.details?.length ? ' (' + r.details.join('; ') + ')' : ''}`);
                if (Array.isArray(r.qaFixes) && r.qaFixes.length > 0) {
                    await addLog(`QA Auto-Fixed: ${r.qaFixes.join(' | ')}`);
                }
                await setStats({ lastResult: summary });

                const allOk =
                    !r.mismatch &&
                    r.rowsParsed > 0 &&
                    r.totalCards > 0 &&
                    r.missed === 0 &&
                    r.filledOnly === 0 &&
                    r.confirmed + r.returned === r.totalCards;

                if (!allOk) {
                    await saveCheckpoint(cp);
                    await setStats({ status: 'paused', message: `Check needed on ${taskId}: ${summary}` });
                    await setLabourBadge(labourTab.id, '⚠ Check Clips! (Paused)', '#b45309', false);
                    await addLog('PAUSED: Mismatch/missed clips detected — auto Submit & Next roka gaya.');
                    await notifyUser('LABOUR Paused — Check Clips', `${taskId}: ${summary}`, 2);
                    break;
                }

                cp.step = 'APPLIED';
                await saveCheckpoint(cp);
            }

            if (await handleInterrupt(cp, 'APPLIED')) break;

            if (!settings.autoSubmitNext) {
                await setStats({ status: 'paused', message: `Filled ${taskId} — review & Resume/Submit` });
                await setLabourBadge(labourTab.id, '✅ Ready to Submit', '#15803d', false);
                break;
            }

            // STEP 5: Direct Submit & Next (with pending-clip re-check + Submit labels -> Back fallback)
            await sleep(500);
            await addLog(
                onlyTaskFailMode && (taskFailPhase === 'fail_only' || forceGeminiThisTask)
                    ? 'Task fail / Marked wrong fixed! Submit labels → Back try kar raha hoon...'
                    : 'Sab sahi hai! Clicking Submit & Next (auto-recovery enabled)...'
            );
            const subRes = await sendToTabWithTimeout(
                labourTab.id,
                {
                    type: 'SUBMIT_WITH_FALLBACK',
                    payload: {
                        prevTaskId: taskId,
                        prevFirstClipSig: state.firstClipSig || '',
                        tableHtml: cp.gemRes?.tableHtml || '',
                        plainText: cp.gemRes?.plainText || '',
                        autoSubmitActions: settings.autoSubmitActions,
                        preferSubmitLabelsBack: Boolean(onlyTaskFailMode && (taskFailPhase === 'fail_only' || forceGeminiThisTask)),
                        timeoutMs: 25000,
                    },
                },
                90000
            );
            if (!subRes || !subRes.ok) {
                throw new Error(subRes?.error || 'Submit & Next / Submit labels fail hua.');
            }

            const wasGuardedFail = forceGeminiThisTask;
            doneCount++;
            justOpenedTaskFail = false;
            forceGeminiThisTask = false;
            await clearCheckpoint();
            await setStats({ submitted: stats.submitted + 1 });
            await addLog(`Task #${doneCount} done via ${subRes.method || 'Submit & Next'}!`);

            // In Task-Fail Phase 1 (or safety-guarded Phase 2 task), always return to /tasks/assigned!
            if (onlyTaskFailMode && (taskFailPhase === 'fail_only' || wasGuardedFail) && !subRes.returnedToList) {
                await addLog('Phase 1: Tasks list par wapas ja raha hoon (next Task fail check)...');
                const backRes = await sendToTab(labourTab.id, { type: 'RETURN_TO_TASK_LIST' });
                if (!backRes || !backRes.ok) {
                    await chrome.tabs.update(labourTab.id, { url: `http://${LABOUR_HOST}/tasks/assigned` });
                    await waitForTabComplete(labourTab.id, 30000);
                    await ensureInjected(labourTab.id, 'labour.js');
                }
            }
            await sleep(Number(settings.delayBetweenTasksMs || 2000));
        }
    } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        await addLog(`ERROR: ${msg}`);
        await setStats({ status: 'error', message: msg });
        if (labourTab) await setLabourBadge(labourTab.id, '⚠ Error (check popup)', '#b91c1c', false);
        await notifyUser('LABOUR Bot Error', msg, 2);
    } finally {
        isRunning = false;
        stopRequested = false;
        pauseRequested = false;
        pendingLabourTransferMeta = null;
    }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
        try {
            await stateReady;
            if (msg.type === 'KEEPALIVE') {
                sendResponse({ ok: true, isRunning });
                return;
            }
            if (msg.type === 'GET_STATUS') {
                sendResponse({
                    ok: true,
                    isRunning,
                    keepAwakeEnabled,
                    extAuth: getPublicAuthState(),
                    stats,
                    runtimeLogs,
                    hasCheckpoint: Boolean(checkpoint),
                    checkpointSummary: checkpoint ? `${checkpoint.taskId} @ ${checkpoint.step}` : '',
                    accounts: getMaskedAccounts(),
                    updateInfo,
                });
                return;
            }
            if (msg.type === 'EXT_LOGIN') {
                const email = String(msg.email || '').trim().toLowerCase();
                const password = String(msg.password || '');
                const { data } = await authPost('ext-login', { email, password });
                if (!data || !data.ok || !data.access_token) {
                    sendResponse({ ok: false, error: data?.error || 'Login failed.' });
                    return;
                }
                extAuth = {
                    ...extAuth,
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token || '',
                    tokenExpiresAt: Number(data.expires_at) || 0,
                    user: data.user || { email, name: email.split('@')[0] },
                    sessionToken: '',
                    validDate: '',
                    blockCode: 'NEED_CODE',
                    lastCheckOk: false,
                    lastError: '',
                };
                lastTokenRefreshedAt = Date.now();
                // Auto-activate Admins / bypass users with NO daily code required & unlimited devices!
                if (data.user?.bypass_code || data.user?.role === 'admin') {
                    const actResp = await authPost('ext-activate', {
                        code: 'ADMIN-BYPASS',
                        device_id: deviceId,
                        device_label: extAuth.deviceLabel || 'Admin',
                        ext_version: getExtVersion(),
                    }, extAuth.accessToken);
                    const actData = actResp.data || {};
                    if (actData.ok && actData.session_token) {
                        extAuth = {
                            ...extAuth,
                            sessionToken: actData.session_token,
                            validDate: actData.valid_date || getIstTodayStr(),
                            expiresAtIst: actData.expires_at_ist || '',
                            lastCheckOk: true,
                            lastError: '',
                            blockCode: '',
                            latestVersion: actData.latest_version || extAuth.latestVersion,
                            minRequiredVersion: actData.min_required_version || extAuth.minRequiredVersion,
                            downloadUrl: actData.download_url || AUTH_SITE_URL,
                        };
                        await saveExtAuth();
                        ensureHeartbeatRunning();
                        await addLog(`Admin unlimited login active for ${extAuth.user.name} (no code needed)!`);
                        sendResponse({ ok: true, extAuth: getPublicAuthState() });
                        return;
                    }
                }
                await saveExtAuth();
                await addLog(`Logged in as ${extAuth.user.name} (${extAuth.user.email}).`);
                sendResponse({ ok: true, extAuth: getPublicAuthState() });
                return;
            }
            if (msg.type === 'EXT_ACTIVATE') {
                if (!extAuth.accessToken) {
                    sendResponse({ ok: false, error: 'Please login with website email & password first.' });
                    return;
                }
                const code = String(msg.code || '').trim();
                const label = String(msg.deviceLabel || extAuth.deviceLabel || '').trim().slice(0, 60);
                if (isTokenExpiringSoon()) {
                    await refreshAuthTokenIfNeeded(false);
                }
                let resp = await authPost('ext-activate', {
                    code,
                    device_id: deviceId,
                    device_label: label,
                    ext_version: getExtVersion(),
                }, extAuth.accessToken);
                if (resp.httpStatus === 401 || resp.data?.code === 'UNAUTHORIZED') {
                    const refreshed = await refreshAuthTokenIfNeeded(false);
                    if (refreshed) {
                        resp = await authPost('ext-activate', {
                            code,
                            device_id: deviceId,
                            device_label: label,
                            ext_version: getExtVersion(),
                        }, extAuth.accessToken);
                    }
                }
                const data = resp.data || {};
                if (data.latest_version) extAuth.latestVersion = data.latest_version;
                if (data.min_required_version) extAuth.minRequiredVersion = data.min_required_version;
                if (data.download_url) extAuth.downloadUrl = data.download_url;
                if (!data.ok) {
                    const errCode = data.code || 'ACTIVATE_FAILED';
                    extAuth.lastCheckOk = false;
                    extAuth.blockCode = errCode;
                    extAuth.lastError = data.error || 'Code activation failed.';
                    if (resp.httpStatus === 401 || errCode === 'UNAUTHORIZED') {
                        extAuth.accessToken = '';
                        extAuth.refreshToken = '';
                        extAuth.tokenExpiresAt = 0;
                        extAuth.sessionToken = '';
                        extAuth.user = null;
                        extAuth.blockCode = 'NEED_LOGIN';
                        extAuth.lastError = 'Login session expired — please Sign In again.';
                    }
                    await saveExtAuth();
                    sendResponse({ ok: false, code: errCode, error: extAuth.lastError, extAuth: getPublicAuthState() });
                    return;
                }
                extAuth = {
                    ...extAuth,
                    sessionToken: data.session_token,
                    validDate: data.valid_date || getIstTodayStr(),
                    expiresAtIst: data.expires_at_ist || '',
                    deviceLabel: label,
                    lastCheckOk: true,
                    lastError: '',
                    blockCode: '',
                    hasUpdate: Boolean(data.has_update),
                };
                await saveExtAuth();
                ensureHeartbeatRunning();
                await addLog(`Daily code activated for ${extAuth.validDate} (Profile: ${deviceId.slice(0, 10)})!`);
                sendResponse({ ok: true, extAuth: getPublicAuthState() });
                return;
            }
            if (msg.type === 'EXT_CHECK_ACCESS') {
                const res = await checkExtensionAccess(false);
                sendResponse({ ...res, extAuth: getPublicAuthState() });
                return;
            }
            if (msg.type === 'EXT_LOGOUT') {
                if (isRunning) pauseRequested = true;
                extAuth = {
                    ...extAuth,
                    accessToken: '',
                    refreshToken: '',
                    user: null,
                    sessionToken: '',
                    validDate: '',
                    expiresAtIst: '',
                    lastCheckOk: false,
                    lastError: '',
                    blockCode: 'NEED_LOGIN',
                };
                await saveExtAuth();
                await addLog('Logged out of Dense AI account.');
                sendResponse({ ok: true, extAuth: getPublicAuthState() });
                return;
            }
            if (msg.type === 'TOGGLE_KEEP_AWAKE') {
                keepAwakeEnabled = typeof msg.enabled === 'boolean' ? msg.enabled : !keepAwakeEnabled;
                const applied = applyKeepAwake(keepAwakeEnabled);
                await chrome.storage.local.set({ keepAwakeEnabled }).catch(() => {});
                await addLog(
                    keepAwakeEnabled
                        ? 'Keep Screen On: ON (display stays awake)'
                        : 'Keep Screen On: OFF (normal sleep)'
                );
                sendResponse({ ok: applied, keepAwakeEnabled });
                return;
            }
            if (msg.type === 'CHECK_UPDATE') {
                const info = await checkForUpdates(true);
                sendResponse({ ok: true, updateInfo: info });
                return;
            }
            if (msg.type === 'ADD_ACCOUNT') {
                const username = normalizeLabourUsername(msg.username);
                const password = String(msg.password || '');
                if (!username || !password) {
                    sendResponse({ ok: false, error: 'ID aur password dono bharna zaroori hai.' });
                    return;
                }
                const existing = accountQueue.find((a) => a.username === username);
                if (existing) {
                    existing.password = password;
                    existing.status = 'pending';
                } else {
                    accountQueue.push({
                        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                        username,
                        password,
                        status: 'pending',
                    });
                }
                await saveAccounts();
                await addLog(`Account queued: ${username}`);
                sendResponse({ ok: true, accounts: getMaskedAccounts() });
                return;
            }
            if (msg.type === 'REMOVE_ACCOUNT') {
                accountQueue = accountQueue.filter((a) => a.id !== msg.id);
                await saveAccounts();
                sendResponse({ ok: true, accounts: getMaskedAccounts() });
                return;
            }
            if (msg.type === 'RESET_ACCOUNTS') {
                for (const a of accountQueue) a.status = 'pending';
                await saveAccounts();
                await addLog('Account queue reset to PENDING.');
                sendResponse({ ok: true, accounts: getMaskedAccounts() });
                return;
            }
            if (msg.type === 'START_BOT') {
                await requireAuthorizedOrFail();
                if (!isRunning) {
                    runLoop(typeof msg.overrideMaxTasks === 'number' ? msg.overrideMaxTasks : null, false, false);
                }
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'AUTO_LAUNCH_START') {
                await requireAuthorizedOrFail();
                if (!isRunning) {
                    runLoop(null, false, true);
                }
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'START_TASK_FAIL_MODE') {
                await requireAuthorizedOrFail();
                const pinHash = await sha256Hex(msg.pin || '');
                if (pinHash !== TASK_FAIL_PIN_SHA256) {
                    sendResponse({ ok: false, error: 'Wrong 4-digit PIN!' });
                    return;
                }
                if (!isRunning) {
                    runLoop(null, false, true, { onlyTaskFailMode: true });
                }
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'RESUME_BOT') {
                await requireAuthorizedOrFail();
                if (!isRunning) {
                    runLoop(null, true, false);
                }
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'PAUSE_BOT') {
                if (isRunning) {
                    pauseRequested = true;
                    if (activeDownloadController) {
                        try {
                            activeDownloadController.abort(new Error('Paused by user'));
                        } catch (_) {}
                    }
                    await addLog('Pause requested — saving checkpoint...');
                    const { geminiTab, labourTab } = await findTabs();
                    if (labourTab) {
                        await sendToTab(labourTab.id, { type: 'CANCEL_FETCH' }).catch(() => {});
                    }
                    if (geminiTab) {
                        await sendToTab(geminiTab.id, { type: 'CANCEL_WAIT' }).catch(() => {});
                    }
                }
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'STOP_BOT') {
                stopRequested = true;
                if (activeDownloadController) {
                    try {
                        activeDownloadController.abort(new Error('Stopped by user'));
                    } catch (_) {}
                }
                if (isRunning) {
                    await addLog('Stop requested...');
                    const { geminiTab, labourTab } = await findTabs();
                    if (labourTab) {
                        await sendToTab(labourTab.id, { type: 'CANCEL_FETCH' }).catch(() => {});
                    }
                    if (geminiTab) {
                        await sendToTab(geminiTab.id, { type: 'CANCEL_WAIT' }).catch(() => {});
                    }
                } else {
                    await clearCheckpoint();
                    await setStats({ status: 'idle', message: 'Stopped (checkpoint cleared)' });
                }
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'CLEAR_LOGS') {
                runtimeLogs = [];
                stats.submitted = 0;
                stats.skipped = 0;
                await chrome.storage.local.set({ runtimeLogs, stats });
                sendResponse({ ok: true });
                return;
            }
            if (msg.type === 'NEW_CHAT_WITH_PROMPT') {
                if (isRunning) {
                    sendResponse({ ok: false, error: 'Bot already running — pehle Pause/Stop karo.' });
                    return;
                }
                const { geminiTab, labourTab } = await findTabs();
                if (!geminiTab) {
                    sendResponse({ ok: false, error: `Gemini tab (${GEMINI_HOST}) open nahi hai.` });
                    return;
                }
                const res = await openNewChatAndSendMasterPrompt(geminiTab.id, labourTab ? labourTab.id : null);
                if (res.ok) {
                    await setStats({ status: 'idle', message: 'New Gemini chat primed with Master Prompt!' });
                } else {
                    await addLog(`New chat error: ${res.error}`);
                }
                sendResponse(res);
                return;
            }
            if (msg.type === 'BULK_CANCEL_CONFIRM') {
                if (isRunning) {
                    sendResponse({ ok: false, error: 'Bot already running — pehle Stop karo.' });
                    return;
                }
                const { labourTab } = await findTabs();
                if (!labourTab) {
                    sendResponse({ ok: false, error: `LABOUR tab (${LABOUR_HOST}) open nahi hai.` });
                    return;
                }
                await ensureInjected(labourTab.id, 'labour.js');
                await chrome.tabs.update(labourTab.id, { active: true });
                const res = await sendToTab(labourTab.id, { type: 'BULK_CANCEL_CONFIRM' });
                if (res && res.ok) {
                    await addLog(`Bulk Cancel Confirm: canceled=${res.canceled}, skipped=${res.skipped}`);
                    await setStats({ message: `Canceled ${res.canceled} confirmed clip(s)` });
                } else {
                    await addLog(`Bulk Cancel Confirm error: ${res?.error || 'unknown'}`);
                }
                sendResponse(res);
                return;
            }
            if (msg.type === 'VIDEO_CHUNK_FROM_LABOUR') {
                if (!pendingLabourTransferMeta) {
                    sendResponse({ ok: false, error: 'No active fallback transfer' });
                    return;
                }
                const { geminiTabId, videoUrl, sessionKey, filename } = pendingLabourTransferMeta;
                const fwd = await sendToTabWithTimeout(
                    geminiTabId,
                    {
                        type: 'VIDEO_CHUNK',
                        transferId: msg.transferId,
                        chunkIndex: msg.chunkIndex,
                        videoUrl,
                        sessionKey,
                        filename,
                        data: msg.data,
                    },
                    30000
                );
                sendResponse(fwd);
                return;
            }
            sendResponse({ ok: false, error: 'Unknown bg message' });
        } catch (err) {
            sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
        }
    })();
    return true;
});
