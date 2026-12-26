const DEFAULT_SETTINGS = {
    autoSubmitActions: true,
    autoSubmitNext: true,
    skipEmptyTasks: true,
    autoRotateChat: true,
    rotateChatEvery: 50,
    autoSwitchAccount: true,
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
        const { isRunning, stats, runtimeLogs, hasCheckpoint, checkpointSummary, accounts, updateInfo } = res;
        renderAccounts(accounts);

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

['optAutoActions', 'optAutoNext', 'optSkipEmpty', 'optAutoRotate', 'optRotateEvery', 'optAutoSwitch', 'optAlerts'].forEach((id) => {
    el(id).addEventListener('change', saveSettings);
});

loadSettings();
renderStatus();
setInterval(renderStatus, 900);
