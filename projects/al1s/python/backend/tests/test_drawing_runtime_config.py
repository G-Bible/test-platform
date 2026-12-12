import asyncio

from al1s.bot_drawing.runtime_config import DrawingRuntimeConfig


def test_drawing_timeouts_reload_for_new_requests(tmp_path):
    path = tmp_path / "qq-drawing.confg"
    config = DrawingRuntimeConfig(path)

    async def check():
        default = await config.snapshot()
        assert default.prompt_generation_seconds == 30
        path.write_text('{"prompt_generation_seconds":45,"online_request_seconds":420}', encoding="utf-8-sig")
        updated = await config.snapshot()
        assert updated.prompt_generation_seconds == 45
        assert updated.online_request_seconds == 420
        assert default.prompt_generation_seconds == 30
        path.write_text('{"prompt_connection_test_seconds":30}', encoding="utf-8")
        assert await config.snapshot() == updated
        path.write_text('{', encoding="utf-8")
        assert await config.snapshot() == updated

    asyncio.run(check())
