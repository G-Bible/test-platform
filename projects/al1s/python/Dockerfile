ARG PYTHON_IMAGE=m.daocloud.io/docker.io/library/python:3.12-slim-bookworm@sha256:d50fb7611f86d04a3b0471b46d7557818d88983fc3136726336b2a4c657aa30b
FROM ${PYTHON_IMAGE} AS test
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY requirements.lock requirements-dev.lock ./
COPY --from=verification requirements-test.lock /checks/
RUN python -m pip install --no-cache-dir -r requirements.lock -r requirements-dev.lock -r /checks/requirements-test.lock
COPY pyproject.toml alembic.ini ./
COPY al1s ./al1s
COPY migrations ./migrations
COPY contracts ./contracts
COPY --from=verification pytest.ini /checks/
COPY --from=verification backend/smoke/ /checks/backend/smoke/
CMD ["python", "-m", "pytest", "-p", "no:cacheprovider", "-c", "/checks/pytest.ini", "-ra", "/checks/backend/smoke"]
