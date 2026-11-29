# AnythingLLM for Flux: the upstream release image, unchanged, with one addition: env-guard.mjs
# keeps AnythingLLM's settings file (model API keys included) encrypted in the synced volume
# instead of in plain text. See README.md.
#
# The upstream release, pinned by tag and digest.
ARG ANYTHINGLLM_VERSION=1.20.0
ARG UPSTREAM_DIGEST=sha256:3e2b7bc8eb0f73a130fc575f1372bd4e7189e399a63c037497fc183c141fc0ae

FROM mintplexlabs/anythingllm:${ANYTHINGLLM_VERSION}@${UPSTREAM_DIGEST}
ARG ANYTHINGLLM_VERSION
ARG FLUX_IMAGE_VERSION=dev
ARG REVISION=
LABEL org.opencontainers.image.title="anythingllm-flux" \
      org.opencontainers.image.description="AnythingLLM packaged for Flux, settings encrypted at rest" \
      org.opencontainers.image.version="${FLUX_IMAGE_VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="https://github.com/RunOnFlux/anythingllm-flux" \
      io.runonflux.anythingllm.version="${ANYTHINGLLM_VERSION}" \
      org.opencontainers.image.licenses="MIT"

USER root
# tini reaps the browser's child processes (the guard would otherwise be PID 1).
# The settings file moves to RAM: /app/server/.env points into /dev/shm, the image's own
# defaults stay as the template for a first start.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/* \
  && mv /app/server/.env /app/server/.env.template \
  && ln -s /dev/shm/anythingllm-flux/.env /app/server/.env
COPY env-guard.mjs /usr/local/lib/anythingllm-flux/env-guard.mjs
USER anythingllm

# Flux gives containers no SYS_ADMIN, so Chromium (web pages into the knowledge base) runs
# without its own sandbox; the container is the boundary.
ENV STORAGE_DIR=/app/server/storage \
    ANYTHINGLLM_CHROMIUM_ARGS=--no-sandbox,--disable-setuid-sandbox \
    DISABLE_TELEMETRY=true \
    ANYTHINGLLM_VERSION=${ANYTHINGLLM_VERSION} \
    FLUX_IMAGE_VERSION=${FLUX_IMAGE_VERSION}

EXPOSE 3001
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/usr/local/lib/anythingllm-flux/env-guard.mjs"]
CMD ["/bin/bash", "/usr/local/bin/docker-entrypoint.sh"]
