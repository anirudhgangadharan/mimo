# Mimo - Kinematics Studio

Mimo is a Windows app for recording mouse movement and typing, looking at the data, and controlling the pointer through a webcam. The desktop app is called Kinematics Studio.

## What it does

- Records mouse position, speed, acceleration, clicks, scrolling, and distance travelled.
- Records key presses and releases, how long a key is held, and the time between releasing one key and pressing the next.
- Shows the data in a dashboard and exports it as CSV or JSON.
- Uses a webcam to move the pointer. Blinking requests a left click; winking requests a right click.
- Has guided calibration and a training script that adjusts pointer and gesture parameters from recorded telemetry. These are separate steps. There is no validated accuracy score.

The tracker has nominal 1 ms, 4 ms, and 10 ms sampling modes, plus a 1 ms Smart mode with an idle heartbeat. Actual timing depends on Windows scheduling. Selecting 1 ms does not establish that every sample arrives 1 ms apart.

## Run it

You need Windows, Node.js with npm, Python on PATH, and the .NET Framework C# compiler. The tracker build command uses the compiler at `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`.

From the repository folder:

```powershell
npm ci
python -m pip install -r requirements.txt
npm run tracker:build
npm start
```

For the browser dashboard:

```powershell
npm run web
```

Open `http://localhost:3838`. Build the native tracker before using either dashboard on a fresh clone.

## Build the installer

```powershell
npm run dist
```

The Windows installer and unpacked app go into `dist/`. Python and the packages in `requirements.txt` must still be available on PATH for webcam control in the packaged app.

Use the installer to update an installation. `sync_installed_app.bat` is an old local helper and is excluded from this repository.

## Where things are

| File or folder | Purpose |
|---|---|
| `src/Tracker.cs` | Native mouse and keyboard tracker |
| `src/eye_tracker.py` | Webcam tracking, pointer mapping, and gestures |
| `src/train_personalized_model.py` | Parameter updates from recorded telemetry |
| `src/exportHelper.js` | Tracker binary resolution and streaming exports |
| `main.js` | Electron windows, IPC handlers, and worker processes |
| `preload.js` | Bridge between the renderer and Electron |
| `renderer/` | Dashboard, floating widget, and calibration UI |
| `web-server.js` | Browser dashboard server |
| `bin/tracker_v3.exe` | Generated tracker binary; build it locally |
| `audit/` | Diagnostic probes and historical source fingerprints |

The internal package name is still `kinematics-tracker` so the app keeps using its existing application data location.

## Data and exports

The app records keyboard and mouse activity. Check what it records before running it.

Telemetry, calibration profiles, and personalized models stay out of Git, along with dependencies and generated builds. Native logs use UTC dates and include `Key_Event_Elapsed_MS` for keyboard events captured by the hook. Desktop exports stop at the last complete CSV line. Older CSV logs can still be exported.

## Checks and known issues

```powershell
node audit/verify_node.cjs
python audit/verify_python.py
```

These are diagnostic probes. Some reproduce known bugs, so a script finishing does not mean those bugs are fixed.

The [audit report](REPO_AUDIT_AND_OPTIMIZATION_PROPOSALS.md) records the findings and proposed fixes. The [architecture notes](SYSTEM_ARCHITECTURE_AND_ENGINEERING_SPEC.md) describe an earlier snapshot and may differ from the current code. Neither document establishes that the app is fully validated.

Live camera accuracy and timing under load still need hardware testing.

## License

[MIT](LICENSE).
