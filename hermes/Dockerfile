FROM nousresearch/hermes-agent:v0.23.6

ENV HERMES_HOME=/opt/data

COPY --chown=10000:10000 config.yaml /opt/data/config.yaml
COPY --chown=10000:10000 SOUL.md /opt/data/SOUL.md
COPY --chown=10000:10000 knowledge/ /opt/data/knowledge/
COPY --chown=10000:10000 plugins/ /opt/data/plugins/

RUN UV_BIN="$(command -v uv || true)" \
    && if [ -z "$UV_BIN" ]; then for f in /opt/hermes/tools/uv*/uv /opt/hermes/tools/uv*; do [ -f "$f" ] && [ -x "$f" ] && UV_BIN="$f" && break; done; fi \
    && [ -n "$UV_BIN" ] \
    && "$UV_BIN" pip install --python /opt/hermes/.venv/bin/python --no-cache "redis==8.2.0" \
    && /opt/hermes/.venv/bin/python -c "import redis; assert redis.__version__ == '8.2.0'" \
    && mkdir -p /opt/data/memory \
    && chown 10000:10000 /opt/data/memory \
    && python3 -c "import sys; sys.path.insert(0, '/opt/data/plugins'); from pathlib import Path; from rkb_wiki import build_wiki_index; build_wiki_index(Path('/opt/data/knowledge'), Path('/opt/data/knowledge/wiki.db'))" \
    && chown 10000:10000 /opt/data/knowledge/wiki.db

EXPOSE 8642

ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]
CMD ["gateway", "run"]
