FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.6.2 /uv /uvx /bin/

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY src/ /app/src/
COPY knowledge/ /app/knowledge/

RUN useradd --create-home --shell /usr/sbin/nologin hermes \
    && mkdir -p /app/data \
    && chown -R hermes:hermes /app/data

ENV PYTHONPATH=/app/src \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH"

USER hermes

EXPOSE 8642

CMD ["uvicorn", "api.app:app", "--host", "0.0.0.0", "--port", "8642"]
