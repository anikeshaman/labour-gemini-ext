(() => {
    'use strict';

    if (window.__LABOUR_AUTO_EXT_LOADED__) return;
    window.__LABOUR_AUTO_EXT_LOADED__ = true;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const waitFor = async (fn, timeout = 3500, step = 40) => {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            const res = fn();
            if (res) return res;
            await sleep(step);
        }
        return null;
    };

    const toast = (msg, bad = false, ms = 6000) => {
        const old = document.getElementById('__labour_ext_toast');
        if (old) old.remove();
        const d = document.createElement('div');
        d.id = '__labour_ext_toast';
        d.textContent = msg;
        d.style.cssText =
            'position:fixed;right:16px;bottom:16px;z-index:999999;padding:10px 14px;border-radius:8px;font:13px/1.35 sans-serif;color:#fff;pointer-events:none;box-shadow:0 4px 14px rgba(0,0,0,.35);background:' +
            (bad ? '#b45309' : '#15803d');
        (document.body || document.documentElement).appendChild(d);
        setTimeout(() => d.remove(), ms);
    };

    // Tiny clickable status badge (bottom-left) so user can see status & stop anytime
    const updateBadge = (text, color = '#1e293b') => {
        let b = document.getElementById('__labour_ext_badge');
        if (!b) {
            b = document.createElement('div');
            b.id = '__labour_ext_badge';
            b.title = 'Click to Pause Auto Bot (Resume from popup)';
            b.style.cssText =
                'position:fixed;left:14px;bottom:14px;z-index:999998;padding:6px 12px;border-radius:999px;font:600 12px sans-serif;color:#fff;cursor:pointer;box-shadow:0 3px 12px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.15);user-select:none;';
            b.addEventListener('click', () => {
                chrome.runtime.sendMessage({ type: 'PAUSE_BOT' }).catch(() => {});
            });
            (document.body || document.documentElement).appendChild(b);
        }
        b.style.background = color;
        b.textContent = text;
    };

    const removeBadge = () => {
        const b = document.getElementById('__labour_ext_badge');
        if (b) b.remove();
    };

    // Keep background MV3 service worker alive while running
    let keepAliveTimer = null;
    const ensureKeepAlive = (on) => {
        if (on && !keepAliveTimer) {
            keepAliveTimer = setInterval(() => {
                if (!chrome?.runtime?.id) {
                    ensureKeepAlive(false);
                    return;
                }
                try {
                    const p = chrome.runtime.sendMessage({ type: 'KEEPALIVE' });
                    if (p && typeof p.then === 'function') {
                        p.then((res) => {
                            if (res && res.ok && res.isRunning === false) {
                                ensureKeepAlive(false);
                            }
                        }).catch(() => {});
                    }
                } catch (_) {
                    ensureKeepAlive(false);
                }
            }, 15000);
        } else if (!on && keepAliveTimer) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = null;
        }
    };

    // -------------------------------------------------------------------------
    // Task state inspection
    // -------------------------------------------------------------------------
    const parseSec = (ts) => {
        const parts = (ts || '').trim().split(':').map(Number);
        if (parts.some(Number.isNaN)) return 0;
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        return 0;
    };

    const findVisiblePasswordInput = () =>
        Array.from(document.querySelectorAll('input[type="password"]')).find(
            (el) => el.offsetParent !== null && !el.disabled
        ) || null;

    const setNativeInputValue = (el, v) => {
        const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        if (proto && proto.set) proto.set.call(el, v);
        else el.value = v;
        el.dispatchEvent(new Event('focus', { bubbles: true }));
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
    };

    const detectActiveLabourId = () => {
        if (findVisiblePasswordInput()) return '';
        const cleanId = (raw) =>
            String(raw || '')
                .replace(/\b(annotator|reviewer|admin|manager|operator|user)\b/gi, '')
                .replace(/[\r\n\t]+/g, ' ')
                .replace(/\s{2,}/g, ' ')
                .trim()
                .slice(0, 80);

        const headerCandidates = Array.from(
            document.querySelectorAll('header *, nav *, button, a, [role="button"], div, span, p')
        ).filter((el) => {
            if (!el || el.children.length > 3) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (rect.top > 120 || rect.bottom <= 0) return false;
            if (rect.left < window.innerWidth * 0.5) return false;
            if (rect.width > 420 || rect.height > 95) return false;
            const txt = (el.textContent || '').trim();
            return txt.length >= 3 && txt.length <= 80;
        });

        for (const el of headerCandidates) {
            const raw = (el.innerText || el.textContent || '').trim();
            const m = raw.match(/sky\s*loon\s*text[_\s-]*\d+/i);
            if (m) return cleanId(m[0]);
        }
        for (const el of headerCandidates) {
            const raw = (el.innerText || el.textContent || '').trim();
            const m = raw.match(/[a-zA-Z][a-zA-Z0-9 _-]{2,40}_\d{3,}/);
            if (m && !/_task_\d+/i.test(m[0])) return cleanId(m[0]);
        }
        return '';
    };

    const getTaskState = () => {
        const bodyText = document.body ? (document.body.innerText || '') : '';
        const onLoginPage = Boolean(findVisiblePasswordInput());
        const noClips = !onLoginPage && /No action clips yet/i.test(bodyText);
        const loading = !onLoginPage && /Loading task workspace/i.test(bodyText);
        const labourId = onLoginPage ? '' : detectActiveLabourId();

        let taskTitle = '';
        const inputs = Array.from(document.querySelectorAll('input'));
        for (const inp of inputs) {
            const v = (inp.value || '').trim();
            if (/_task_\d+/i.test(v)) {
                taskTitle = v;
                break;
            }
        }
        const badgeMatch = bodyText.match(/Current task\s*[·•\-:]\s*([^\s\n]+)/i);
        const currentTask = badgeMatch ? badgeMatch[1].trim() : taskTitle;
        const taskId = currentTask || taskTitle || 'unknown_task';
        const sessionKey = (taskTitle || taskId).replace(/_task_\d+.*$/i, '');

        const video = document.querySelector('video.video') || document.querySelector('video');
        let videoUrl = '';
        let videoDuration = 0;
        let videoReadyState = 0;
        if (video) {
            videoUrl = video.currentSrc || video.src || '';
            if (!videoUrl) {
                const srcEl = video.querySelector('source');
                if (srcEl) videoUrl = srcEl.src || '';
            }
            if (Number.isFinite(video.duration) && video.duration > 0) {
                videoDuration = video.duration;
            }
            videoReadyState = video.readyState || 0;
        }

        const cards = Array.from(document.querySelectorAll('.action-list .action-card, .action-card'));
        const confirmedCards = document.querySelectorAll('.action-list .action-card.confirmed').length;
        let maxClipEndSec = 0;
        const clipNums = [];
        let firstClipSig = '';
        for (let i = 0; i < cards.length; i++) {
            const c = cards[i];
            const t = (c.querySelector('.action-title')?.textContent || '').trim();
            const tm = (c.querySelector('.action-time')?.textContent || '').trim();
            const taVal = (c.querySelector('.action-caption-textarea')?.value || '').trim().slice(0, 40);
            const nm = t.match(/\bClip\s*(\d+)\b/i);
            if (nm) clipNums.push(Number(nm[1]));
            const range = tm.split(/[-–—~]/);
            if (range.length >= 2) {
                const endSec = parseSec(range[1]);
                if (endSec > maxClipEndSec) maxClipEndSec = endSec;
            }
            if (i === 0) firstClipSig = `${t}|${tm}|${taVal}`;
        }

        return {
            url: location.href,
            onLoginPage,
            onWorkspace: !onLoginPage && location.pathname.includes('/workspace/label'),
            onTasksList: !onLoginPage && location.pathname.includes('/tasks/assigned'),
            taskId,
            taskTitle,
            sessionKey,
            noClips,
            loading,
            videoUrl,
            videoDuration,
            videoReadyState,
            totalCards: cards.length,
            confirmedCards,
            hasActionList: Boolean(document.querySelector('.action-list')),
            clipNums,
            maxClipEndSec,
            firstClipSig,
            labourId,
            hasFailOrWrongBadge: detectWorkspaceFailOrWrong(),
        };
    };

    const waitForTaskReady = async (timeoutMs = 45000) => {
        const start = Date.now();
        let last = getTaskState();
        while (Date.now() - start < timeoutMs) {
            last = getTaskState();
            if (!last.onWorkspace) return last;
            if (last.loading) {
                await sleep(500);
                continue;
            }
            if (last.noClips) return last;
            if (last.totalCards > 0 && last.videoUrl && last.videoDuration > 0) {
                await sleep(600);
                return getTaskState();
            }
            if (last.totalCards > 0 && last.videoUrl && Date.now() - start > 10000) {
                await sleep(600);
                return getTaskState();
            }
            await sleep(500);
        }
        return last;
    };

    const isBtnVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    };

    const getVisibleCaptionButtons = () =>
        Array.from(document.querySelectorAll('button, a')).filter(
            (b) => /^caption$/i.test((b.textContent || '').trim()) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && isBtnVisible(b)
        );

    const isTasksListLoading = () => {
        const bodyTxt = document.body ? (document.body.innerText || '') : '';
        if (/\bloading tasks?\b|\bloading\.\.\./i.test(bodyTxt)) return true;
        const spinners = document.querySelectorAll('.spinner, .loading, [aria-busy="true"], .el-loading-mask');
        return Array.from(spinners).some((el) => isBtnVisible(el));
    };

    const TASK_FAIL_RE = /\btask[\s_-]*fail(?:ed)?\b/i;
    const MARKED_WRONG_RE = /\bmark(?:ed)?[\s_-]*wrong\b/i;
    const TASK_FAIL_OR_WRONG_RE = /\btask[\s_-]*fail(?:ed)?\b|\bmark(?:ed)?[\s_-]*wrong\b/i;

    const getElementCombinedText = (el) => {
        if (!el) return '';
        let txt = (el.innerText || el.textContent || '');
        const attrNodes = el.querySelectorAll('[title], [aria-label], [data-tooltip], [data-status]');
        for (const n of attrNodes) {
            const extra = [
                n.getAttribute('title'),
                n.getAttribute('aria-label'),
                n.getAttribute('data-tooltip'),
                n.getAttribute('data-status'),
            ].filter(Boolean).join(' ');
            if (extra) txt += ' ' + extra;
        }
        return txt.replace(/\s+/g, ' ').trim();
    };

    const hasRedHighlightBg = (el) => {
        const checkOne = (node) => {
            if (!node) return false;
            try {
                const bg = window.getComputedStyle(node).backgroundColor || '';
                const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
                if (!m) return false;
                const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
                const a = m[4] === undefined ? 1 : Number(m[4]);
                if (a < 0.08) return false;
                return r >= 65 && r > g * 1.5 && r > b * 1.5;
            } catch (_) {
                return false;
            }
        };
        if (checkOne(el)) return true;
        if (el && el.children) {
            const max = Math.min(el.children.length, 8);
            for (let i = 0; i < max; i++) {
                if (checkOne(el.children[i])) return true;
            }
        }
        return false;
    };

    const getTaskFlagInfo = (row) => {
        if (!row) return { flagged: false, label: '', rowText: '' };
        const rowText = getElementCombinedText(row);
        const flags = [];
        if (TASK_FAIL_RE.test(rowText)) flags.push('Task fail');
        if (MARKED_WRONG_RE.test(rowText)) flags.push('Marked wrong');
        const isRed = flags.length === 0 && hasRedHighlightBg(row);
        if (isRed) flags.push('Red fail row');
        return {
            flagged: flags.length > 0,
            hasFail: TASK_FAIL_RE.test(rowText) || isRed,
            hasWrong: MARKED_WRONG_RE.test(rowText),
            label: flags.join(' + '),
            rowText: rowText.slice(0, 140),
        };
    };

    const detectWorkspaceFailOrWrong = () => {
        if (findVisiblePasswordInput() || !location.pathname.includes('/workspace/label')) return '';
        const badges = Array.from(
            document.querySelectorAll('.badge, .tag, .status, .pill, [class*="badge"], [class*="tag"], [class*="status"], [class*="fail"], [class*="error"]')
        );
        for (const el of badges) {
            if (!isBtnVisible(el)) continue;
            // Skip rule guide / markdown instructions area
            if (el.closest('.rules, [class*="rule"], .markdown')) continue;
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt || txt.length > 45) continue;
            if (TASK_FAIL_OR_WRONG_RE.test(txt) || /\binsufficient\s+edit(?:\s+coverage)?\b/i.test(txt)) {
                return txt;
            }
        }
        return '';
    };

    const waitForTasksListReady = async (timeoutMs = 25000) => {
        const start = Date.now();
        let emptyStableSince = 0;
        while (Date.now() - start < timeoutMs) {
            if (findVisiblePasswordInput()) {
                return { ok: true, onLoginPage: true, captionCount: 0, failCount: 0, wrongCount: 0 };
            }
            if (location.pathname.includes('/workspace/label')) {
                return { ok: true, onWorkspace: true, captionCount: 0, failCount: 0, wrongCount: 0 };
            }
            const loading = isTasksListLoading();
            const captionBtns = getVisibleCaptionButtons();
            if (!loading && captionBtns.length > 0) {
                // Allow badges & row colors to settle before scanning
                await sleep(700);
                const finalBtns = getVisibleCaptionButtons();
                let failCount = 0;
                let wrongCount = 0;
                let flaggedCount = 0;
                for (const btn of finalBtns) {
                    const row = findRowForCaptionBtn(btn);
                    const info = getTaskFlagInfo(row);
                    if (info.hasFail) failCount++;
                    if (info.hasWrong) wrongCount++;
                    if (info.flagged) flaggedCount++;
                }
                return { ok: true, captionCount: finalBtns.length, failCount, wrongCount, flaggedCount };
            }

            // If table has rows (even without Caption buttons) or explicit empty text, wait briefly to confirm settled
            const bodyTxt = document.body ? (document.body.innerText || '') : '';
            const hasTaskRows = /_task_\d+/i.test(bodyTxt);
            const hasEmptyMsg = /\bno tasks?\b|\bno data\b|\bno unfinished\b|\b0\s*task/i.test(bodyTxt);
            const elapsed = Date.now() - start;
            if (!loading && (hasTaskRows || hasEmptyMsg) && elapsed > 2000) {
                if (!emptyStableSince) emptyStableSince = Date.now();
                if (Date.now() - emptyStableSince >= 1800) {
                    return { ok: true, captionCount: captionBtns.length, failCount: 0, wrongCount: 0, settledWithoutCaption: true };
                }
            } else {
                emptyStableSince = 0;
            }
            await sleep(400);
        }
        const captionBtns = getVisibleCaptionButtons();
        return { ok: true, timedOut: true, captionCount: captionBtns.length, failCount: 0, wrongCount: 0 };
    };

    const clickFirstCaptionTask = async (opts = {}) => {
        const forbidFailOrWrong = Boolean(opts && opts.forbidFailOrWrong);
        const findCaptionBtn = () => getVisibleCaptionButtons()[0] || null;

        // Always wait for API rows to finish rendering before scanning!
        await waitForTasksListReady(25000);

        // Try current page, then advance pagination pages if needed (max 25 pages safety cap)
        for (let pageTry = 0; pageTry < 25; pageTry++) {
            let btn = findCaptionBtn();
            if (!btn) {
                // One extra short wait in case list rendered late
                await waitForTasksListReady(5000);
                btn = findCaptionBtn();
            }
            if (btn) {
                const row = findRowForCaptionBtn(btn);
                const flagInfo = getTaskFlagInfo(row);
                btn.scrollIntoView({ behavior: 'instant', block: 'center' });
                await sleep(120);
                btn.click();
                const ok = await waitFor(() => location.pathname.includes('/workspace/label'), 20000, 300);
                if (ok) await sleep(1200);
                return {
                    ok: Boolean(ok),
                    isFlaggedFail: Boolean(forbidFailOrWrong && flagInfo.flagged),
                    flagLabel: flagInfo.label,
                    rowText: flagInfo.rowText,
                };
            }

            const nextBtn = findPaginationNextBtn();
            if (!nextBtn) {
                return { ok: false, error: 'Current ya next pages par koi open karne layak Caption button nahi mila.' };
            }

            const beforeSig = (document.body.innerText || '').slice(0, 1200);
            nextBtn.click();
            const changed = await waitFor(
                () => ((document.body.innerText || '').slice(0, 1200) !== beforeSig ? true : null),
                8000,
                250
            );
            if (!changed) {
                return { ok: false, error: 'Pagination Next click kiya par page change nahi hua (last page ho sakta hai).' };
            }
            await waitForTasksListReady(15000);
        }

        return { ok: false, error: '25 pages check kar liye, koi Caption task nahi mila.' };
    };

    const findPaginationNextBtn = () => {
        const candidates = Array.from(document.querySelectorAll('button, a')).filter((el) => {
            if (!isBtnVisible(el)) return false;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
            if (el.classList.contains('disabled')) return false;
            const txt = (el.textContent || '').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            const title = (el.getAttribute('title') || '').trim();
            return (
                /^(next|next page|下一页|›|»|>)$/i.test(txt) ||
                /\bnext\b/i.test(aria) ||
                /\bnext\b/i.test(title)
            );
        });
        return candidates[0] || null;
    };

    const findRowForCaptionBtn = (btn) => {
        const tr = btn.closest('tr');
        if (tr) return tr;
        const roleRow = btn.closest('[role="row"]');
        if (roleRow) return roleRow;

        // Walk up CSS Grid/Flex row containers (stop before enclosing multiple Caption buttons!)
        let cur = btn.parentElement;
        let best = btn.parentElement || btn;
        for (let i = 0; i < 10 && cur && cur !== document.body; i++) {
            const captionInside = Array.from(cur.querySelectorAll('button, a')).filter(
                (el) => /^caption$/i.test((el.textContent || '').trim())
            ).length;
            if (captionInside > 1) break;
            best = cur;
            const txt = (cur.textContent || '').trim();
            if (/_task_\d+/i.test(txt) && txt.length < 1500) return cur;
            cur = cur.parentElement;
        }
        return best;
    };

    const extractLatestBatchReturn = async () => {
        const cleanLines = (raw) =>
            String(raw || '')
                .replace(/\r/g, '')
                .split('\n')
                .map((l) => l.replace(/\s+/g, ' ').trim())
                .filter((l) => {
                    if (!l) return false;
                    if (/^batch\s+returns?\b/i.test(l) && l.length < 90) return false;
                    if (/^latest\s+review\b/i.test(l)) return false;
                    if (/^view\s+history\b/i.test(l)) return false;
                    if (/^(latest|close|expand|dismiss|ok)$/i.test(l)) return false;
                    return true;
                });

        const findCard = () => {
            const nodes = Array.from(document.querySelectorAll('div, section, aside, article')).filter((el) => {
                if (!isBtnVisible(el)) return false;
                const rect = el.getBoundingClientRect();
                if (rect.width < 160 || rect.width > 760 || rect.height < 40 || rect.height > 460) return false;
                const txt = (el.innerText || el.textContent || '').trim();
                if (!txt || txt.length > 2500) return false;
                return /\bbatch\s+returns?\b/i.test(txt) && (/view\s+history/i.test(txt) || /\bbatch\s*#?\s*\d+/i.test(txt) || /\blatest\b/i.test(txt));
            });
            // Prefer smallest enclosing card element
            nodes.sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return (ra.width * ra.height) - (rb.width * rb.height);
            });
            return nodes[0] || null;
        };

        let card = findCard();
        if (!card) {
            await sleep(400);
            card = findCard();
        }
        if (!card) {
            return { ok: true, found: false, text: '', batch: '' };
        }

        const rawText = (card.innerText || card.textContent || '').trim();
        let lines = cleanLines(rawText);
        let batchLabel = '';
        const batchMatch = rawText.match(/\bBatch\s*#?\s*\d+\b/i);
        if (batchMatch) batchLabel = batchMatch[0].replace(/\s+/g, ' ').trim();

        // Check if body only had header/date without actual review message — open "View history" once to read latest item
        const meaningfulLines = lines.filter((l) => !/^batch\s*#?\s*\d+$/i.test(l) && !/^[A-Z][a-z]{2}\s+\d{1,2},?\s+\d{1,2}:\d{2}\s*(?:AM|PM)?$/i.test(l));
        if (meaningfulLines.length === 0) {
            const histBtn = Array.from(card.querySelectorAll('button, a')).find(
                (b) => /view\s+history/i.test((b.textContent || '').trim()) && isBtnVisible(b)
            );
            if (histBtn) {
                histBtn.click();
                const dlg = await waitFor(
                    () =>
                        Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .ant-modal, .el-dialog'))
                            .find((d) => isBtnVisible(d) && (d.innerText || '').trim().length > 20) || null,
                    4000,
                    150
                );
                if (dlg) {
                    const dlgRaw = (dlg.innerText || '').trim();
                    const dlgLines = cleanLines(dlgRaw).filter((l) => !/^batch\s+return\s+history$/i.test(l));
                    if (dlgLines.length > 0) {
                        // Grab top/most-recent block (up to ~12 lines or until 2nd Batch marker)
                        const latestBlock = [];
                        let batchSeen = 0;
                        for (const ln of dlgLines) {
                            if (/^batch\s*#?\s*\d+\b/i.test(ln)) {
                                batchSeen++;
                                if (batchSeen > 1) break;
                                if (!batchLabel) batchLabel = ln;
                            }
                            latestBlock.push(ln);
                            if (latestBlock.length >= 12) break;
                        }
                        if (latestBlock.length > 0) lines = latestBlock;
                    }
                    // Close modal cleanly
                    const closeBtn = Array.from(dlg.querySelectorAll('button')).find(
                        (b) => isBtnVisible(b) && (/^(close|×|x)$/i.test((b.textContent || '').trim()) || /close/i.test(b.getAttribute('aria-label') || ''))
                    );
                    if (closeBtn) closeBtn.click();
                    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
                    await sleep(250);
                }
            }
        }

        // Deduplicate preserving order
        const seen = new Set();
        const deduped = [];
        for (const ln of lines) {
            const k = ln.toLowerCase();
            if (!seen.has(k)) {
                seen.add(k);
                deduped.push(ln);
            }
        }
        const finalText = deduped.join('\n').trim().slice(0, 4000);
        if (!finalText) {
            return { ok: true, found: false, text: '', batch: batchLabel };
        }
        return { ok: true, found: true, text: finalText, batch: batchLabel || 'Latest' };
    };

    const clickNextTaskFailTask = async () => {
        const findTaskFailCaptionBtn = () => {
            const captionBtns = getVisibleCaptionButtons();
            let scanned = 0;
            for (const btn of captionBtns) {
                scanned++;
                const row = findRowForCaptionBtn(btn);
                const info = getTaskFlagInfo(row);
                if (info.flagged) {
                    return { btn, rowText: info.rowText, flagLabel: info.label, scanned };
                }
            }
            return { btn: null, scanned };
        };

        // Always wait for API rows to finish rendering before scanning!
        const readyInfo = await waitForTasksListReady(25000);
        if (readyInfo.onLoginPage) {
            return { ok: false, onLoginPage: true, error: 'Login page detected while waiting for tasks list.' };
        }

        let totalScanned = 0;
        let pagesScanned = 0;

        for (let pageTry = 0; pageTry < 25; pageTry++) {
            pagesScanned++;
            let hit = findTaskFailCaptionBtn();
            if (!hit.btn && hit.scanned === 0) {
                await waitForTasksListReady(5000);
                hit = findTaskFailCaptionBtn();
            }
            totalScanned += hit.scanned;

            if (hit.btn) {
                hit.btn.scrollIntoView({ behavior: 'instant', block: 'center' });
                await sleep(120);
                hit.btn.click();
                const ok = await waitFor(() => location.pathname.includes('/workspace/label'), 20000, 300);
                if (ok) await sleep(1200);
                return { ok: Boolean(ok), isTaskFail: true, flagLabel: hit.flagLabel, rowText: hit.rowText, pagesScanned, totalScanned };
            }

            const nextBtn = findPaginationNextBtn();
            if (!nextBtn) {
                return {
                    ok: false,
                    noTaskFailLeft: true,
                    pagesScanned,
                    totalScanned,
                    error: `Scanned ${pagesScanned} page(s), ${totalScanned} Caption row(s) — koi aur Task fail / Marked wrong nahi mila.`,
                };
            }

            const beforeSig = (document.body.innerText || '').slice(0, 1200);
            nextBtn.click();
            const changed = await waitFor(
                () => ((document.body.innerText || '').slice(0, 1200) !== beforeSig ? true : null),
                8000,
                250
            );
            if (!changed) {
                return {
                    ok: false,
                    noTaskFailLeft: true,
                    pagesScanned,
                    totalScanned,
                    error: `Scanned ${pagesScanned} page(s), ${totalScanned} Caption row(s) — last page reached.`,
                };
            }
            await waitForTasksListReady(15000);
        }

        return {
            ok: false,
            noTaskFailLeft: true,
            pagesScanned,
            totalScanned,
            error: `25 pages (${totalScanned} rows) scan kiye — koi aur Task fail / Marked wrong nahi mila.`,
        };
    };

    const clickModalConfirmIfOpen = () => {
        const dialogs = Array.from(
            document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .el-message-box, .ant-modal, .dialog')
        ).filter((d) => isBtnVisible(d));
        for (const dlg of dialogs) {
            const btn = Array.from(dlg.querySelectorAll('button')).find((b) => {
                if (b.disabled || b.getAttribute('aria-disabled') === 'true' || !isBtnVisible(b)) return false;
                const txt = (b.textContent || '').trim();
                return /^(confirm|ok|yes|leave|continue|proceed|discard|submit|sure)$/i.test(txt);
            });
            if (btn) {
                btn.click();
                return true;
            }
        }
        return false;
    };

    const leaveWorkspaceToList = async (maxWaitEachMs = 4500) => {
        if (!location.pathname.includes('/workspace/label')) {
            return { ok: true, returnedToList: true, via: 'already on list' };
        }
        const backRe = /^[<\u2039\u2190\s]*Back$/i;
        const myTasksRe = /^My\s+Tasks$/i;

        // 1. Accept any open confirmation modal first
        if (clickModalConfirmIfOpen()) {
            const left = await waitFor(() => !location.pathname.includes('/workspace/label'), 3000, 150);
            if (left) { await sleep(600); return { ok: true, returnedToList: true, via: 'modal confirm' }; }
        }

        // 2. Try clicking visible < Back (up to 2 attempts, checking for modal dialogs after each)
        for (let attempt = 0; attempt < 2; attempt++) {
            const backBtn = await waitFor(() => findEnabledButton(backRe), 2500, 100);
            if (backBtn) {
                backBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
                await sleep(80);
                backBtn.click();
                const left = await waitFor(() => {
                    if (!location.pathname.includes('/workspace/label')) return true;
                    if (clickModalConfirmIfOpen()) return false;
                    return false;
                }, maxWaitEachMs, 200);
                if (left) {
                    await sleep(650);
                    return { ok: true, returnedToList: true, via: attempt === 0 ? 'Back' : 'Back (retry)' };
                }
            }
            await sleep(300);
        }

        // 3. Fallback: click visible "My Tasks" link in top nav bar
        const myTasksBtn = findEnabledButton(myTasksRe);
        if (myTasksBtn) {
            myTasksBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
            await sleep(80);
            myTasksBtn.click();
            const left = await waitFor(() => {
                if (!location.pathname.includes('/workspace/label')) return true;
                if (clickModalConfirmIfOpen()) return false;
                return false;
            }, 6000, 200);
            if (left) {
                await sleep(700);
                return { ok: true, returnedToList: true, via: 'My Tasks nav' };
            }
        }

        // 4. Fallback: browser history.back()
        try { history.back(); } catch (_) {}
        const leftHist = await waitFor(() => !location.pathname.includes('/workspace/label'), 3500, 200);
        if (leftHist) {
            await sleep(700);
            return { ok: true, returnedToList: true, via: 'history.back()' };
        }

        // 5. Signal background.js to navigate directly to /tasks/assigned (submission already clicked!)
        return { ok: false, needHardNav: true, error: 'SPA Back button did not navigate — hard navigation required.' };
    };

    const returnToTaskList = async () => {
        if (!location.pathname.includes('/workspace/label')) {
            return { ok: true, alreadyOnList: true };
        }
        const res = await leaveWorkspaceToList(4500);
        return res;
    };

    const extractClipsPrompt = async () => {
        const cards = Array.from(document.querySelectorAll('.action-card'));
        const blocks = [];

        for (const card of cards) {
            const toggle = card.querySelector('.action-card-toggle[aria-expanded="false"]');
            if (toggle) {
                toggle.click();
                await waitFor(() => card.querySelector('.action-caption-textarea'), 800, 30);
            }

            const title = (card.querySelector('.action-title')?.textContent || '').trim();
            const timeTxt = (card.querySelector('.action-time')?.textContent || '').trim();

            const handBtns = Array.from(card.querySelectorAll('.hand-toggle-button'));
            const activeHand = handBtns.find((b) => b.classList.contains('active'));
            const handTxt = activeHand ? activeHand.textContent.trim() : '';

            const ta = card.querySelector('.action-caption-textarea');
            const desc = ta ? (ta.value || '').trim() : '';

            let camMotion = '';
            const camBtns = Array.from(card.querySelectorAll('button')).filter((b) =>
                /^(small|large)$/i.test((b.textContent || '').trim())
            );
            const activeCam = camBtns.find(
                (b) => b.classList.contains('active') || b.getAttribute('aria-pressed') === 'true'
            );
            if (activeCam) {
                camMotion = activeCam.textContent.trim();
            } else {
                const rawLines = (card.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
                const camLine = rawLines.find((l) => /camera motion/i.test(l));
                if (camLine) camMotion = camLine.replace(/camera motion[:\s]*/i, '').trim();
            }

            let sceneTxt = '';
            const sceneSel = card.querySelector('select');
            if (sceneSel) {
                const opt = sceneSel.options[sceneSel.selectedIndex];
                sceneTxt = (opt ? opt.textContent : sceneSel.value || '').replace(/^scene:\s*/i, '').trim();
            } else {
                const rawLines = (card.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
                const sceneLine = rawLines.find((l) => /^scene:/i.test(l));
                if (sceneLine) sceneTxt = sceneLine.replace(/^scene:\s*/i, '').trim();
            }

            const lines = [];
            lines.push([title, timeTxt].filter(Boolean).join('  '));
            if (handTxt) lines.push(`Hand: ${handTxt}`);
            if (desc) lines.push(desc);
            if (camMotion) lines.push(`Camera Motion: ${camMotion}`);
            if (sceneTxt) lines.push(`Scene: ${sceneTxt}`);
            blocks.push(lines.join('\n'));
        }

        return { text: blocks.join('\n\n'), count: cards.length };
    };

    // Optional same-origin streaming video fetch fallback if background fetch fails/stalls
    let activeFallbackController = null;
    let fallbackCanceled = false;

    const toBase64 = (slice) => {
        let bin = '';
        const step = 0x8000;
        for (let i = 0; i < slice.length; i += step) {
            bin += String.fromCharCode.apply(null, slice.subarray(i, i + step));
        }
        return btoa(bin);
    };

    const fetchVideoAsBase64Chunks = async (videoUrl, transferId, chunkSize = 2 * 1024 * 1024) => {
        fallbackCanceled = false;
        const controller = new AbortController();
        activeFallbackController = controller;

        let sameOrigin = false;
        try {
            sameOrigin = new URL(videoUrl, location.href).origin === location.origin;
        } catch (_) {}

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

        try {
            resetStallTimer(30000, 'Fallback header timeout (30s)');
            const resp = await fetch(videoUrl, {
                credentials: sameOrigin ? 'include' : 'omit',
                signal: controller.signal,
            });
            clearStallTimer();
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

            const expectedLen = Number(resp.headers.get('content-length') || '0');
            let totalBytes = 0;
            let chunkIndex = 0;
            let lastBadgeAt = 0;

            const reportProgress = (force = false) => {
                const now = Date.now();
                if (!force && now - lastBadgeAt < 600) return;
                lastBadgeAt = now;
                const mb = (totalBytes / 1048576).toFixed(1);
                if (expectedLen > 0) {
                    const pct = Math.min(99, Math.round((totalBytes / expectedLen) * 100));
                    const totMb = (expectedLen / 1048576).toFixed(1);
                    updateBadge(`⬇ Video ${pct}% (${mb}/${totMb} MB)`, '#0369a1');
                } else {
                    updateBadge(`⬇ Video ${mb} MB...`, '#0369a1');
                }
            };

            const sendChunk = async (u8) => {
                if (fallbackCanceled) throw new Error('Canceled by user');
                const res = await chrome.runtime.sendMessage({
                    type: 'VIDEO_CHUNK_FROM_LABOUR',
                    transferId,
                    chunkIndex,
                    data: toBase64(u8),
                });
                if (!res || !res.ok) {
                    throw new Error(res?.error || `Fallback chunk ${chunkIndex} failed`);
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
                    if (fallbackCanceled) throw new Error('Canceled by user');
                    resetStallTimer(20000, 'Fallback download stalled (no data for 20s)');
                    const { done, value } = await reader.read();
                    clearStallTimer();
                    if (done) break;
                    if (value && value.byteLength > 0) {
                        pendingParts.push(value);
                        pendingBytes += value.byteLength;
                        totalBytes += value.byteLength;
                        reportProgress();
                        while (pendingBytes >= chunkSize) {
                            const slice = takeChunk(chunkSize);
                            await sendChunk(slice);
                        }
                    }
                }
                if (pendingBytes > 0) {
                    const slice = takeChunk(pendingBytes);
                    await sendChunk(slice);
                }
            } else {
                resetStallTimer(120000, 'Fallback buffer timeout (120s)');
                const buf = await resp.arrayBuffer();
                clearStallTimer();
                const bytes = new Uint8Array(buf);
                totalBytes = bytes.byteLength;
                reportProgress(true);
                for (let start = 0; start < bytes.byteLength; start += chunkSize) {
                    const end = Math.min(start + chunkSize, bytes.byteLength);
                    await sendChunk(bytes.subarray(start, end));
                }
            }

            if (expectedLen > 0 && totalBytes !== expectedLen) {
                throw new Error(`Incomplete fetch: ${totalBytes} != ${expectedLen}`);
            }
            if (totalBytes < 50_000) {
                throw new Error(`Video too small (${totalBytes} bytes)`);
            }
            reportProgress(true);
            return { ok: true, totalBytes, totalChunks: chunkIndex };
        } catch (err) {
            if (fallbackCanceled) {
                return { ok: false, canceled: true, error: 'Canceled by user' };
            }
            const reason = controller.signal.aborted && controller.signal.reason instanceof Error
                ? controller.signal.reason.message
                : (err && err.message ? err.message : String(err));
            return { ok: false, error: reason };
        } finally {
            clearStallTimer();
            if (activeFallbackController === controller) {
                activeFallbackController = null;
            }
        }
    };

    // -------------------------------------------------------------------------
    // Exact port of LABOUR All-in-One v2.3 parser + batch fill + Confirm/Return
    // -------------------------------------------------------------------------
    const setNativeValue = (el, v) => {
        const proto = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
        if (proto && proto.set) proto.set.call(el, v);
        else el.value = v;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: v }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const unwrapQuotes = (s) => {
        s = s.trim();
        if (s.length >= 2) {
            if (s[0] === '"' && s[s.length - 1] === '"') {
                const inner = s.slice(1, -1);
                if (!/(?<!\\)"/.test(inner.replace(/""/g, ''))) {
                    return inner.replace(/""/g, '"').replace(/\\"/g, '"').trim();
                }
            }
            if (s[0] === '\u201c' && s[s.length - 1] === '\u201d') {
                const inner = s.slice(1, -1);
                if (!inner.includes('\u201d')) return inner.trim();
            }
        }
        return s;
    };

    const cleanText = (s) => {
        let t = (s || '')
            .replace(/\r/g, '')
            .replace(/\u00a0/g, ' ')
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/\\\|/g, '|')
            .replace(/\*\*([\s\S]*?)\*\*/g, '$1')
            .replace(/[\t\n]+/g, ' ')
            .replace(/ {2,}/g, ' ')
            .trim();
        t = unwrapQuotes(t);
        return t.replace(/\*\*([\s\S]*?)\*\*/g, '$1').trim();
    };

    const isTimeCell = (s) => {
        const t = cleanText(s).replace(/^[\[(]+|[\])]+$/g, '').trim();
        if (!t) return false;
        if (/^\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:\s*(?:s|sec|ms))?(?:\s*(?:[-\u2013\u2014~]|to)\s*\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:\s*(?:s|sec|ms))?)?(?:\s*\([^)]*\))?$/i.test(t)) return true;
        return /^\d+(?:[.,]\d+)?(?:\s*(?:s|sec|ms))?\s*(?:[-\u2013\u2014~]|to)\s*\d+(?:[.,]\d+)?(?:\s*(?:s|sec|ms))?$/i.test(t);
    };

    const parseClipNumber = (s) => {
        const t = cleanText(s);
        const m = t.match(/^(?:clip\s*#?|#)?\s*(\d+)$/i);
        return m ? Number(m[1]) : null;
    };

    const handValue = (s) => {
        const t = cleanText(s).toLowerCase().replace(/[_\-]+/g, ' ').replace(/[.:]+$/, '').trim();
        if (/^(left( hand)?|lh|左手)$/.test(t)) return 'left';
        if (/^(right( hand)?|rh|右手)$/.test(t)) return 'right';
        if (/^(both( hands?)?|two hands|bimanual|left ?(and|&|\+|\/) ?right( hands?)?|双手)$/.test(t)) return 'both';
        if (/^(none|no hands?|无|-)$/.test(t)) return 'none';
        return null;
    };

    const inferHandFromDescription = (desc) => {
        const hasLeft = /\bleft hand\s*:/i.test(desc) || /^left hand\b/i.test(desc);
        const hasRight = /\bright hand\s*:/i.test(desc) || /^right hand\b/i.test(desc);
        const hasBoth = /^both hands\b/i.test(desc);
        if (hasBoth || (hasLeft && hasRight)) return 'both';
        if (hasLeft) return 'left';
        if (hasRight) return 'right';
        return null;
    };

    const parseAction = (s) => {
        const t = cleanText(s).toLowerCase();
        if (!t) return null;
        if (/multiple actions?|multi/.test(t)) return { type: 'confirm' };
        if (/\b(confirm|keep|ok|approve|pass)\b/.test(t) && !/\breturn\b/.test(t)) {
            return { type: 'confirm' };
        }
        const numMatch = t.match(/return\s*(?:reason)?\s*[:\-(\s]*#?\s*([1-6])/i);
        if (numMatch) {
            const num = Number(numMatch[1]);
            if (num === 1) return { type: 'confirm' };
            return { type: 'return', reason: num };
        }
        if (/not (clearly )?visible|blurred|occluded/.test(t)) return { type: 'return', reason: 2 };
        if (/disappear/.test(t)) return { type: 'return', reason: 3 };
        if (/no valid action|no action|neither hand|no wrist|skip|idle|none/.test(t)) return { type: 'return', reason: 4 };
        if (/image quality|flicker|exposure|stutter/.test(t)) return { type: 'return', reason: 5 };
        if (/other/.test(t)) return { type: 'return', reason: 6 };
        if (/return/.test(t)) return { type: 'return', reason: 4 };
        return null;
    };

    const parseRows = (tableHtml, plainText) => {
        let rawRows = [];
        if (tableHtml && /<table[\s>]/i.test(tableHtml)) {
            const doc = new DOMParser().parseFromString(tableHtml, 'text/html');
            const trs = Array.from(doc.querySelectorAll('table tr'));
            for (const tr of trs) {
                const cells = Array.from(tr.querySelectorAll('th, td')).map((c) => cleanText(c.textContent));
                if (cells.some(Boolean)) rawRows.push(cells);
            }
        }
        if (!rawRows.length && plainText) {
            const lines = plainText.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
            for (const line of lines) {
                if (/^\|?[\s:-]+\|[\s|:-]*$/.test(line)) continue;
                if (line.includes('|')) {
                    const trimmed = line.replace(/^\|/, '').replace(/\|$/, '');
                    rawRows.push(trimmed.split('|').map(cleanText));
                } else if (line.includes('\t')) {
                    rawRows.push(line.split('\t').map(cleanText));
                }
            }
        }
        if (!rawRows.length) return [];

        let colMap = null;
        const first = rawRows[0].map((c) => c.toLowerCase().trim());
        if (first.some((c) => /clip|timestamp|time|description|action|status|\bhand\b/.test(c))) {
            const descIdx = first.findIndex((c) => /desc|caption|text/.test(c));
            let actionIdx = first.findIndex((c, i) => i !== descIdx && /^(action|status|result|decision|confirm|return)/i.test(c));
            if (actionIdx < 0) {
                actionIdx = first.findIndex((c, i) => i !== descIdx && /action|status|result|decision/.test(c));
            }
            colMap = {
                clip: first.findIndex((c) => /clip/.test(c)),
                time: first.findIndex((c) => /time/.test(c)),
                desc: descIdx,
                hand: first.findIndex((c) => /\bhand\b/.test(c)),
                action: actionIdx,
            };
            rawRows = rawRows.slice(1);
        }

        const parsed = [];
        for (const cells of rawRows) {
            if (!cells.length) continue;
            let clip = null, time = '', desc = '', hand = null, action = null;
            if (colMap) {
                clip = colMap.clip >= 0 ? parseClipNumber(cells[colMap.clip]) : null;
                time = colMap.time >= 0 ? cleanText(cells[colMap.time]) : '';
                desc = colMap.desc >= 0 ? cleanText(cells[colMap.desc]) : '';
                hand = colMap.hand >= 0 ? handValue(cells[colMap.hand]) : null;
                action = colMap.action >= 0 ? parseAction(cells[colMap.action]) : null;
            } else if (cells.length === 5 && parseClipNumber(cells[0]) !== null && isTimeCell(cells[1])) {
                clip = parseClipNumber(cells[0]);
                time = cleanText(cells[1]);
                desc = cleanText(cells[2]);
                hand = handValue(cells[3]);
                action = parseAction(cells[4]);
            } else {
                for (const cell of cells) {
                    if (clip === null && parseClipNumber(cell) !== null) { clip = parseClipNumber(cell); continue; }
                    if (!time && isTimeCell(cell)) { time = cell; continue; }
                    if (!hand && handValue(cell)) { hand = handValue(cell); continue; }
                    if (!action && parseAction(cell) && cell.length < 35) { action = parseAction(cell); continue; }
                    if (cell && cell !== '-') desc = desc ? `${desc} ${cell}` : cell;
                }
            }
            if (clip === null && !time) continue;
            if (desc === '-' || /^none$/i.test(desc)) desc = '';
            if ((!hand || hand === 'none') && desc) hand = inferHandFromDescription(desc);
            if (!action && desc) action = { type: 'confirm' };
            parsed.push(enforceMasterPromptRules({ clip, time, desc, hand, action }));
        }
        return parsed;
    };

    // -------------------------------------------------------------------------
    // Master Prompt QA Validator & Auto-Fixer (Sections 1, 6, 7, 8)
    // Runs on every row before pasting into LABOUR.
    // -------------------------------------------------------------------------
    const isIdleSegmentText = (body) => {
        const t = (body || '')
            .replace(/^the\s+(?:left|right)\s+hand\s+/i, '')
            .replace(/[.,;:!?'"()\[\]]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        if (!t) return true;
        if (/^(?:is\s+|are\s+|was\s+)?(?:not\s+(?:doing|performing|making|taking|moving|clearly\s+visible|visible|active|in\s+frame|in\s+view)|does\s+not\s+(?:do|perform|make|move)|doesn'?t\s+(?:do|perform|make|move)|didn'?t\s+(?:do|perform)|without\s+(?:any\s+)?action)\b/.test(t)) return true;
        if (/^(?:no\s+(?:valid\s+|clear\s+|visible\s+|observable\s+|specific\s+|distinct\s+)?actions?(?:\s+(?:specified|performed|detected|visible|seen|found|present|observed|in\s+(?:this|the)\s+clip))?|no\s+hand(?:\s+action|\s+motion|\s+visible)?|no\s+wrist(?:\s+visible)?|no\s+movement|no\s+motion)\b/.test(t)) return true;
        if (/^(?:remains?\s+(?:still|idle|inactive|stationary|at\s+rest)|stays?\s+(?:still|idle|inactive|stationary)|(?:is\s+)?(?:idle|inactive|still|stationary|at\s+rest|resting)|does\s+nothing|nothing(?:\s+visible)?|none|n\/a|na|nil|out\s+of\s+frame|not\s+in\s+(?:the\s+)?frame|absent|unseen|hidden|occluded|blurred|-+)$/.test(t)) return true;
        return false;
    };

    const cleanupPunctuation = (s) => {
        let out = (s || '')
            .replace(/\s{2,}/g, ' ')
            .replace(/\s+([.,;!?])/g, '$1')
            .replace(/([.,;])\s*[.,;]+/g, '$1')
            .replace(/\b(?:with|using|and|or|from|of|the|a|an|near)\s*([.,;]|$)/gi, '$1')
            .replace(/\s{2,}/g, ' ')
            .replace(/\s+([.,;!?])/g, '$1')
            .replace(/^[\s,.;:\-]+/, '')
            .trim();
        if (out) {
            out = out[0].toUpperCase() + out.slice(1);
            if (!/[.!?]$/.test(out)) out += '.';
        }
        return out;
    };

    const stripOppositeAndBoth = (body, activeHand) => {
        const opp = activeHand === 'left' ? 'right' : 'left';
        let out = body;
        const removed = [];

        // 1. Remove phrases like "with the right hand" / "using its left hand"
        const withOppHand = new RegExp(`\\b(?:with|using|and)\\s+(?:the|its|their|a|his|her)?\\s*${opp}(?:[-\\s]+hand)?\\b`, 'gi');
        out = out.replace(withOppHand, (m) => { removed.push(m.trim()); return ''; });

        // 2. Remove spatial corner/side phrases containing opposite direction
        const oppCorner = new RegExp(`\\b(?:in|at|near|from|on|toward|towards|along)\\s+(?:the\\s+)?(?:upper|lower|top|bottom|far)?\\s*${opp}\\s+(?:corner|side|edge|area|part|half)\\b`, 'gi');
        out = out.replace(oppCorner, (m) => { removed.push(m.trim()); return ''; });

        // 3. Drop opposite-direction modifier before body part / object (e.g. "left red sleeve cuff" -> "red sleeve cuff", "right side of the box" -> "side of the box")
        const oppMod = new RegExp(`\\b${opp}\\s+(?=(?:[a-z]+\\s+){0,2}(?:side|edge|corner|sleeve|cuff|arm|wrist|pocket|shoulder|leg|knee|thigh|ear|cheek|hand|box|cup|lid|door|handle|cloth|bowl|jar|plate|bag|pan|pot|bin|drawer|bottle|table|shelf|counter|surface|frame)\\b)`, 'gi');
        out = out.replace(oppMod, (m) => { removed.push(m.trim()); return ''; });

        // 4. Remove any remaining standalone opposite-direction / opposite-hand word
        const oppStandalone = new RegExp(`\\b${opp}(?:[-\\s]+(?:hand|side|edge))?\\b`, 'gi');
        out = out.replace(oppStandalone, (m) => { removed.push(m.trim()); return ''; });

        // 5. Remove forbidden "both" / "both hands" on single-hand rows
        out = out.replace(/\b(?:with|using)\s+both(?:\s+hands?)?\b/gi, (m) => { removed.push(m.trim()); return ''; });
        out = out.replace(/\bboth(?:\s+hands?)?\b/gi, (m) => { removed.push(m.trim()); return ''; });

        if (removed.length > 0) {
            out = cleanupPunctuation(out);
        }
        return { text: out, removed };
    };

    const stripBothOnBimanual = (desc) => {
        // When a Both Hands description uses Left hand:/Right hand: labels,
        // LABOUR rejects any "both" / "both hands" / "two hands" term anywhere in the text!
        let out = desc;
        const removed = [];
        const hasLR = /Left hand:|Right hand:/i.test(out);
        if (!hasLR) return { text: out, removed };

        out = out.replace(/\b(?:with|using)\s+(?:both(?:\s+hands?)?|two\s+hands?)\b/gi, (m) => {
            removed.push(m.trim());
            return '';
        });
        out = out.replace(/\b(?:both\s+hands?|two\s+hands?)\b/gi, (m) => {
            removed.push(m.trim());
            return '';
        });
        out = out.replace(/\bboth\s+of\s+the\b/gi, (m) => {
            removed.push(m.trim());
            return 'the two';
        });
        out = out.replace(/\bboth\s+(?=[a-z]+)/gi, (m) => {
            removed.push(m.trim());
            return 'the two ';
        });
        out = out.replace(/\bboth\b/gi, (m) => {
            removed.push(m.trim());
            return '';
        });

        if (removed.length > 0) {
            out = out
                .replace(/\bthe\s+the\b/gi, 'the')
                .replace(/\s{2,}/g, ' ')
                .replace(/\s+([.,;!?])/g, '$1')
                .replace(/([.,;])\s*[.,;]+/g, '$1')
                .trim();
        }
        return { text: out, removed };
    };

    const enforceMasterPromptRules = (row) => {
        const fixes = [];
        const errors = [];

        // Rule A: RETURN #2-#5 => Description = "No valid action", Hand = "both"
        if (row.action && row.action.type === 'return') {
            if (row.desc !== 'No valid action') {
                fixes.push('set return desc to "No valid action"');
                row.desc = 'No valid action';
            }
            if (row.hand !== 'both') {
                fixes.push(`set return hand to Both Hands (was ${row.hand || 'none'})`);
                row.hand = 'both';
            }
            row.qaFixes = fixes;
            row.qaErrors = errors;
            return row;
        }

        // Normalize forbidden labels: Left Hand: / Right Hand: / L: / R: / Both hands:
        let desc = (row.desc || '').trim();
        const origDesc = desc;
        desc = desc
            .replace(/^\s*both\s+hands?\s*:\s*/i, '')
            .replace(/(?:^|\s)left\s+hand\s*:/gi, (m) => (m.startsWith(' ') ? ' Left hand:' : 'Left hand:'))
            .replace(/(?:^|\s)right\s+hand\s*:/gi, (m) => (m.startsWith(' ') ? ' Right hand:' : 'Right hand:'))
            .replace(/(?:^|(?<=\.\s))L\s*:/g, 'Left hand:')
            .replace(/(?:^|(?<=\.\s))R\s*:/g, 'Right hand:')
            .replace(/\s{2,}/g, ' ')
            .trim();
        if (desc !== origDesc) fixes.push('normalized hand labels');

        // Split labeled segments (Left hand: ... / Right hand: ...)
        const segRe = /(Left hand:|Right hand:)/g;
        const hasLabeledSegs = /Left hand:|Right hand:/.test(desc);

        if (hasLabeledSegs) {
            const parts = desc.split(segRe).filter((p) => p && p.trim());
            const segs = [];
            for (let i = 0; i < parts.length; i++) {
                if (parts[i] === 'Left hand:' || parts[i] === 'Right hand:') {
                    const who = parts[i] === 'Left hand:' ? 'left' : 'right';
                    const body = (parts[i + 1] || '').trim();
                    segs.push({ who, body });
                    i++;
                } else {
                    const body = parts[i].trim();
                    if (body) segs.push({ who: row.hand === 'right' ? 'right' : 'left', body });
                }
            }

            // Rule C: Drop idle/no-action segments
            const activeSegs = [];
            for (const seg of segs) {
                if (isIdleSegmentText(seg.body)) {
                    fixes.push(`removed idle ${seg.who} hand`);
                } else {
                    activeSegs.push(seg);
                }
            }

            if (activeSegs.length === 0) {
                errors.push(`Clip ${row.clip}: only idle/no-action text on CONFIRM row`);
                row.qaFixes = fixes;
                row.qaErrors = errors;
                return row;
            }

            // Merge same-hand segments cleanly if Gemini duplicated a label
            const leftBodies = activeSegs.filter((s) => s.who === 'left').map((s) => s.body);
            const rightBodies = activeSegs.filter((s) => s.who === 'right').map((s) => s.body);
            const hasLeft = leftBodies.length > 0;
            const hasRight = rightBodies.length > 0;

            if (hasLeft && hasRight) {
                let lText = leftBodies.join(' ').trim();
                let rText = rightBodies.join(' ').trim();
                let newDesc = `Left hand: ${lText} Right hand: ${rText}`;
                if (row.hand !== 'both') {
                    fixes.push(`hand -> Both Hands (was ${row.hand || 'none'})`);
                    row.hand = 'both';
                }
                if (desc.indexOf('Right hand:') >= 0 && desc.indexOf('Left hand:') > desc.indexOf('Right hand:')) {
                    fixes.push('reordered Left before Right');
                }
                // Rule G: LABOUR rejects mixing "both" / "two hands" with Left/Right labels (e.g. "carries both cloths")
                const biClean = stripBothOnBimanual(newDesc);
                if (biClean.removed.length > 0) {
                    newDesc = biClean.text;
                    fixes.push(`bimanual replaced [${biClean.removed.join(', ')}]`);
                }
                desc = newDesc;
            } else {
                const onlyHand = hasLeft ? 'left' : 'right';
                let body = (hasLeft ? leftBodies : rightBodies).join(' ').trim();

                if (row.hand !== onlyHand) {
                    fixes.push(`hand -> ${onlyHand === 'left' ? 'Left Hand' : 'Right Hand'} (was ${row.hand || 'none'})`);
                    row.hand = onlyHand;
                }

                // Rule D: Strict Single-Hand Keyword Sanitizer
                const cleaned = stripOppositeAndBoth(body, onlyHand);
                if (cleaned.removed.length > 0) {
                    body = cleaned.text;
                    fixes.push(`stripped forbidden [${cleaned.removed.join(', ')}] in ${onlyHand} hand row`);
                }

                if (!body || isIdleSegmentText(body)) {
                    errors.push(`Clip ${row.clip}: empty/idle body after rule cleanup`);
                }
                const label = onlyHand === 'left' ? 'Left hand:' : 'Right hand:';
                desc = `${label} ${body}`;
            }
        } else {
            // Unlabeled description
            if (!desc || isIdleSegmentText(desc)) {
                errors.push(`Clip ${row.clip}: empty/idle text on CONFIRM row`);
                row.qaFixes = fixes;
                row.qaErrors = errors;
                return row;
            }
            if (row.hand === 'left' || row.hand === 'right') {
                const cleaned = stripOppositeAndBoth(desc, row.hand);
                if (cleaned.removed.length > 0) {
                    desc = cleaned.text;
                    fixes.push(`stripped forbidden [${cleaned.removed.join(', ')}] in ${row.hand} hand row`);
                }
                const label = row.hand === 'left' ? 'Left hand:' : 'Right hand:';
                desc = `${label} ${desc}`;
                fixes.push(`added "${label}" prefix`);
            }
        }

        // Rule F: Post-clean strict verification
        if (row.hand === 'left') {
            const bodyAfterLabel = desc.replace(/^Left hand:\s*/i, '');
            if (/\b(right|both)\b/i.test(bodyAfterLabel)) {
                errors.push(`Clip ${row.clip}: forbidden word (right/both) still present in Left Hand row`);
            }
        } else if (row.hand === 'right') {
            const bodyAfterLabel = desc.replace(/^Right hand:\s*/i, '');
            if (/\b(left|both)\b/i.test(bodyAfterLabel)) {
                errors.push(`Clip ${row.clip}: forbidden word (left/both) still present in Right Hand row`);
            }
        } else if (row.hand === 'both' && /Left hand:|Right hand:/i.test(desc)) {
            if (/\bboth\b|\btwo\s+hands?\b/i.test(desc)) {
                errors.push(`Clip ${row.clip}: forbidden bimanual mix (both/two hands) still present`);
            }
        }

        row.desc = desc;
        row.qaFixes = fixes;
        row.qaErrors = errors;
        return row;
    };

    const findCardForRow = (row) => {
        const cards = Array.from(document.querySelectorAll('.action-card'));
        if (row.clip !== null) {
            const byNum = cards.find((c) => {
                const t = c.querySelector('.action-title')?.textContent || '';
                return new RegExp(`\\bClip\\s*${row.clip}\\b`, 'i').test(t);
            });
            if (byNum) return byNum;
        }
        if (row.time) {
            const norm = row.time.replace(/\s+/g, '');
            return cards.find((c) => (c.querySelector('.action-time')?.textContent || '').replace(/\s+/g, '') === norm) || null;
        }
        return null;
    };

    const selectCard = async (card) => {
        const toggleBtn = card.querySelector('.action-card-toggle[aria-expanded="false"]');
        if (toggleBtn) {
            toggleBtn.click();
            await sleep(50);
        }
        if (!card.classList.contains('selected')) {
            const target =
                card.querySelector('.action-title') ||
                card.querySelector('.action-card-meta') ||
                card.querySelector('.action-card-header') ||
                card;
            target.click();
            await waitFor(() => card.classList.contains('selected'), 1500);
        }
        return waitFor(() => card.querySelector('.action-card-actions'), 1500);
    };

    const applyHand = (card, hand) => {
        if (!hand || hand === 'none') return;
        const map = { left: /^left hand$/i, right: /^right hand$/i, both: /^both hands$/i };
        const re = map[hand];
        if (!re) return;
        const btns = Array.from(card.querySelectorAll('.action-card-header .hand-toggle-button'));
        const btn = btns.find((b) => re.test(b.textContent.trim()));
        if (btn && !btn.classList.contains('active')) btn.click();
    };

    const getCancelConfirmBtn = (card) =>
        Array.from(card.querySelectorAll('.action-card-actions button, button')).find((b) => {
            if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
            if (b.closest('.caption-video-buttons')) return false;
            return /^cancel\s*(confirm|return)$/i.test((b.textContent || '').trim());
        });

    const unlockCardIfNeeded = async (card) => {
        const wasConfirmed = card.classList.contains('confirmed');
        const cancelBtn = getCancelConfirmBtn(card);
        if (!wasConfirmed && !cancelBtn) return false;
        if (!cancelBtn) return false;

        card.scrollIntoView({ behavior: 'instant', block: 'center' });
        cancelBtn.click();
        await waitFor(() => {
            const stillConfirmed = card.classList.contains('confirmed');
            const stillLocked = Boolean(getCancelConfirmBtn(card));
            const ta = card.querySelector('.action-caption-textarea');
            const editable = ta && !ta.disabled && !ta.readOnly;
            const { confirmBtn, returnBtn } = getCardActionButtons(card);
            return !stillConfirmed && !stillLocked && (editable || confirmBtn || returnBtn);
        }, 3500, 50);

        await sleep(100);
        return true;
    };

    const getCardActionButtons = (card) => {
        const btns = Array.from(card.querySelectorAll('.action-card-actions button'));
        return {
            confirmBtn: btns.find((b) => /^confirm$/i.test(b.textContent.trim())),
            returnBtn: btns.find((b) => /^(return|cancel)$/i.test(b.textContent.trim())),
        };
    };

    const isCardConfirmed = (c) =>
        c.classList.contains('confirmed') ||
        Boolean(getCancelConfirmBtn(c)) ||
        /\bapproved\b/i.test((c.querySelector('.action-card-header')?.textContent || ''));

    const isCardReturned = (c) => {
        if (c.querySelector('.action-return-panel')) return false;
        const cls = c.className || '';
        if (/\b(returned|rejected)\b/i.test(cls)) return true;
        if (getCancelConfirmBtn(c)) return true;
        const { confirmBtn, returnBtn } = getCardActionButtons(c);
        const ta = c.querySelector('.action-caption-textarea');
        const locked = Boolean(ta && (ta.disabled || ta.readOnly));
        const noPendingBtns = !confirmBtn && (!returnBtn || !/^return$/i.test((returnBtn.textContent || '').trim()));
        return locked && noPendingBtns;
    };

    const isCardDone = (c) => isCardConfirmed(c) || isCardReturned(c);

    const findPendingCards = () =>
        Array.from(document.querySelectorAll('.action-list .action-card, .action-card')).filter(
            (c) => !isCardDone(c)
        );

    const applySingleRowAction = async (card, row, autoSubmitActions) => {
        if (row.hand) applyHand(card, row.hand);
        const taCheck = card.querySelector('.action-caption-textarea');
        if (row.desc && taCheck && !taCheck.disabled && !taCheck.readOnly) {
            setNativeValue(taCheck, row.desc);
        }
        await sleep(60);

        if (!row.action) {
            return { status: 'filledOnly', reason: 'no action' };
        }

        if (row.action.type === 'confirm') {
            if (!autoSubmitActions) return { status: 'filledOnly', reason: 'autoSubmitActions off' };
            let didConfirm = false;
            for (let attempt = 0; attempt < 2 && !didConfirm; attempt++) {
                const readyConfirm = await waitFor(() => {
                    const { confirmBtn } = getCardActionButtons(card);
                    return confirmBtn && !confirmBtn.disabled ? confirmBtn : null;
                }, 1500, 40);
                if (!readyConfirm) break;
                readyConfirm.click();
                didConfirm = Boolean(await waitFor(() => isCardConfirmed(card), 3000, 60));
                if (!didConfirm) await sleep(200);
            }
            return didConfirm
                ? { status: 'confirmed' }
                : { status: 'filledOnly', reason: 'confirm button disabled/did not stick' };
        }

        if (row.action.type === 'return') {
            const doReturnAttempt = async () => {
                let panel = card.querySelector('.action-return-panel');
                if (!panel) {
                    const { returnBtn } = getCardActionButtons(card);
                    if (returnBtn && /^return$/i.test(returnBtn.textContent.trim()) && !returnBtn.disabled) {
                        returnBtn.click();
                        panel = await waitFor(() => {
                            const p = card.querySelector('.action-return-panel');
                            return p && p.querySelectorAll('.return-tag-option').length > 0 ? p : null;
                        }, 4000, 40);
                    }
                }
                if (!panel) return { status: 'missed', reason: 'return panel missing' };

                const options = Array.from(panel.querySelectorAll('.return-tag-option'));
                const idx = Math.max(0, Math.min(options.length - 1, (row.action.reason || 4) - 1));
                const opt = options[idx];
                if (opt) {
                    const cb = opt.querySelector('input[type="checkbox"]');
                    if (cb && !cb.checked) {
                        opt.click();
                        await sleep(80);
                        if (!cb.checked) cb.click();
                        await waitFor(() => cb.checked, 900, 30);
                    }
                }
                if (!autoSubmitActions) return { status: 'filledOnly', reason: 'autoSubmitActions off' };

                const submitBtn = await waitFor(() => {
                    const b = panel.querySelector('.action-return-footer button.btn-primary');
                    return b && !b.disabled ? b : null;
                }, 1500, 40);
                if (!submitBtn) return { status: 'filledOnly', reason: 'return submit disabled/missing' };

                submitBtn.click();
                const stuck = Boolean(await waitFor(() => isCardReturned(card), 3500, 60));
                return stuck
                    ? { status: 'returned' }
                    : { status: 'filledOnly', reason: 'return did not stick (still pending)' };
            };

            let retRes = await doReturnAttempt();
            if (retRes.status !== 'returned' && autoSubmitActions && retRes.reason !== 'return panel missing') {
                await sleep(250);
                retRes = await doReturnAttempt();
            }
            return retRes;
        }

        return { status: 'filledOnly', reason: 'unknown action' };
    };

    const fixPendingCardsFromRows = async ({ tableHtml, plainText, autoSubmitActions }) => {
        const pending = findPendingCards();
        if (!pending.length) return { fixed: 0, remaining: 0, details: [] };

        const rows = parseRows(tableHtml, plainText);
        let fixed = 0;
        const details = [];

        for (const card of pending) {
            const title = (card.querySelector('.action-title')?.textContent || '').trim();
            const cardTime = (card.querySelector('.action-time')?.textContent || '').replace(/\s+/g, '');
            const clipNumMatch = title.match(/\bClip\s*(\d+)\b/i);
            const clipNum = clipNumMatch ? Number(clipNumMatch[1]) : null;

            const matchingRow = rows.find((r) => {
                if (clipNum !== null && r.clip === clipNum) return true;
                if (cardTime && r.time && r.time.replace(/\s+/g, '') === cardTime) return true;
                return false;
            });

            if (!matchingRow) {
                details.push(`${title || 'clip'}: matching Gemini row not found`);
                continue;
            }

            card.scrollIntoView({ behavior: 'instant', block: 'center' });
            const actionsBox = await selectCard(card);
            if (!actionsBox) {
                details.push(`${title || 'clip'}: actions box not found`);
                continue;
            }

            const res = await applySingleRowAction(card, matchingRow, autoSubmitActions);
            if (res.status === 'confirmed' || res.status === 'returned') {
                fixed++;
            } else {
                details.push(`${title || 'clip'}: ${res.reason || res.status}`);
            }
        }

        return { fixed, remaining: findPendingCards().length, details };
    };

    const findEnabledButton = (re) => {
        const matches = Array.from(document.querySelectorAll('button, a')).filter(
            (b) => re.test((b.textContent || '').trim()) && !b.disabled && b.getAttribute('aria-disabled') !== 'true'
        );
        return matches.find((b) => isBtnVisible(b)) || matches[0] || null;
    };

    const waitForTaskExit = async (prevTaskId, prevFirstClipSig, timeoutMs = 25000) => {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            if (!location.pathname.includes('/workspace/label')) {
                return { ok: true, returnedToList: true };
            }
            const st = getTaskState();
            if (st.taskId !== prevTaskId && !st.loading) {
                if (st.noClips) {
                    await sleep(450);
                    return { ok: true, returnedToList: false };
                }
                if (!prevFirstClipSig || st.firstClipSig !== prevFirstClipSig) {
                    await sleep(750);
                    return { ok: true, returnedToList: false };
                }
            }
            await sleep(450);
        }
        return { ok: false, error: 'Next task / tasks list load hone me timeout ho gaya.' };
    };

    const submitTaskWithRecovery = async ({
        prevTaskId,
        prevFirstClipSig,
        tableHtml,
        plainText,
        autoSubmitActions,
        preferSubmitLabelsBack = false,
        timeoutMs = 25000,
    }) => {
        const submitNextRe = /^Submit\s*&\s*Next$/i;
        const submitLabelsRe = /^Submit\s+labels$/i;
        const backRe = /^[<\u2039\u2190\s]*Back$/i;

        // In Task-Fail-Only Phase 1, prefer Submit labels -> < Back so we land cleanly on /tasks/assigned
        if (preferSubmitLabelsBack) {
            const subLabelsFirst = await waitFor(() => findEnabledButton(submitLabelsRe), 3000, 100);
            if (subLabelsFirst && findPendingCards().length === 0) {
                toast('Task fail fixed — Submit labels → Back...', false, 4000);
                subLabelsFirst.click();
                await sleep(1400);
                if (!location.pathname.includes('/workspace/label')) {
                    return { ok: true, returnedToList: true, method: 'Submit labels' };
                }
                const backBtnFirst = await waitFor(() => findEnabledButton(backRe), 4500, 100);
                if (backBtnFirst) {
                    backBtnFirst.click();
                    const backOk = await waitFor(() => !location.pathname.includes('/workspace/label'), 15000, 250);
                    if (backOk) {
                        await sleep(800);
                        return { ok: true, returnedToList: true, method: 'Submit labels → Back' };
                    }
                }
                // Check if Submit labels auto-advanced to next task
                const stAfterFirst = getTaskState();
                if (stAfterFirst.taskId !== prevTaskId && !stAfterFirst.loading) {
                    await sleep(600);
                    return { ok: true, returnedToList: false, method: 'Submit labels (auto next)' };
                }
            }
        }

        // 1. Try Submit & Next first (wait up to 4s)
        let subNextBtn = await waitFor(() => findEnabledButton(submitNextRe), 4000, 100);
        if (subNextBtn) {
            subNextBtn.click();
            const exitRes = await waitForTaskExit(prevTaskId, prevFirstClipSig, timeoutMs);
            if (exitRes.ok) return { ...exitRes, method: 'Submit & Next' };
        }

        // 2. Recovery A: re-check pending clips & re-apply exact Gemini actions
        let fixedInfo = { fixed: 0, remaining: findPendingCards().length, details: [] };
        if (fixedInfo.remaining > 0 && (tableHtml || plainText)) {
            toast(`Submit & Next disabled — ${fixedInfo.remaining} pending clip(s) dubara check kar raha hoon...`, true, 5000);
            fixedInfo = await fixPendingCardsFromRows({ tableHtml, plainText, autoSubmitActions });
            await sleep(500);
        }

        // Retry Submit & Next after fixing pending clips
        subNextBtn = await waitFor(() => findEnabledButton(submitNextRe), 4500, 100);
        if (subNextBtn) {
            subNextBtn.click();
            const exitRes = await waitForTaskExit(prevTaskId, prevFirstClipSig, timeoutMs);
            if (exitRes.ok) {
                return { ...exitRes, method: `Submit & Next (after fixing ${fixedInfo.fixed})`, fixed: fixedInfo.fixed };
            }
        }

        // 3. Recovery B: If 0 pending clips remain (or Submit labels is enabled), click Submit labels -> < Back
        const stillPending = findPendingCards().length;
        if (stillPending > 0) {
            return {
                ok: false,
                error: `Submit & Next disabled hai aur ${stillPending} clip(s) abhi bhi pending hain. ${fixedInfo.details.join('; ')}`.trim(),
            };
        }

        const subLabelsBtn = await waitFor(() => findEnabledButton(submitLabelsRe), 3000, 100);
        if (!subLabelsBtn) {
            return { ok: false, error: 'Na Submit & Next enabled hai, na Submit labels button mila/enabled hai.' };
        }

        toast('Submit & Next disabled — Submit labels → Back try kar raha hoon...', true, 5000);
        subLabelsBtn.click();
        await sleep(1400);

        // If Submit labels itself redirected to tasks list or next task, we're already done!
        if (!location.pathname.includes('/workspace/label')) {
            return { ok: true, returnedToList: true, method: 'Submit labels', fixed: fixedInfo.fixed };
        }
        const stAfter = getTaskState();
        if (stAfter.taskId !== prevTaskId && !stAfter.loading) {
            await sleep(600);
            return { ok: true, returnedToList: false, method: 'Submit labels (auto next)', fixed: fixedInfo.fixed };
        }

        // Otherwise click < Back to return to tasks page
        const backBtn = await waitFor(() => findEnabledButton(backRe), 4000, 100);
        if (!backBtn) {
            return { ok: false, error: 'Submit labels click kiya par < Back button nahi mila.' };
        }
        backBtn.click();
        const backOk = await waitFor(() => !location.pathname.includes('/workspace/label'), 15000, 250);
        if (backOk) {
            await sleep(800);
            return { ok: true, returnedToList: true, method: 'Submit labels → Back', fixed: fixedInfo.fixed };
        }
        return { ok: false, error: 'Submit labels → Back click kiya par tasks list par wapas nahi aaya.' };
    };

    const isStrictlyReturnedCard = (c) => {
        if (!c || c.querySelector('.action-return-panel')) return false;
        const cls = c.className || '';
        if (/\b(returned|rejected)\b/i.test(cls)) return true;
        if (c.classList.contains('confirmed')) return false;
        const hdr = (c.querySelector('.action-card-header')?.textContent || '').replace(/\s+/g, ' ');
        if (/\b(returned|rejected)\b/i.test(hdr)) return true;
        if (c.querySelector('.return-reason, .action-return-reason, .action-return-tags, .return-tag')) return true;
        const badgeNodes = Array.from(c.querySelectorAll('.badge, .tag, .status, [class*="badge"], [class*="status"], [class*="tag"]'));
        return badgeNodes.some((b) => /\b(returned|rejected)\b/i.test((b.textContent || '').trim()));
    };

    const fastSubmitWithoutGemini = async ({ prevTaskId } = {}) => {
        const submitLabelsRe = /^Submit\s+labels$/i;

        // Phase 2 exact flow: open task -> click Submit labels -> return to task list -> repeat
        const subLabelsBtn = await waitFor(() => findEnabledButton(submitLabelsRe), 5000, 100);
        if (!subLabelsBtn) {
            return { ok: false, error: 'Submit labels button nahi mila ya disabled hai.' };
        }

        toast('Phase 2: Submit labels → Back...', false, 3000);
        subLabelsBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
        await sleep(80);
        subLabelsBtn.click();

        // Wait up to 4.5s for save to finish / modal confirm / redirect / auto-next
        const earlyOutcome = await waitFor(() => {
            clickModalConfirmIfOpen();
            if (!location.pathname.includes('/workspace/label')) return 'list';
            const st = getTaskState();
            if (prevTaskId && st.taskId !== prevTaskId && !st.loading) return 'next';
            return null;
        }, 2800, 200);

        if (earlyOutcome === 'list') {
            await sleep(500);
            return { ok: true, returnedToList: true, method: 'Submit labels', reconfirmed: 0, skippedReturned: 0 };
        }
        if (earlyOutcome === 'next') {
            await sleep(500);
            return { ok: true, returnedToList: false, method: 'Submit labels (auto next)', reconfirmed: 0, skippedReturned: 0 };
        }

        // Wait briefly if Submit labels button is still saving (disabled/busy)
        await waitFor(() => !isTasksListLoading(), 3000, 200);

        const navRes = await leaveWorkspaceToList(4500);
        if (navRes.ok) {
            return {
                ok: true,
                returnedToList: true,
                method: `Submit labels → ${navRes.via}`,
                reconfirmed: 0,
                skippedReturned: 0,
            };
        }
        // Submit labels WAS already clicked — let background.js safely navigate to /tasks/assigned!
        return {
            ok: true,
            returnedToList: false,
            needHardNav: true,
            method: 'Submit labels → Hard Nav',
            reconfirmed: 0,
            skippedReturned: 0,
        };
    };

    const applyGeminiBatch = async ({ tableHtml, plainText, autoSubmitActions, expectedTaskId }) => {
        const stNow = getTaskState();
        if (expectedTaskId && stNow.taskId && stNow.taskId !== expectedTaskId) {
            toast(`TASK MISMATCH! Expected ${expectedTaskId}, got ${stNow.taskId}`, true, 9000);
            return {
                totalCards: stNow.totalCards, rowsParsed: 0, confirmed: 0, returned: 0,
                filledOnly: 0, missed: 1, mismatch: true,
                details: [`Task changed mid-run: expected=${expectedTaskId}, active=${stNow.taskId}`],
            };
        }

        const rows = parseRows(tableHtml, plainText);
        const totalCards = document.querySelectorAll('.action-card').length;
        if (!rows.length) {
            toast('Gemini table parse nahi hua (0 rows)!', true, 7000);
            return {
                totalCards, rowsParsed: 0, confirmed: 0, returned: 0,
                filledOnly: 0, missed: 0, mismatch: false,
                details: ['0 rows parsed from Gemini response'],
            };
        }

        const normalizeTime = (s) =>
            (s || '')
                .replace(/[\u2012\u2013\u2014\u2015~～]+/g, '-')
                .replace(/\s+/g, '')
                .replace(/to/gi, '-')
                .toLowerCase();

        // Strict Clip # & Timestamp cross-check + duplicate check BEFORE editing any card
        const mismatches = [];
        const seenClips = new Set();
        for (const row of rows) {
            if (row.clip !== null) {
                if (seenClips.has(row.clip)) {
                    mismatches.push(`Duplicate row in Gemini output for Clip ${row.clip}`);
                    continue;
                }
                seenClips.add(row.clip);
            }
            const card = findCardForRow(row);
            if (!card) {
                mismatches.push(`Missing card for Clip ${row.clip} (${row.time})`);
                continue;
            }
            const cardTime = normalizeTime(card.querySelector('.action-time')?.textContent || '');
            const rowTime = normalizeTime(row.time || '');
            if (cardTime && rowTime && cardTime !== rowTime) {
                mismatches.push(`Time mismatch Clip ${row.clip}: page=${cardTime}, gemini=${rowTime}`);
            }
        }
        // Collect QA auto-fixes & blocking QA errors across all rows BEFORE editing any card
        const qaErrors = [];
        const qaFixes = [];
        for (const row of rows) {
            if (Array.isArray(row.qaFixes) && row.qaFixes.length > 0) {
                qaFixes.push(`Clip ${row.clip}: ${row.qaFixes.join(', ')}`);
            }
            if (Array.isArray(row.qaErrors) && row.qaErrors.length > 0) {
                qaErrors.push(...row.qaErrors);
            }
        }
        if (qaErrors.length > 0) {
            toast(`QA RULE BLOCK (${qaErrors.length}): check popup!`, true, 9000);
            return {
                totalCards, rowsParsed: rows.length, confirmed: 0, returned: 0,
                filledOnly: 0, missed: qaErrors.length, mismatch: true,
                qaFixedCount: qaFixes.length, qaFixes, details: qaErrors,
            };
        }

        if (mismatches.length > 0) {
            toast(`STOPPED: Clip/Time mismatch (${mismatches.length})!`, true, 9000);
            return {
                totalCards, rowsParsed: rows.length, confirmed: 0, returned: 0,
                filledOnly: 0, missed: mismatches.length, mismatch: true,
                qaFixedCount: qaFixes.length, qaFixes, details: mismatches,
            };
        }

        let confirmed = 0, returned = 0, filledOnly = 0, missed = 0, unlocked = 0;
        const details = [];

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const card = findCardForRow(row);
            if (!card) {
                missed++;
                details.push(`Clip ${row.clip}: card not found`);
                continue;
            }
            const actionsBox = await selectCard(card);
            if (!actionsBox) {
                missed++;
                details.push(`Clip ${row.clip}: actions box not found`);
                continue;
            }

            // Rework fix: if clip is already submitted/approved ("Cancel Confirm" / "Cancel Return"), unlock it first
            if (await unlockCardIfNeeded(card)) {
                unlocked++;
                // Re-check actionsBox after unlock re-render
                await waitFor(() => {
                    const ta = card.querySelector('.action-caption-textarea');
                    return ta && !ta.disabled && !ta.readOnly;
                }, 1500, 40);
            }

            const taCheck = card.querySelector('.action-caption-textarea');
            if (taCheck && (taCheck.disabled || taCheck.readOnly)) {
                filledOnly++;
                details.push(`Clip ${row.clip}: textarea locked/disabled after unlock attempt`);
                continue;
            }

            const res = await applySingleRowAction(card, row, autoSubmitActions);
            if (res.status === 'confirmed') {
                confirmed++;
                await sleep(120);
            } else if (res.status === 'returned') {
                returned++;
                await sleep(160);
            } else if (res.status === 'filledOnly') {
                filledOnly++;
                details.push(`Clip ${row.clip}: ${res.reason}`);
            } else {
                missed++;
                details.push(`Clip ${row.clip}: ${res.reason}`);
            }
        }

        const bad = missed > 0 || filledOnly > 0 || (confirmed + returned) < totalCards;
        const unlockTxt = unlocked > 0 ? ` | Unlocked: ${unlocked}` : '';
        const qaTxt = qaFixes.length > 0 ? ` | QA Fixed: ${qaFixes.length}` : '';
        toast(`Done! Confirmed: ${confirmed} | Returned: ${returned}${unlockTxt}${qaTxt} | Filled only: ${filledOnly} | Missed: ${missed}`, bad, 7000);
        return {
            totalCards, rowsParsed: rows.length, confirmed, returned, unlocked,
            filledOnly, missed, mismatch: false,
            qaFixedCount: qaFixes.length, qaFixes, details,
        };
    };

    const runCancelConfirmAll = async () => {
        if (!location.pathname.includes('/workspace/label') || !document.querySelector('.action-list')) {
            return { ok: false, error: 'Label workspace (.action-list) open nahi hai.' };
        }
        const initialConfirmed = document.querySelectorAll('.action-list .action-card.confirmed').length;
        if (initialConfirmed === 0) {
            toast('No confirmed clips found in this task.', true, 3000);
            return { ok: true, canceled: 0, skipped: 0, initialConfirmed: 0 };
        }

        const attempted = new WeakSet();
        let canceled = 0;
        let skipped = 0;
        toast(`Cancel Confirm: 0 / ${initialConfirmed}`, false, 15000);

        while (true) {
            const remaining = Array.from(document.querySelectorAll('.action-list .action-card.confirmed')).filter(
                (c) => !attempted.has(c)
            );
            if (remaining.length === 0) break;

            const card = remaining[0];
            attempted.add(card);
            card.scrollIntoView({ behavior: 'instant', block: 'center' });

            const actionsBox = await selectCard(card);
            if (!actionsBox) {
                skipped++;
                continue;
            }
            const cancelBtn = await waitFor(() => getCancelConfirmBtn(card) || null, 1500, 30);
            if (!cancelBtn) {
                skipped++;
                continue;
            }
            cancelBtn.click();
            const unconfirmed = await waitFor(() => !card.classList.contains('confirmed'), 3000, 50);
            if (unconfirmed) canceled++;
            else skipped++;

            toast(`Cancel Confirm: ${canceled} / ${initialConfirmed}${skipped ? ` (skipped ${skipped})` : ''}`, false, 15000);
            await sleep(100);
        }

        toast(`Done! Cancel Confirmed: ${canceled} | Skipped: ${skipped}. Not submitted.`, skipped > 0, 5000);
        return { ok: true, canceled, skipped, initialConfirmed };
    };

    const isVisibleEl = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = window.getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
    };

    const logoutLabour = async () => {
        if (location.origin !== 'http://120.79.192.226') {
            return { ok: false, error: 'Wrong origin for logout.' };
        }
        if (findVisiblePasswordInput()) {
            return { ok: true, alreadyLoggedOut: true };
        }

        const findLogoutBtn = () => {
            const matches = Array.from(document.querySelectorAll('button, a, [role="menuitem"], li, div, span')).filter((el) => {
                if (!isVisibleEl(el)) return false;
                if (el.children.length > 3) return false;
                const txt = ((el.innerText || el.textContent || '')).replace(/\s+/g, ' ').trim();
                return /\b(logout|log\s*out|sign\s*out)\b/i.test(txt) && txt.length <= 20 || /^(退出|退出登录)$/.test(txt);
            });
            // Prefer exact button/menuitem/anchor or innermost match
            matches.sort((a, b) => {
                const score = (e) => (/^(BUTTON|A|LI)$/.test(e.tagName) || e.getAttribute('role') === 'menuitem' ? 0 : 1);
                return score(a) - score(b) || (a.innerText || a.textContent || '').length - (b.innerText || b.textContent || '').length;
            });
            return matches[0] || null;
        };

        const isDropdownOpen = () => {
            const txt = document.body ? (document.body.innerText || '') : '';
            return /\bProfile\b/.test(txt) && /\bLanguage\b/.test(txt) && /\bLogout\b/i.test(txt);
        };

        let logoutBtn = findLogoutBtn();
        if (!logoutBtn) {
            // Find top-right profile trigger (works even when it's a div/span outside <header>/<nav>)
            const allTopRight = Array.from(
                document.querySelectorAll('button, a, [role="button"], div, span, p')
            ).filter((el) => {
                if (!isVisibleEl(el)) return false;
                const rect = el.getBoundingClientRect();
                if (rect.top > 110 || rect.bottom <= 0) return false;
                if (rect.left < window.innerWidth * 0.65) return false;
                if (rect.width > 420 || rect.height > 90) return false;
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (!txt || txt.length > 80) return false;
                return /\bannotator\b/i.test(txt) || /sky\s*loon/i.test(txt) || /_\d{3,}/.test(txt);
            });

            // Prefer innermost button/[role=button] or smallest wrapper
            allTopRight.sort((a, b) => {
                const isBtn = (e) => (e.tagName === 'BUTTON' || e.getAttribute('role') === 'button' ? 0 : 1);
                return isBtn(a) - isBtn(b) || a.textContent.length - b.textContent.length;
            });

            const candidates = [];
            if (allTopRight.length > 0) {
                const inner = allTopRight[0];
                const closestBtn = inner.closest('button, [role="button"], [tabindex]');
                if (closestBtn) candidates.push(closestBtn);
                if (!candidates.includes(inner)) candidates.push(inner);
                if (inner.parentElement && !candidates.includes(inner.parentElement)) candidates.push(inner.parentElement);
            }

            if (candidates.length === 0) {
                const rightMost = Array.from(document.querySelectorAll('button, [role="button"], div[class*="user"], div[class*="profile"], div[class*="account"]'))
                    .filter((el) => {
                        if (!isVisibleEl(el)) return false;
                        const r = el.getBoundingClientRect();
                        return r.top >= 0 && r.top < 90 && r.right > window.innerWidth * 0.85 && r.width < 320 && r.height < 80;
                    })
                    .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
                if (rightMost[0]) candidates.push(rightMost[0]);
            }

            if (candidates.length === 0) {
                return { ok: false, error: 'Top-right profile dropdown button (Annotator) nahi mila.' };
            }

            for (const cand of candidates) {
                // Only click if dropdown isn't already open (clicking again would toggle it closed!)
                if (!isDropdownOpen()) {
                    cand.click();
                }
                logoutBtn = await waitFor(findLogoutBtn, 2200, 80);
                if (logoutBtn || isDropdownOpen()) break;
            }
        }

        if (!logoutBtn) {
            return { ok: false, error: 'Profile dropdown khula par "Logout" option nahi mila.' };
        }

        const clickTarget = logoutBtn.closest('button, a, [role="menuitem"], li') || logoutBtn;
        clickTarget.click();
        const loggedOut = await waitFor(() => Boolean(findVisiblePasswordInput()), 10000, 200);
        if (!loggedOut) {
            // One retry directly on the inner text element if wrapper click didn't trigger React handler
            logoutBtn.click();
            const loggedOut2 = await waitFor(() => Boolean(findVisiblePasswordInput()), 5000, 200);
            if (!loggedOut2) {
                return { ok: false, error: 'Logout click kiya par login screen nahi aayi.' };
            }
        }
        await sleep(500);
        return { ok: true };
    };

    const loginLabour = async ({ username, password }) => {
        if (location.origin !== 'http://120.79.192.226') {
            return { ok: false, error: 'Wrong origin for login.' };
        }
        if (!username || !password) {
            return { ok: false, error: 'Missing account ID or password.' };
        }

        const passInput = await waitFor(() => findVisiblePasswordInput(), 10000, 200);
        if (!passInput) {
            return { ok: false, error: 'Login password input nahi mila.' };
        }

        const scope = passInput.closest('form') || passInput.closest('main') || document;
        const textCandidates = Array.from(scope.querySelectorAll('input')).filter((el) => {
            if (el === passInput || el.offsetParent === null || el.disabled) return false;
            const t = (el.type || 'text').toLowerCase();
            return ['text', 'email', 'tel', 'search'].includes(t);
        });

        const accInput =
            textCandidates.find((el) => /account|user|id|name/i.test(`${el.name} ${el.id} ${el.placeholder}`)) ||
            textCandidates[0] ||
            null;

        if (!accInput) {
            return { ok: false, error: 'Login Account/ID input nahi mila.' };
        }

        setNativeInputValue(accInput, username);
        await sleep(120);
        setNativeInputValue(passInput, password);
        await sleep(200);

        if (accInput.value !== username || passInput.value !== password) {
            return { ok: false, error: 'Account/Password input fill verify nahi hua.' };
        }

        const loginBtn =
            Array.from(scope.querySelectorAll('button')).find(
                (b) => b.offsetParent !== null && !b.disabled && /^(login|log\s*in|sign\s*in|登录)$/i.test((b.textContent || '').trim())
            ) ||
            scope.querySelector('button[type="submit"]') ||
            null;

        if (!loginBtn) {
            passInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        } else {
            loginBtn.click();
        }

        const loggedIn = await waitFor(() => !findVisiblePasswordInput(), 20000, 250);
        if (!loggedIn) {
            return { ok: false, error: 'Login fail hua (ID/password check karo ya site slow hai).' };
        }

        await sleep(1200);
        if (!location.pathname.includes('/tasks/assigned') && !location.pathname.includes('/workspace/label')) {
            const myTasks = Array.from(document.querySelectorAll('a, button')).find(
                (el) => el.offsetParent !== null && /^my\s+tasks$/i.test((el.textContent || '').trim())
            );
            if (myTasks) {
                myTasks.click();
                await waitFor(() => location.pathname.includes('/tasks/assigned'), 10000, 250);
            } else {
                location.href = 'http://120.79.192.226/tasks/assigned';
            }
        }
        await sleep(900);
        return { ok: true };
    };

    const clickNavButton = async (pattern, prevTaskId, prevFirstClipSig, timeoutMs = 25000) => {
        const re = new RegExp(pattern, 'i');
        // Wait up to 6s for React/backend to enable Submit & Next after the last Confirm/Return
        const btn = await waitFor(
            () =>
                Array.from(document.querySelectorAll('button')).find(
                    (b) => re.test((b.textContent || '').trim()) && !b.disabled
                ) || null,
            6000,
            100
        );
        if (!btn) return { ok: false, error: `Button nahi mila ya disabled hai: /${pattern}/` };
        btn.click();

        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            if (!location.pathname.includes('/workspace/label')) {
                return { ok: true, returnedToList: true };
            }
            const st = getTaskState();
            if (st.taskId !== prevTaskId && !st.loading) {
                if (st.noClips) {
                    await sleep(450);
                    return { ok: true, returnedToList: false };
                }
                if (!prevFirstClipSig || st.firstClipSig !== prevFirstClipSig) {
                    await sleep(750);
                    return { ok: true, returnedToList: false };
                }
            }
            await sleep(450);
        }
        return { ok: false, error: 'Next task load hone me timeout ho gaya.' };
    };

    // -------------------------------------------------------------------------
    // Message bridge with background.js
    // -------------------------------------------------------------------------
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        (async () => {
            try {
                switch (msg.type) {
                    case 'PING':
                        sendResponse({ ok: true, page: 'labour', url: location.href });
                        break;
                    case 'SET_BADGE':
                        if (msg.hide) {
                            removeBadge();
                            ensureKeepAlive(false);
                        } else {
                            updateBadge(msg.text, msg.color);
                            ensureKeepAlive(Boolean(msg.keepAlive));
                        }
                        sendResponse({ ok: true });
                        break;
                    case 'GET_STATE':
                        sendResponse({ ok: true, state: getTaskState() });
                        break;
                    case 'GET_LABOUR_ID':
                        sendResponse({ ok: true, labourId: detectActiveLabourId() });
                        break;
                    case 'WAIT_TASK_READY':
                        sendResponse({ ok: true, state: await waitForTaskReady(msg.timeoutMs || 45000) });
                        break;
                    case 'WAIT_TASKS_READY':
                        sendResponse(await waitForTasksListReady(msg.timeoutMs || 25000));
                        break;
                    case 'CLICK_FIRST_CAPTION':
                        sendResponse(await clickFirstCaptionTask(msg.opts || {}));
                        break;
                    case 'CLICK_TASK_FAIL_FIRST':
                        sendResponse(await clickNextTaskFailTask());
                        break;
                    case 'GET_BATCH_RETURNS':
                        sendResponse(await extractLatestBatchReturn());
                        break;
                    case 'RETURN_TO_TASK_LIST':
                        sendResponse(await returnToTaskList());
                        break;
                    case 'FAST_SUBMIT_TASK':
                        sendResponse(await fastSubmitWithoutGemini(msg.payload || {}));
                        break;
                    case 'EXTRACT_CLIPS':
                        sendResponse({ ok: true, ...(await extractClipsPrompt()) });
                        break;
                    case 'FETCH_VIDEO_FALLBACK':
                        sendResponse(await fetchVideoAsBase64Chunks(msg.videoUrl, msg.transferId));
                        break;
                    case 'CANCEL_FETCH':
                        fallbackCanceled = true;
                        if (activeFallbackController) {
                            try {
                                activeFallbackController.abort(new Error('Canceled by user'));
                            } catch (_) {}
                        }
                        sendResponse({ ok: true });
                        break;
                    case 'APPLY_BATCH':
                        sendResponse({ ok: true, result: await applyGeminiBatch(msg.payload) });
                        break;
                    case 'BULK_CANCEL_CONFIRM':
                        sendResponse(await runCancelConfirmAll());
                        break;
                    case 'CLICK_NAV':
                        sendResponse(await clickNavButton(msg.pattern, msg.prevTaskId, msg.prevFirstClipSig, msg.timeoutMs || 25000));
                        break;
                    case 'SUBMIT_WITH_FALLBACK':
                        sendResponse(await submitTaskWithRecovery(msg.payload));
                        break;
                    case 'LOGOUT_LABOUR':
                        sendResponse(await logoutLabour());
                        break;
                    case 'LOGIN_LABOUR':
                        sendResponse(await loginLabour(msg.payload || {}));
                        break;
                    default:
                        sendResponse({ ok: false, error: `Unknown labour cmd: ${msg.type}` });
                }
            } catch (err) {
                sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
            }
        })();
        return true;
    });
})();
