# Kinematics Studio: bug audit and optimization proposals

**Reviewed:** 21 November 2026. **Status:** proposals awaiting approval; application code and shipped binaries unchanged.

Root: `<repository-root>`. This folder has no `.git` directory. Reviewed source fingerprints are recorded in [audit/source-sha256.json](audit/source-sha256.json). Findings apply to this source snapshot, not a verified installed application.

## Executive assessment

The architecture is reasonable: native acquisition is separate from Electron, disk writes are batched, UI telemetry is limited to 5 Hz, camera capture keeps only the latest frame, and desktop JSON export runs in a worker with stream backpressure. Keep these properties.

The first work should repair data loss, gesture state, process ownership, and misleading analytics. Optimizing incorrect measurements would preserve the wrong behavior more efficiently. There are **17 findings below**, including eight directly reproduced defect mechanisms. Other findings are explicitly marked as source-path conclusions; they have not all been reproduced in a running desktop app.

| Dimension | Assessment | Principal concern |
|---|---|---|
| Correctness | High remediation priority | Dropped input events, unpaired metrics, wrong exports |
| Reliability | High remediation priority | Disk failures discard records; workers can outlive parents |
| Security | Moderate, local attack prerequisites | Filename HTML injection and unauthenticated local commands |
| Performance | Plausible improvements; unprofiled | Polling, duplicated vision work, allocations, timer policy |
| Maintainability | Moderate remediation priority | No existing test suite, stale updater paths, missing environment lock |

Severity: **P1** = data loss, unintended input, or major lifecycle failure; **P2** = functional/measurement defect or constrained security exposure. Evidence: **R** = isolated reproduction against existing code; **S** = source-path analysis. R means the mechanism was demonstrated, not that every real-world trigger was tested.

## Bugs and implementation requirements

### B01 — P1 / R: failed disk writes discard dequeued samples

**Location:** `src/Tracker.cs:1001–1024,1034–1085,1088–1102`.

The writer removes records before writing; `WriteBatchLocked` catches errors and returns normally. The next iteration clears the failed batch. Probe: force the log path to be a regular file, flush one queued record, observe a disk error and `queue_after=0`.

**Fix:** return an explicit write result and retain the uncommitted batch for bounded retries. Surface writer state, queued bytes, and any loss. Track partial-write progress or use immutable staged segments; blindly retrying an append can duplicate a partially written batch. Bound memory and enter a visible acquisition-error state when exhausted rather than silently dropping data.

**Acceptance:** permission failure, full disk, partial write, and recovery preserve acknowledged records exactly once or report explicit loss; memory remains bounded during sustained failure.

### B02 — P1 / R: pause/resume leaves keyboard state stuck

**Location:** `src/Tracker.cs:450–514,532–542,581–591`.

Key-up during pause is ignored while `_hookKeyStates` remains true. The next down is treated as auto-repeat. Direct callback probe: down → pause → up → resume → down produces only one event and `stuck_key=True`. Pending events also lack a pause-boundary policy.

**Fix:** keep physical key state current on the hook thread while suppressing measurement emission during pause. On resume, establish a new measurement epoch and invalidate dwell/flight intervals spanning the pause. Reset/reconcile pending input through the owning threads; do not race by clearing hook arrays from the command thread.

**Acceptance:** pause with keys held, release during pause, resume while still held, and rapid toggling produce no lost subsequent presses or dwell interval across a pause.

### B03 — P1 / R: prolonged eye closure re-arms into an unintended click

**Location:** `src/eye_tracker.py:296–336,1092–1118`.

The timeout changes the classifier to `OPEN` while eyes are still closed. It enters another closure immediately. Probe: both eyes closed for 1.22 seconds at 50 Hz, then open, emits `('left',339)`. A missing eye score also defaults to openness 1.0, potentially turning invalid measurements into a recovery signal.

**Fix:** introduce `WAIT_FOR_VALID_OPEN`; cancelled/overlong gestures remain disarmed until both valid eyes have been open for a defined dwell. Missing eye data must invalidate gesture state, not imply open eyes. Reset on tracking loss. Reopening alone after a cancelled closure must never click.

**Acceptance:** short deliberate gestures remain supported; 1–10-second closures, missing eye crops, face loss/reacquisition, and staggered eyelids never generate recovery clicks. Physical input injection was not used in this audit.

### B04 — P1 / R+S: workers can survive a crashed parent

**Location:** `src/Tracker.cs:518–560`; `src/eye_tracker.py:591–604`; `main.js:799–822`.

Native stdin EOF returns from the listener without changing `_running`; directly reproduced as `parent_stdin_eof: running=True`. The Python listener similarly leaves `self.running` true after EOF (S). Thus a parent crash can leave logging or pointer control running. Graceful Electron shutdown does not cover a crash.

**Fix:** treat command-channel EOF/errors as termination in both workers, wake blocked waits, stop camera/input control, and flush through the writer. Add Windows Job Object ownership for crash containment if feasible; test parent-exit races. Make graceful stop idempotent: current quit paths can end native stdin before `before-quit` ends it again.

**Acceptance:** abrupt parent termination closes descendants within a bounded deadline; normal quit drains logs; repeated quit/stop does not write to ended stdin.

### B05 — P2 / R: buffered samples are assigned the write date

**Location:** `src/Tracker.cs:1038–1039,1075–1077`.

Routing uses `DateTime.UtcNow`, not each record's timestamp. A batch spanning UTC midnight goes wholly into the new day's file. Probe with a 2000-01-01 sample writes it to the current-date filename. This simulates delayed writing, not an actual midnight run.

**Fix:** retain sample UTC date as structured data; split ordered batches at date changes and rotate per segment. Keep UTC naming documented. Use collision-safe legacy filenames.

**Acceptance:** records bracketing midnight, delayed flushing, and multiple sessions land in the correct day without duplicate headers.

### B06 — P1 / S: keyboard serialization delays or drops transitions

**Location:** `src/Tracker.cs:735–835,839–841`.

The hook path dequeues only one keyboard event per sampling tick: 10 ms mode has a maximum service rate of 100 transitions/s. Bursts build a backlog; WPM uses drain time rather than capture time, and queued events can remain on shutdown. The fallback loop updates counters for every transition but overwrites a single row's key fields, losing all but the last transition in a tick.

**Fix:** drain captured keyboard events independently of cursor sampling, preserving timestamp and sequence. Emit one event record per transition, preferably in a separate versioned event stream; avoid duplicating mouse samples or distances to represent multiple keys. Batch polling transitions through the same interface. Explicitly count overflow and mark polling as degraded acquisition.

**Acceptance:** replay chords, overlapping keys, 500-transition/s bursts, and shutdown with pending events; record sequence and counts match the injected fixture. WPM uses event timestamps.

### B07 — P2 / S: typing chart pairs unrelated dwell and flight observations

**Location:** `src/Tracker.cs:747–771`; `renderer/renderer.js:249–264,295–354`.

Dwell values are appended on release; flight values on press, with separate filtering and histories. They are then paired by array index and labelled `Key #...` with a numerical gap. The first key has no flight; overlapping releases reorder dwell observations. These arrays cannot establish per-key pairs.

**Fix:** give each key press an ID and emit completed records with nullable dwell/flight and a declared flight definition. Use `null`, not zero, for unavailable intervals. Render paired records or explicitly separate distributions. Decide whether negative release-to-press overlap is retained; currently it is excluded.

**Acceptance:** hand-worked sequential/chord fixtures match chart pairs and tooltips; incomplete observations do not become fabricated zero-duration measurements.

### B08 — P1 / R+S: native process failure can crash or silently disable acquisition

**Location:** `main.js:99–139,397–405,599–603`; `web-server.js:20–49`.

Both spawn paths omit a child `error` listener. The web VM probe confirms zero registered error listeners. ENOENT/permission errors therefore become unhandled EventEmitter errors. After an ordinary native exit Electron only clears the handle; the UI has no explicit acquisition-failed state. Live command writes lack normal-operation stdin error handling.

**Fix:** supervise native startup, `error`, `close`, stdout framing and stdin failure through one state machine. Validate command writes, distinguish desired/acknowledged mode, and expose worker failure to the UI. Use bounded restart only for recoverable failures; never present a restart gap as continuous capture.

**Acceptance:** missing/corrupt binary, denied execution, early exit, broken stdin, and failed restart leave the app responsive with a truthful state.

### B09 — P2 / R: historical web export downloads today instead

**Location:** `renderer/renderer.js:588–597`; `web-server.js:116–148`.

The browser branch ignores `fileName`. Selecting `kinematics_2000-01-01.csv` yields `/api/download-today?format=csv` in the isolated probe. CSV downloads also read the live file rather than the complete-line snapshot used by desktop exports.

**Fix:** add a validated filename-based export route with an allowed basename pattern, directory containment, and format validation. Reuse complete-line snapshot logic for CSV and JSON. Send headers after opening/validating the source; handle input errors and disconnects.

**Acceptance:** every row downloads its own file; partial final lines are excluded; missing files, invalid names and aborted requests are handled cleanly.

### B10 — P2 / R: slow web subscribers create unbounded output buffering

**Location:** `web-server.js:39–42,62–77`.

SSE ignores `res.write()` returning false. A stalled client can accumulate telemetry indefinitely. Probe: a stub that always returns false still receives all 101 writes (initial separator + 100 events).

**Fix:** keep at most one pending telemetry snapshot per client; stop writing when backpressured and resume on `drain`, replacing stale snapshots. Set a slow-client timeout and client limit; remove listeners on disconnect. Acquisition and disk records must not be dropped to accommodate dashboard clients.

**Acceptance:** one stalled client has bounded queued bytes while fast clients and acquisition continue; disconnects release all state.

### B11 — P2 / R+S: mode commands accept embedded protocol commands

**Location:** `web-server.js:80–103`; `main.js:599–613`.

The mode string is inserted into the newline-delimited native protocol. Probe: `mode=10MS%0ASTOP` produces `"MODE 10MS\nSTOP\n"`. Electron also lacks a mode allowlist. Web state-changing routes lack Origin/Host/token enforcement; exposure is loopback, not a demonstrated remote compromise. Cross-site reachability varies with browser local-network restrictions.

**Fix:** use the same strict enum on both transports; reject unknown strings and line breaks before updating state. Restrict local web mutations with exact allowed Host/Origin checks and a per-session token; validate Electron IPC sender/frame. Return acknowledged mode rather than echoing arbitrary input.

**Acceptance:** malformed modes never reach stdin; cross-origin/invalid-host mutations are rejected; normal UI actions still work.

### B12 — P2 / S: CSV filenames can inject dashboard HTML

**Location:** `main.js:616–629`; `web-server.js:106–113`; `renderer/renderer.js:570–585`; `renderer/index.html:3–8`.

Any `.csv` basename is returned and interpolated into `innerHTML` and an inline `onclick` string. A Windows-valid filename containing an apostrophe can break the JavaScript attribute context, e.g. `x');alert(1);('.csv`. Exploitation requires an attacker-controlled file in the log directory and user interaction; no exploit file was created. No CSP is declared in the page head.

**Fix:** construct table cells using `textContent` and bind export handlers with `addEventListener`. Remove inline handlers and add a restrictive CSP compatible with local resources. Validate basenames again at the privileged export boundary. Keep context isolation and disabled Node integration.

**Acceptance:** quote-bearing filenames render literally and cannot execute code; app resources still load under the CSP.

### B13 — P2 / S: personalization consumes weak/mislabeled feedback

**Location:** `src/train_personalized_model.py:100–122,186–235`; `src/eye_tracker.py:1167–1187,1194–1210`.

Historical `Right Click triggered` debug lines are explicitly added to blink samples. Debug regexes also collect reopening scores logged by the classifier, not troughs. New gesture labels come from the same classifier being adjusted, so they are not independent ground truth. The trainer has reversal and manual-override policies, but the current eye worker emits zero reversals and no manual-override event. Those adjustments therefore lack current feedback.

**Fix:** remove debug-log pseudo-label extraction from training; migrate only trusted structured records. Separate prompted calibration labels from unconfirmed inferred gestures. Implement actual reversal/override measurement before enabling those policies, with capture-source identity to exclude self-generated pointer movement. Validate finite values and parameter ranges; report sample provenance/counts and rejected records.

**Acceptance:** wrong-class history cannot affect blink thresholds; fabricated malformed records fail safely; held-out prompted gestures demonstrate acceptable false-click rate and recall before an update is activated. This remains heuristic parameter adaptation, not validated ML accuracy.

### B14 — P2 / S: training success does not update the active eye worker

**Location:** `main.js:699–729,752–764`; `src/eye_tracker.py:457–475,515–521,591–604`.

The worker loads its model at construction. Neither successful training nor recentering reloads the parameters. The UI can report training success while active control continues using the old model until the worker restarts.

**Fix:** distinguish saved and active model versions. Send an explicit reload command, validate the complete model off the control path, and atomically activate at an open-eye safe boundary with acknowledgement. Reset affected filters. Retain rollback on invalid updates; do not silently restart a user's pointer session.

**Acceptance:** successful training reports both saved/active versions correctly; invalid models retain the previous active parameters.

### B15 — P2 / S: updater points to another checkout and omits the tracker

**Location:** `sync_installed_app.bat:18–54`; `pack-asar.js:47–54`.

The updater reads hard-coded `.gemini\antigravity\scratch\kinematics-tracker` paths rather than this folder. It does not check repacking success before copying and never deploys `tracker_v3.exe`. `pack-asar.js` logs rejected builds without setting a failure exit code. The script can copy stale artifacts and announce success without updating native changes. It also force-stops the app rather than draining logs.

**Fix:** derive the source root from the script location; build/test into a staging release, fail immediately on errors, and include every changed runtime component. Request graceful shutdown, verify exit, use a release manifest with hashes, and retain rollback. Package/install deployment is a separate action after implementation validation.

**Acceptance:** a moved checkout works; failed builds prevent deployment; native/Python/asar files match one release manifest. This updater was not executed.

### B16 — P2 / S: launcher misses the locally installed Electron executable

**Location:** `run.bat:7–16`; `package.json:7–13`.

`where electron` checks global PATH, although `npm start` resolves the local dependency. On this machine global Electron is absent and `node_modules\.bin\electron.cmd` exists, so the launcher chooses web mode despite having Electron installed.

**Fix:** check the local executable and invoke `npm start` through the batch-safe command path; show an explicit installation error or intentional web fallback. Correct stale 10 ms startup wording.

**Acceptance:** with only local dependencies installed, launching the batch file selects the desktop app and propagates launch failure.

### B17 — P1 / S: concurrent app instances compete for the same CSV/model files

**Location:** `main.js:26–28,767–785`; `src/Tracker.cs:1065`; `src/train_personalized_model.py:249–256`.

No Electron single-instance lock is requested. Two launches use the same log directory. Native CSV writers open with `FileShare.Read`, so the second writer fails and B01 discards its samples. Separate trainer processes also share a fixed model `.tmp` and consumed-batch state. Running the web app alongside desktop development has the same CSV contention.

**Fix:** take an Electron single-instance lock before spawning workers and focus the existing window on second launch. Add log-directory/native ownership protection covering web mode and trainer locking or unique staged writes plus transactional ownership. Show a useful error instead of recording silently.

**Acceptance:** two desktop launches, desktop+web, and simultaneous trainers cannot create competing writers, lost updates, or silently missing sessions.

## Research-informed performance proposals

These are implementation plans and testable hypotheses, **not measured speedups**. Existing code already implements One Euro filtering, sparse Lucas–Kanade flow with forward/backward checking, a latest-frame camera slot, batching, and dirty-only chart drawing. Merely adding those again would provide no benefit.

### O1 — Replace camera polling with frame notification; preserve latest-only delivery

**Files:** `src/eye_tracker.py:344–422,1009–1014`. **Priority:** first performance experiment; low/medium risk.

Use `threading.Condition` around `(frame, frame_id, captured_at)`; the reader replaces the latest slot and notifies the consumer. The consumer waits for a changed ID or stop with a bounded timeout, then releases the lock before vision work. Track/join the reader thread; replace the arbitrary 30 ms shutdown sleep with explicit ownership. Handle a blocked camera read through process supervision rather than unsafe cross-thread capture release.

Today the consumer wakes roughly 500 times/s when waiting for frames (`sleep(0.002)`). Notification removes those timer wakeups; it does not increase camera FPS. Record acquisition timestamps and frame age. Audit whether `frame.copy()` is needed: immutable published frame ownership may remove a full copy, but verify backend buffer reuse first.

**Gate:** fewer idle wakeups and lower combined CPU, with unchanged dropped-frame policy and no regression in p95 frame age, stop latency, or camera recovery. Node streams demonstrate why buffering must remain bounded [S5]; the condition design is our application-specific inference.

### O2 — Make face detection confidence-driven, while retaining robust optical flow

**Files:** `src/eye_tracker.py:645–714,1043–1083`. **Priority:** high expected opportunity; medium risk.

The code runs a whole-frame half-resolution Haar scan about every 90 ms during healthy tracking, and every frame when `smooth_face` is absent. Keep forward/backward LK checks. Compute valid-track fraction, median FB error and feature spread. With good confidence, refresh in an expanded previous-face ROI at a slower configurable cadence; periodically verify identity/location globally. On degradation, reset stale nose/gesture state and do a full-frame reacquisition. Add bounded detection backoff when no face is present.

OpenCV's reference tracker already uses sparse tracking, match verification, and periodic feature replenishment [S3]. Borrow its scheduling/quality ideas; its demo parameters are starting points, not validated settings for this app. Compare 12/18/24 points and 2/3 pyramid levels on replay, preserving error checks.

**Gate:** lower detector/LK stage CPU while retaining tracking coverage, p95 screen error, and recovery time. Include darkness, glasses, rapid motion, partial occlusion, no face, and a second face. Do not replace everything with a neural landmark model without profiling it on the target CPU.

### O3 — Evaluate one filter versus the current Kalman → One Euro cascade

**Files:** `src/eye_tracker.py:111–162,928–961`. **Priority:** medium; medium/high behavioral risk.

The current Kalman transition assumes one time unit per processed frame and corrects before predicting; frame rate varies. A cascade may add delay, but removing a filter is not automatically smoother. Run three replay candidates: current cascade; One Euro alone; time-aware constant-velocity Kalman, predicting then correcting with actual capture `dt` and consistent process noise. Keep filters reset at reacquisition and reject nonfinite inputs.

For a time-aware state `[x,y,vx,vy]`, use `F[0,2]=F[1,3]=dt` and derive `Q(dt)` from an explicit acceleration-noise model. Do not keep the old noise constants while changing units. Tune One Euro using the authors' two-step jitter/lag procedure [S1]; compare against the authors' implementation [S2]. The existing derivative calculation agrees with that implementation; it is not flagged as a bug.

**Gate:** jointly compare steady-hold RMS/p95 jitter, motion delay, overshoot, target acquisition time and false clicks at 15/30/60 FPS with stalls. Adopt the simplest candidate that meets all gates. Use prompted target acquisition, not the current model's output as its own ground truth.

### O4 — Reduce native timer and allocation costs without changing measurement semantics

**Files:** `src/Tracker.cs:199–206,312–345,610–616,864–896,1001–1085`. **Priority:** medium; medium risk.

Reuse the `WaitHandle[]` instead of allocating it for every wait. Keep timestamps/UTC date numeric in the hot path and format only in the writer. After event separation, use a bounded preallocated SPSC ring for sample records or a bounded batch handoff; declare overflow explicitly. Confirm GC allocations before introducing pooling. Reuse formatting buffers where the current .NET Framework target supports it; avoid an unrelated runtime migration.

Manage `timeBeginPeriod` as a stateful resource: evaluate whether the high-resolution waitable timer works sufficiently without a process-wide 1 ms request. Retain an active-mode fallback where measurements justify it, and release timer resolution while paused/idle when safe. Microsoft documents scheduler/power costs and OS-version differences [S6].

**Gate:** report allocations/s, GC pauses, CPU, wakeups and actual inter-sample p50/p95/p99. RAW mode must retain its requested sampling semantics; no claiming reduced CPU by silently reducing its sample rate. Smart-idle time must be represented as a gap/heartbeat, not assumed uniform 1 ms data.

### O5 — Prototype asynchronous Raw Input as an optional acquisition backend

**Files:** principally `src/Tracker.cs`; new backend module if approved. **Priority:** later experimental phase; high risk.

Register a message-only window for keyboard/mouse Raw Input, using background registration only when explicitly running acquisition. Drain batches with `GetRawInputBuffer`, respecting variable record sizes and 32/64-bit alignment. Preserve a foreground-independent message loop and device identity. Keep an adapter producing versioned event records; retain the current backend until compatibility is demonstrated.

Microsoft recommends Raw Input for many asynchronous monitoring scenarios and documents buffered reads [S4]. This is a stronger foundation than 215-key fallback polling. However, raw device deltas differ from accelerated screen cursor displacement and synthetic eye-control input. Keep separate physical-device and screen-space streams, characterize delivery timestamp precision, and compare by definition rather than assuming equality. A 1 kHz poll does not establish a 1 kHz hardware report rate.

**Gate:** replay/physical tests across 125–8000 Hz devices, chords, multiple keyboards, injected input, DPI scaling and elevated windows. Preserve count/order, identify changed semantics, and measure whether CPU actually improves.

### O6 — Draw only when needed; avoid an unconditional animation callback

**Files:** `renderer/renderer.js:182–245,537–551`; `renderer/calibration.js`. **Priority:** low risk, probably smaller savings than vision.

Keep the existing dirty flag but add a single scheduled-frame token. Schedule one animation frame when telemetry, hover, resize or navigation invalidates a visible view; stop requesting frames when clean/hidden. Cancel calibration animation after completion or while hidden. Update text only when formatted values change. The 5 history arrays are small and update at 5 Hz: replacing `shift()` with rings is low priority unless a profile proves otherwise.

Original proposed control pattern:

```js
let framePending = false;
function invalidate() {
  isDirty = true;
  if (document.hidden || framePending) return;
  framePending = true;
  requestAnimationFrame(() => {
    framePending = false;
    if (isDirty && !document.hidden) {
      drawActiveView();
      isDirty = false;
    }
  });
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) invalidate();
});
```

**Gate:** clean/hidden dashboards generate no recurring draw callbacks; hover, resize and view changes remain correct. Existing display updates are 5 Hz; making visual animation 60 Hz must not invent additional measured samples.

### O7 — Turn personalization into a bounded, evaluated update pipeline

**Files:** `src/train_personalized_model.py`; model IPC in `main.js`; model activation in the eye worker. **Priority:** after B13/B14; medium/high risk.

Store structured calibration labels and trustworthy feedback with schema/session/model IDs. Use rolling bounded statistics and capped trusted gesture reservoirs instead of rescanning ever-growing debug archives and retaining every trajectory in Python lists. Base policy adjustments on rates per session duration/event count, not arbitrary counts per UUID batch. Use a chronological/session-held-out validation split, conservative parameter deltas, minimum sample requirements, atomic versioning and rollback.

The One Euro paper supports tuning a filter; it does not validate this app's gesture classifier or adaptation policy [S1]. No paper-backed accuracy claim is justified without app-specific held-out tests. Also test default-map gain behavior: gains scale both default anchors and mapping input, substantially cancelling their intended effect; saved-calibration behavior differs. The probe shows only a small mapping change from gain 1.0 to 0.65. Resolve the intended units before redesigning gain control.

**Gate:** no activation that worsens held-out false clicks/hour or target acquisition beyond a predeclared tolerance; bounded training RAM/time as archive size grows. Training success alone is not a quality metric.

## Verification performed

No camera was opened, no global hooks were installed, no physical keys/clicks were injected, no installed app was updated, and no application source was modified. Added only this report and audit artifacts. Native probes compile the real tracker source with an alternative entry point; they call isolated methods, not `Program.Main`. They call `CallNextHookEx` with a null hook handle but never register a hook.

Environment observed: Node **24.14.0**, Electron dependency **34.5.8**, Python **3.14.0**, OpenCV **4.13.0**, NumPy **2.4.1**, SciPy **1.17.1**. These are the current machine's versions, not a portable dependency specification.

| Check | Observed result |
|---|---|
| `node --check` for all 8 application/build JS files | Passed |
| In-memory Python compilation of both Python sources | Passed |
| Compile actual Tracker.cs with .NET Framework csc and audit entry point | Passed |
| Desktop CSV snapshot + worker JSON conversion: BOM, CRLF, partial tail | Passed; incomplete final row excluded |
| Pause boundary probe | One queued event; key incorrectly remains down |
| Forced native write failure | Error emitted; failed record no longer queued |
| Sample-date routing probe | Old-dated sample routed into write-date file |
| Native command-channel EOF | `_running` remains true |
| Long-closure classifier replay | Spurious left-click event on reopening |
| Historical browser export probe | Filename discarded; today route selected |
| Slow SSE client probe | Continued all writes after false return |
| Mode newline probe | Extra STOP command forwarded to native protocol |

The eight reproduced defect mechanisms are B01–B05 and B09–B11; B08 additionally has direct listener inspection. The probes are observations of current defects, not passing regression tests for fixed behavior. After approval, convert relevant observations into assertions for the intended behavior.

Reproduce from the project root in PowerShell:

```powershell
node audit\verify_node.cjs
python audit\verify_python.py
& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /optimize+ /target:exe /main:AuditNative /out:audit\verify_native.exe src\Tracker.cs audit\verify_native.cs
if ($LASTEXITCODE -eq 0) { & .\audit\verify_native.exe .\audit\native-fixtures }
```

Native fixtures contain synthetic rows only. No existing telemetry was read by the probes. Full camera/hardware interaction, GUI rendering, installed-artifact parity, installer behavior, dependencies' CVE status, crash recovery, and long-duration profiling remain unverified. This audit is not proof that no other bugs exist. Existing historical architecture claims such as zero latency, zero allocation, and Raw Input acquisition do not describe demonstrated current behavior.

## Implementation sequence for approval

| Phase | Scope | Completion gate |
|---|---|---|
| A: correctness and containment | B01–B12, B17; reliable event records, truthful worker state, safe gesture cancellation | Targeted regression/fault-injection suite passes; schema migration documented |
| B: release and personalization | B13–B16; model version acknowledgement, trusted data, portable build/update path; pinned Python environment | Reproducible staged package; model rollback; updater failure tests |
| C: measured low-risk optimization | O1, O2, O4, O6, one at a time | Paired baseline/candidate measurements meet all correctness and latency gates |
| D: optional experiments | O3, O5, O7 | Adopt only candidates that improve the measured tradeoff; preserve fallback |

Before Phase C, record five repeat runs per scenario on the same hardware/power plan: widget-only camera-off; visible dashboard with fixed input replay; minimized dashboard; each sampling mode with active and idle input; camera tracking/calibration/no face; export during capture; and training during capture. Warm up before recording and use equal observation windows. Report per-process and combined CPU core-seconds/s (1.0 = one core), private working set, disk bytes/s, queue high-water marks, GC, p95/p99 sample interval, frame age, detection/LK stage timings, pointer jitter/lag, and false clicks/hour where labeled trials exist.

Hardware camera trials and recorded face data require an appropriate local test setup; no recording was collected here. Select explicit acceptable jitter/latency/error tolerances before comparing candidates. Performance acceptance is lower resource use at preserved measurement/control quality, not an arbitrary promised percentage.

Approval can cover Phases A–C as the recommended implementation scope. Phase D is deliberately separated because it can change input semantics or control behavior substantially. Implementation does not imply replacing the installed application without a separately reviewable staged build.

## Primary sources consulted

Sources accessed on 21 November 2026. Proposals are our adaptations; no upstream code has been copied into the application. Mutable repository branches must be pinned to commit IDs and relevant notices retained if code is later imported.

- **S1:** Casiez, Roussel & Vogel, CHI 2012, *1€ Filter: A Simple Speed-based Low-pass Filter for Noisy Input in Interactive Systems*. [Authors' project and tuning guidance](https://gery.casiez.net/1euro/), [DOI](https://doi.org/10.1145/2207676.2208639). The authors' page and reference implementation were inspected; the ACM paper endpoint returned 403, so no claim depends on inaccessible paper text.
- **S2:** [Authors' Python OneEuroFilter implementation](https://github.com/casiez/OneEuroFilter/blob/main/python/OneEuroFilter/OneEuroFilter.py), BSD-3-Clause notice in the source. Useful for behavior parity and tuning; replacing the existing equivalent algorithm alone offers no established gain.
- **S3:** [OpenCV sparse LK tracker reference](https://github.com/opencv/opencv/blob/4.x/samples/python/lk_track.py). Inspected forward/backward checking, periodic detection and retained tracks. Our proposal adds application-specific confidence scheduling; preserve the license of the exact revision if adapting code.
- **S4:** Microsoft: [LowLevelMouseProc guidance](https://learn.microsoft.com/en-us/windows/win32/winmsg/lowlevelmouseproc), [GetRawInputBuffer](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getrawinputbuffer). Support asynchronous monitoring and buffered input design, not a guaranteed speedup.
- **S5:** [Node stream buffering and backpressure](https://nodejs.org/docs/latest-v24.x/api/stream.html#buffering). Motivates bounded SSE output and preservation of streaming export behavior. The browsed generic Node stream page redirected to the then-current version; verify exact behavior against the deployed Electron Node version during implementation.
- **S6:** Microsoft: [timeBeginPeriod behavior and power implications](https://learn.microsoft.com/en-us/windows/win32/api/timeapi/nf-timeapi-timebeginperiod). Supports measuring and narrowing timer-resolution requests, not abandoning timing requirements.
- **S7:** [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security). Supports CSP, sender validation and dependency maintenance; no particular CVE is asserted here.
- **S8:** Microsoft: [SendInput contract](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput). Supports checked insertion and integrity-level limitations; no input injection was performed during review.
