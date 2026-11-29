import glob
import json
import math
import os
import sys
import time

import numpy as np

def resolve_logs_dir():
    for i, arg in enumerate(sys.argv):
        if arg == "--logs-dir" and i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    env_dir = os.environ.get("KINEMATICS_LOGS_DIR")
    if env_dir and os.path.isdir(env_dir):
        return env_dir
    appdata = os.environ.get("APPDATA")
    if appdata:
        cand = os.path.join(appdata, "kinematics-tracker", "logs")
        try:
            os.makedirs(cand, exist_ok=True)
            return cand
        except Exception:
            pass
    cand = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "logs")
    try:
        os.makedirs(cand, exist_ok=True)
        return cand
    except Exception:
        pass
    fallback = os.path.join(os.environ.get("TEMP", os.environ.get("TMP", ".")), "kinematics_logs")
    try:
        os.makedirs(fallback, exist_ok=True)
        return fallback
    except Exception:
        return "."

LOGS_DIR = resolve_logs_dir()
MODEL_FILE = os.path.join(LOGS_DIR, "personalized_model.json")


def load_telemetry(file_path):
    clicks = []
    trajectories = []
    overrides = []
    gestures = []
    if not os.path.exists(file_path):
        return clicks, trajectories, overrides, gestures

    with open(file_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
                evt = rec.get("event")
                if evt == "click":
                    clicks.append(rec)
                elif evt == "trajectory":
                    trajectories.append(rec)
                elif evt == "manual_override":
                    overrides.append(rec)
                elif evt == "eye_gesture":
                    gestures.append(rec)
            except Exception:
                continue
    return clicks, trajectories, overrides, gestures


def extract_historical_gestures(logs_dir):
    blink_troughs = []
    wink_troughs = []
    diffs = []

    # 1. Archive file
    archive_path = os.path.join(logs_dir, "session_telemetry_archive.jsonl")
    if os.path.exists(archive_path):
        try:
            with open(archive_path, "r", encoding="utf-8") as f:
                for line in f:
                    try:
                        rec = json.loads(line.strip())
                        if rec.get("event") == "eye_gesture":
                            g = rec.get("gesture")
                            avg = rec.get("trough_avg")
                            r = rec.get("trough_r")
                            df = rec.get("diff")
                            if g == "blink" and avg is not None:
                                blink_troughs.append(float(avg))
                            elif g == "wink" and r is not None:
                                wink_troughs.append(float(r))
                            if df is not None:
                                diffs.append(abs(float(df)))
                    except Exception:
                        pass
        except Exception:
            pass

    # 2. Parse empirical click triggers from eye_debug.log
    debug_log = os.path.join(logs_dir, "eye_debug.log")
    if os.path.exists(debug_log):
        try:
            import re
            with open(debug_log, "r", encoding="utf-8") as f:
                for line in f:
                    m_b = re.search(r"EYE_BLINK calibrated: trough=([0-9.]+)", line)
                    if m_b:
                        blink_troughs.append(float(m_b.group(1)))
                    m_w = re.search(r"EYE_WINK calibrated: trough=([0-9.]+)", line)
                    if m_w:
                        wink_troughs.append(float(m_w.group(1)))
                    m_l = re.search(r"Left Click triggered \(dur=\d+ms, avg=([0-9.]+)", line)
                    if m_l:
                        blink_troughs.append(float(m_l.group(1)))
                    m_r = re.search(r"Right Click triggered \(dur=\d+ms, R=([0-9.]+), L=([0-9.]+)", line)
                    if m_r:
                        r_val = float(m_r.group(1))
                        l_val = float(m_r.group(2))
                        # User was blinking here
                        blink_troughs.append((r_val + l_val) / 2.0)
                        diffs.append(abs(l_val - r_val))
        except Exception:
            pass

    return blink_troughs, wink_troughs, diffs


def load_existing_model():
    if os.path.exists(MODEL_FILE):
        try:
            with open(MODEL_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {
        "version": 1.2,
        "updated_at": 0,
        "sample_count": 0,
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
        },
        "calib_anchors": None
    }


def train_model():
    os.makedirs(LOGS_DIR, exist_ok=True)
    current_model = load_existing_model()
    consumed = set(current_model.get("consumed_batches", []))
    archive = os.path.join(LOGS_DIR, "telemetry_archive")
    os.makedirs(archive, exist_ok=True)
    for name in consumed:
        source = os.path.join(LOGS_DIR, os.path.basename(name))
        if os.path.isfile(source):
            os.replace(source, os.path.join(archive, os.path.basename(name)))
    batches = sorted(glob.glob(os.path.join(LOGS_DIR, "telemetry-*.jsonl")))
    batches = [batch for batch in batches if os.path.basename(batch) not in consumed]
    clicks, trajectories, overrides, gestures = [], [], [], []
    for batch in batches:
        for combined, records in zip((clicks, trajectories, overrides, gestures), load_telemetry(batch)):
            combined.extend(records)
    if not batches:
        print(json.dumps({"status": "error", "error": "No new sealed telemetry batches."}))
        return

    total_new_samples = len(clicks)
    params = current_model["parameters"].copy()

    # Ensure baseline threshold keys exist
    if "blink_threshold" not in params or params["blink_threshold"] < 0.80:
        params["blink_threshold"] = 0.86
    if "wink_threshold" not in params or params["wink_threshold"] < 0.68:
        params["wink_threshold"] = 0.72
    if "diff_threshold" not in params:
        params["diff_threshold"] = 0.20

    # 1. Optimize Kinematic Sensitivity Policy via Motor Feedback
    if len(trajectories) > 0:
        total_rev_x = sum(t.get("reversals_x", 0) for t in trajectories)
        total_rev_y = sum(t.get("reversals_y", 0) for t in trajectories)
        total_edge_dwell = sum(t.get("edge_dwell_ms", 0) for t in trajectories) / 1000.0

        n_traj = max(1, len(trajectories))
        avg_rev = (total_rev_x + total_rev_y) / n_traj

        # If user frequently hunts/reverses direction before clicking -> decrease gain & increase smoothing
        if avg_rev > 0.4:
            penalty = min(0.12, (avg_rev - 0.4) * 0.08)
            params["gain_x"] = max(0.65, round(params["gain_x"] - penalty, 4))
            params["gain_y"] = max(0.65, round(params["gain_y"] - penalty, 4))
            params["beta"] = max(0.015, round(params["beta"] * 0.95, 4))

        # If user spends extended time dwelling at screen edges -> increase corner boost
        if total_edge_dwell > 2.0:
            boost_adj = min(0.15, total_edge_dwell * 0.02)
            params["corner_boost"] = min(1.65, round(params["corner_boost"] + boost_adj, 4))

    # If physical mouse overrides were frequent, increase deadzone slightly to stabilize pointer
    if len(overrides) > 3:
        params["deadzone_px"] = min(4.0, round(params["deadzone_px"] + 0.2, 2))

    # 2. Optimize Personalized Blink & Wink Thresholds via Statistical Machine Learning
    hist_blinks, hist_winks, hist_diffs = extract_historical_gestures(LOGS_DIR)
    for g in gestures:
        if g.get("gesture") == "blink" and g.get("trough_avg") is not None:
            hist_blinks.append(float(g["trough_avg"]))
        elif g.get("gesture") == "wink" and g.get("trough_r") is not None:
            hist_winks.append(float(g["trough_r"]))
        if g.get("diff") is not None:
            hist_diffs.append(abs(float(g["diff"])))

    if len(hist_blinks) > 0:
        # Quantile boundary: ensure 85th percentile of blink dips fall below threshold, bounded [0.82, 0.88]
        p85 = float(np.percentile(hist_blinks, 85))
        learned_blink_th = min(0.88, max(0.82, round((1.0 + p85) * 0.52, 3)))
        params["blink_threshold"] = learned_blink_th

    if len(hist_winks) > 0:
        # Separation for deliberate wink troughs, bounded [0.68, 0.74]
        med_wink = float(np.median(hist_winks))
        learned_wink_th = min(0.74, max(0.68, round(med_wink * 1.05, 3)))
        params["wink_threshold"] = learned_wink_th

    if len(hist_diffs) > 0:
        med_diff = float(np.median(hist_diffs))
        learned_diff_th = min(0.25, max(0.18, round(med_diff, 3)))
        params["diff_threshold"] = learned_diff_th

    # Unprompted clicks carry the old mapping's output, not an independent target.
    updated_model = {
        "version": 1.3,
        "updated_at": time.time(),
        "updated_at_str": time.strftime("%Y-%m-%d %H:%M:%S"),
        "total_sessions_trained": current_model.get("total_sessions_trained", 0) + 1,
        "sample_count": current_model.get("sample_count", 0) + total_new_samples,
        "parameters": params,
        "calib_anchors": current_model.get("calib_anchors"),
        "consumed_batches": sorted(consumed | {os.path.basename(batch) for batch in batches}),
    }
    staged = MODEL_FILE + ".tmp"
    with open(staged, "w", encoding="utf-8") as f:
        json.dump(updated_model, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(staged, MODEL_FILE)
    for batch in batches:
        os.replace(batch, os.path.join(archive, os.path.basename(batch)))

    result = {
        "status": "success",
        "sampleCount": updated_model["sample_count"],
        "newSamplesTrained": total_new_samples,
        "parameters": updated_model["parameters"],
        "updatedAt": updated_model["updated_at_str"]
    }
    sys.stdout.write(json.dumps(result) + "\n")
    sys.stdout.flush()
    return result


if __name__ == "__main__":
    train_model()
