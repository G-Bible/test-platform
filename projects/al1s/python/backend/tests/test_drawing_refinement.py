import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest

from al1s.adapters.postgres.bot_drawing_prompt import DrawingPromptRepository
from al1s.bot_ai.drawing_inference import explicit_stage_prompt, split_stage_prompt
from al1s.bot_drawing.contracts import InputBindings, OutputBinding, PortBinding
from al1s.bot_drawing.prompt_model import DrawingPromptModel
from al1s.bot_drawing.runner import DrawingTaskRunner
from al1s.bot_drawing.workflow import workflow_prompts


@pytest.mark.parametrize("text,expected", [
    ("保留瞳色/2加强纹理", ("保留瞳色", "加强纹理")),
    ("保留瞳色 /2加强纹理", ("保留瞳色", "加强纹理")),
    ("保留瞳色/2 加强纹理", ("保留瞳色", "加强纹理")),
    ("keep eyes /2 sharpen", ("keep eyes", "sharpen")),
    ("keep eyes/2sharpen", ("keep eyes", "sharpen")),
    ("保留瞳色\n/2\n加强纹理", ("保留瞳色", "加强纹理")),
    ("【编辑】保留瞳色/2加强纹理", ("保留瞳色", "加强纹理")),
    ("保留瞳色【补全】加强纹理", ("保留瞳色", "加强纹理")),
    ("/2加强纹理", ("", "加强纹理")),
    ("1/2、12/24、2026/2/3、/20、/2.5", None),
    ("https://example.org/a/2x?q=/2 路径 a/2/b.png", None),
    ("参考 x.com/2blue 和 example.org/art/2flowers", None),
    ("see www.example.org/a/2x /2sharpen", ("see www.example.org/a/2x", "sharpen")),
    ("保留图2 /2加强纹理", ("保留图2", "加强纹理")),
])
def test_refine_shortcut(text, expected):
    assert split_stage_prompt(text, allow_partial=True) == expected


@pytest.mark.parametrize("text", ["保留瞳色/2", "保留瞳色/2提亮/2锐化", "保留瞳色【补全】提亮/2锐化"])
def test_refine_shortcut_rejects_empty_or_duplicate_stage(text):
    with pytest.raises(ValueError, match="drawing_stage_invalid"):
        split_stage_prompt(text, allow_partial=True)


def test_shortcut_is_literal_outside_new_two_stage_input():
    for options in ({}, {"stored": True}):
        assert split_stage_prompt("keep/2sharpen", **options) is None


def test_only_connected_nonzero_optional_loader_can_supply_trigger_words():
    from al1s.bot_drawing.workflow import active_refinement_lora
    slot = "al1s_refine_lora"
    encoders = {"secondary_positive": {"node_id": "pos"}, "secondary_negative": {"node_id": "neg"}}
    loader = {"class_type": "LoraLoader", "inputs": {"lora_name": "ribbon.safetensors", "strength_model": 0, "strength_clip": 0.6}}
    graph = {slot: loader, "pos": {"class_type": "CLIPTextEncode", "inputs": {"clip": [slot, 1]}},
        "neg": {"class_type": "CLIPTextEncode", "inputs": {"clip": [slot, 1]}},
        "sampler": {"class_type": "KSampler", "inputs": {"positive": ["pos", 0], "negative": ["neg", 0], "model": [slot, 0]}}}
    assert active_refinement_lora(graph, encoders) == "ribbon.safetensors"
    loader["inputs"]["strength_clip"] = 0
    assert active_refinement_lora(graph, encoders) is None
    loader["inputs"]["strength_model"] = 0.6
    graph["sampler"]["inputs"]["model"] = ["base", 0]
    assert active_refinement_lora(graph, encoders) is None
    del graph[slot]
    assert active_refinement_lora(graph, encoders) is None


@pytest.mark.parametrize("refine", ["让伞面更蓝，线条更清楚", "blue umbrella, clean linework", "正面：蓝伞"])
def test_staged_expansion_generates_only_the_refinement(refine):
    edit = "只把伞面改成蓝色，保留服装、脸和姿势。"
    source = f"【编辑】{edit}【补全】{refine}【负面】水印"
    intent = explicit_stage_prompt(source, [])
    assert intent.mode == "wish"
    task = SimpleNamespace(positive=intent.positive, negative=intent.negative, wish_text=source,
        prompt_status="working", prompt_profile_id="profile", prompt_profile_revision=1,
        generation_status="queued", cancel_requested=False, endpoint_key="comfy-local-8188",
        service_id="service", prompt_workflow_name="Qwen → SDXL", row_version=1)
    repo = MagicMock()
    repo.sessions.begin.return_value.__enter__.return_value.get.return_value = task
    repo.begin_prompt_expansion.return_value = ("profile", 1)
    repo.task_for_worker.return_value = vars(task)
    repo.finish_prompt_expansion.side_effect = lambda *args: DrawingPromptRepository.finish_prompt_expansion(repo, *args)
    repo.prompt_credentials.return_value = (object(), "fixture")
    model = DrawingPromptModel(repo)
    generated = {"positive": "deep blue umbrella, clear outlines", "negative": "faded colors"}
    model._generate = AsyncMock(return_value={"text": json.dumps(generated)})
    runner = SimpleNamespace(repository=repo, prompt_model=model, _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    runner._fail_unsubmitted.assert_not_awaited()
    model._generate.assert_awaited_once()
    _, _, system, messages = model._generate.await_args.args
    assert "SDXL" in system and "未知的细节不要编造" in system
    repo.get_workflow.assert_not_called()
    assert json.loads(messages[0]["content"])["text"] == refine
    assert edit not in messages[0]["content"]
    assert task.model_prompt_output == generated and task.prompt_status == "ready"
    port = PortBinding(node_id="1", input_name="text")
    bindings = InputBindings(positive=port, negative=port, secondary_positive=port, secondary_negative=port,
                             secondary_positive_prefix="style", output=OutputBinding(node_id="2"))
    stages = workflow_prompts(bindings, task.positive, task.negative,
                              refinement_negative=task.model_prompt_output["negative"])["stages"]
    assert stages == [{"positive": edit, "negative": "水印"},
                      {"positive": "style\n" + generated["positive"], "negative": "水印\nfaded colors"}]


def test_refinement_failure_stops_before_sampling():
    repo = Mock()
    repo.begin_prompt_expansion.return_value = ("profile", 2)
    repo.task_for_worker.return_value = dict(positive="【编辑】改伞面【补全】blue umbrella",
        wish_text="【编辑】改伞面【补全】blue umbrella", service_id="service", prompt_workflow_name="chain")
    model = SimpleNamespace(expand_drawing=AsyncMock(side_effect=ValueError("drawing_llm_timeout")))
    runner = SimpleNamespace(repository=repo, prompt_model=model, _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    runner._fail_unsubmitted.assert_awaited_once_with("task", "drawing_llm_timeout")
    repo.finish_prompt_expansion.assert_not_called()


@pytest.mark.parametrize("model_id", ["venice-uncensored-1-2", "qwen3-vl-235b-a22b"])
@pytest.mark.parametrize("base_url", ["https://api.venice.ai/api/v1", "https://api.venice.ai:443/api/v1"])
def test_venice_qwen_edit_receives_reference_after_loader(base_url, model_id):
    from al1s.bot_ai.model_messages import for_chat
    from al1s.bot_drawing.contracts import PromptIntent
    from al1s.bot_drawing.prompt_model import QWEN_EDIT_GUIDANCE

    repo = Mock()
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind="openai_chat_completion",
        model_id=model_id, base_url=base_url), "secret")
    model = DrawingPromptModel(repo)
    model._generate = AsyncMock(return_value={"text": '{"positive":"修复手部，保持原有手势","negative":""}'})
    image = "data:image/png;base64,Zml4dHVyZQ=="
    loader = AsyncMock(return_value=image)
    result = asyncio.run(model.expand_drawing("service", "profile", 1, "修好手", PromptIntent(mode="wish"),
        workflow_name="Qwen", aliases=[], guidance=QWEN_EDIT_GUIDANCE, reference_loader=loader, stage="edit"))
    assert result[0] == "修复手部，保持原有手势"
    loader.assert_awaited_once()
    _, _, system, messages = model._generate.await_args.args
    assert "你会收到参考图" in system and "只看到文字" not in system
    assert "保持原图" in system and "不要假定缺失" in system
    assert json.loads(messages[0]["content"][0]["text"])["text"] == "修好手"
    assert for_chat(messages)[0]["content"][1] == {"type": "image_url", "image_url": {"url": image}}


@pytest.mark.parametrize(("adapter", "model_id", "base_url", "refinement"), [
    ("openai_chat_completion", "deepseek-flash", "https://api.venice.ai/api/v1", False),
    ("openai_chat_completion", "venice-uncensored-1-2", "https://api.venice.ai.example.com/api/v1", False),
    ("openai_chat_completion", "venice-uncensored-1-2", "https://api.venice.ai@evil.test/api/v1", False),
    ("openai_chat_completion", "venice-uncensored-1-2", "https://user@api.venice.ai/api/v1", False),
    ("openai_chat_completion", "venice-uncensored-1-2", "http://api.venice.ai/api/v1", False),
    ("openai_responses", "venice-uncensored-1-2", "https://api.venice.ai/api/v1", False),
    ("openai_chat_completion", "venice-uncensored-1-2", "https://api.venice.ai/api/v1", True),
])
def test_reference_is_not_sent_to_other_profiles_or_refinement(adapter, model_id, base_url, refinement):
    from al1s.bot_drawing.contracts import PromptIntent
    from al1s.bot_drawing.prompt_model import QWEN_EDIT_GUIDANCE

    repo = Mock()
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind=adapter, model_id=model_id, base_url=base_url), "secret")
    model = DrawingPromptModel(repo)
    model._generate = AsyncMock(return_value={"text": '{"positive":"natural hands","negative":""}'})
    loader = AsyncMock(return_value="data:image/png;base64,Zml4dHVyZQ==")
    asyncio.run(model.expand_drawing("service", "profile", 1, "fix hands", PromptIntent(mode="wish"),
        workflow_name="Qwen", aliases=[], guidance=QWEN_EDIT_GUIDANCE, reference_loader=loader, refinement=refinement))
    loader.assert_not_awaited()
    assert isinstance(model._generate.await_args.args[3][0]["content"], str)


def test_venice_reference_audit_stops_before_provider_call():
    from al1s.bot_drawing.contracts import PromptIntent
    from al1s.bot_drawing.prompt_model import QWEN_EDIT_GUIDANCE

    repo = Mock()
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind="openai_chat_completion",
        model_id="venice-uncensored-1-2", base_url="https://api.venice.ai/api/v1"), "secret")
    model = DrawingPromptModel(repo)
    model._generate = AsyncMock()
    loader = AsyncMock(return_value=None)
    result = asyncio.run(model.expand_drawing("service", "profile", 1, "修好手", PromptIntent(mode="wish"),
        workflow_name="Qwen", aliases=[], guidance=QWEN_EDIT_GUIDANCE, reference_loader=loader, stage="edit"))
    assert result is None
    loader.assert_awaited_once()
    model._generate.assert_not_awaited()


@pytest.mark.parametrize("allowed", [True, False])
def test_prompt_reference_reads_only_after_input_audit(allowed):
    task = {"id": "task", "generation_status": "queued", "cancel_requested": False,
            "input_reference": "al1s-drawing/id/input.png", "input_sha256": "a" * 64}
    repo = Mock()
    repo.task_for_worker.return_value = dict(task)
    media = Mock()
    media.read.return_value = b"fixture"
    runner = SimpleNamespace(repository=repo, media=media,
        _audit_reference=AsyncMock(return_value=dict(task) if allowed else None),
        _mode=AsyncMock(return_value="r18"))
    result = asyncio.run(DrawingTaskRunner._prompt_reference(runner, "task"))
    runner._audit_reference.assert_awaited_once()
    if allowed:
        media.read.assert_called_once_with(task["input_reference"], expected_sha256=task["input_sha256"])
        assert result == "data:image/png;base64,Zml4dHVyZQ=="
    else:
        media.read.assert_not_called()
        assert result is None


def test_prompt_reference_stops_if_cancelled_after_audit():
    task = {"id": "task", "generation_status": "queued", "cancel_requested": False,
            "input_reference": "al1s-drawing/id/input.png", "input_sha256": "a" * 64}
    repo = Mock()
    repo.task_for_worker.side_effect = [dict(task), {**task, "generation_status": "cancelled", "cancel_requested": True}]
    media = Mock()
    media.read.return_value = b"fixture"
    runner = SimpleNamespace(repository=repo, media=media, _audit_reference=AsyncMock(return_value=dict(task)))
    assert asyncio.run(DrawingTaskRunner._prompt_reference(runner, "task")) is None
    runner._audit_reference.assert_awaited_once()


def test_prompt_reference_rechecks_green_audit_before_egress():
    task = {"id": "task", "generation_status": "queued", "cancel_requested": False,
            "input_reference": "al1s-drawing/id/input.png", "input_sha256": "a" * 64}
    repo = Mock()
    repo.task_for_worker.return_value = dict(task)
    media = Mock()
    media.read.return_value = b"fixture"
    runner = SimpleNamespace(repository=repo, media=media,
        _audit_reference=AsyncMock(side_effect=[dict(task), None]), _mode=AsyncMock(return_value="green"),
        _input_audit_valid=Mock(return_value=False))
    assert asyncio.run(DrawingTaskRunner._prompt_reference(runner, "task")) is None
    assert runner._audit_reference.await_count == 2


def test_staged_venice_image_is_sent_only_with_edit_text():
    repo = Mock()
    repo.begin_prompt_expansion.return_value = {
        "edit": {"input": "把伞换成蓝色", "positive": None},
        "refine": {"input": "sharpen the umbrella", "positive": None},
    }
    repo.task_for_worker.return_value = {"service_id": "service", "prompt_workflow_name": "Qwen",
        "edit_prompt_profile_id": "edit-profile", "edit_prompt_profile_revision": 1,
        "prompt_profile_id": "refine-profile", "prompt_profile_revision": 1,
        "input_reference": "al1s-drawing/id/input.png"}
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind="openai_chat_completion",
        model_id="venice-uncensored-1-2", base_url="https://api.venice.ai/api/v1"), "secret")
    model = DrawingPromptModel(repo)
    model._generate = AsyncMock(side_effect=[
        {"text": '{"positive":"蓝色伞，保持人物","negative":""}'},
        {"text": '{"positive":"sharpen umbrella","negative":""}'},
    ])
    loader = AsyncMock(return_value="data:image/png;base64,Zml4dHVyZQ==")
    runner = SimpleNamespace(repository=repo, prompt_model=model, _prompt_reference=loader,
                             _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    loader.assert_awaited_once_with("task")
    edit, refine = model._generate.await_args_list
    assert json.loads(edit.args[3][0]["content"][0]["text"])["text"] == "把伞换成蓝色"
    assert edit.args[3][0]["content"][1]["type"] == "image_url"
    assert json.loads(refine.args[3][0]["content"])["text"] == "sharpen the umbrella"
    assert repo.finish_stage_prompt.call_count == 2
    runner._fail_unsubmitted.assert_not_awaited()


def test_blocked_edit_reference_does_not_start_refinement():
    repo = Mock()
    repo.begin_prompt_expansion.return_value = {
        "edit": {"input": "修好手", "positive": None},
        "refine": {"input": "sharpen", "positive": None},
    }
    repo.task_for_worker.return_value = {"service_id": "service", "prompt_workflow_name": "Qwen",
        "edit_prompt_profile_id": "edit-profile", "edit_prompt_profile_revision": 1,
        "prompt_profile_id": "refine-profile", "prompt_profile_revision": 1,
        "input_reference": "al1s-drawing/id/input.png"}
    model = SimpleNamespace(expand_drawing=AsyncMock(return_value=None))
    runner = SimpleNamespace(repository=repo, prompt_model=model, _prompt_reference=AsyncMock(return_value=None),
                             _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    model.expand_drawing.assert_awaited_once()
    repo.finish_stage_prompt.assert_not_called()
    runner._fail_unsubmitted.assert_not_awaited()


def test_direct_stages_do_not_load_or_send_reference_to_prompt_model():
    repo = Mock()
    repo.begin_prompt_expansion.return_value = {
        "edit": {"input": "修好手", "positive": "修好手"},
        "refine": {"input": "sharpen", "positive": "sharpen"},
    }
    repo.task_for_worker.return_value = {"service_id": "service", "prompt_workflow_name": "Qwen",
        "input_reference": "al1s-drawing/id/input.png"}
    model = SimpleNamespace(expand_drawing=AsyncMock())
    runner = SimpleNamespace(repository=repo, prompt_model=model, _prompt_reference=AsyncMock(),
                             _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    model.expand_drawing.assert_not_awaited()
    runner._prompt_reference.assert_not_awaited()
    runner._fail_unsubmitted.assert_not_awaited()


def test_prompt_generation_and_connection_check_use_separate_response_deadlines(monkeypatch):
    from al1s.bot_drawing.contracts import PromptIntent

    repo = Mock()
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind="fixture", model_id="fixture"), "fixture")
    repo.list_prompt_models.return_value = {"items": [{"id": "profile", "revision": 1}]}
    provider = SimpleNamespace(generate=AsyncMock(side_effect=[
        {"text": '{"positive":"blue scarf","negative":""}'}, {"text": "OK"}]))
    model = DrawingPromptModel(repo, client_factory=lambda *_: object(), provider_factory=lambda *_: provider)
    timer = AsyncMock(wraps=asyncio.wait_for)
    monkeypatch.setattr(asyncio, "wait_for", timer)
    asyncio.run(model.expand_drawing("service", "profile", 1, "蓝围巾", PromptIntent(mode="wish"),
                                     workflow_name="串联", aliases=[], refinement=True))
    assert asyncio.run(model.test_model("service", "profile"))["state"] == "success"
    assert [call.kwargs["timeout"] for call in timer.await_args_list] == [30, 15]
    assert provider.generate.await_count == 2


@pytest.mark.parametrize("shared_negative", ["", "模糊"])
def test_edit_expansion_requests_actions_and_preservation_in_positive(shared_negative):
    from al1s.bot_drawing.contracts import PromptIntent
    from al1s.bot_drawing.prompt_model import QWEN_EDIT_GUIDANCE, local_prompt_guidance

    repo = Mock()
    repo.prompt_credentials.return_value = (object(), "fixture")
    model = DrawingPromptModel(repo)
    edit = "去掉水印，保留背景"
    generated = {"positive": edit, "negative": ""}
    model._generate = AsyncMock(return_value={"text": json.dumps(generated)})
    single_edit = SimpleNamespace(kind="image_edit", source_graph={}, bindings=SimpleNamespace(secondary_positive=None))
    assert local_prompt_guidance(single_edit) == QWEN_EDIT_GUIDANCE
    result = asyncio.run(model.expand_drawing("service", "profile", 1, edit,
        PromptIntent(mode="wish", negative=shared_negative), workflow_name="参考图编辑",
        aliases=[], guidance=QWEN_EDIT_GUIDANCE))
    _, _, system, messages = model._generate.await_args.args
    assert "完整写在 positive" in system and "否则返回空字符串" in system
    assert "明确不要或排除的条件放入负面" not in system
    assert json.loads(messages[0]["content"])["text"] == edit
    assert result == (edit, shared_negative, generated)


@pytest.mark.parametrize(("kind", "node", "encoder", "second", "hint"), [
    ("image_edit", "TextEncodeQwenImage21", "", True, "两段共用"),
    ("image_edit", "TextEncodeQwenImage21", "", False, "给 Qwen 图像编辑"),
    ("txt2img", "CLIPLoader", "krea2", False, "英文自然语言"),
    ("txt2img", "CLIPLoader", "moss_image", False, "英文自然语言"),
    ("txt2img", "CheckpointLoaderSimple", "", False, "英文视觉标签"),
    ("online", "", "", False, ""),
])
def test_plain_wish_uses_the_pinned_workflow_and_expands_once(kind, node, encoder, second, hint):
    repo = Mock()
    repo.begin_prompt_expansion.return_value = ("profile", 2)
    repo.task_for_worker.return_value = dict(positive="", wish_text="暖色夕照", service_id="service",
                                             prompt_workflow_name="renamed preset", preset_id="preset", preset_revision=2,
                                             endpoint_key="openai-images" if kind == "online" else "comfy-local-8188")
    repo.get_workflow.return_value = SimpleNamespace(kind=kind, bindings=SimpleNamespace(secondary_positive=second),
        source_graph={"1": {"class_type": node, "inputs": {"type": encoder}}})
    model = SimpleNamespace(expand_drawing=AsyncMock(return_value=("warm sunset", "", None)))
    runner = SimpleNamespace(repository=repo, prompt_model=model, _fail_unsubmitted=AsyncMock(), endpoint_key="comfy-local-8188")
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    assert model.expand_drawing.await_args.args[3] == "暖色夕照"
    assert model.expand_drawing.await_args.kwargs["refinement"] is False
    if kind == "online":
        assert not model.expand_drawing.await_args.kwargs["guidance"]
        repo.get_workflow.assert_not_called()
    else:
        assert hint in model.expand_drawing.await_args.kwargs["guidance"]
        repo.get_workflow.assert_called_once_with("service", "preset", 2)
    repo.finish_prompt_expansion.assert_called_once_with("task", "profile", 2, "warm sunset", "", None)

@pytest.fixture
def refine_model():
    from al1s.bot_drawing.contracts import PromptIntent
    from al1s.bot_drawing.prompt_model import QWEN_EDIT_GUIDANCE

    repo = Mock()
    repo.prompt_credentials.return_value = (object(), "fixture")
    model = DrawingPromptModel(repo)
    def run(source, outputs, *, refinement=True, negative=""):
        model._generate = AsyncMock(side_effect=[
            {"text": json.dumps({"positive": pos, "negative": neg}, ensure_ascii=False)} for pos, neg in outputs])
        return asyncio.run(model.expand_drawing("svc", "profile", 1, source,
            PromptIntent(mode="wish", negative=negative), workflow_name="chain", aliases=[],
            refinement=refinement, guidance="" if refinement else QWEN_EDIT_GUIDANCE))
    return model, run


@pytest.mark.parametrize("echo", [" 把围巾换成蓝色, 保留瞳色。", "masterpiece, best quality, 把围巾换成蓝色，保留瞳色"])
def test_second_stage_chinese_echo_gets_one_correction_before_assembly(refine_model, echo):
    model, run = refine_model
    source = "把围巾换成蓝色，保留瞳色"
    translated = "blue scarf, original eye color"
    assert run(source, [(echo, ""), (translated, "")], negative="水印") == (
        translated, "水印", {"positive": translated, "negative": ""})
    first, retry = model._generate.await_args_list
    assert "直接照抄" not in first.args[2] and "直接照抄" in retry.args[2]
    assert first.args[3] == retry.args[3] and json.loads(retry.args[3][0]["content"])["text"] == source
    assert first.kwargs == retry.kwargs == {"timeout": 30, "json_output": True,
                                            "task_id": None, "stage": "refine", "profile_id": "profile"}


@pytest.mark.parametrize("correction", [
    ("将围巾染成蓝色", ""), ("masterpiece, best quality, 把围巾改蓝", ""),
    ('"把围巾改蓝"', ""), ("blue scarf", "不要改变原来的颜色"),
])
def test_failed_english_correction_cannot_reach_sampling(refine_model, correction):
    _, run = refine_model
    with pytest.raises(ValueError, match="^drawing_refinement_not_english$"):
        run("把围巾改蓝", [("把围巾改蓝", ""), correction])


@pytest.mark.parametrize(("source", "output", "is_refine"), [
    ("保留原图颜色", "保留原图颜色", False),
    ("blue scarf, winter light", "blue scarf, winter light", True),
    ("画砂狼白子站在车站", "砂狼白子, standing at a station", True),
    ('让招牌写上“春日市集”', 'a sign reading "春日市集"', True),
    ('“春日市集”', '“春日市集”', True),
])
def test_no_correction_for_edit_english_or_preserved_text(refine_model, source, output, is_refine):
    model, run = refine_model
    assert run(source, [(output, "")], refinement=is_refine)[0] == output
    model._generate.assert_awaited_once()


def test_correction_accepts_supplied_name_and_literal(refine_model):
    model, run = refine_model
    source = '砂狼白子举着写有“欢迎光临”的牌子'
    corrected = '"砂狼白子" holding a sign reading "欢迎光临"'
    assert run(source, [(source, ""), (corrected, "")])[0] == corrected
    assert model._generate.await_count == 2


def test_routed_failure_keeps_ready_first_stage_and_does_not_store_chinese_refinement(refine_model):
    model, _ = refine_model
    repo = model.repository
    repo.begin_prompt_expansion.return_value = {"edit": {"positive": "保留背景"},
                                               "refine": {"input": "改成蓝色", "positive": None}}
    repo.task_for_worker.return_value = dict(service_id="svc", prompt_workflow_name="chain",
        prompt_profile_id="profile", prompt_profile_revision=1)
    model._generate = AsyncMock(return_value={"text": '{"positive":"改成蓝色","negative":""}'})
    runner = SimpleNamespace(repository=repo, prompt_model=model, _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    assert model._generate.await_count == 2
    repo.finish_stage_prompt.assert_not_called()
    runner._fail_unsubmitted.assert_awaited_once_with("task", "drawing_refinement_not_english")


def test_empty_refinement_retries_once_without_repeating_saved_edit(refine_model):
    model, _ = refine_model
    repo = model.repository
    repo.begin_prompt_expansion.return_value = {"edit": {"positive": "保留背景"},
                                               "refine": {"input": "改成蓝色", "positive": None}}
    repo.task_for_worker.return_value = dict(service_id="svc", prompt_workflow_name="chain",
        prompt_profile_id="profile", prompt_profile_revision=1)
    model._generate = AsyncMock(side_effect=[{"text": '{"positive":" ","negative":""}'},
                                              {"text": '{"positive":"blue scarf","negative":""}'}])
    runner = SimpleNamespace(repository=repo, prompt_model=model, _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    assert model._generate.await_count == 2
    assert all(call.kwargs["stage"] == "refine" for call in model._generate.await_args_list)
    assert "正向为空" in model._generate.await_args_list[1].args[2]
    repo.finish_stage_prompt.assert_called_once_with("task", "refine", "profile", 1,
                                                     {"positive": "blue scarf", "negative": ""})
    runner._fail_unsubmitted.assert_not_awaited()


def test_empty_refinement_after_retry_reports_a_specific_reason(refine_model):
    model, run = refine_model
    with pytest.raises(ValueError, match="^drawing_refinement_positive_empty$"):
        run("改成蓝色", [("", ""), (" ", "")])
    assert model._generate.await_count == 2


def test_empty_retry_and_chinese_correction_share_one_retry_budget(refine_model):
    model, run = refine_model
    with pytest.raises(ValueError, match="^drawing_refinement_not_english$"):
        run("改成蓝色", [("", ""), ("改成蓝色", "")])
    assert model._generate.await_count == 2
    with pytest.raises(ValueError, match="^drawing_refinement_positive_empty$"):
        run("改成蓝色", [("改成蓝色", ""), ("", "")])
    assert model._generate.await_count == 2


def test_empty_refinement_retry_reports_invalid_response_separately(refine_model):
    from al1s.bot_drawing.contracts import PromptIntent
    model, _ = refine_model
    model._generate = AsyncMock(side_effect=[{"text": '{"positive":"","negative":""}'},
                                              {"text": "not json"}])
    with pytest.raises(ValueError, match="^drawing_refinement_response_invalid$"):
        asyncio.run(model.expand_drawing("svc", "profile", 1, "改成蓝色", PromptIntent(mode="wish"),
                                        workflow_name="chain", aliases=[], refinement=True))
    assert model._generate.await_count == 2


@pytest.mark.parametrize(("retry", "code"), [
    ({"text": json.dumps({"positive": "a" * 2001, "negative": ""})}, "drawing_refinement_too_long"),
    ({"text": '{"positive":"<lora:unselected:1>","negative":""}'}, "drawing_refinement_unexpected_lora"),
    ({"text": "", "tool_calls": [{"name": "tool"}]}, "drawing_refinement_tool_call"),
])
def test_empty_refinement_retry_reports_its_actual_failure(refine_model, retry, code):
    from al1s.bot_drawing.contracts import PromptIntent
    model, _ = refine_model
    model._generate = AsyncMock(side_effect=[{"text": '{"positive":"","negative":""}'}, retry])
    with pytest.raises(ValueError, match=f"^{code}$"):
        asyncio.run(model.expand_drawing("svc", "profile", 1, "改成蓝色", PromptIntent(mode="wish"),
                                        workflow_name="chain", aliases=[], refinement=True))
    assert model._generate.await_count == 2


def test_empty_edit_remains_unchanged_and_is_not_retried(refine_model):
    model, run = refine_model
    with pytest.raises(ValueError, match="^drawing_wish_invalid$"):
        run("保留背景", [("", "")], refinement=False)
    model._generate.assert_awaited_once()


def test_disabled_venice_reference_is_snapshotted_for_the_edit_stage():
    from uuid import uuid4
    service, profile_id = uuid4(), uuid4()
    profile = SimpleNamespace(id=profile_id, name="Venice")
    version = SimpleNamespace(revision=1, model_id="venice-uncensored-1-2")
    session = Mock()
    session.execute.return_value.all.return_value = [(profile, version)]
    settings = SimpleNamespace(active_prompt_profile_id=profile_id)
    revision = SimpleNamespace(bindings={"venice_reference": False}, execution_template={},
        prompt_routes=lambda: {"edit": "active", "refine": "direct"})
    task = SimpleNamespace(service_id=service)
    DrawingPromptRepository.configure_stage_prompts(session, settings, revision, task, "保留背景/2加强纹理", "Qwen")
    assert task.stage_prompts["edit"]["venice_reference"] is False
    assert "venice_reference" not in task.stage_prompts["refine"]


def test_disabled_staged_venice_reference_sends_only_text():
    repo = Mock()
    repo.begin_prompt_expansion.return_value = {
        "edit": {"input": "把伞换成蓝色", "positive": None, "venice_reference": False},
        "refine": {"input": "", "positive": ""}}
    repo.task_for_worker.return_value = {"service_id": "service", "prompt_workflow_name": "Qwen",
        "edit_prompt_profile_id": "edit-profile", "edit_prompt_profile_revision": 1,
        "input_reference": "al1s-drawing/id/input.png"}
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind="openai_chat_completion",
        model_id="venice-uncensored-1-2", base_url="https://api.venice.ai/api/v1"), "secret")
    model = DrawingPromptModel(repo)
    model._generate = AsyncMock(return_value={"text": '{"positive":"蓝伞","negative":""}'})
    runner = SimpleNamespace(repository=repo, prompt_model=model, _prompt_reference=AsyncMock(),
                             _fail_unsubmitted=AsyncMock())
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    runner._prompt_reference.assert_not_awaited()
    assert isinstance(model._generate.await_args.args[3][0]["content"], str)
    repo.finish_stage_prompt.assert_called_once()
    runner._fail_unsubmitted.assert_not_awaited()


def test_disabled_single_stage_venice_reference_sends_only_text():
    repo = Mock()
    repo.begin_prompt_expansion.return_value = ("profile", 1)
    repo.task_for_worker.return_value = {"service_id": "service", "prompt_workflow_name": "Qwen",
        "positive": "把伞换成蓝色", "wish_text": "把伞换成蓝色", "endpoint_key": "comfy-local-8188",
        "preset_id": "preset", "preset_revision": 1, "input_reference": "al1s-drawing/id/input.png"}
    repo.get_workflow.return_value = SimpleNamespace(kind="image_edit", source_graph={},
        bindings=SimpleNamespace(secondary_positive=None, venice_reference=False))
    repo.prompt_credentials.return_value = (SimpleNamespace(adapter_kind="openai_chat_completion",
        model_id="venice-uncensored-1-2", base_url="https://api.venice.ai/api/v1"), "secret")
    model = DrawingPromptModel(repo)
    model._generate = AsyncMock(return_value={"text": '{"positive":"蓝伞","negative":""}'})
    runner = SimpleNamespace(repository=repo, prompt_model=model, _prompt_reference=AsyncMock(),
                             _fail_unsubmitted=AsyncMock(), endpoint_key="comfy-local-8188")
    asyncio.run(DrawingTaskRunner._expand_prompt(runner, "task"))
    runner._prompt_reference.assert_not_awaited()
    assert isinstance(model._generate.await_args.args[3][0]["content"], str)
    repo.finish_prompt_expansion.assert_called_once()
    runner._fail_unsubmitted.assert_not_awaited()


@pytest.mark.parametrize(("code", "message"), [
    ("drawing_refinement_positive_empty", "正向仍为空"),
    ("drawing_refinement_response_invalid", "JSON 格式或字段无效"),
    ("drawing_refinement_too_long", "返回内容过长"),
    ("drawing_refinement_unexpected_lora", "包含未选择的 LoRA"),
    ("drawing_refinement_tool_call", "返回了工具调用"),
])
def test_refinement_failure_is_explained_to_qq_without_real_delivery(code, message):
    from uuid import uuid4
    task_id, service_id = uuid4(), uuid4()
    repo = Mock()
    repo.task_for_worker.return_value = {"service_id": service_id, "origin": "qq", "source_message_id": "1",
        "scope_kind": "qq_group", "target_id": "2", "sender_id": "3", "bot_self_id": "4",
        "drawing_version": 1, "reply_kind": "failure_notice", "error_code": code}
    sender = SimpleNamespace(send=AsyncMock(return_value={"status": "sent"}))
    runner = SimpleNamespace(repository=repo, client_for_service=lambda _id: object(), sender=sender)
    asyncio.run(DrawingTaskRunner.deliver(runner, task_id, "result"))
    assert message in sender.send.await_args.args[2][0]["text"]
