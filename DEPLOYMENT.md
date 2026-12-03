# QMS Deployment Guide

How to deploy the Queue Management System on the office LAN. No code changes are needed: the server listens on all network interfaces (`0.0.0.0:3000`), reads its settings from environment variables, and serves the frontend itself. All assets are local, so no internet connection is needed.

## Overview

```
             Office LAN (router)
                    │
   ┌────────────────┼──────────────────────┐
   │                │                      │
Server PC       Front desk PCs          Mini PC ──HDMI──► TV
(NSSM service)  Chrome → counter.html   Chrome kiosk → display.html
node server.js  ?c=1 / ?c=2 / ?c=3      (voice announcements)
:3000           admin.html (one PC)
```

| Device | Role | URL |
|---|---|---|
| Server PC | Runs the app as a Windows service (fixed IP) | — |
| Front desk PC 1 / 2 | Counter 1 / Counter 2 | `http://<server-ip>:3000/counter.html?c=1` / `?c=2` |
| Front desk PC 3 | Releasing Window | `http://<server-ip>:3000/counter.html?c=3` |
| Supervisor PC | Admin panel | `http://<server-ip>:3000/admin.html` |
| TV (via mini PC) | Public display | `http://<server-ip>:3000/display.html` |

Replace `<server-ip>` with the server PC's fixed IP (find it with `ipconfig`).

## Why the TV needs a mini PC

The display page needs a modern browser and the **Web Speech API** for voice announcements. Most Devant Smart TVs run VIDAA or an Opera/Vewd-based OS. Those systems can't install Chrome, and their built-in browsers are old. In testing, the built-in browser showed the page with a broken layout, and these browsers usually can't speak either.

**Use a small Windows PC (a mini PC or an old laptop) connected to the TV by HDMI and running Chrome.** This gives the correct layout, working voice, and automatic start-up.

> If the TV's Settings → About says **Android TV** or **Google TV**, a browser app *may* work. Test that a called number is actually spoken before relying on it.

## A. Server PC (one-time setup)

**1. Install Node.js.** Download the LTS `.msi` from nodejs.org and install it. To check it worked, run `node -v` in PowerShell.

**2. Copy the app.** Copy the `qms` folder to `C:\qms`. Don't copy `backend\node_modules` or `backend\state.json`. Then run:

```powershell
cd C:\qms\backend
npm install
```

**3. Quick test.** Run the server once by hand:

```powershell
$env:ADMIN_PIN="1234"; npm start
```

Open `http://localhost:3000` in a browser. If the hub loads, press `Ctrl+C` to stop the server.

**4. Install as a Windows service with NSSM.**
NSSM ("Non-Sucking Service Manager") runs `node server.js` as a Windows service. That means it:
- starts automatically when the PC boots, with no login needed, so the Monday power-on needs no action;
- restarts the app if it crashes;
- runs in the background, so no one can close it by accident.

Download NSSM from nssm.cc, extract it, and copy `win64\nssm.exe` to `C:\nssm\`. Create the folder `C:\qms\logs`. Then open **PowerShell as Administrator** and run:

```powershell
C:\nssm\nssm.exe install QMS "C:\Program Files\nodejs\node.exe" "C:\qms\backend\server.js"
C:\nssm\nssm.exe set QMS AppDirectory C:\qms\backend
C:\nssm\nssm.exe set QMS AppEnvironmentExtra ADMIN_PIN=<real-pin> PORT=3000
C:\nssm\nssm.exe set QMS Start SERVICE_AUTO_START
C:\nssm\nssm.exe set QMS AppStdout C:\qms\logs\out.log
C:\nssm\nssm.exe set QMS AppStderr C:\qms\logs\err.log
C:\nssm\nssm.exe start QMS
```

What each line does:
- `install`: registers the service, telling it which program to run (`node.exe`) and which file to run with it (`server.js`).
- `AppDirectory`: the working folder, so the app finds its files and saves `state.json` there.
- `AppEnvironmentExtra`: sets the admin PIN and the port. Use a real PIN, not `1234`.
- `Start SERVICE_AUTO_START`: starts the service on every boot.
- `AppStdout` / `AppStderr`: writes the server's messages and errors to log files, for troubleshooting.
- `start`: starts the service now.

**5. Allow port 3000 through the firewall** (in PowerShell as Administrator):

```powershell
New-NetFirewallRule -DisplayName "QMS 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow
```

**6. Disable sleep.** Go to Settings → System → Power and set Sleep to **Never**. If the server sleeps, every counter and the display disconnect.

### Useful service commands (PowerShell as Administrator)

```powershell
C:\nssm\nssm.exe status QMS     # is it running?
C:\nssm\nssm.exe restart QMS    # restart after updating the code
C:\nssm\nssm.exe stop QMS
C:\nssm\nssm.exe edit QMS       # opens a settings window (e.g. to change the PIN)
```

## Updating the system

Use these steps whenever there is a new version of the app (bug fixes, new features, design changes).

```
back up → stop service → copy new files → (npm install?) → start service → refresh every browser → checklist
```

**When:** after office hours. Restarting during the day is safe, because the server restores today's queue from `state.json`, but avoid it while people are being served.

Run every command in **PowerShell as Administrator** on the server PC.

**1. Back up.** Copy the `C:\qms` folder to `C:\qms-backup-YYYY-MM-DD` (today's date). This copy is your rollback if the update goes wrong.

**2. Stop the service.**

```powershell
C:\nssm\nssm.exe stop QMS
```

**3. Copy the new code.** Overwrite the files in `C:\qms\backend` and `C:\qms\frontend` with the updated ones. **Never overwrite or delete:**
- `backend\node_modules`: installed libraries (rebuilt in step 4 if needed).
- `backend\state.json`: today's queue.
- `logs\`: the server's log files.

**4. Install dependencies (only if `backend\package.json` changed).**

```powershell
cd C:\qms\backend
npm install
```

**5. New settings (only if the update says so).** If the update needs a new environment variable, run `C:\nssm\nssm.exe edit QMS`, open the **Environment** tab, add it, and click **Edit service**.

**6. Start the service and check it.**

```powershell
C:\nssm\nssm.exe start QMS
C:\nssm\nssm.exe status QMS     # should say SERVICE_RUNNING
```

**7. Refresh every browser.** Each page loaded its code once when it was opened. After the restart it reconnects to the server, but it keeps running the **old** page code until it is reloaded.
- Front desk PCs and the admin PC: press `Ctrl+F5`.
- Display (kiosk): press `F5`, or press `Alt+F4` and open the startup shortcut again.

**8. Verify.** Go through the [Checklist after setup](#checklist-after-setup). If something fails, check `C:\qms\logs\err.log`.

### Rolling back

If the new version doesn't work:
1. `C:\nssm\nssm.exe stop QMS`
2. Copy the backup folder's `backend` and `frontend` back into `C:\qms`. Keep the current `backend\state.json` so today's queue isn't lost.
3. `C:\nssm\nssm.exe start QMS`, then refresh every browser (step 7).

## B. Front desk PCs

1. Open Chrome and go to that desk's URL (see the table above).
2. Make a desktop shortcut to it, or set it as Chrome's startup page (Settings → On startup).
3. Open `admin.html` only on the supervisor's PC.

## C. Display (TV + mini PC)

1. Connect the mini PC to the TV by HDMI and set the TV's sound output to HDMI/TV speakers.
2. Install Chrome on the mini PC.
3. Press `Win+R`, type `shell:startup`, and in that folder create a shortcut with this target:

   ```
   "C:\Program Files\Google\Chrome\Application\chrome.exe" --kiosk --autoplay-policy=no-user-gesture-required http://<server-ip>:3000/display.html
   ```

   - `--kiosk`: fullscreen, with no address bar or tabs.
   - `--autoplay-policy=no-user-gesture-required`: Chrome normally blocks sound and speech until someone clicks the page. This flag lets announcements play right away. Without it, click the display once after it opens.
4. Set Sleep and Screen off to **Never** on the mini PC.
5. To exit kiosk mode, press `Alt+F4`.

## Daily operation

1. Power on the server PC first, then the front desk PCs and the display.
2. In Admin, click **Start Queue** (PIN required).
3. The queue resets automatically each new day. If the server restarts during the day, the current queue is restored.

## Checklist after setup

- [ ] From a front desk PC, `http://<server-ip>:3000` loads the hub.
- [ ] Admin → Start Queue works with the PIN.
- [ ] Counter 1 calls a number: the TV updates **and speaks it**.
- [ ] Send to Releasing → Releasing Window releases it → all screens update.
- [ ] Restart the server PC: the service comes back without anyone logging in, the queue is restored, and the pages reconnect.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Other PCs can't open the page, but `localhost` works on the server | Firewall rule missing (step A5), or wrong IP |
| Page says disconnected / doesn't update | Server PC asleep, or service stopped: run `nssm status QMS` |
| Display shows numbers but no voice | Chrome not started with the autoplay flag (click the page once); TV sound not set to HDMI |
| Admin says PIN not configured | `ADMIN_PIN` missing from `AppEnvironmentExtra`; fix it with `nssm edit QMS`, then restart |
| Anything else | Check `C:\qms\logs\err.log` |
