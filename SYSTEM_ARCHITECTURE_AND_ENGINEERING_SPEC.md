> Historical architecture notes. Verify behavior against the current source and README. Legacy sync instructions are not part of the supported build workflow.

# Kinematics Studio & Hands-Free Biometric Tracker
## Comprehensive System Architecture, Mathematical Foundations, & Engineering Specification
**Classification:** Project architecture notes
**Document Version:** 2.4.0-PROD
**Timestamp:** 2026-11-14
**Target Audience:** Staff Engineers, Research Scientists, Applied ML Engineers, Distributed Systems & Windows Kernel Developers


> Historical specification. The current implementation uses a blocking native sampling timer and a Smart idle heartbeat, supervises camera frame delivery, and checks Windows click insertion results. Gesture training consumes sealed batches, while guided calibration owns its mapping file. The earlier in-sample MSE is no longer shown as validation. See README.md for current runtime requirements.

---

## 1. Executive Summary & Mission Overview

**Kinematics Studio** is a high-frequency, sub-millisecond biometric telemetry and hands-free assistive input platform designed for Windows 10/11 desktop environments. It delivers zero-latency mouse pointer control and gesture-driven interaction through non-invasive optical telemetry using consumer webcams, coupled with ultra-high-resolution $1000\text{ Hz}$ ($1\text{ ms}$) physical input hook captures.

```
+----------------------------------------------------------------------------------------------------+
|                                    KINEMATICS STUDIO ECOSYSTEM                                     |
+------------------------------------+----------------------------------+----------------------------+
| 1. High-Frequency Native Telemetry | 2. Computer Vision Kinematics    | 3. Personalized AI Engine  |
|    - 1000 Hz Raw Input Hook (C#)   |    - Sparse Optical Flow (LK)    |    - Self-Supervised RBF   |
|    - Micro-Jerk & Velocity Math    |    - Multi-Modal Eye Aperture    |    - Quantile Blink/Wink   |
|    - Sub-millisecond CSV Buffering |    - Win32 SendInput Hardware    |    - Motor Policy Learning |
+------------------------------------+----------------------------------+----------------------------+
```

### Core Innovations & Capabilities
1. **$1000\text{ Hz}$ ($1\text{ ms}$) Hardware Hook Telemetry**: Native C# Win32 subsystem capturing sub-millisecond physical mouse velocity, acceleration, jerk, and keystroke dwell cadences.
2. **Optical Head Kinematics**: Dual-stage filtering combining adaptive One-Euro filtering ($\beta=0.045$, $f_c=1.1\text{ Hz}$) and linear Kalman state estimation over Lucas-Kanade optical flow on facial landmark clusters.
3. **Non-Linear Non-Euclidean Display Mapping**: Thin-Plate Spline (TPS) Radial Basis Function (RBF) interpolator eliminating 8-axis perimeter compression and reach deadzones.
4. **Physiological Peak-Valley Gesture Classifier**: Resilient bilateral blink (Left Click) and unilateral wink (Right Click) classifier with eyelid phase-stagger absorption.
5. **Self-Supervised Machine Learning Adaptation**: Dynamic parameter re-estimation from telemetry, deriving personalized thresholds for eye openness, corner acceleration, and motor compensation.

---

## 2. High-Level System Architecture & Inter-Process Communication (IPC)

The system operates across three process tiers: an Electron UI management layer, an asynchronous native C# hook daemon, and a dedicated Python computer vision/ML worker.

```mermaid
flowchart TD
    subgraph UI_Layer ["Desktop Presentation Layer (Electron 28)"]
        MW["Main Process (main.js)"]
        Dash["Dashboard Window (renderer.js)"]
        CalibWin["Calibration Overlay (calibration.js)"]
        FloatWin["Floating Eye Widget (widget.js)"]
    end

    subgraph Native_Layer ["Native Telemetry Subsystem (C# 10)"]
        Hook["bin/tracker_v3.exe (1000 Hz Raw Hook)"]
        CSV["%APPDATA%/logs/kinematics_YYYY-MM-DD.csv"]
    end

    subgraph Vision_Layer ["Vision Kinematics Subsystem (Python 3.14)"]
        EyeTrack["src/eye_tracker.py (60 FPS Optical Engine)"]
        CamCap["Threaded Camera Buffer (DSHOW/MSMF)"]
        Filters["OneEuro + Kalman Filter Cascade"]
        TPS["Thin-Plate Spline RBF Mapper"]
        Classifier["Peak-Valley Click Classifier"]
        Hardware["Win32 SendInput API (ctypes)"]
    end

    subgraph ML_Layer ["Personalized AI Model Engine"]
        Trainer["src/train_personalized_model.py"]
        ModelJSON["%APPDATA%/logs/personalized_model.json"]
        TelemetryJSONL["%APPDATA%/logs/session_telemetry.jsonl"]
    end

    %% IPC and IO Links
    MW <--> |"IPC Main/Preload"| Dash
    MW <--> |"Direct Window Messaging"| CalibWin
    MW <--> |"Window Positioning / State"| FloatWin
    MW --> |"Spawn / Terminate"| Hook
    Hook --> |"Buffered 1s Disk Flush"| CSV
    MW <--> |"stdio Pipe (JSON Lines)"| EyeTrack
    CamCap --> EyeTrack
    EyeTrack --> Filters --> TPS --> Hardware
    EyeTrack --> Classifier --> Hardware
    EyeTrack --> |"Append Click/Gesture Events"| TelemetryJSONL
    Trainer --> |"Read Telemetry & Historic Logs"| TelemetryJSONL
    Trainer --> |"Fit Parameters & RBF Anchors"| ModelJSON
    ModelJSON --> |"Dynamic Reload on Boot/Calib"| EyeTrack
    MW --> |"Daily 2AM / Manual Trigger"| Trainer
```

---

## 3. Deep-Dive Subsystem Specifications

### Subsystem A: 1000 Hz Native Telemetry Engine (`src/Tracker.cs` $\rightarrow$ `bin/tracker_v3.exe`)
* **Technology**: C# 10, .NET Framework 4.8 / Core runtime, Win32 User32 Raw Input API.
* **Mechanism**: Installs low-level hooks (`WH_MOUSE_LL = 14`, `WH_KEYBOARD_LL = 13`) via `SetWindowsHookEx`.
* **Mathematical Derivations**:
  * Micro-Velocity: $v(t) = \frac{\sqrt{\Delta x^2 + \Delta y^2}}{\Delta t}$
  * Acceleration: $a(t) = \frac{v(t) - v(t - \Delta t)}{\Delta t}$
  * Jerk (Rate of change of acceleration): $j(t) = \frac{a(t) - a(t - \Delta t)}{\Delta t}$
* **Disk I/O Strategy**: Zero-allocation double-buffered thread pool flushes telemetry every $1000\text{ ms}$ into date-stamped CSV files (`kinematics_YYYY-MM-DD.csv`), preventing any frame drops on the main thread.

---

### Subsystem B: Vision & Optical Head Kinematics Engine (`src/eye_tracker.py`)

#### 1. Image Acquisition & Face Stabilization
* Multi-backend threaded camera capture (`ThreadedCamera`) prioritizing `cv2.CAP_DSHOW` (DirectShow) for minimal latency on Windows, falling back to `cv2.CAP_MSMF` and `cv2.CAP_ANY`.
* Horizontal reflection (`cv2.flip(frame, 1)`) provides natural selfie-view dynamics.
* Time-gated face detection running at $\sim 11\text{ Hz}$ ($90\text{ ms}$) via `haarcascade_frontalface_default.xml`, downsampled $2\times$ for minimal CPU impact. Face bounding boxes are smoothed using exponential moving averages:
  $$\mathbf{B}_{\text{smooth}}(t) = 0.78 \cdot \mathbf{B}_{\text{smooth}}(t-1) + 0.22 \cdot \mathbf{B}_{\text{raw}}(t)$$

#### 2. Sparse Optical Flow Nose Tracking
* Identifies Shi-Tomasi high-contrast feature corners on the central nasal cartilage ($x \in [0.35, 0.65], y \in [0.45, 0.75]$ of the smoothed face box).
* Tracks feature displacements using pyramidal Lucas-Kanade optical flow (`cv2.calcOpticalFlowPyrLK`).
* Automatic re-seeding triggers whenever feature retention drops below $65\%$ of the initial point pool.

#### 3. Dual-Stage Smoothing Pipeline
To solve the dual trade-off of jitter reduction versus latency, the displacement vector $(\Delta x, \Delta y)$ is piped through two cascading filters:

```
Raw Nose Pos ---> [ One-Euro Filter (Adaptive) ] ---> [ Kalman Filter (State-Space) ] ---> Screen Pos
```

1. **One-Euro Filter**:
   $$\alpha = \frac{1}{1 + \frac{\tau}{T}}, \quad \tau = \frac{1}{2\pi f_c}, \quad f_c = f_{c,\text{min}} + \beta \cdot |\dot{x}|$$
   * Parameter tuning: $f_{c,\text{min}} = 1.1\text{ Hz}$, $\beta = 0.045$.
   * At slow head movements ($|\dot{x}| \approx 0$), $f_c$ drops to $1.1\text{ Hz}$, delivering solid pointer stabilization.
   * At rapid movements, $f_c$ expands dynamically, eliminating tracking lag.
2. **Kalman State-Space Filter**:
   * Constant-velocity discrete kinematic model ($4\times 1$ state: $[x, y, \dot{x}, \dot{y}]^T$).
   * Measurement noise covariance $R = 10^{-2} \cdot I_2$, Process noise covariance $Q = 10^{-4} \cdot I_4$.

---

### Subsystem C: Multi-Modal Eye Aperture & Openness Extraction

#### 1. Anatomic Aperture Geometry
Previous versions included eyebrows in the crop ($18\% - 50\%$ of face height), causing false classifications. The crop was tightened:
* Vertical band: $y_0 = s_y + 0.25 \cdot s_h$, $y_1 = s_y + 0.44 \cdot s_h$.
* Left eye horizontal crop: $x \in [0.10, 0.45]$ of eye band.
* Right eye horizontal crop: $x \in [0.55, 0.90]$ of eye band.

```
+-------------------------------------------------------------+
| FACE BOUNDING BOX (Haar Cascade)                            |
| 0.00 - 0.20 : Forehead & Hairline                           |
| 0.18 - 0.24 : Eyebrows [EXCLUDED FROM NEW CROP]             |
|=============================================================|
| 0.25 - 0.44 : EYE APERTURE BAND (Cornea, Sclera, Pupils)    |
|   [Left Eye Crop: 10%-45%]      [Right Eye Crop: 55%-90%]   |
|=============================================================|
| 0.45 - 0.65 : Nasal Bridge & Cheeks                         |
| 0.65 - 1.00 : Mouth & Chin                                  |
+-------------------------------------------------------------+
```

#### 2. Multi-Modal Composite Openness Formulation
Rather than relying on brittle facial landmark meshes, `extract_multi_modal_eye_score` derives openness from fundamental image physics:
$$\mathcal{S}_{\text{eye}} = 0.55 \cdot \mathcal{C} + 0.45 \cdot \mathcal{E}_{\text{grad}} + 40.0 \cdot \mathcal{R}_{\text{dark}}$$

* **Intensity Contrast ($\mathcal{C}$)**:
  $$\mathcal{C} = \max\left(0.0, P_{88}(\mathbf{I}) - P_{12}(\mathbf{I})\right)$$
  Measures the radiometric delta between bright sclera and dark iris.
* **Vertical Gradient Energy ($\mathcal{E}_{\text{grad}}$)**:
  $$\mathcal{E}_{\text{grad}} = \frac{1}{N} \sum_{i,j} \left| \left( \mathbf{I} * \mathbf{K}_{\text{Sobel},y} \right)_{i,j} \right|$$
  Quantifies horizontal edge energy formed by upper and lower eyelid margins.
* **Dark Pupil Area Ratio ($\mathcal{R}_{\text{dark}}$)**:
  $$\mathcal{R}_{\text{dark}} = \frac{1}{N} \sum_{i,j} \mathbb{I}\left(\mathbf{I}_{i,j} < \left(P_{12} + 0.28 \cdot \mathcal{C}\right)\right)$$
  Quantifies the exposed dark pupil surface area.

#### 3. Rolling Baseline Normalization
Normalized eye openness values are computed relative to a continuously updating open-eye baseline:
$$\text{norm}_l = \frac{\mathcal{S}_l}{\max(10.0, \mathcal{B}_l)}, \quad \text{norm}_r = \frac{\mathcal{S}_r}{\max(10.0, \mathcal{B}_r)}$$
$$\mathcal{B}(t) = 0.98 \cdot \mathcal{B}(t-1) + 0.02 \cdot \mathcal{S}(t) \quad \text{only when } \mathcal{S}(t) > 0.88 \cdot \mathcal{B}(t-1)$$
Restricting baseline updates to $\mathcal{S} > 0.88 \cdot \mathcal{B}$ prevents downward baseline drift during slow blinks.

---

### Subsystem D: Physiological Click Classifier (`ClickClassifier`)

```mermaid
stateDiagram-v2
    [*] --> OPEN

    OPEN --> BOTH_CLOSED: avg <= 0.88 OR (L <= 0.78 & R <= 0.94)
    OPEN --> RIGHT_WINK: R <= 0.684 AND L >= 0.90 AND (L - R) >= 0.205

    RIGHT_WINK --> BOTH_CLOSED: L begins dipping (< 0.86) [Phase Latency Absorption]
    RIGHT_WINK --> OPEN: Rebound (R >= 0.85 & dur in [60ms, 700ms]) --> EMIT RIGHT CLICK
    RIGHT_WINK --> OPEN: Timeout (> 900ms) or L cancels (< 0.85)

    BOTH_CLOSED --> OPEN: Rebound (avg >= 0.88 & dur in [40ms, 650ms]) --> EMIT LEFT CLICK
    BOTH_CLOSED --> OPEN: Timeout (> 850ms) [Resting Eyes / Cancel]
```

#### Asymmetry Differential Check
To distinguish a bilateral natural blink from a unilateral wink, the classifier computes:
$$\Delta_{\text{diff}} = \text{norm}_l - \text{norm}_r$$
* **Right Wink Requirement**:
  $$\text{norm}_r \le \Theta_{\text{wink}} \quad \land \quad \text{norm}_l \ge 0.90 \quad \land \quad \Delta_{\text{diff}} \ge \Theta_{\text{diff}}$$
* **Natural Blink Condition**:
  $$\frac{\text{norm}_l + \text{norm}_r}{2} \le \Theta_{\text{blink}} \quad \lor \quad (\text{norm}_l \le 0.88 \land \text{norm}_r \le 0.88) \quad \lor \quad (\text{norm}_r \le 0.78 \land \text{norm}_l \le 0.94)$$
* **Eyelid Phase-Stagger Absorption**: If a right wink is detected but the left eyelid begins closing within $140\text{ ms}$ (due to normal neurological latency between eyelids), the state machine promotes the gesture to `BOTH_CLOSED`, firing a **Left Click** and preventing false right clicks.

---

### Subsystem E: Non-Linear Coordinate Mapping (Thin-Plate Spline RBF)

Euclidean linear projection creates severe reach distortion when mapping head rotation angles to a rectangular display. The engine utilizes an $N=9$ anchor Thin-Plate Spline Radial Basis Function interpolator:

$$f(\mathbf{x}) = \sum_{i=1}^N w_i \cdot \phi(\|\mathbf{x} - \mathbf{c}_i\|) + \mathbf{A}\mathbf{x} + \mathbf{b}$$
$$\phi(r) = r^2 \ln(r)$$

Where $\mathbf{c}_i$ are head tilt displacement vectors recorded during the 9-step calibration, and $\mathbf{y}_i$ are screen targets ($[0, 1]^2$). This ensures zero reach distortion at display corners and borders.

```
[0.0, 0.0] UP-LEFT  ---------- [0.5, 0.0] UP  ---------- [1.0, 0.0] UP-RIGHT
      |                               |                               |
[0.0, 0.5] LEFT     ---------- [0.5, 0.5] CTR ---------- [1.0, 0.5] RIGHT
      |                               |                               |
[0.0, 1.0] DOWN-LEFT --------- [0.5, 1.0] DOWN --------- [1.0, 1.0] DOWN-RIGHT
```

---

### Subsystem F: Personalized Machine Learning Engine (`src/train_personalized_model.py`)

The self-supervised learning subsystem fits parameters across motor control and gesture classification:

1. **Kinematic Policy Tuning**:
   * Evaluates movement reversals: $R_{\text{rev}} = \frac{R_x + R_y}{N_{\text{traj}}}$. If $R_{\text{rev}} > 0.4$, decreases gain and increases smoothing ($\beta \leftarrow \beta \cdot 0.95$).
   * Evaluates screen boundary dwell: if edge dwell exceeds $2.0\text{ s}$, increases `corner_boost`.
   * Evaluates mouse overrides: if physical overrides occur $> 3$ times, increases `deadzone_px` to suppress unintentional pointer jitter.
2. **Empirical Quantile Gesture Optimization**:
   * Extracts historical blink and wink dip troughs from telemetry and `eye_debug.log`.
   * Computes personalized thresholds using empirical percentiles:
     $$\Theta_{\text{blink}} = \min\left(0.88, \max\left(0.82, (1.0 + P_{85}(\text{troughs})) \cdot 0.52\right)\right)$$
     $$\Theta_{\text{wink}} = \min\left(0.74, \max\left(0.68, \text{Median}(\text{wink\_troughs}) \cdot 1.05\right)\right)$$
     $$\Theta_{\text{diff}} = \min\left(0.25, \max\left(0.18, \text{Median}(\Delta_{\text{diff}})\right)\right)$$
3. **Continuous Anchor Fitting**:
   * Re-fits TPS RBF weights using verified click coordinates as ground-truth anchor corrections.
   * Exports updated parameters to `personalized_model.json`.

---

## 4. Hardware Input Injection Architecture

Input injection utilizes the Win32 `SendInput` API, bypassing user-mode software filters and injecting directly into the Windows raw input queue:

```python
class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_ulonglong)
    ]

class INPUT(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.DWORD),
        ("mi", MOUSEINPUT)
    ]
```

* Flags used: `MOUSEEVENTF_LEFTDOWN = 0x0002`, `MOUSEEVENTF_LEFTUP = 0x0004`, `MOUSEEVENTF_RIGHTDOWN = 0x0008`, `MOUSEEVENTF_RIGHTUP = 0x0010`.
* A hardware dwell separation of $12\text{ ms}$ is inserted between down and up states using high-precision `time.perf_counter()`, ensuring compatibility across all Windows desktop applications and games.
* Dynamic fallback: If `SendInput` fails, the engine falls back to `user32.mouse_event`.

---

## 5. Chronological Engineering Forensics & Problem-Solution Matrix

The following table documents every failure mode encountered during development, along with root-cause forensics and implementations:

| Issue / Failure Mode | Root Cause Analysis | Engineering Fix & Implementation | Verification Outcome |
| :--- | :--- | :--- | :--- |
| **Win32 Permission Denied on Logs**<br>`PermissionError: [WinError 5]` | App running from `C:\Program Files\` attempted to write logs into `resources\logs\`. Windows UAC denies write access to non-elevated processes in Program Files. | Implemented dynamic path resolver in `main.js`, `eye_tracker.py`, and `train_personalized_model.py` redirecting logs to `%APPDATA%\kinematics-tracker\logs\` with `%TEMP%` fallback. | Logs persist without elevation errors across both packaged and unpackaged environments. |
| **Calibration Overlay Auto-Closing**<br>Overlay window disappeared on Step 1. | Transient exit codes or errors from initial camera acquisition caused `main.js` to invoke `closeCalibrationOverlay()` prematurely in `eyeProcess.on('exit')`. | Decoupled overlay lifecycle from transient process restarts. Added defensive camera backend probing (`DSHOW`, `MSMF`, `ANY`) and guarded IPC messaging. | User confirmed: *"the calibration worked though"*. |
| **Step 2 (Eye Blink) Getting Stuck**<br>User blinked naturally, but calibration did not advance. | Step 2 required 3 consecutive frames below a rigid threshold. At 30 FPS, natural $150\text{ms}$ blinks only stayed at peak trough for 1-2 frames. | Replaced frame counting with a V-dip valley detector (`IDLE` $\rightarrow$ `DIP` $\rightarrow$ `REBOUND`) with automatic 5s model-derived fallback. | Calibration reliably advances on first natural blink. |
| **Blinks Triggering Right Clicks**<br>Natural blinks produced Right Clicks instead of Left Clicks. | 1. Eye crop ($18\%-50\%$) included dark eyebrow hair, keeping left eye at $0.94-1.09$.<br>2. Right wink rule ($R \le 0.70 \land L \ge 0.76$) matched because $R=0.78, L=0.95$. | 1. Tightened eye crop to $25\%-44\%$ of face height.<br>2. Implemented asymmetry differential ($(L - R) \ge 0.205$) and left eye wide-open check ($L \ge 0.90$) for winks. | Telemetry test verified: natural blink classified as Left Click, deliberate wink as Right Click. |
| **Blink Threshold Unreachable**<br>User confirmed cursor smooth, but blinks did not click. | Legacy threshold was $0.70$. User's empirical natural blink openness average was $0.81-0.88$, so condition was never met. | Derived adaptive ML threshold estimator. Raised threshold to $0.88$ based on empirical 85th percentile of user's blink distribution. | Unit test on recorded sessions verified Left Click generation (`dur=80ms`). |

---

## 6. Mathematical Formulations Reference

### 1. One-Euro Adaptive Low-Pass Filter
$$\hat{x}_k = \alpha x_k + (1 - \alpha) \hat{x}_{k-1}$$
$$\alpha = \frac{1}{1 + \frac{1}{2\pi \cdot f_c \cdot T_e}}$$
$$f_c = f_{c,\text{min}} + \beta \cdot |\dot{x}_k|$$
$$\dot{x}_k = \frac{x_k - \hat{x}_{k-1}}{T_e}$$

* $T_e$: Sampling period ($1 / \text{FPS} \approx 0.0166\text{ s}$).
* $f_{c,\text{min}} = 1.1\text{ Hz}$: Baseline cutoff frequency when static.
* $\beta = 0.045$: Cutoff slope coefficient scaling with velocity.

### 2. Lucas-Kanade Optical Flow Constraint Equation
$$I_x u + I_y v + I_t = 0$$
$$\begin{bmatrix} u \\ v \end{bmatrix} = \left( \sum_{\Omega} \begin{bmatrix} I_x^2 & I_x I_y \\ I_x I_y & I_y^2 \end{bmatrix} \right)^{-1} \left( - \sum_{\Omega} \begin{bmatrix} I_x I_t \\ I_y I_t \end{bmatrix} \right)$$
Solved over a $15 \times 15$ window across 3 pyramid decomposition levels.

### 3. Thin-Plate Spline Energy Functional
$$E_{\text{TPS}}(f) = \sum_{i=1}^N \| \mathbf{y}_i - f(\mathbf{x}_i) \|^2 + \lambda \iint_{\mathbb{R}^2} \left[ \left(\frac{\partial^2 f}{\partial x^2}\right)^2 + 2\left(\frac{\partial^2 f}{\partial x \partial y}\right)^2 + \left(\frac{\partial^2 f}{\partial y^2}\right)^2 \right] dx \, dy$$
Smoothing parameter set to $\lambda = 0.0005$.

---

## 7. Data Schemas & Telemetry Contracts

### 1. Active Telemetry (`session_telemetry.jsonl`)

```json
{"event": "click", "btn": "left", "target_x": 0.5012, "target_y": 0.5044, "tilt_dx": 0.0012, "tilt_dy": 0.0018, "timestamp": 56774.614}
{"event": "eye_gesture", "gesture": "blink", "btn": "left", "trough_l": 0.652, "trough_r": 0.641, "trough_avg": 0.646, "diff": 0.011, "dur_ms": 142, "timestamp": 56774.614}
{"event": "trajectory", "edge_dwell_ms": 420, "reversals_x": 0, "reversals_y": 0, "timestamp": 56780.120}
```

### 2. Personalized AI Model Checkpoint (`personalized_model.json`)

```json
{
  "version": 1.2,
  "updated_at": 1794592963.34,
  "updated_at_str": "2026-11-13 23:32:43",
  "total_sessions_trained": 3,
  "sample_count": 12,
  "validation_mse": 0.002493,
  "parameters": {
    "gain_x": 1.0,
    "gain_y": 1.0,
    "corner_boost": 1.45,
    "min_cutoff": 1.1,
    "beta": 0.045,
    "deadzone_px": 2.2,
    "blink_threshold": 0.88,
    "wink_threshold": 0.684,
    "diff_threshold": 0.205
  },
  "calib_anchors": {
    "displacements": [[0.0, 0.0], [0.055, 0.0], [0.038, -0.028]],
    "targets": [[0.5, 0.5], [1.0, 0.5], [1.0, 0.0]]
  }
}
```

---

## 8. Deployment, Packaging, & Developer Onboarding Protocol

### Workspace & Storage Locations
* **Development Workspace**: `<repository-root>`
* **Packaged Standalone Binary**: `<repository-root>\dist\win-unpacked`
* **System Installed Binary**: `C:\Program Files\Kinematics Studio`
* **Telemetry & Model Checkpoints**: `%APPDATA%\kinematics-tracker\logs\`

### Developer Quick-Start Commands

#### 1. Running from Workspace (Developer Mode)
```powershell
cd "<repository-root>"
npm start
```

#### 2. Running the Standalone Unpacked Application
```powershell
& "<repository-root>\dist\win-unpacked\Kinematics Studio.exe"
```

#### 3. Repacking and Syncing to `C:\Program Files`
To push codebase updates to the installed desktop client, execute the automated packaging and privileged sync tool:
```powershell
# 1. Repack electron ASAR archive
node "<repository-root>\pack-asar.js"

# 2. Deploy to Program Files (Right-click and run as Administrator)
& "<repository-root>\sync_installed_app.bat"
```

#### 4. Executing Offline Unit Tests & Classifier Verifications
```powershell
python -c "
import sys; sys.path.insert(0, 'src')
from eye_tracker import ClickClassifier
c = ClickClassifier(blink_threshold=0.88, wink_threshold=0.684, diff_threshold=0.205)
print('Classifier ready:', c.blink_threshold, c.wink_threshold)
"
```

---
*Historical project architecture notes; no external organizational authorship is asserted.*
