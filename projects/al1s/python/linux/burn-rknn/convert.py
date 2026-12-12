import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path

import onnx
from rknn.api import RKNN

source, target = map(Path, sys.argv[1:3])
weights_source = sys.argv[3] if len(sys.argv) > 3 else "synthetic-untrained"
if weights_source not in {"synthetic-untrained", "synthetic-trained", "existing-pretrained", "pretrained-synthetic-trained"}:
    raise ValueError("invalid weights source")
assert importlib.metadata.version("rknn-toolkit2") == "2.3.2"
graph = onnx.load(source)
onnx.checker.check_model(graph)
assert len(graph.graph.output) == 6
runtime = RKNN(verbose=False)
try:
    runtime.config(target_platform="rk3576", mean_values=[[0, 0, 0]], std_values=[[255, 255, 255]])
    assert runtime.load_onnx(model=str(source)) == 0
    assert runtime.build(do_quantization=False) == 0
    assert runtime.export_rknn(str(target)) == 0
    record = {
        "toolkit": "2.3.2",
        "opsets": [{"domain": item.domain, "version": item.version} for item in graph.opset_import],
        "outputs": [item.name for item in graph.graph.output],
        "source_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
        "rknn_sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        "trained_detector": weights_source == "existing-pretrained",
        "weights_source": weights_source,
        "burn_new_training": weights_source in {"synthetic-trained", "pretrained-synthetic-trained"},
        "initialized_from_pretrained": weights_source in {"existing-pretrained", "pretrained-synthetic-trained"},
        "detector_quality_validated": False,
    }
    target.with_suffix(".json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    print(json.dumps(record))
finally:
    runtime.release()
