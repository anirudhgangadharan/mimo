"""Isolated probes: AST extraction avoids module initialization and all OS input APIs."""
import ast
import collections
import json
import math
import pathlib
import time
import numpy as np
from scipy.interpolate import RBFInterpolator

root = pathlib.Path(__file__).resolve().parents[1]
tree = ast.parse((root / 'src/eye_tracker.py').read_text(encoding='utf-8'))
names = {'ClickClassifier', 'OneEuroFilter', 'NosePointerEngine', 'CALIBRATION_STEPS'}
nodes = [n for n in tree.body if isinstance(n, (ast.ClassDef, ast.FunctionDef)) and n.name in names
         or isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names for t in n.targets)]
env = dict(math=math, time=time, np=np, collections=collections, RBFInterpolator=RBFInterpolator,
           log_debug=lambda *_: None)
exec(compile(ast.Module(body=nodes, type_ignores=[]), '<isolated-eye-code>', 'exec'), env)
classifier = env['ClickClassifier']()
events = []
for i in range(61):
    result = classifier.update(0.5, 0.5, i * 0.02)
    if result: events.append(result)
result = classifier.update(1.0, 1.0, 1.22)
if result: events.append(result)
print(json.dumps({'probe': 'long_eye_closure', 'closed_seconds': 1.22, 'events_on_reopen': events}))

Engine = env['NosePointerEngine']
for gain in (1.0, 0.65):
    obj = Engine.__new__(Engine)
    obj.model_data = {}
    obj.calibration_path = str(root / 'audit' / 'intentionally-absent-mapping.json')
    obj.gain_x = obj.gain_y = gain
    obj._fit_default_model()
    print(json.dumps({'probe': 'default_gain', 'gain': gain,
                      'rbf_output_at_scaled_input': obj.rbf_model(np.array([[0.02*gain, 0.01*gain]])).tolist()}))

# Check syntax without generating __pycache__ or importing side-effecting modules.
for source in root.joinpath('src').glob('*.py'):
    compile(source.read_text(encoding='utf-8'), str(source), 'exec')
print('Python syntax: PASS')
