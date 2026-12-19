FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV SOURCE_DATE_EPOCH=1765065600
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8

# Install upstream Thingino Buildroot prerequisites (matching scripts/dep_check.sh).
RUN apt-get update && apt-get install -y --no-install-recommends \
    autoconf \
    bc \
    bison \
    build-essential \
    ca-certificates \
    ccache \
    cmake \
    cpio \
    curl \
    dialog \
    file \
    flex \
    gawk \
    git \
    libcrypt-dev \
    libgmp-dev \
    libncurses-dev \
    libusb-1.0-0-dev \
    m4 \
    make \
    mtools \
    nodejs \
    npm \
    parted \
    patch \
    perl \
    python3 \
    python3-gmpy2 \
    python3-jsonschema \
    ripgrep \
    rsync \
    shfmt \
    swig \
    u-boot-tools \
    unzip \
    vim-tiny \
    wget \
    whiptail \
    && rm -rf /var/lib/apt/lists/*

# Buildroot refuses to run safely as root; build under a dedicated non-root user.
RUN useradd -m -d /opt/builder -s /bin/bash builder \
    && mkdir -p /work \
    && chown -R builder:builder /work /opt/builder

USER builder
WORKDIR /work

CMD ["make", "help"]
