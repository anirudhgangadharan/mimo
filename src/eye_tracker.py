import collections
import ctypes
import json
import math
import os
import sys
import threading
import time
import uuid

import cv2
import numpy as np
from scipy.interpolate import RBFInterpolator

# Ensure DPI awareness so SetCursorPos maps accurately on scaled Windows displays
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

user32 = ctypes.windll.user32

MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010

# 12-step calibration sequence: Eye Baselines (Open, Blink, Wink) + Center + 8 Directions
CALIBRATION_STEPS = [
    {"id": "EYE_OPEN", "label": "Keep Eyes Naturally Open", "type": "eye", "hint": "Look at the screen naturally to set your open-eye baseline"},
    {"id": "EYE_BLINK", "label": "Blink Both Eyes Deliberately", "type": "eye", "hint": "Perform a natural blink to set your left-click threshold"},
    {"id": "EYE_WINK", "label": "Wink Right Eye Deliberately", "type": "eye", "hint": "Wink your right eye while keeping left open for right-click"},
    {"id": "CENTER", "label": "Look Straight Ahead", "type": "head", "angle": None, "ux": 0.0, "uy": 0.0, "target": (0.5, 0.5)},
    {"id": "RIGHT", "label": "Turn Nose Right", "type": "head", "angle": 0, "ux": 1.0, "uy": 0.0, "target": (1.0, 0.5)},
    {"id": "UP_RIGHT", "label": "Tilt Up-Right (45 deg)", "type": "head", "angle": 45, "ux": 0.7071, "uy": -0.7071, "target": (1.0, 0.0)},
    {"id": "UP", "label": "Tilt Nose Up", "type": "head", "angle": 90, "ux": 0.0, "uy": -1.0, "target": (0.5, 0.0)},
    {"id": "UP_LEFT", "label": "Tilt Up-Left (45 deg)", "type": "head", "angle": 135, "ux": -0.7071, "uy": -0.7071, "target": (0.0, 0.0)},
    {"id": "LEFT", "label": "Turn Nose Left", "type": "head", "angle": 180, "ux": -1.0, "uy": 0.0, "target": (0.0, 0.5)},
    {"id": "DOWN_LEFT", "label": "Tilt Down-Left (45 deg)", "type": "head", "angle": 225, "ux": -0.7071, "uy": 0.7071, "target": (0.0, 1.0)},
    {"id": "DOWN", "label": "Tilt Nose Down", "type": "head", "angle": 270, "ux": 0.0, "uy": 1.0, "target": (0.5, 1.0)},
    {"id": "DOWN_RIGHT", "label": "Tilt Down-Right (45 deg)", "type": "head", "angle": 315, "ux": 0.7071, "uy": 0.7071, "target": (1.0, 1.0)},
]


def resolve_logs_dir():
    # 1. CLI arg --logs-dir
    for i, arg in enumerate(sys.argv):
        if arg == "--logs-dir" and i + 1 < len(sys.argv):
            cand = sys.argv[i + 1]
            try:
                os.makedirs(cand, exist_ok=True)
                return cand
            except Exception:
                pass
    # 2. Environment variable
    env_dir = os.environ.get("KINEMATICS_LOGS_DIR")
    if env_dir:
        try:
            os.makedirs(env_dir, exist_ok=True)
            return env_dir
        except Exception:
            pass
    # 3. User AppData (standard writable location on Windows)
    appdata = os.environ.get("APPDATA")
    if appdata:
        cand = os.path.join(appdata, "kinematics-tracker", "logs")
        try:
            os.makedirs(cand, exist_ok=True)
            return cand
        except Exception:
            pass
    # 4. Project relative logs dir
    cand = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "logs")
    try:
        os.makedirs(cand, exist_ok=True)
        return cand
    except Exception:
        pass
    # 5. Guaranteed writable fallback: %TEMP%
    fallback = os.path.join(os.environ.get("TEMP", os.environ.get("TMP", ".")), "kinematics_logs")
    try:
        os.makedirs(fallback, exist_ok=True)
        return fallback
    except Exception:
        return "."


LOGS_DIR = resolve_logs_dir()
DEBUG_LOG_PATH = os.path.join(LOGS_DIR, "eye_debug.log")


def log_debug(msg):
    try:
        with open(DEBUG_LOG_PATH, "a", encoding="utf-8") as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")
    except Exception:
        pass


def emit(payload):
    try:
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()
    except Exception as e:
        log_debug(f"emit error: {e}")


class OneEuroFilter:
    """Adaptive low-pass filter: high smoothing at rest, low lag on fast sweeps."""

    def __init__(self, min_cutoff=1.1, beta=0.045, d_cutoff=1.0):
        self.min_cutoff = float(min_cutoff)
        self.beta = float(beta)
        self.d_cutoff = float(d_cutoff)
        self.x_prev = None
        self.dx_prev = 0.0
        self.t_prev = None

    @staticmethod
    def _alpha(cutoff, dt):
        tau = 1.0 / (2.0 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / max(dt, 1e-5))

    def reset(self):
        self.x_prev = None
        self.dx_prev = 0.0
        self.t_prev = None

    def filter(self, x, t):
        if self.x_prev is None or self.t_prev is None:
            self.x_prev = float(x)
            self.dx_prev = 0.0
            self.t_prev = float(t)
            return float(x)

        dt = max(1e-4, float(t) - self.t_prev)
        self.t_prev = float(t)

        dx = (float(x) - self.x_prev) / dt
        a_d = self._alpha(self.d_cutoff, dt)
        dx_hat = a_d * dx + (1.0 - a_d) * self.dx_prev
        self.dx_prev = dx_hat

        cutoff = self.min_cutoff + self.beta * abs(dx_hat)
        a = self._alpha(cutoff, dt)
        x_hat = a * float(x) + (1.0 - a) * self.x_prev
        self.x_prev = x_hat
        return x_hat


def create_kalman_filter():
    kf = cv2.KalmanFilter(4, 2)
    kf.measurementMatrix = np.array([[1, 0, 0, 0], [0, 1, 0, 0]], np.float32)
    kf.transitionMatrix = np.array(
        [[1, 0, 1, 0], [0, 1, 0, 1], [0, 0, 1, 0], [0, 0, 0, 1]], np.float32
    )
    kf.processNoiseCov = np.eye(4, dtype=np.float32) * 0.012
    kf.measurementNoiseCov = np.eye(2, dtype=np.float32) * 0.32
    return kf


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
    ]


class INPUT(ctypes.Structure):
    class _INPUT(ctypes.Union):
        _fields_ = [("mi", MOUSEINPUT)]

    _anonymous_ = ("_input",)
    _fields_ = [
        ("type", ctypes.c_ulong),
        ("_input", _INPUT),
    ]


def perform_click(button="left"):
    flags_down = MOUSEEVENTF_RIGHTDOWN if button == "right" else MOUSEEVENTF_LEFTDOWN
    flags_up = MOUSEEVENTF_RIGHTUP if button == "right" else MOUSEEVENTF_LEFTUP

    try:
        inp_down = INPUT(type=0)
        inp_down.mi.dwFlags = flags_down
        inp_up = INPUT(type=0)
        inp_up.mi.dwFlags = flags_up

        if user32.SendInput(1, ctypes.byref(inp_down), ctypes.sizeof(INPUT)) != 1:
            return False
        time.sleep(0.02)
        for _ in range(3):
            if user32.SendInput(1, ctypes.byref(inp_up), ctypes.sizeof(INPUT)) == 1:
                return True
        log_debug(f"Failed to release {button} mouse button")
    except Exception as exc:
        log_debug(f"SendInput failed: {exc}")
    return False


def extract_multi_modal_eye_score(eye_gray):
    """
    Computes a multi-modal eye openness score combining:
    1. Dark pupil area ratio
    2. Sobel Y vertical gradient energy (eyelid boundaries)
    3. Peak-to-trough intensity contrast
    Independent of Haar cascades; works across all lighting conditions and eye shapes.
    """
    try:
        if eye_gray is None:
            return None
        h, w = eye_gray.shape
        if h < 8 or w < 12:
            return None

        # Focused crop lightly excluding border artifacts without clipping eyelid
        crop = eye_gray[int(h * 0.06):int(h * 0.94), int(w * 0.08):int(w * 0.92)]
        if crop.size == 0 or crop.shape[0] < 3 or crop.shape[1] < 3:
            return None

        # Contrast
        p10 = float(np.percentile(crop, 12))
        p90 = float(np.percentile(crop, 88))
        contrast = max(0.0, p90 - p10)

        # Dark pupil ratio
        thresh = p10 + contrast * 0.28
        dark_ratio = float(np.sum(crop < thresh)) / float(crop.size)

        # Vertical gradient energy (Sobel Y)
        sobely = cv2.Sobel(crop, cv2.CV_32F, 0, 1, ksize=3)
        grad_energy = float(np.mean(np.abs(sobely)))

        composite = contrast * 0.55 + grad_energy * 0.45 + dark_ratio * 40.0
        return composite
    except Exception:
        return None


class ClickClassifier:
    """
    Smart Physiological Peak-Valley Click Classifier with Asymmetry Differential:
    - Left Click: Natural Both-Eyes Blink (dip below blink_threshold and recover within 50ms - 650ms)
    - Right Click: Deliberate Right-Eye Wink (right dips below wink_threshold while left eye stays open >= 0.90, diff >= 0.20)
    - Staggered eyelid closure protection (absorbs 40ms phase offset between eyelids)
    - Debounce cooldown (250ms)
    - Cursor freeze while eyelids are closed so pointer never drifts during gestures
    """

    def __init__(self, blink_threshold=0.86, wink_threshold=0.72, diff_threshold=0.20):
        self.blink_threshold = blink_threshold
        self.wink_threshold = wink_threshold
        self.diff_threshold = diff_threshold
        self.state = "OPEN"
        self.state_start_t = 0.0
        self.last_click_t = -999.0
        self.trough_l = 1.0
        self.trough_r = 1.0

    def update(self, norm_l, norm_r, now):
        avg = (norm_l + norm_r) / 2.0
        diff = norm_l - norm_r  # Positive when right eye is more closed than left

        # A true right wink requires marked asymmetry: right eye dips while left stays wide open
        is_right_wink = (norm_r <= self.wink_threshold and norm_l >= 0.90 and diff >= self.diff_threshold)

        # A natural blink occurs when:
        # - Average dips below blink threshold (provided it is not a pure unilateral wink), OR
        # - Both eyes dip below 0.88, OR
        # - Either eye dips deeply with the other dipping moderately (absorbing lighting/eyebrow asymmetry)
        is_both_closed = False
        if not is_right_wink:
            if avg <= self.blink_threshold:
                is_both_closed = True
            elif norm_l <= 0.88 and norm_r <= 0.88:
                is_both_closed = True
            elif (norm_l <= 0.78 and norm_r <= 0.94) or (norm_r <= 0.78 and norm_l <= 0.94):
                is_both_closed = True

        # Absorb brief asynchronous eyelid closure (one eyelid closing ~30-50ms earlier than the other)
        # If classifier enters RIGHT_WINK but left eyelid starts dropping shortly after, promote to BOTH_CLOSED
        if self.state == "RIGHT_WINK" and (is_both_closed or norm_l < 0.86):
            self.state = "BOTH_CLOSED"
            return None

        event = None

        if self.state == "OPEN":
            if is_right_wink:
                self.state = "RIGHT_WINK"
                self.state_start_t = now
                self.trough_l = norm_l
                self.trough_r = norm_r
            elif is_both_closed:
                self.state = "BOTH_CLOSED"
                self.state_start_t = now
                self.trough_l = norm_l
                self.trough_r = norm_r

        elif self.state == "BOTH_CLOSED":
            self.trough_l = min(self.trough_l, norm_l)
            self.trough_r = min(self.trough_r, norm_r)
            dur = now - self.state_start_t

            # Trigger Left Click when eyes reopen
            if not is_both_closed and avg >= 0.88:
                if 0.04 <= dur <= 0.65 and (now - self.last_click_t) > 0.25:
                    event = ("left", int(dur * 1000))
                    self.last_click_t = now
                    log_debug(f"ClickClassifier -> Left Click triggered (dur={int(dur*1000)}ms, avg={avg:.2f}, L={norm_l:.2f}, R={norm_r:.2f})")
                self.state = "OPEN"
            elif dur > 0.85:
                # User resting eyes or looking down, cancel click
                self.state = "OPEN"

        elif self.state == "RIGHT_WINK":
            self.trough_r = min(self.trough_r, norm_r)
            dur = now - self.state_start_t

            # Trigger Right Click when right eye reopens while left stayed open
            if not is_right_wink and norm_r >= 0.85:
                if 0.06 <= dur <= 0.70 and (now - self.last_click_t) > 0.25:
                    event = ("right", int(dur * 1000))
                    self.last_click_t = now
                    log_debug(f"ClickClassifier -> Right Click triggered (dur={int(dur*1000)}ms, R={norm_r:.2f}, L={norm_l:.2f}, diff={diff:.2f})")
                self.state = "OPEN"
            elif dur > 0.90 or norm_l < 0.85:
                self.state = "OPEN"

        return event

    def is_eyes_engaged(self):
        return self.state in ("BOTH_CLOSED", "RIGHT_WINK")


class ThreadedCamera:
    """Non-blocking camera reader with multi-backend fallbacks."""

    def __init__(self, index=0, width=640, height=480, target_fps=60):
        self.cap = None
        self.opened = False
        self.lock = threading.Lock()
        self.frame = None
        self.frame_id = 0
        self.stopped = False

        # Try user index first, then 0, 1, 2 across multiple backends
        indices = [index] if index not in [0, 1, 2] else []
        indices.extend([0, 1, 2])
        backends = [cv2.CAP_DSHOW, cv2.CAP_MSMF, cv2.CAP_ANY]

        for c_idx in indices:
            for backend in backends:
                try:
                    cap = cv2.VideoCapture(c_idx, backend)
                    if cap.isOpened():
                        ret, test_frame = cap.read()
                        if ret and test_frame is not None:
                            self.cap = cap
                            self.opened = True
                            log_debug(f"Camera opened on index {c_idx} backend {backend}")
                            break
                        else:
                            cap.release()
                except Exception as ex:
                    log_debug(f"Failed open camera index {c_idx} backend {backend}: {ex}")
            if self.opened:
                break

        if self.opened and self.cap is not None:
            try:
                self.cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
                self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
                self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
                self.cap.set(cv2.CAP_PROP_FPS, target_fps)
                self.cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            except Exception:
                pass

    def start(self):
        if self.opened:
            threading.Thread(target=self._reader_loop, daemon=True).start()
        return self

    def _reader_loop(self):
        while not self.stopped:
            try:
                if self.cap is None or not self.cap.isOpened():
                    time.sleep(0.05)
                    continue
                ok, frame = self.cap.read()
                if ok and frame is not None:
                    with self.lock:
                        self.frame = frame
                        self.frame_id += 1
                else:
                    time.sleep(0.005)
            except Exception:
                time.sleep(0.01)

    def read_latest(self, last_id):
        with self.lock:
            if self.frame is None or self.frame_id == last_id:
                return None, last_id
            return self.frame.copy(), self.frame_id

    def stop(self):
        self.stopped = True
        time.sleep(0.03)
        if self.cap is not None:
            try:
                self.cap.release()
            except Exception:
                pass


class NosePointerEngine:
    def __init__(self, camera_index=0):
        self.camera_index = camera_index
        self.running = True
        self.recalibrate_requested = True
        self.skip_calib_requested = False

        cascades_dir = cv2.data.haarcascades
        face_alt = os.path.join(cascades_dir, "haarcascade_frontalface_alt2.xml")
        face_def = os.path.join(cascades_dir, "haarcascade_frontalface_default.xml")
        self.face_cascade = cv2.CascadeClassifier(face_alt if os.path.exists(face_alt) else face_def)

        self.screen_w = int(user32.GetSystemMetrics(0))
        self.screen_h = int(user32.GetSystemMetrics(1))

        # Paths - using safe writable logs directory
        self.logs_dir = LOGS_DIR
        try:
            os.makedirs(self.logs_dir, exist_ok=True)
        except Exception as e:
            log_debug(f"Failed to ensure logs_dir {self.logs_dir}: {e}")
            fallback = os.path.join(os.environ.get("TEMP", os.path.expanduser("~")), "kinematics_logs")
            try:
                os.makedirs(fallback, exist_ok=True)
                self.logs_dir = fallback
            except Exception:
                self.logs_dir = "."

        self.model_path = os.path.join(self.logs_dir, "personalized_model.json")
        self.calibration_path = os.path.join(self.logs_dir, "calibration_mapping.json")
        log_debug(f"NosePointerEngine initialized. logs_dir={self.logs_dir}")

        # Load Personalized Model or Defaults
        self.model_data = self._load_personalized_model()
        params = self.model_data["parameters"]
        self.gain_x = float(params.get("gain_x", 1.0))
        self.gain_y = float(params.get("gain_y", 1.0))
        self.corner_boost = float(params.get("corner_boost", 1.15))
        self.min_cutoff = float(params.get("min_cutoff", 1.1))
        self.beta = float(params.get("beta", 0.045))
        self.deadzone_px = float(params.get("deadzone_px", 2.2))
        raw_blink = float(params.get("blink_threshold", 0.86))
        self.blink_threshold = max(0.82, raw_blink) if raw_blink < 0.80 else min(0.90, raw_blink)
        self.wink_threshold = max(0.68, min(0.74, float(params.get("wink_threshold", 0.72))))
        self.diff_threshold = max(0.16, min(0.28, float(params.get("diff_threshold", 0.20))))

        # Smoothing pipeline
        self.kalman = create_kalman_filter()
        self.kalman_initialized = False
        self.filter_x = OneEuroFilter(min_cutoff=self.min_cutoff, beta=self.beta)
        self.filter_y = OneEuroFilter(min_cutoff=self.min_cutoff, beta=self.beta)

        # Optical flow tracking state
        self.prev_gray = None
        self.nose_points = None
        self.reseed_offset = np.array([0.0, 0.0], dtype=np.float64)
        self.nose_pos = None
        self.smooth_face = None

        # Calibration state
        self.calibrated = False
        self.calib_step_idx = 0
        self.hold_start_t = None
        self.calib_samples = []
        self.neutral_nose = (0.5, 0.5)
        self.calib_displacements = {}
        self.octant_radii = [0.055] * 8
        self.completed_steps = []
        self.rbf_model = None

        # Eye tracking & baseline state
        self.open_baseline_l = None
        self.open_baseline_r = None
        self.click_classifier = ClickClassifier(
            blink_threshold=self.blink_threshold,
            wink_threshold=self.wink_threshold,
            diff_threshold=self.diff_threshold
        )

        # Telemetry & Trajectory buffer for 2:00 AM batch training
        self.telemetry_buffer = []
        self.last_telemetry_flush = time.perf_counter()
        self.recent_velocities = collections.deque(maxlen=16)
        self.edge_dwell_start_t = None
        self.last_cursor_x = self.screen_w / 2.0
        self.last_cursor_y = self.screen_h / 2.0

        # Fit initial model
        self._fit_default_model()

    def _load_personalized_model(self):
        if os.path.exists(self.model_path):
            try:
                with open(self.model_path, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception:
                pass
        return {
            "version": 1.2,
            "parameters": {
                "gain_x": 1.0,
                "gain_y": 1.0,
                "corner_boost": 1.15,
                "min_cutoff": 1.1,
                "beta": 0.045,
                "deadzone_px": 2.2,
                "blink_threshold": 0.86,
                "wink_threshold": 0.72,
                "diff_threshold": 0.20
            }
        }

    def _fit_default_model(self):
        anchors = self.model_data.get("calib_anchors")
        try:
            with open(self.calibration_path, encoding="utf-8") as calibration:
                anchors = json.load(calibration)
        except (OSError, ValueError):
            pass
        if anchors and "displacements" in anchors and "targets" in anchors:
            try:
                disp_arr = np.array(anchors["displacements"], dtype=np.float64)
                target_arr = np.array(anchors["targets"], dtype=np.float64)
                self.rbf_model = RBFInterpolator(disp_arr, target_arr, kernel="thin_plate_spline", smoothing=0.0005)
                return
            except Exception:
                pass

        rx = 0.055 * self.gain_x
        ry = 0.040 * self.gain_y
        diag_x = rx * 0.7071
        diag_y = ry * 0.7071

        displacements = np.array([
            [0.0, 0.0],
            [rx, 0.0],
            [diag_x, -diag_y],
            [0.0, -ry],
            [-diag_x, -diag_y],
            [-rx, 0.0],
            [-diag_x, diag_y],
            [0.0, ry],
            [diag_x, diag_y]
        ], dtype=np.float64)

        targets = np.array([s["target"] for s in CALIBRATION_STEPS if s.get("target")], dtype=np.float64)
        self.rbf_model = RBFInterpolator(displacements, targets, kernel="thin_plate_spline", smoothing=0.0005)

    def _fit_calibrated_model(self):
        head_steps = [s for s in CALIBRATION_STEPS if s.get("target")]
        displacements = [self.calib_displacements.get(s["id"], (s["ux"] * 0.055, s["uy"] * 0.040)) for s in head_steps]
        targets = [s["target"] for s in head_steps]

        disp_arr = np.array(displacements, dtype=np.float64)
        target_arr = np.array(targets, dtype=np.float64)

        try:
            self.rbf_model = RBFInterpolator(disp_arr, target_arr, kernel="thin_plate_spline", smoothing=0.0005)
            anchors = {"displacements": displacements, "targets": targets}
            staged = self.calibration_path + ".tmp"
            with open(staged, "w", encoding="utf-8") as f:
                json.dump(anchors, f, indent=2)
            os.replace(staged, self.calibration_path)
        except Exception:
            self._fit_default_model()

    def command_listener(self):
        try:
            for line in sys.stdin:
                cmd = line.strip().upper()
                if cmd == "STOP":
                    self.running = False
                    break
                elif cmd == "RECENTER":
                    self.recalibrate_requested = True
                    emit({"type": "eye_status", "state": "calibrating"})
                elif cmd == "SKIP_CALIBRATION":
                    self.skip_calib_requested = True
        except Exception:
            pass

    def _reset_calibration(self):
        self.calibrated = False
        self.calib_step_idx = 0
        self.hold_start_t = None
        self.calib_samples = []
        self.completed_steps = []
        self.calib_displacements = {}
        self.octant_radii = [0.055] * 8
        self.kalman = create_kalman_filter()
        self.kalman_initialized = False
        self.filter_x.reset()
        self.filter_y.reset()
        self.nose_points = None
        self.reseed_offset = np.array([0.0, 0.0], dtype=np.float64)
        self.recalibrate_requested = False
        self.skip_calib_requested = False

    def _seed_nose_features(self, gray, face_box):
        fx, fy, fw_box, fh_box = [int(v) for v in face_box]
        rx0 = max(0, fx + int(fw_box * 0.32))
        rx1 = min(gray.shape[1], fx + int(fw_box * 0.68))
        ry0 = max(0, fy + int(fh_box * 0.36))
        ry1 = min(gray.shape[0], fy + int(fh_box * 0.70))
        if rx1 - rx0 < 20 or ry1 - ry0 < 20:
            return None

        roi = gray[ry0:ry1, rx0:rx1]
        corners = cv2.goodFeaturesToTrack(
            roi, maxCorners=22, qualityLevel=0.06, minDistance=5, blockSize=5
        )
        pts = []
        if corners is not None and len(corners) > 0:
            for c in corners:
                pts.append([[float(c[0][0] + rx0), float(c[0][1] + ry0)]])

        pts.append([[float((rx0 + rx1) * 0.5), float((ry0 + ry1) * 0.5)]])
        pts.append([[float((rx0 + rx1) * 0.5), float(ry0 + (ry1 - ry0) * 0.35)]])
        return np.array(pts, dtype=np.float32)

    def _track_nose_optical_flow(self, gray, face_box):
        h, w = gray.shape
        if self.prev_gray is None or self.nose_points is None or len(self.nose_points) < 5:
            if face_box is None:
                return None
            seeded = self._seed_nose_features(gray, face_box)
            self.prev_gray = gray.copy()
            if seeded is None or len(seeded) == 0:
                return None
            self.nose_points = seeded
            mean_pt = np.median(seeded.reshape(-1, 2), axis=0)
            nx = (float(mean_pt[0]) / w) - self.reseed_offset[0]
            ny = (float(mean_pt[1]) / h) - self.reseed_offset[1]
            return (nx, ny)

        next_pts, st_fwd, _ = cv2.calcOpticalFlowPyrLK(
            self.prev_gray, gray, self.nose_points, None,
            winSize=(21, 21), maxLevel=3,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 22, 0.015)
        )
        if next_pts is None or st_fwd is None:
            self.nose_points = None
            return None

        back_pts, st_bwd, _ = cv2.calcOpticalFlowPyrLK(
            gray, self.prev_gray, next_pts, None,
            winSize=(21, 21), maxLevel=3,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 22, 0.015)
        )

        good_new = []
        for i in range(len(next_pts)):
            if st_fwd[i][0] == 1 and st_bwd is not None and st_bwd[i][0] == 1:
                fb_err = np.linalg.norm(self.nose_points[i][0] - back_pts[i][0])
                px, py = next_pts[i][0]
                if fb_err < 1.4 and 0 <= px < w and 0 <= py < h:
                    if face_box is not None:
                        fx, fy, fwb, fhb = face_box
                        if fx <= px <= fx + fwb and fy <= py <= fy + fhb:
                            good_new.append([[px, py]])
                    else:
                        good_new.append([[px, py]])

        self.prev_gray = gray.copy()

        # Re-seeding with offset continuity (zero coordinate jump)
        if len(good_new) < 5 and face_box is not None:
            reseeded = self._seed_nose_features(gray, face_box)
            if reseeded is not None and len(reseeded) > 0:
                if len(good_new) > 0:
                    old_c = np.median(np.array(good_new).reshape(-1, 2), axis=0)
                    new_c = np.median(reseeded.reshape(-1, 2), axis=0)
                    self.reseed_offset[0] += (new_c[0] - old_c[0]) / w
                    self.reseed_offset[1] += (new_c[1] - old_c[1]) / h
                self.nose_points = reseeded
                mean_pt = np.median(reseeded.reshape(-1, 2), axis=0)
                nx = (float(mean_pt[0]) / w) - self.reseed_offset[0]
                ny = (float(mean_pt[1]) / h) - self.reseed_offset[1]
                return (nx, ny)
            return None

        if len(good_new) == 0:
            self.nose_points = None
            return None

        self.nose_points = np.array(good_new, dtype=np.float32)
        mean_pt = np.median(self.nose_points.reshape(-1, 2), axis=0)
        nx = (float(mean_pt[0]) / w) - self.reseed_offset[0]
        ny = (float(mean_pt[1]) / h) - self.reseed_offset[1]
        return (nx, ny)

    def _process_calibration_step(self, nx, ny, raw_l, raw_r, now):
        try:
            if self.calib_step_idx >= len(CALIBRATION_STEPS):
                return 0.0, 0.0, 1.0

            step = CALIBRATION_STEPS[self.calib_step_idx]
            step_id = step["id"]
            step_type = step.get("type", "head")

            if step_type == "eye":
                if step_id == "EYE_OPEN":
                    # Keep eyes naturally open for ~1.0 second (35 frames) to establish rock-solid baseline
                    self.calib_samples.append((raw_l, raw_r))
                    progress = min(1.0, len(self.calib_samples) / 35.0)
                    if len(self.calib_samples) >= 35:
                        self.open_baseline_l = sum(s[0] for s in self.calib_samples) / len(self.calib_samples)
                        self.open_baseline_r = sum(s[1] for s in self.calib_samples) / len(self.calib_samples)
                        self.completed_steps.append("EYE_OPEN")
                        self.calib_step_idx += 1
                        self.calib_samples = []
                        self.blink_calib_state = None
                        self.wink_calib_state = None
                        log_debug(f"EYE_OPEN calibrated: L={self.open_baseline_l:.1f}, R={self.open_baseline_r:.1f}")
                        return 0.0, 0.0, 1.0
                    return 0.0, 0.0, progress

                elif step_id == "EYE_BLINK":
                    # Smart V-dip natural blink detection
                    norm_l = raw_l / max(1.0, self.open_baseline_l or 50.0)
                    norm_r = raw_r / max(1.0, self.open_baseline_r or 50.0)
                    avg = (norm_l + norm_r) / 2.0

                    if not hasattr(self, "blink_calib_state") or self.blink_calib_state is None:
                        self.blink_calib_state = "IDLE"
                        self.blink_start_t = 0.0
                        self.blink_step_start_t = now
                        self.blink_trough = 1.0

                    step_elapsed = now - getattr(self, "blink_step_start_t", now)

                    if self.blink_calib_state == "IDLE":
                        # Detect start of natural blink dip
                        if avg <= 0.85 or min(norm_l, norm_r) <= 0.80:
                            self.blink_calib_state = "DIP"
                            self.blink_start_t = now
                            self.blink_trough = min(norm_l, norm_r)
                            progress = 0.5
                        else:
                            # If 5 seconds elapse without detection, auto-advance with optimal defaults
                            if step_elapsed > 5.0:
                                self.blink_threshold = float(self.model_data["parameters"].get("blink_threshold", 0.86))
                                self.click_classifier.blink_threshold = self.blink_threshold
                                self.completed_steps.append("EYE_BLINK")
                                self.calib_step_idx += 1
                                self.calib_samples = []
                                self.blink_calib_state = None
                                log_debug(f"EYE_BLINK auto-advanced with optimal threshold {self.blink_threshold:.2f}")
                                return 0.0, 0.0, 1.0
                            progress = min(0.9, (step_elapsed / 5.5) * 0.4)

                    elif self.blink_calib_state == "DIP":
                        self.blink_trough = min(self.blink_trough, norm_l, norm_r)
                        dur = now - self.blink_start_t
                        progress = min(0.95, 0.5 + (dur / 0.30) * 0.4)

                        # Detect eye reopening (rebound)
                        if avg >= 0.86 or (norm_l >= self.blink_trough + 0.10 and norm_r >= self.blink_trough + 0.10):
                            if 0.04 <= dur <= 0.70:
                                # Natural blink confirmed!
                                measured_trough = self.blink_trough
                                self.blink_threshold = round(max(0.80, min(0.88, (1.0 + measured_trough) * 0.54)), 3)
                                self.click_classifier.blink_threshold = self.blink_threshold
                                self.completed_steps.append("EYE_BLINK")
                                self.calib_step_idx += 1
                                self.calib_samples = []
                                self.blink_calib_state = None
                                log_debug(f"EYE_BLINK calibrated: trough={measured_trough:.3f}, threshold={self.blink_threshold}, dur={dur*1000:.0f}ms")
                                return 0.0, 0.0, 1.0
                            else:
                                self.blink_calib_state = "IDLE"
                                progress = 0.0
                        elif dur > 0.80:
                            self.blink_calib_state = "IDLE"
                            progress = 0.0

                    return 0.0, 0.0, progress

                elif step_id == "EYE_WINK":
                    # Smart V-dip natural right-eye wink detection
                    norm_l = raw_l / max(1.0, self.open_baseline_l or 50.0)
                    norm_r = raw_r / max(1.0, self.open_baseline_r or 50.0)

                    if not hasattr(self, "wink_calib_state") or self.wink_calib_state is None:
                        self.wink_calib_state = "IDLE"
                        self.wink_start_t = 0.0
                        self.wink_step_start_t = now
                        self.wink_trough = 1.0

                    step_elapsed = now - getattr(self, "wink_step_start_t", now)

                    if self.wink_calib_state == "IDLE":
                        if norm_r <= 0.76 and norm_l >= 0.86:
                            self.wink_calib_state = "DIP"
                            self.wink_start_t = now
                            self.wink_trough = norm_r
                            progress = 0.5
                        else:
                            if step_elapsed > 5.0:
                                self.wink_threshold = float(self.model_data["parameters"].get("wink_threshold", 0.72))
                                self.click_classifier.wink_threshold = self.wink_threshold
                                self.completed_steps.append("EYE_WINK")
                                self.calib_step_idx += 1
                                self.calib_samples = []
                                self.wink_calib_state = None
                                log_debug(f"EYE_WINK auto-advanced with optimal threshold {self.wink_threshold:.2f}")
                                return 0.0, 0.0, 1.0
                            progress = min(0.9, (step_elapsed / 5.5) * 0.4)

                    elif self.wink_calib_state == "DIP":
                        self.wink_trough = min(self.wink_trough, norm_r)
                        dur = now - self.wink_start_t
                        progress = min(0.95, 0.5 + (dur / 0.35) * 0.4)

                        if norm_l < 0.75:
                            # Both closed, cancel wink dip
                            self.wink_calib_state = "IDLE"
                            progress = 0.0
                        elif norm_r >= 0.82 or norm_r >= self.wink_trough + 0.10:
                            if 0.05 <= dur <= 0.75:
                                measured_trough = self.wink_trough
                                self.wink_threshold = round(max(0.68, min(0.74, (1.0 + measured_trough) * 0.50)), 3)
                                self.click_classifier.wink_threshold = self.wink_threshold
                                self.completed_steps.append("EYE_WINK")
                                self.calib_step_idx += 1
                                self.calib_samples = []
                                self.wink_calib_state = None
                                log_debug(f"EYE_WINK calibrated: trough={measured_trough:.3f}, threshold={self.wink_threshold}, dur={dur*1000:.0f}ms")
                                return 0.0, 0.0, 1.0
                            else:
                                self.wink_calib_state = "IDLE"
                                progress = 0.0
                        elif dur > 0.85:
                            self.wink_calib_state = "IDLE"
                            progress = 0.0

                    return 0.0, 0.0, progress

            # Head Steps (Center + 8 Directions)
            if step_id == "CENTER":
                self.calib_samples.append((nx, ny))
                progress = min(1.0, len(self.calib_samples) / 45.0)
                if len(self.calib_samples) >= 45:
                    self.neutral_nose = (
                        sum(p[0] for p in self.calib_samples) / len(self.calib_samples),
                        sum(p[1] for p in self.calib_samples) / len(self.calib_samples),
                    )
                    self.calib_displacements["CENTER"] = (0.0, 0.0)
                    self.completed_steps.append("CENTER")
                    self.calib_step_idx += 1
                    self.calib_samples = []
                    self.hold_start_t = None
                    progress = 0.0
                return 0.0, 0.0, progress

            dx = nx - self.neutral_nose[0]
            dy = ny - self.neutral_nose[1]
            proj = dx * step["ux"] + dy * step["uy"]
            mag = math.hypot(dx, dy)
            cos_sim = (proj / mag) if mag > 1e-4 else 0.0

            aligned = proj >= 0.022 and cos_sim >= 0.68

            if aligned:
                if self.hold_start_t is None:
                    self.hold_start_t = now
                    self.calib_samples = []
                self.calib_samples.append((dx, dy))
                hold_elapsed = now - self.hold_start_t
                progress = min(1.0, hold_elapsed / 0.85)
                if hold_elapsed >= 0.85 and len(self.calib_samples) >= 14:
                    avg_dx = sum(p[0] for p in self.calib_samples) / len(self.calib_samples)
                    avg_dy = sum(p[1] for p in self.calib_samples) / len(self.calib_samples)
                    octant_idx = self.calib_step_idx - 4
                    if 0 <= octant_idx < 8:
                        self.octant_radii[octant_idx] = max(0.025, min(0.18, math.hypot(avg_dx, avg_dy) * 0.95))
                    self.calib_displacements[step_id] = (avg_dx, avg_dy)
                    self.completed_steps.append(step_id)
                    self.calib_step_idx += 1
                    self.hold_start_t = None
                    self.calib_samples = []

                    if self.calib_step_idx >= len(CALIBRATION_STEPS):
                        self.calibrated = True
                        self._fit_calibrated_model()
                        emit({
                            "type": "calibration_complete",
                            "octantRadii": [round(r, 4) for r in self.octant_radii],
                            "blinkThreshold": round(self.blink_threshold, 3),
                            "winkThreshold": round(self.wink_threshold, 3)
                        })
                        emit({"type": "eye_status", "state": "tracking", "calibrated": True})
                    progress = 0.0
            else:
                self.hold_start_t = None
                self.calib_samples = []
                progress = 0.0

            return dx, dy, progress
        except Exception as calib_err:
            log_debug(f"Calibration step error on step {self.calib_step_idx}: {calib_err}")
            return 0.0, 0.0, 0.0

    def _map_tilt_to_screen(self, dx, dy):
        eff_dx = dx * self.gain_x
        eff_dy = dy * self.gain_y
        mag = math.hypot(eff_dx, eff_dy)

        if mag > 0.018:
            edge_factor = 1.0 + (self.corner_boost - 1.0) * math.pow((mag - 0.018) / 0.035, 1.25)
            edge_factor = max(1.0, min(1.75, edge_factor))
            eff_dx *= edge_factor
            eff_dy *= edge_factor

        norm_coord = self.rbf_model(np.array([[eff_dx, eff_dy]], dtype=np.float64))[0]
        norm_x = max(0.0, min(1.0, float(norm_coord[0])))
        norm_y = max(0.0, min(1.0, float(norm_coord[1])))

        raw_x = norm_x * (self.screen_w - 1)
        raw_y = norm_y * (self.screen_h - 1)

        if not self.kalman_initialized:
            self.kalman.statePost = np.array([[raw_x], [raw_y], [0.0], [0.0]], np.float32)
            self.kalman_initialized = True

        self.kalman.correct(np.array([[np.float32(raw_x)], [np.float32(raw_y)]]))
        pred = self.kalman.predict()
        kf_x = float(pred[0][0])
        kf_y = float(pred[1][0])

        now = time.perf_counter()
        smooth_x = self.filter_x.filter(kf_x, now)
        smooth_y = self.filter_y.filter(kf_y, now)
        smooth_x = max(0.0, min(self.screen_w - 1.0, smooth_x))
        smooth_y = max(0.0, min(self.screen_h - 1.0, smooth_y))

        return smooth_x, smooth_y, norm_x, norm_y

    def _flush_telemetry(self):
        if not self.telemetry_buffer:
            return
        batch = os.path.join(self.logs_dir, f"telemetry-{uuid.uuid4().hex}.jsonl")
        staged = batch + ".tmp"
        try:
            with open(staged, "x", encoding="utf-8") as output:
                for item in self.telemetry_buffer:
                    output.write(json.dumps(item) + "\n")
            os.replace(staged, batch)
            self.telemetry_buffer.clear()
        except OSError as exc:
            log_debug(f"Unable to seal telemetry batch: {exc}")

    def run(self):
        cmd_thread = threading.Thread(target=self.command_listener, daemon=True)
        cmd_thread.start()

        cam = ThreadedCamera(self.camera_index, width=640, height=480, target_fps=60).start()
        if not cam.opened:
            log_debug("ThreadedCamera could not open camera device. Entering persistent retry wait.")
            emit({"type": "eye_status", "state": "no_camera", "message": "No webcam detected. Please plug in your camera or grant Windows camera permission."})
            retry_count = 0
            while self.running and not cam.opened:
                time.sleep(1.0)
                retry_count += 1
                if retry_count % 3 == 0:
                    cam = ThreadedCamera(self.camera_index, width=640, height=480, target_fps=60).start()
                    if cam.opened:
                        log_debug("Camera reconnected successfully!")
                        break
            if not self.running:
                return

        emit({"type": "eye_status", "state": "calibrating"})

        last_status_t = 0.0
        last_health_t = 0.0
        last_calib_emit_t = 0.0
        last_face_check_t = 0.0
        last_frame_id = 0
        frame_count = 0
        fps_start_t = time.perf_counter()
        current_fps = 0.0
        missed_face_checks = 0

        try:
            while self.running:
                frame, new_id = cam.read_latest(last_frame_id)
                if frame is None:
                    time.sleep(0.002)
                    continue
                last_frame_id = new_id

                now = time.perf_counter()
                if now - last_health_t >= 1.0:
                    emit({"type": "frame_health"})
                    last_health_t = now
                frame_count += 1
                if now - fps_start_t >= 1.0:
                    current_fps = frame_count / (now - fps_start_t)
                    frame_count = 0
                    fps_start_t = now

                if self.recalibrate_requested:
                    self._reset_calibration()

                if self.skip_calib_requested and not self.calibrated:
                    self.skip_calib_requested = False
                    if self.nose_pos is not None:
                        self.neutral_nose = self.nose_pos
                    self.calibrated = True
                    self._fit_default_model()
                    emit({"type": "calibration_complete", "skipped": True})
                    emit({"type": "eye_status", "state": "tracking", "calibrated": True, "fps": round(current_fps, 1)})

                frame = cv2.flip(frame, 1)
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                fh, fw = gray.shape

                # Time-gated face detection (~11 Hz / 90 ms)
                run_face_check = (self.smooth_face is None) or ((now - last_face_check_t) >= 0.09)
                faces = ()
                if run_face_check:
                    last_face_check_t = now
                    small_gray = cv2.resize(gray, (fw // 2, fh // 2))
                    faces = self.face_cascade.detectMultiScale(
                        small_gray, scaleFactor=1.15, minNeighbors=5, minSize=(50, 50)
                    )

                if len(faces) > 0:
                    missed_face_checks = 0
                    fx, fy, fwidth, fheight = max(faces, key=lambda r: r[2] * r[3])
                    face_box = np.array([fx * 2, fy * 2, fwidth * 2, fheight * 2], dtype=np.float64)
                    if self.smooth_face is None:
                        self.smooth_face = face_box
                    else:
                        self.smooth_face = 0.78 * self.smooth_face + 0.22 * face_box
                elif run_face_check:
                    missed_face_checks += 1
                    if missed_face_checks > 6:
                        self.smooth_face = None
                        self.nose_points = None
                        if now - last_status_t > 0.25:
                            emit({"type": "eye_status", "state": "no_face", "fps": round(current_fps, 1), "calibrated": self.calibrated})
                            last_status_t = now
                        continue

                if self.smooth_face is None:
                    continue

                sx, sy, sw_box, sh_box = [int(v) for v in self.smooth_face]
                sx = max(0, min(fw - 10, sx))
                sy = max(0, min(fh - 10, sy))
                sw_box = min(fw - sx, sw_box)
                sh_box = min(fh - sy, sh_box)

                # 1. Optical flow nose tracking
                tracked_nose = self._track_nose_optical_flow(gray, (sx, sy, sw_box, sh_box))
                if tracked_nose is not None:
                    self.nose_pos = tracked_nose

                # 2. Multi-modal eye openness extraction (every frame)
                # Tightly isolate eye aperture squarely between eyebrow line (0.25) and lower lid (0.44)
                eye_y0 = sy + int(sh_box * 0.25)
                eye_y1 = sy + int(sh_box * 0.44)
                eye_band = gray[eye_y0:eye_y1, sx:sx + sw_box]
                band_h, band_w = eye_band.shape

                norm_l = 1.0
                norm_r = 1.0
                raw_l = None
                raw_r = None

                if band_h > 8 and band_w > 25:
                    mid_w = band_w // 2
                    left_crop = eye_band[:, int(band_w * 0.10):int(mid_w * 0.90)]
                    right_crop = eye_band[:, int(mid_w * 1.10):int(band_w * 0.90)]

                    raw_l = extract_multi_modal_eye_score(left_crop)
                    raw_r = extract_multi_modal_eye_score(right_crop)

                    # Initialize rolling baseline immediately upon face lock
                    if raw_l is not None:
                        if self.open_baseline_l is None:
                            self.open_baseline_l = raw_l
                        elif raw_l > self.open_baseline_l * 0.88:
                            self.open_baseline_l = 0.98 * self.open_baseline_l + 0.02 * raw_l
                        norm_l = raw_l / max(10.0, self.open_baseline_l)

                    if raw_r is not None:
                        if self.open_baseline_r is None:
                            self.open_baseline_r = raw_r
                        elif raw_r > self.open_baseline_r * 0.88:
                            self.open_baseline_r = 0.98 * self.open_baseline_r + 0.02 * raw_r
                        norm_r = raw_r / max(10.0, self.open_baseline_r)

                if self.nose_pos is None:
                    continue

                nx, ny = self.nose_pos

                # 3. Calibration vs Smooth Cursor Control
                if not self.calibrated:
                    dx, dy, progress = self._process_calibration_step(
                        nx, ny, raw_l or 50.0, raw_r or 50.0, now
                    )
                    if now - last_calib_emit_t >= 0.04 and not self.calibrated and self.calib_step_idx < len(CALIBRATION_STEPS):
                        step = CALIBRATION_STEPS[self.calib_step_idx]
                        emit({
                            "type": "calibration_progress",
                            "stepIndex": self.calib_step_idx,
                            "totalSteps": len(CALIBRATION_STEPS),
                            "stepId": step["id"],
                            "label": step["label"],
                            "typeStep": step.get("type", "head"),
                            "hint": step.get("hint", ""),
                            "angle": step.get("angle"),
                            "progress": round(progress, 3),
                            "completedSteps": self.completed_steps,
                            "dx": round(dx / 0.055, 3),
                            "dy": round(dy / 0.055, 3),
                            "eye_open_l": round(norm_l, 2),
                            "eye_open_r": round(norm_r, 2)
                        })
                        last_calib_emit_t = now
                else:
                    # Update Option A Click Classifier
                    click_event = self.click_classifier.update(norm_l, norm_r, now)

                    dx = nx - self.neutral_nose[0]
                    dy = ny - self.neutral_nose[1]
                    smooth_x, smooth_y, norm_x, norm_y = self._map_tilt_to_screen(dx, dy)

                    if click_event:
                        btn, dur_ms = click_event
                        delivered = perform_click(btn)
                        emit({
                            "type": "eye_click" if delivered else "eye_click_failed",
                            "button": btn,
                            "durationMs": dur_ms,
                            "eye_open_l": round(norm_l, 2),
                            "eye_open_r": round(norm_r, 2)
                        })
                        # Log ground-truth target click to telemetry buffer
                        self.telemetry_buffer.append({
                            "event": "click" if delivered else "click_failed",
                            "btn": btn,
                            "target_x": round(norm_x, 4),
                            "target_y": round(norm_y, 4),
                            "tilt_dx": round(dx, 4),
                            "tilt_dy": round(dy, 4),
                            "timestamp": now
                        })
                        # Log gesture dynamics for ML threshold optimization
                        self.telemetry_buffer.append({
                            "event": "eye_gesture",
                            "gesture": "blink" if btn == "left" else "wink",
                            "btn": btn,
                            "trough_l": round(self.click_classifier.trough_l, 3),
                            "trough_r": round(self.click_classifier.trough_r, 3),
                            "trough_avg": round((self.click_classifier.trough_l + self.click_classifier.trough_r) / 2.0, 3),
                            "diff": round(self.click_classifier.trough_l - self.click_classifier.trough_r, 3),
                            "dur_ms": dur_ms,
                            "timestamp": now
                        })

                    # Freeze cursor during click gestures
                    if not self.click_classifier.is_eyes_engaged():
                        vx = smooth_x - self.last_cursor_x
                        vy = smooth_y - self.last_cursor_y
                        self.recent_velocities.append((vx, vy))

                        # Edge dwell tracking
                        is_near_edge = (norm_x < 0.04 or norm_x > 0.96 or norm_y < 0.04 or norm_y > 0.96)
                        if is_near_edge:
                            if self.edge_dwell_start_t is None:
                                self.edge_dwell_start_t = now
                        elif self.edge_dwell_start_t is not None:
                            edge_dur = (now - self.edge_dwell_start_t) * 1000.0
                            self.edge_dwell_start_t = None
                            if edge_dur > 300.0:
                                self.telemetry_buffer.append({
                                    "event": "trajectory",
                                    "edge_dwell_ms": round(edge_dur),
                                    "reversals_x": 0,
                                    "reversals_y": 0,
                                    "timestamp": now
                                })

                        if math.hypot(vx, vy) >= self.deadzone_px:
                            self.last_cursor_x = smooth_x
                            self.last_cursor_y = smooth_y
                            user32.SetCursorPos(int(smooth_x), int(smooth_y))

                # Periodic Telemetry Flush (~every 5s)
                if now - self.last_telemetry_flush > 5.0:
                    self._flush_telemetry()
                    self.last_telemetry_flush = now

                # Periodic Status Emission
                if now - last_status_t >= 0.20:
                    emit({
                        "type": "eye_status",
                        "state": "tracking" if self.calibrated else "calibrating",
                        "fps": round(current_fps, 1),
                        "calibrated": self.calibrated,
                        "eye_open_l": round(norm_l, 2),
                        "eye_open_r": round(norm_r, 2)
                    })
                    last_status_t = now
        except Exception as run_e:
            log_debug(f"Main engine run error: {run_e}")
        finally:
            self._flush_telemetry()
            cam.stop()
            emit({"type": "eye_status", "state": "off"})


if __name__ == "__main__":
    engine = NosePointerEngine()
    engine.run()
