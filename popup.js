const DEFAULT_SETTINGS = {
    autoSubmitActions: true,
    autoSubmitNext: true,
    skipEmptyTasks: true,
    autoRotateChat: true,
    rotateChatEvery: 50,
    autoSwitchAccount: true,
    autoThinkingOnFail: true,
    desktopAlerts: true,
};

const el = (id) => document.getElementById(id);

const loadSettings = async () => {
    const res = await chrome.storage.local.get('settings');
    const s = { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
    el('optAutoActions').checked = Boolean(s.autoSubmitActions);
    el('optAutoNext').checked = Boolean(s.autoSubmitNext);
    el('optSkipEmpty').checked = Boolean(s.skipEmptyTasks);
    el('optAutoRotate').checked = Boolean(s.autoRotateChat);
    el('optRotateEvery').value = Math.max(1, Number(s.rotateChatEvery || 50));
    el('optAutoSwitch').checked = Boolean(s.autoSwitchAccount);
    el('optAutoThinking').checked = s.autoThinkingOnFail !== false;
    el('optAlerts').checked = s.desktopAlerts !== false;
};

const saveSettings = async () => {
    const rotateVal = Math.max(1, Math.min(500, Number(el('optRotateEvery').value) || 50));
    el('optRotateEvery').value = rotateVal;
    await chrome.storage.local.set({
        settings: {
            autoSubmitActions: el('optAutoActions').checked,
            autoSubmitNext: el('optAutoNext').checked,
            skipEmptyTasks: el('optSkipEmpty').checked,
            autoRotateChat: el('optAutoRotate').checked,
            rotateChatEvery: rotateVal,
            autoSwitchAccount: el('optAutoSwitch').checked,
            autoThinkingOnFail: el('optAutoThinking').checked,
            desktopAlerts: el('optAlerts').checked,
        },
    });
};

let lastAccSig = '';
const renderAccounts = (accounts) => {
    const list = Array.isArray(accounts) ? accounts : [];
    const sig = JSON.stringify(list);
    if (sig === lastAccSig) return;
    lastAccSig = sig;
    const wrap = el('accList');
    wrap.textContent = '';
    if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'acc-empty';
        empty.textContent = 'No extra IDs queued (LABOUR IDs only)';
        wrap.appendChild(empty);
        return;
    }
    for (const acc of list) {
        const row = document.createElement('div');
        row.className = 'acc-item';
        const name = document.createElement('span');
        name.className = 'acc-name';
        name.textContent = acc.username;
        const st = document.createElement('span');
        st.className = `acc-status ${acc.status || 'pending'}`;
        st.textContent = acc.status || 'pending';
        const del = document.createElement('button');
        del.className = 'acc-del';
        del.textContent = '×';
        del.title = 'Remove';
        del.addEventListener('click', async () => {
            await chrome.runtime.sendMessage({ type: 'REMOVE_ACCOUNT', id: acc.id });
            lastAccSig = '';
            renderStatus();
        });
        row.appendChild(name);
        row.appendChild(st);
        row.appendChild(del);
        wrap.appendChild(row);
    }
};

const renderStatus = async () => {
    try {
        const res = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
        if (!res || !res.ok) return;
        const { isRunning, keepAwakeEnabled, extAuth, stats, runtimeLogs, hasCheckpoint, checkpointSummary, accounts, updateInfo } = res;
        renderAccounts(accounts);

        try {
            el('extVer').textContent = `v${chrome.runtime.getManifest().version}`;
        } catch (_) {}

        const authGate = el('authGate');
        const appMain = el('appMain');
        const gateOutdated = el('gateOutdated');
        const gateLogin = el('gateLogin');
        const gateCode = el('gateCode');

        if (extAuth && extAuth.blockCode === 'OUTDATED_VERSION') {
            authGate.style.display = 'block';
            appMain.style.display = 'none';
            gateOutdated.style.display = 'flex';
            gateLogin.style.display = 'none';
            gateCode.style.display = 'none';
            el('gateOutdatedMsg').textContent =
                extAuth.lastError || `Version outdated! Install v${extAuth.latestVersion || 'latest'} to continue.`;
            el('gateDownloadLink').href = extAuth.downloadUrl || 'https://github.com/anikeshaman/labour-gemini-ext/releases/latest';
        } else if (!extAuth || !extAuth.loggedIn) {
            authGate.style.display = 'block';
            appMain.style.display = 'none';
            gateOutdated.style.display = 'none';
            gateLogin.style.display = 'flex';
            gateCode.style.display = 'none';
            if (extAuth && extAuth.lastError && extAuth.blockCode === 'NEED_LOGIN') {
                const lErr = el('loginErr');
                if (lErr && !lErr.textContent) {
                    lErr.textContent = extAuth.lastError;
                    lErr.style.display = 'block';
                }
            }
        } else if (!extAuth.activated) {
            authGate.style.display = 'block';
            appMain.style.display = 'none';
            gateOutdated.style.display = 'none';
            gateLogin.style.display = 'none';
            gateCode.style.display = 'flex';
            el('codeUserName').textContent = extAuth.user?.name || extAuth.user?.email || '-';
            el('codeDeviceId').textContent = extAuth.deviceIdShort || '-';
            if (extAuth.deviceLabel && !el('deviceLabelInput').value) {
                el('deviceLabelInput').value = extAuth.deviceLabel;
            }
            const errBox = el('codeBannerErr');
            if (extAuth.lastError && extAuth.blockCode !== 'NEED_CODE') {
                errBox.textContent = extAuth.lastError;
                errBox.style.display = 'block';
            } else {
                errBox.style.display = 'none';
            }
        } else {
            authGate.style.display = 'none';
            appMain.style.display = 'block';
            const labelTxt = extAuth.deviceLabel || extAuth.deviceIdShort || '';
            el('accountBarInfo').textContent = `👤 ${extAuth.user?.name || '-'} • ${extAuth.validDate || ''}${labelTxt ? ` • ${labelTxt}` : ''}`;
        }

        const awakeBtn = el('btnKeepAwake');
        if (awakeBtn) {
            const on = Boolean(keepAwakeEnabled);
            awakeBtn.className = on ? 'btn awake-on' : 'btn awake-off';
            awakeBtn.textContent = on ? '☀️ Keep Screen On: ON' : '💤 Keep Screen On: OFF';
        }

        try {
            el('extVer').textContent = `v${chrome.runtime.getManifest().version}`;
        } catch (_) {}
        const updBanner = el('updateBanner');
        if (updateInfo && updateInfo.hasUpdate) {
            updBanner.style.display = 'flex';
            el('updateText').textContent = `🔔 Update v${updateInfo.latestVersion} available!`;
            el('updateLink').href = updateInfo.downloadUrl || 'https://github.com/anikeshaman/labour-gemini-ext/releases/latest';
        } else {
            updBanner.style.display = 'none';
        }

        const badge = el('statusBadge');
        badge.className = `badge ${stats.status || 'idle'}`;
        badge.textContent = (stats.status || 'idle').toUpperCase();

        el('btnLaunch').disabled = isRunning;
        el('btnStart').disabled = isRunning;
        el('btnOne').disabled = isRunning;
        el('btnPause').disabled = !isRunning;
        el('btnStop').disabled = !isRunning && !hasCheckpoint;
        el('btnCancelAll').disabled = isRunning;
        el('btnNewChat').disabled = isRunning;
        el('btnTaskFailMode').disabled = isRunning;
        if (isRunning) el('pinBox').style.display = 'none';

        const resumeWrap = el('resumeWrap');
        if (!isRunning && hasCheckpoint) {
            resumeWrap.style.display = 'block';
            el('resumeLabel').textContent = checkpointSummary || 'saved step';
        } else {
            resumeWrap.style.display = 'none';
        }

        el('stSubmitted').textContent = stats.submitted ?? 0;
        const limitTxt = el('optAutoRotate').checked ? (el('optRotateEvery').value || 50) : '∞';
        el('stChatVideos').textContent = `${stats.chatVideos ?? 0} / ${limitTxt}`;
        el('stSkipped').textContent = stats.skipped ?? 0;
        const taskTxt = stats.lastTask || '-';
        const videoTxt = stats.videoCache || '-';
        const resTxt = stats.lastResult || '-';
        const msgTxt = stats.message || 'Ready';

        el('stTask').textContent = taskTxt;
        el('stTask').title = taskTxt;
        el('stVideo').textContent = videoTxt;
        el('stVideo').title = videoTxt;
        el('stResult').textContent = resTxt;
        el('stResult').title = resTxt;
        el('stMsg').textContent = msgTxt;
        el('stMsg').title = msgTxt;

        const msgBox = el('stMsgBox');
        msgBox.classList.remove('msg-error', 'msg-paused', 'msg-done');
        if (stats.status === 'error') msgBox.classList.add('msg-error');
        else if (stats.status === 'paused') msgBox.classList.add('msg-paused');
        else if (stats.status === 'done') msgBox.classList.add('msg-done');

        const logsEl = el('logs');
        const nextText = (runtimeLogs || []).join('\n');
        if (logsEl.textContent !== nextText) {
            const nearBottom = logsEl.scrollHeight - logsEl.scrollTop - logsEl.clientHeight < 30;
            logsEl.textContent = nextText;
            if (nearBottom) logsEl.scrollTop = logsEl.scrollHeight;
        }
    } catch (_) {}
};

el('btnLaunch').addEventListener('click', async () => {
    await saveSettings();
    await chrome.runtime.sendMessage({ type: 'AUTO_LAUNCH_START' });
    renderStatus();
});

el('btnStart').addEventListener('click', async () => {
    await saveSettings();
    await chrome.runtime.sendMessage({ type: 'START_BOT' });
    renderStatus();
});

el('btnOne').addEventListener('click', async () => {
    await saveSettings();
    await chrome.runtime.sendMessage({ type: 'START_BOT', overrideMaxTasks: 1 });
    renderStatus();
});

el('btnPause').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'PAUSE_BOT' });
    renderStatus();
});

el('btnResume').addEventListener('click', async () => {
    await saveSettings();
    await chrome.runtime.sendMessage({ type: 'RESUME_BOT' });
    renderStatus();
});

el('btnStop').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'STOP_BOT' });
    renderStatus();
});

el('btnCancelAll').addEventListener('click', async () => {
    el('btnCancelAll').disabled = true;
    await chrome.runtime.sendMessage({ type: 'BULK_CANCEL_CONFIRM' });
    renderStatus();
});

el('btnNewChat').addEventListener('click', async () => {
    el('btnNewChat').disabled = true;
    await saveSettings();
    await chrome.runtime.sendMessage({ type: 'NEW_CHAT_WITH_PROMPT' });
    renderStatus();
});

el('btnKeepAwake').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'TOGGLE_KEEP_AWAKE' });
    renderStatus();
});

const submitTaskFailPin = async () => {
    const pin = el('pinInput').value.trim();
    const errEl = el('pinErr');
    errEl.style.display = 'none';
    if (!/^\d{4}$/.test(pin)) {
        errEl.textContent = 'Enter 4-digit PIN';
        errEl.style.display = 'block';
        return;
    }
    await saveSettings();
    const res = await chrome.runtime.sendMessage({ type: 'START_TASK_FAIL_MODE', pin });
    if (!res || !res.ok) {
        errEl.textContent = res?.error || 'Wrong PIN!';
        errEl.style.display = 'block';
        el('pinInput').value = '';
        el('pinInput').focus();
        return;
    }
    el('pinInput').value = '';
    el('pinBox').style.display = 'none';
    renderStatus();
};

el('btnTaskFailMode').addEventListener('click', () => {
    const box = el('pinBox');
    const show = box.style.display === 'none';
    box.style.display = show ? 'grid' : 'none';
    el('pinErr').style.display = 'none';
    if (show) {
        el('pinInput').value = '';
        el('pinInput').focus();
    }
});

el('btnPinGo').addEventListener('click', submitTaskFailPin);
el('btnPinCancel').addEventListener('click', () => {
    el('pinBox').style.display = 'none';
    el('pinInput').value = '';
    el('pinErr').style.display = 'none';
});
el('pinInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        submitTaskFailPin();
    } else if (e.key === 'Escape') {
        el('pinBox').style.display = 'none';
    }
});

el('btnCheckUpdate').addEventListener('click', async () => {
    const btn = el('btnCheckUpdate');
    btn.textContent = 'Checking...';
    try {
        const res = await chrome.runtime.sendMessage({ type: 'CHECK_UPDATE' });
        if (res && res.updateInfo && res.updateInfo.hasUpdate) {
            btn.textContent = `v${res.updateInfo.latestVersion} ready!`;
        } else {
            btn.textContent = 'Up to date';
            setTimeout(() => { btn.textContent = 'Check update'; }, 2500);
        }
    } catch (_) {
        btn.textContent = 'Check update';
    }
    renderStatus();
});

el('btnClear').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' });
    renderStatus();
});

el('btnAddAcc').addEventListener('click', async () => {
    const username = el('accUser').value.trim();
    const password = el('accPass').value;
    if (!username || !password) return;
    await chrome.runtime.sendMessage({ type: 'ADD_ACCOUNT', username, password });
    el('accUser').value = '';
    el('accPass').value = '';
    lastAccSig = '';
    renderStatus();
});

el('btnResetAcc').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'RESET_ACCOUNTS' });
    lastAccSig = '';
    renderStatus();
});

['optAutoActions', 'optAutoNext', 'optSkipEmpty', 'optAutoRotate', 'optRotateEvery', 'optAutoSwitch', 'optAutoThinking', 'optAlerts'].forEach((id) => {
    el(id).addEventListener('change', saveSettings);
});

let savedLoginCache = null;

const refreshSavedLoginBanner = async () => {
    try {
        const res = await chrome.storage.local.get('savedExtLogin');
        const saved = res?.savedExtLogin;
        savedLoginCache = saved && saved.email && saved.password ? saved : null;
        const banner = el('savedLoginBanner');
        const emailEl = el('savedLoginEmail');
        const chk = el('rememberLogin');
        if (!banner || !emailEl) return;
        if (savedLoginCache) {
            emailEl.textContent = savedLoginCache.email;
            banner.style.display = 'flex';
            if (chk && !chk.dataset.userTouched) chk.checked = true;
        } else {
            banner.style.display = 'none';
        }
    } catch (_) {}
};

const doExtLogin = async () => {
    const email = el('loginEmail').value.trim();
    const password = el('loginPass').value;
    const remember = Boolean(el('rememberLogin')?.checked);
    const errEl = el('loginErr');
    errEl.style.display = 'none';
    if (!email || !password) {
        errEl.textContent = 'Enter email and password.';
        errEl.style.display = 'block';
        return;
    }
    el('btnLogin').disabled = true;
    el('btnLogin').textContent = 'Signing in...';
    try {
        const res = await chrome.runtime.sendMessage({ type: 'EXT_LOGIN', email, password });
        if (!res || !res.ok) {
            errEl.textContent = res?.error || 'Login failed.';
            errEl.style.display = 'block';
            return;
        }
        if (remember) {
            await chrome.storage.local.set({ savedExtLogin: { email, password } }).catch(() => {});
        } else {
            await chrome.storage.local.remove('savedExtLogin').catch(() => {});
        }
        await refreshSavedLoginBanner();
        el('loginPass').value = '';
    } catch (e) {
        errEl.textContent = String(e?.message || e);
        errEl.style.display = 'block';
    } finally {
        el('btnLogin').disabled = false;
        el('btnLogin').textContent = 'Sign In';
        renderStatus();
    }
};

const doExtActivate = async () => {
    const code = el('dailyCodeInput').value.trim();
    const deviceLabel = el('deviceLabelInput').value.trim();
    const errEl = el('codeBannerErr');
    errEl.style.display = 'none';
    if (!code) {
        errEl.textContent = "Enter today's code from your Rater Dashboard.";
        errEl.style.display = 'block';
        return;
    }
    el('btnActivateCode').disabled = true;
    el('btnActivateCode').textContent = 'Activating...';
    try {
        const res = await chrome.runtime.sendMessage({ type: 'EXT_ACTIVATE', code, deviceLabel });
        if (!res || !res.ok) {
            errEl.textContent = res?.error || 'Activation failed.';
            errEl.style.display = 'block';
            return;
        }
        el('dailyCodeInput').value = '';
    } catch (e) {
        errEl.textContent = String(e?.message || e);
        errEl.style.display = 'block';
    } finally {
        el('btnActivateCode').disabled = false;
        el('btnActivateCode').textContent = 'Activate for Today';
        renderStatus();
    }
};

const doExtLogout = async () => {
    await chrome.runtime.sendMessage({ type: 'EXT_LOGOUT' });
    await refreshSavedLoginBanner();
    renderStatus();
};

const doExtRecheck = async () => {
    await chrome.runtime.sendMessage({ type: 'EXT_CHECK_ACCESS' });
    renderStatus();
};

el('btnLogin').addEventListener('click', doExtLogin);
el('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doExtLogin(); });
el('rememberLogin').addEventListener('change', (e) => { e.target.dataset.userTouched = '1'; });
el('btnUseSavedLogin').addEventListener('click', () => {
    if (!savedLoginCache) return;
    el('loginEmail').value = savedLoginCache.email;
    el('loginPass').value = savedLoginCache.password;
    el('rememberLogin').checked = true;
    el('loginErr').style.display = 'none';
    el('btnLogin').focus();
});
el('btnForgetLogin').addEventListener('click', async () => {
    await chrome.storage.local.remove('savedExtLogin').catch(() => {});
    savedLoginCache = null;
    el('savedLoginBanner').style.display = 'none';
    el('rememberLogin').checked = false;
    el('rememberLogin').dataset.userTouched = '1';
});
el('btnActivateCode').addEventListener('click', doExtActivate);
el('dailyCodeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doExtActivate(); });
el('btnCodeLogout').addEventListener('click', doExtLogout);
el('btnExtLogout').addEventListener('click', doExtLogout);
el('btnGateRecheck1').addEventListener('click', doExtRecheck);
el('btnGateRecheck2').addEventListener('click', doExtRecheck);

loadSettings();
refreshSavedLoginBanner();
renderStatus();
setInterval(renderStatus, 900);
