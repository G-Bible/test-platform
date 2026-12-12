import base64
import asyncio
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call
from uuid import uuid4

import pytest
from PIL import Image

from al1s.bot_drawing.capabilities import _POLICIES, _V10, _V11, _V12, _V13, _V14, _V15, build_capabilities, compatible_inspection
from al1s.bot_drawing.contracts import InputBindings, InputCapability, NodeCapability, OutputBinding, PortBinding, PresetDraft, WorkflowCapabilities
from al1s.bot_drawing.configuration import DrawingConfiguration
from al1s.bot_drawing.runner import DrawingTaskRunner, PreparedExecution
from al1s.bot_drawing.workflow import ensure_workflow_intact, instantiate_workflow, managed_graph, validate_workflow, with_mask_locator


def candidate():
    return {
        "1": {"class_type": "LoadImage", "inputs": {"image": "input.png"}},
        "2": {"class_type": "UNETLoader", "inputs": {"unet_name": "qwen.safetensors", "weight_dtype": "default"}},
        "3": {"class_type": "CLIPLoader", "inputs": {"clip_name": "clip.safetensors", "type": "qwen_image"}},
        "4": {"class_type": "VAELoader", "inputs": {"vae_name": "vae.safetensors"}},
        "5": {"class_type": "TextEncodeQwenImage21", "inputs": {"clip": ["3", 0], "vae": ["4", 0],
             "prompt": "", "negative_prompt": "", "resolution": 0, "images.image_1": ["17", 0]}},
        "6": {"class_type": "KSampler", "inputs": {"model": ["2", 0], "seed": 1, "steps": 25, "cfg": 2.0,
             "sampler_name": "euler", "scheduler": "simple", "positive": ["5", 0], "negative": ["5", 1],
             "latent_image": ["5", 2], "denoise": 1.0}},
        "7": {"class_type": "VAEDecode", "inputs": {"samples": ["6", 0], "vae": ["4", 0]}},
        "8": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "noob.safetensors"}},
        "10": {"class_type": "CLIPSetLastLayer", "inputs": {"clip": ["8", 1], "stop_at_clip_layer": -2}},
        "11": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["10", 0], "text": ""}},
        "12": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["10", 0], "text": ""}},
        "13": {"class_type": "VAEEncode", "inputs": {"pixels": ["7", 0], "vae": ["8", 2]}},
        "14": {"class_type": "KSampler", "inputs": {"model": ["8", 0], "seed": 2, "steps": 28, "cfg": 4.5,
              "sampler_name": "euler", "scheduler": "normal", "positive": ["11", 0], "negative": ["12", 0],
              "latent_image": ["13", 0], "denoise": 0.35}},
        "15": {"class_type": "VAEDecode", "inputs": {"samples": ["14", 0], "vae": ["8", 2]}},
        "16": {"class_type": "SaveImage", "inputs": {"images": ["18", 0], "filename_prefix": "output"}},
        "17": {"class_type": "AL1SRegionCrop", "inputs": {"image": ["1", 0]}},
        "18": {"class_type": "AL1SRegionStitch", "inputs": {"original": ["1", 0], "edited": ["15", 0], "region": ["17", 1]}},
    }


def capabilities(graph):
    kinds = {node["class_type"] for node in graph.values()} - {"LoadImage"} | {"ImageReceiver"}
    result = {}
    for name in kinds:
        _, outputs, fields = _POLICIES[name]
        inputs = {key: InputCapability(kind=kind, bind=bind, asset_kind=asset)
                  for key, (kind, bind, asset) in fields.items()}
        result[name] = NodeCapability(inputs=inputs, outputs=outputs, image_output=name == "SaveImage",
                                      owned_output_input="filename_prefix" if name == "SaveImage" else None)
    return WorkflowCapabilities(adapter_version=_V11, nodes=result)


def bindings():
    return InputBindings(positive=PortBinding(node_id="5", input_name="prompt"),
        negative=PortBinding(node_id="5", input_name="negative_prompt"),
        image=PortBinding(node_id="1", input_name="image"), seed=PortBinding(node_id="6", input_name="seed"),
        output=OutputBinding(node_id="16"), secondary_positive=PortBinding(node_id="11", input_name="text"),
        secondary_negative=PortBinding(node_id="12", input_name="text"),
        secondary_seed=PortBinding(node_id="14", input_name="seed"))


def test_region_graph_keeps_two_stage_prompts_and_saves_full_intermediate():
    graph = candidate()
    workflow = validate_workflow(PresetDraft(name="region", kind="image_edit", graph=graph, bindings=bindings()), capabilities(graph))
    stream = BytesIO()
    Image.new("RGB", (64, 64), "white").save(stream, format="PNG")
    image = "data:image/png;base64," + base64.b64encode(stream.getvalue()).decode()
    identity = uuid4()
    execution = instantiate_workflow(workflow, "【编辑】change umbrella【补全】blue umbrella", "",
                                     image_data=image, seed=123, prompt_id=identity)
    managed = managed_graph(execution.graph, identity, intermediate_source=["7", 0])
    assert managed.graph["5"]["inputs"]["prompt"] == "change umbrella"
    assert managed.graph["11"]["inputs"]["text"] == "blue umbrella"
    assert managed.graph["17"]["class_type"] == "AL1SManagedRegionCrop"
    assert managed.graph["18"]["class_type"] == "AL1SManagedRegionStitch"
    assert all(managed.graph[node]["inputs"]["region_ready"] == ["17", 1] for node in ("2", "3", "4", "8"))
    intermediate = managed.graph["al1s_region_intermediate"]
    assert intermediate["inputs"]["edited"] == ["7", 0]
    assert intermediate["inputs"]["region"] == ["17", 1]
    assert managed.graph["16"]["inputs"]["intermediate_image"] == ["al1s_region_intermediate", 0]


def test_venice_reference_default_preserves_legacy_snapshot_and_false_is_pinned():
    from dataclasses import replace
    graph = candidate()
    old = validate_workflow(PresetDraft(name="region", kind="image_edit", graph=graph, bindings=bindings()), capabilities(graph))
    assert old.snapshot_hash == "e46eca0aa41a690bfc1905e731f866f89bf90d709be88150a7ef3f4d9f935713"
    ensure_workflow_intact(old)
    disabled = bindings().model_copy(update={"venice_reference": False})
    new = validate_workflow(PresetDraft(name="region", kind="image_edit", graph=graph, bindings=disabled), capabilities(graph))
    assert new.snapshot_hash != old.snapshot_hash
    ensure_workflow_intact(new)
    with pytest.raises(ValueError, match="drawing_snapshot_changed"):
        ensure_workflow_intact(replace(new, bindings=new.bindings.model_copy(update={"venice_reference": True})))


def test_region_cannot_paste_to_a_different_original():
    graph = candidate()
    graph["18"]["inputs"]["original"] = ["7", 0]
    with pytest.raises(ValueError, match="drawing_qwen_edit_invalid"):
        validate_workflow(PresetDraft(name="region", kind="image_edit", graph=graph, bindings=bindings()), capabilities(graph))


@pytest.mark.parametrize("masked", [False, True])
@pytest.mark.parametrize("upgrade", [False, True])
def test_refinement_localizes_raw_second_request_on_middle_image(masked, upgrade):
    graph = candidate()
    graph["5"]["inputs"]["images.image_1"] = ["1", 0]
    graph["17"] = {"class_type": "AL1SRefineCrop", "inputs": {"image": ["7", 0], "clip": ["3", 0], "request": ""}}
    graph["18"] = {"class_type": "AL1SRefinePaste", "inputs": {"original": ["7", 0], "region": ["17", 1], "edited": ["15", 0]}}
    graph["13"]["inputs"]["pixels"] = ["17", 0]
    if masked:
        graph["17"]["class_type"] = "AL1SFlorenceRefineCrop"
        graph["18"]["class_type"] = "AL1SMaskedRefinePaste"
        graph["19"] = {"class_type": "SetLatentNoiseMask", "inputs": {"samples": ["13", 0], "mask": ["17", 2]}}
        graph["14"]["inputs"]["latent_image"] = ["19", 0]
    if upgrade:
        original = graph
        graph = with_mask_locator(graph)
        assert graph["17"]["class_type"] == "AL1SLocatorRefineCrop"
        assert graph["17"]["inputs"]["style_profile"] == ("sdxl_realistic" if masked else "noobai_anime")
        assert graph["8"] == original["8"] and graph["14"]["inputs"]["denoise"] == original["14"]["inputs"]["denoise"]
        assert with_mask_locator(graph, enabled=False)["17"]["inputs"]["enabled"] is False
        assert compatible_inspection({"adapter": _V15}, _V14, ["AL1SFlorenceRefineCrop"])["adapter"] == _V14
    def validate():
        return validate_workflow(PresetDraft(name="refine", kind="image_edit", graph=graph, bindings=bindings()),
                                 capabilities(graph).model_copy(update={"adapter_version": _V15 if upgrade else (_V14 if masked else _V13)}))
    wf = validate()
    stream = BytesIO()
    Image.new("RGB", (64, 64)).save(stream, format="PNG")
    uri = "data:image/png;base64," + base64.b64encode(stream.getvalue()).decode()
    for request in ("修改衣领，保留眼睛", ""):
        stages = {"edit": {"input": "编辑眼睛", "positive": "edit eyes", "negative": ""},
                  "refine": {"input": request, "positive": "quality", "negative": ""}}
        identity = uuid4()
        execution = instantiate_workflow(wf, "sample", seed=1, prompt_id=identity, image_data=uri, stage_prompts=stages)
        result = managed_graph(execution.graph, identity, intermediate_source=["7", 0])
        assert result.graph["17"]["inputs"]["request"] == request
        assert result.graph["16"]["inputs"]["intermediate_image"] == ["7", 0]
        assert result.graph["16"]["inputs"]["refinement_region"] == ["17", 1]
    graph["18"]["inputs"]["original"] = ["1", 0]
    with pytest.raises(ValueError, match="drawing_qwen_edit_invalid"):
        validate()


def test_refinement_receipt_uses_only_the_final_node_and_known_outcomes():
    from al1s.bot_drawing.runner import _refinement_receipt
    task = {"stage_prompts": {"refine": {"input": "coat"}}}
    result = {"outputs": {"16": {"al1s_refinement": ["full_unconfirmed"]},
                          "7": {"al1s_refinement": ["local"]}}}
    assert _refinement_receipt(result, "16", task) == {"refinement_outcome": "full_unconfirmed"}
    assert _refinement_receipt(result, "16", {}) == {}
    bounds = {"width": 1200, "height": 800, "box": [200, 110, 660, 540]}
    result["outputs"]["16"].update(al1s_refinement=["local"], al1s_refinement_bounds=[bounds])
    assert _refinement_receipt(result, "16", task) == {"refinement_outcome": "local", "refinement_box": bounds}
    for invalid_box in ([0, 0, 1200, 800], [200, 110, 1300, 540], [True, 110, 660, 540]):
        result["outputs"]["16"]["al1s_refinement_bounds"] = [{**bounds, "box": invalid_box}]
        assert _refinement_receipt(result, "16", task) == {"refinement_outcome": "local"}
    for invalid in (None, ["unknown"], ["local", "full_requested"], [{}]):
        result["outputs"]["16"]["al1s_refinement"] = invalid
        assert _refinement_receipt(result, "16", task) == {}


def test_v11_preserves_v10_dependencies_but_not_new_nodes_as_v10():
    assert compatible_inspection({"adapter": _V11}, _V10, ["KSampler"])["adapter"] == _V10
    with pytest.raises(ValueError, match="drawing_dependency_changed"):
        compatible_inspection({"adapter": _V11}, _V10, ["AL1SRegionCrop"])


@pytest.mark.parametrize("regional", [False, True])
def test_qwen_pixel_limit_retains_image_and_region_links(regional):
    graph = candidate()
    if not regional:
        graph["5"]["inputs"]["images.image_1"] = ["1", 0]
        graph["16"]["inputs"]["images"] = ["15", 0]
        del graph["17"], graph["18"]
    else:
        graph["19"] = {"class_type": "AL1SPoseControl", "inputs": {"model": ["2", 0], "vae": ["4", 0],
            "image": ["17", 0], "control_model_name": "control.safetensors", "strength": 0.65}}
        graph["6"]["inputs"]["model"] = ["19", 0]
    image_link = graph["5"]["inputs"]["images.image_1"]
    graph["limit"] = {"class_type": "AL1SQwenResolution", "inputs": {
        "image": image_link, "enabled": True, "megapixels": 1.5}}
    graph["5"]["inputs"]["resolution"] = ["limit", 0]
    workflow = validate_workflow(PresetDraft(name="limit", kind="image_edit", graph=graph, bindings=bindings()),
                                 capabilities(graph).model_copy(update={"adapter_version": _V13}))
    stream = BytesIO()
    Image.new("RGB", (64, 64), "white").save(stream, format="PNG")
    image = "data:image/png;base64," + base64.b64encode(stream.getvalue()).decode()
    identity = uuid4()
    execution = instantiate_workflow(workflow, "edit/2refine", "", image_data=image, seed=123, prompt_id=identity)
    managed = managed_graph(execution.graph, identity, intermediate_source=["7", 0])
    assert managed.graph["5"]["inputs"]["images.image_1"] == image_link
    assert managed.graph["5"]["inputs"]["resolution"] == ["limit", 0]
    assert managed.graph["limit"]["class_type"] == "AL1SManagedQwenResolution"
    assert managed.graph["limit"]["inputs"]["image"] == image_link
    if regional:
        assert managed.graph["19"]["inputs"]["image"] == image_link
        assert managed.graph["18"]["inputs"]["original"] == ["1", 0]
        assert managed.graph["al1s_region_intermediate"]["inputs"]["region"] == ["17", 1]


def test_qwen_pixel_limit_must_measure_the_same_image():
    graph = candidate()
    graph["limit"] = {"class_type": "AL1SQwenResolution", "inputs": {
        "image": ["1", 0], "enabled": True, "megapixels": 1.5}}
    graph["5"]["inputs"]["resolution"] = ["limit", 0]
    with pytest.raises(ValueError, match="drawing_qwen_edit_invalid"):
        validate_workflow(PresetDraft(name="limit", kind="image_edit", graph=graph, bindings=bindings()),
                          capabilities(graph).model_copy(update={"adapter_version": _V13}))


def test_v13_accepts_existing_v12_revisions_but_not_new_nodes_as_v12():
    assert compatible_inspection({"adapter": _V13}, _V12, ["AL1SRegionCrop", "AL1SPoseControl"])["adapter"] == _V12
    with pytest.raises(ValueError, match="drawing_dependency_changed"):
        compatible_inspection({"adapter": _V13}, _V12, ["AL1SQwenResolution"])


def test_v13_accepts_the_pixel_limit_node_schema():
    info = {"AL1SQwenResolution": {"python_module": "nodes", "output": ["INT"], "output_node": False,
        "input": {"required": {"image": ["IMAGE"], "enabled": ["BOOLEAN", {"default": False}],
            "megapixels": ["FLOAT", {"min": 0.1, "max": 16.0}]}}}}
    result = build_capabilities(info, ["AL1SQwenResolution"], adapter_version=_V13)
    assert result.nodes["AL1SQwenResolution"].outputs == ("INT",)
    assert result.nodes["AL1SQwenResolution"].inputs["megapixels"].maximum == 16
    with pytest.raises(ValueError, match="drawing_node_unsupported"):
        build_capabilities(info, ["AL1SQwenResolution"], adapter_version=_V12)


def test_v13_applies_existing_drawing_resource_settings():
    repository = Mock()
    repository.get_settings.return_value = {"row_version": 1, "applied_version": 1, "resource_configured": True,
                                            "enabled": True, "keep_drawing_warm": False}
    repository.mark_resource_applied.return_value = True
    client = AsyncMock()
    client.state.return_value = {"adapter": _V13}
    configuration = DrawingConfiguration(repository, None)
    configuration.client = AsyncMock(return_value=client)
    service = uuid4()
    assert asyncio.run(configuration.apply(service, 1)) is True
    client.set_retention.assert_awaited_once_with(service, 1, True, False)
    client.set_automatic.assert_awaited_once_with(service, 1, True)


def test_region_job_reclaims_prior_drawing_models_before_submitting():
    task_id, service_id, preset_id, prompt_id = uuid4(), uuid4(), uuid4(), uuid4()
    task = {"id": task_id, "service_id": service_id, "preset_id": preset_id, "preset_revision": 1,
            "prompt_id": prompt_id, "operation": "draw", "generation_status": "submitting",
            "prompt_transport_started": False, "row_version": 1, "boot_id": "boot", "execution_hash": "a" * 64}
    repo = Mock()
    repo.task_for_worker.return_value = task
    repo.begin_submit.return_value = 2
    client = SimpleNamespace(state=AsyncMock(return_value={"boot_id": "boot"}), switch=AsyncMock(return_value="ready"),
                             submit=AsyncMock(return_value="accepted"), close=AsyncMock())
    runner = DrawingTaskRunner(repo, SimpleNamespace(client=AsyncMock(return_value=client)), None, None, None, None,
                               gpu_queue=SimpleNamespace(active=str(task_id)))
    runner._audit_reference = AsyncMock(return_value=task)
    runner._build_execution = AsyncMock(return_value=PreparedExecution({}, "a" * 64, ["AL1SRegionCrop"], []))
    runner._start_progress = AsyncMock()
    assert asyncio.run(runner.advance(task_id)) == "running"
    assert client.switch.await_args_list == [call("vision", None), call("draw", f"{preset_id}:1")]
    client.submit.assert_awaited_once()
