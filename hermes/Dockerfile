FROM nousresearch/hermes-agent:v0.23.6

ENV HERMES_HOME=/opt/data

COPY --chown=10000:10000 config.yaml /opt/data/config.yaml
COPY --chown=10000:10000 knowledge/ /opt/data/knowledge/
COPY --chown=10000:10000 plugins/ /opt/data/plugins/

RUN PYTHONPATH=/opt/data python3 -c "from pathlib import Path; from plugins.rkb_wiki import build_wiki_index; build_wiki_index(Path('/opt/data/knowledge'), Path('/opt/data/knowledge/wiki.db'))" \
    && chown 10000:10000 /opt/data/knowledge/wiki.db

EXPOSE 8642

ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]
CMD ["gateway", "run"]
