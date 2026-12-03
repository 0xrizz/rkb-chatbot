FROM nousresearch/hermes-agent:v0.23.6

ENV HERMES_HOME=/opt/data

COPY --chown=10000:10000 config.yaml /opt/data/config.yaml
COPY --chown=10000:10000 knowledge/ /opt/data/knowledge/

EXPOSE 8642

ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]
CMD ["gateway", "run"]
