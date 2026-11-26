ARG BASE_IMAGE
FROM ${BASE_IMAGE}

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/*
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1

RUN python3 -m venv /opt/aidlc/venv \
    && /opt/aidlc/venv/bin/pip install --no-cache-dir 'semgrep==1.186.0' \
    && ln -s /opt/aidlc/venv/bin/semgrep /usr/local/bin/semgrep

ARG GITLEAKS_VERSION=8.30.1
COPY runtime/local-ci/install-gitleaks.mjs /opt/aidlc/install-gitleaks.mjs
RUN node /opt/aidlc/install-gitleaks.mjs "$GITLEAKS_VERSION" \
    && rm /opt/aidlc/install-gitleaks.mjs

RUN mkdir -p /opt/aidlc/npm-cache /opt/aidlc/empty-ignore /opt/aidlc/semgrep-rules
WORKDIR /opt/aidlc/cache-seed
COPY package.json package-lock.json ./
RUN npm ci --cache=/opt/aidlc/npm-cache --ignore-scripts --no-audit --no-fund \
    && rm -rf node_modules /opt/aidlc/cache-seed \
    && chmod -R a+rX /opt/aidlc/npm-cache

COPY runtime/local-ci/gitleaks.toml /opt/aidlc/gitleaks.toml
COPY runtime/local-ci/semgrep-rules/ /opt/aidlc/semgrep-rules/
COPY runtime/local-ci/runtime-manifest.json /opt/aidlc/runtime-manifest.json
COPY runtime/local-ci/empty-ignore/.keep /opt/aidlc/empty-ignore/.keep
RUN chmod 0755 /usr/local/bin/gitleaks /usr/local/bin/semgrep \
    && chown -R 1000:1000 /opt/aidlc \
    && node -e "if (!process.versions.node.startsWith('24.')) process.exit(1)" \
    && python3 -c "import sys; assert sys.version_info.major == 3" \
    && gitleaks version \
    && semgrep --version

WORKDIR /workspace
USER 1000:1000
CMD ["node", "--version"]
