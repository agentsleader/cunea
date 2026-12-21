FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV SOURCE_DATE_EPOCH=1765065600
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8
ENV TZ=UTC
ENV TERM=linux
ENV FORCE_UNSAFE_CONFIGURE=1

# Install upstream Thingino Buildroot prerequisites (matching scripts/dep_check.sh
# and upstream firmware-master.yaml CI build dependencies).
RUN apt-get update && apt-get install -y --no-install-recommends \
    autoconf \
    bc \
    bison \
    build-essential \
    bzip2 \
    ca-certificates \
    ccache \
    cmake \
    cpio \
    curl \
    dialog \
    dosfstools \
    file \
    flex \
    gawk \
    git \
    jq \
    libcrypt-dev \
    libgmp-dev \
    libncurses-dev \
    libssl-dev \
    libusb-1.0-0-dev \
    lzop \
    m4 \
    make \
    mtools \
    nano \
    nodejs \
    npm \
    p7zip-full \
    parted \
    patch \
    perl \
    procps \
    python3 \
    python3-dev \
    python3-gmpy2 \
    python3-jsonschema \
    python3-setuptools \
    ripgrep \
    rsync \
    shfmt \
    swig \
    tzdata \
    u-boot-tools \
    unzip \
    vim-tiny \
    wget \
    whiptail \
    xxd \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Buildroot refuses to run safely as root. On ubuntu:24.04 UID 1000 is already
# occupied by the default 'ubuntu' user, while GitHub runners check out as 1001.
# Accept BUILDER_UID/BUILDER_GID to match the host workspace owner cleanly.
ARG BUILDER_UID=1001
ARG BUILDER_GID=1001

RUN set -eux; \
    if existing_user=$(getent passwd "${BUILDER_UID}" | cut -d: -f1) && [ -n "${existing_user}" ]; then \
        userdel -r "${existing_user}" 2>/dev/null || userdel "${existing_user}"; \
    fi; \
    if existing_group=$(getent group "${BUILDER_GID}" | cut -d: -f1) && [ -n "${existing_group}" ]; then \
        group_name="${existing_group}"; \
    else \
        groupadd -g "${BUILDER_GID}" builder; \
        group_name="builder"; \
    fi; \
    useradd -m -u "${BUILDER_UID}" -g "${group_name}" -d /opt/builder -s /bin/bash builder; \
    mkdir -p /work /tmp/builder; \
    chmod 1777 /tmp; \
    chown -R "${BUILDER_UID}:${BUILDER_GID}" /work /opt/builder /tmp/builder; \
    git config --system --add safe.directory '*'

USER builder
WORKDIR /work

CMD ["make", "help"]
