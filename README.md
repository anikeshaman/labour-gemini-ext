# LABOUR ↔ Gemini Auto Reviewer (`v1.8.0`)

Free Chrome Extension (Manifest V3) — zero Python, zero Downloads clutter, zero API cost.

## Install (First Time)
1. Download the latest zip from [Releases](https://github.com/anikeshaman/labour-gemini-ext/releases/latest) (or click **Code → Download ZIP**).
2. Extract it to a folder (e.g., `C:\LABOUR-Ext\`).
3. Open Chrome → `chrome://extensions`
4. Turn **Developer mode** ON (top-right).
5. Click **Load unpacked** → select the extracted folder (the one containing `manifest.json`).
6. Pin the extension to the toolbar (🧩 → Pin).

## How to Update (1-Click, Settings Stay Safe!)
When a new version is published, the extension popup automatically shows **`🔔 Update vX.Y.Z available!`**.
1. Double-click **`install_or_update.bat`** inside the extension folder.
2. Open `chrome://extensions` → click **Reload (↻)** on **LABOUR ↔ Gemini Auto Reviewer**.
   *(Your saved LABOUR IDs, counters, and settings stay completely safe inside Chrome storage.)*

## Features
- **One-click `🚀 Launch & Start All`:** Opens LABOUR & Gemini tabs, sends Master Prompt on fresh Gemini tab, logs in queued LABOUR ID (`3014` → `sky loon text_3014`), and starts reviewing.
- **Auto Account Switch:** Logs out & logs into the next queued LABOUR ID when the current ID runs out of tasks.
- **Streaming Video Download (`getReader()`):** Low RAM, live `%` progress badge, stall timeouts, retries, instant cancel on Pause/Stop.
- **Strict Match Locks:** Session ID ↔ video filename match, duration check, duplicate guard, exact Clip # & timestamp validation.
- **Master Prompt QA Auto-Fixer:** Strips idle/no-action hands, cleans single-hand opposite-direction words (`left`/`right`/`both`), fixes bimanual `both cloths` → `the two cloths`, enforces `RETURN #2–#5` format.
- **Auto New Gemini Chat every 50 unique videos:** Configurable limit + manual button.
- **Pause / Resume with Checkpointing** + **MV3 worker restart recovery**.
- **Desktop Popup Alerts** + **Full Wrapped Messages** in popup.
- **Verified `Confirm` / `Return` + Auto-Retry** + **`Cancel Confirm` rework unlock** + **`↩ Cancel Confirmed`** bulk tool.
- **`Submit & Next` Recovery:** Re-checks pending clips, retries `Submit & Next`, or falls back to **`Submit labels → < Back`**.
- **GitHub Auto-Update Checker:** Checks `version.json` automatically and shows an update banner when a newer release is available.
