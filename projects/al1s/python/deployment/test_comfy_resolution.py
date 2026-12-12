import math
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

ROOT = Path.cwd().parent
sys.path.insert(0, str(ROOT / "al1s-deployment/comfy-resources"))

from al1s_resources.resize_nodes import build_resize_nodes, qwen_resolution


@pytest.mark.parametrize("width,height", [(2765, 4096), (4096, 2765), (4096, 4096), (40, 4096)])
def test_limit_caps_qwen_dimensions_when_input_exceeds_limit(width, height):
    limit = 0.1 if width == 40 else 1.5
    resolution = qwen_resolution(width, height, True, limit)
    ratio = width / height
    actual_width = max(32, round(math.sqrt(resolution * resolution * ratio) / 32) * 32)
    actual_height = max(32, round(math.sqrt(resolution * resolution / ratio) / 32) * 32)
    assert resolution > 0
    assert actual_width * actual_height <= int(limit * 1024 * 1024)
    assert max(actual_width, actual_height) <= 4096


def test_small_and_disabled_images_keep_the_existing_qwen_resolution():
    assert qwen_resolution(512, 768, True, 1.5) == 0
    assert qwen_resolution(2765, 4096, False, 1.5) == 0


def test_managed_limit_checks_the_current_job():
    registry = Mock()
    classes = build_resize_nodes(registry, current_job=lambda: ("prompt", "hash"))
    node = classes["AL1SManagedQwenResolution"]()
    image = SimpleNamespace(ndim=4, shape=(1, 4096, 2765, 3))
    assert node.process(image, True, 1.5, "prompt")[0] > 0
    registry.require_started.assert_called_once_with("prompt", "hash")
    with pytest.raises(ValueError, match="resource_job_conflict"):
        node.process(image, True, 1.5, "other")
