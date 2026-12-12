"""Exercise the retained Python platform route with the Rust terminal downloader."""

import hashlib
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

from fastapi import FastAPI
from pydantic import SecretStr
import uvicorn

assert Path("/.dockerenv").is_file(), "Only run this fixture inside an isolated container"
state = types.ModuleType("al1s.app.service_state")
state.service_state = lambda request: request.app.state.services
sys.modules[state.__name__] = state

from al1s.api.linux_releases import router  # noqa: E402
from al1s.releases.contracts import Release  # noqa: E402
from al1s.releases.service import ReleaseService  # noqa: E402

TERMINAL = UUID("f0000000-0000-4000-8000-000000000001")
RELEASE = UUID("f0000000-0000-4000-8000-000000000002")
TOKEN = "fixture-token-0123456789-abcdefghijklmnopqrstuvwxyz"
BODY = b"immutable-release-contract" * 200_000
release = Release(
    release_id=RELEASE,
    version="contract-fixture",
    architecture="arm64",
    size_bytes=len(BODY),
    sha256=hashlib.sha256(BODY).hexdigest(),
    candidate_image="al1s-terminal-next:contract-fixture",
    expected_image_id="sha256:" + "b" * 64,
    state="published",
    created_at=datetime.now(UTC),
    row_version=1,
)
requests = []


class Store:
    def object_key(self, identity):
        assert identity == RELEASE
        return release, "fixture-object"


class Objects:
    def get_range(self, key, start, end):
        assert key == "fixture-object"
        requests.append((start, end))
        return BODY[start : end + 1]


def require_terminal(identity):
    assert identity == TERMINAL


app = FastAPI()
app.state.services = SimpleNamespace(
    settings=SimpleNamespace(host_managers={TERMINAL: SimpleNamespace(token=SecretStr(TOKEN))}),
    execution_resources=SimpleNamespace(require_linux_terminal=require_terminal),
    linux_releases=ReleaseService(Store(), Objects()),
)
app.include_router(router, prefix="/api/v1")

listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen(16)
port = listener.getsockname()[1]
server = uvicorn.Server(
    uvicorn.Config(
        app,
        ssl_certfile="/certs/localhost-cert.fixture",
        ssl_keyfile="/certs/localhost-key.fixture",
        access_log=False,
        log_level="warning",
    )
)
thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]})
thread.start()
try:
    deadline = time.monotonic() + 10
    while not server.started:
        if not thread.is_alive() or time.monotonic() >= deadline:
            raise RuntimeError("isolated backend fixture did not start")
        time.sleep(0.02)
    with tempfile.TemporaryDirectory() as directory:
        environment = os.environ.copy()
        environment.update(
            AL1S_TEST_RELEASE_ORIGIN=f"https://localhost:{port}",
            AL1S_TEST_RELEASE_DIRECTORY=directory,
            AL1S_TEST_RELEASE_CA="/certs/localhost-cert.fixture",
            AL1S_TEST_TERMINAL_ID=str(TERMINAL),
            AL1S_TEST_RELEASE_ID=str(RELEASE),
        )
        subprocess.run(
            ["/client", "--exact", "transport_tests::release_download::actual_backend_contract_child", "--ignored", "--nocapture"],
            env=environment,
            check=True,
            timeout=75,
        )
    assert requests == [(0, 4 * 1024**2 - 1), (4 * 1024**2, len(BODY) - 1)]
    print(f"BACKEND_RELEASE_ROUTE_EVIDENCE={{\"range_requests\":{len(requests)},\"bytes\":{len(BODY)}}}")
finally:
    server.should_exit = True
    thread.join(timeout=10)
    listener.close()
    if thread.is_alive():
        raise RuntimeError("isolated backend fixture did not stop")
