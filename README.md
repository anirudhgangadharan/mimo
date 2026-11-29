# Mimo — Kinematics Studio

Windows desktop telemetry and hands-free pointer control.

## Key features

- **Sampling modes:** Nominal 1 ms, 4 ms, and 10 ms fixed intervals, plus 1 ms Smart mode with a low-frequency idle heartbeat. The tracker blocks between deadlines and while paused. Actual timing depends on Windows scheduling.
- **Mouse Kinematics**:
  - Screen Coordinates ($X, Y$)
  - Velocity vectors ($v_x, v_y$) and Speed ($v = \sqrt{v_x^2 + v_y^2}$ in px/s)
  - Acceleration vectors ($a_x, a_y$) and Magnitude ($a = \sqrt{a_x^2 + a_y^2}$ in px/s²)
  - Click count (Left, Right, Middle breakdown), instantaneous click rate (CPS over a 1s sliding window), scroll speed (wheel units/s & notches/s), and cumulative path distance.
- **Keystroke Dynamics**:
  - Key transitions (KeyDown, KeyUp) for all keys.
  - **Dwell Time**: Key press duration from KeyDown to KeyUp.
  - **Flight Time / Inter-Key Latency**: Interval between consecutive key releases and presses.
- **Typing Kinematics Differential Chart**:
  - Interactive visualization comparing real-time Dwell Time vs Flight Time distributions, illustrating how typing cadence and rhythm diverge between automatic fluid bursts and deliberate pauses.
- **Buffered logging:** The tracker batches CSV writes and sends dashboard updates separately.
- **Hands-free pointer:** The floating widget controls an OpenCV worker. Electron supervises camera startup and frame delivery. Blink and wink gestures request left and right clicks, respectively.
- **Personalization:** Guided calibration stores its mapping separately. Training adjusts gesture and pointer parameters from sealed telemetry batches. The UI does not report an accuracy score.
- **One-Click Export**:
  - Daily CSV logs (`logs/kinematics_YYYY-MM-DD.csv`).
  - In-app export to CSV and JSON.

## 📁 Project Structure

- `bin/tracker_v3.exe` — Generated .NET background tracker executable (build locally) (with click & scroll kinematics).
- `src/Tracker.cs` — C# source code for configurable kinematics sampling.
- `src/exportHelper.js` — Shared binary resolver and streaming CSV-to-JSON exporter.
- `main.js` — Electron main process manager with lifecycle and process supervision.
- `preload.js` — Secure Electron IPC bridge.
- `renderer/` — Modern dark UI dashboard with HTML5 Canvas charts.
- `web-server.js` — Lightweight fallback Node server for instant browser viewing.
- `run.bat` — Single-click launcher.

## 🛠️ How to Run

1. Open a terminal in this directory:
   ```powershell
   cd path\to\mimo
   ```
2. Install dependencies and build the tracker (Windows, Node.js/npm, Python and .NET Framework C# compiler required):
   ```powershell
   npm ci
   python -m pip install -r requirements.txt
   npm run tracker:build
   ```
3. Run via Electron:
   ```bash
   npm start
   ```
4. Or run the web dashboard:
   ```bash
   npm run web
   ```
   and navigate to `http://localhost:3838`.


Desktop exports take a snapshot through the last complete CSV line. Current native logs use UTC dates and include `Key_Event_Elapsed_MS` for hook-captured keyboard events. Legacy CSV files remain exportable. Python with OpenCV, NumPy, and SciPy must be available on PATH for eye control.


## Build and verification

Run `npm run dist` to build the Windows installer and unpacked app under `dist/`.
Python must remain available on PATH for the packaged eye-control worker.
Run `node audit/verify_node.cjs` and `python audit/verify_python.py` for the existing
isolated diagnostic probes. These probes report historical problem cases; their
completion does not establish that all findings are resolved. The audit report and
architecture document are historical context, not a current validation certificate.
Live camera accuracy and loaded 1 ms timing require separate hardware validation.

## Source distribution

Telemetry, calibration profiles, personalized models, generated executables,
installed dependencies and build outputs are excluded from Git. Build the native
tracker before starting a fresh clone. Keyboard and mouse recording creates local
personal data; review recording behavior before running the application.
The package retains the internal name `kinematics-tracker` for application data compatibility.

`sync_installed_app.bat` is a legacy local deployment helper; it is excluded from
this source distribution. Use the generated installer to update an installation.
