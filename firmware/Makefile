# Cunea Slim-Thingino Reproducible Firmware Build System
#
# Builds a clean, hardened, zero-watermark Thingino image for Wyze Cam v4
# variants from a pinned upstream commit without maintaining a full fork.

include UPSTREAM_PIN

SHELL := /bin/sh
FIRMWARE_DIR := $(CURDIR)
BOARD ?= $(DEFAULT_BOARD)
HOST ?= camera.local
BUILD_ROOT ?= $(FIRMWARE_DIR)/.build
UPSTREAM_DIR ?= $(BUILD_ROOT)/thingino-firmware
USER_STAGE_DIR ?= $(BUILD_ROOT)/user-stage
BR2_DL_DIR ?= $(BUILD_ROOT)/dl
OUT_DIR ?= $(FIRMWARE_DIR)/out
DOCKER_IMAGE ?= cunea-slim-thingino-builder:ubuntu24.04
SOURCE_DATE_EPOCH ?= 1765065600
HOST_UID := $(shell id -u)
HOST_GID := $(shell id -g)
BUILDER_UID ?= $(if $(filter 0,$(HOST_UID)),1001,$(HOST_UID))
BUILDER_GID ?= $(if $(filter 0,$(HOST_GID)),1001,$(HOST_GID))

export SOURCE_DATE_EPOCH

.PHONY: help fetch-upstream verify-overlay build docker-image docker-build convert-camera clean

help:
	@printf 'Cunea Slim-Thingino targets:\n'
	@printf '  make verify-overlay                        Lint scripts, Kconfig fragment, and UPSTREAM_PIN\n'
	@printf '  make fetch-upstream                        Clone & checkout pinned upstream (%s)\n' "$(UPSTREAM_COMMIT)"
	@printf '  make BOARD=<board> build                   Build Slim-Thingino firmware on Linux host\n'
	@printf '  make BOARD=<board> docker-build            Build Slim-Thingino firmware in Ubuntu 24.04 container\n'
	@printf '  make HOST=camera.local convert-camera      Convert an existing Thingino camera over SSH\n'
	@printf '  make clean                                 Remove staged build artifacts (.build/ and out/)\n'
	@printf '\nSupported boards: %s\n' "$(SUPPORTED_BOARDS)"

verify-overlay:
	@set -eu; \
	printf '==> Checking UPSTREAM_PIN...\n'; \
	case "$(UPSTREAM_COMMIT)" in \
		''|*[!0-9a-fA-F]*) printf 'ERROR: UPSTREAM_COMMIT must be hex: %s\n' "$(UPSTREAM_COMMIT)" >&2; exit 1 ;; \
	esac; \
	len=$$(printf '%s' "$(UPSTREAM_COMMIT)" | wc -c | tr -d ' '); \
	[ "$$len" -ge 7 ] && [ "$$len" -le 40 ] || { printf 'ERROR: UPSTREAM_COMMIT length invalid (%s)\n' "$$len" >&2; exit 1; }; \
	printf '==> Checking POSIX shell syntax (sh -n)...\n'; \
	for script in \
		board/cunea/post-build.sh \
		rootfs-overlay/var/www/x/cunea-pair.cgi \
		rootfs-overlay/var/www/x/cunea-p2p.cgi \
		rootfs-overlay/var/www/x/cunea-ota.cgi \
		rootfs-overlay/usr/sbin/cunea-pair-button \
		rootfs-overlay/usr/sbin/cunea-p2p-agent.sh \
		rootfs-overlay/etc/init.d/S96cunea-p2p \
		rootfs-overlay/etc/init.d/S97cunea-firstboot \
		scripts/convert-camera.sh \
		scripts/make-firstboot-env.sh; do \
		sh -n "$$script"; \
		[ -x "$$script" ] || { printf 'ERROR: Not executable: %s\n' "$$script" >&2; exit 1; }; \
	done; \
	printf '==> Checking Kconfig fragment syntax...\n'; \
	awk ' \
		/^[[:space:]]*$$/ { next } \
		/^# BR2_[A-Z0-9_]+ is not set$$/ { next } \
		/^#/ { next } \
		/^BR2_[A-Z0-9_]+=(y|n|[0-9]+|".*")$$/ { next } \
		{ printf("ERROR: Invalid Kconfig line %d: %s\n", NR, $$0) > "/dev/stderr"; exit 1 } \
	' configs/slim-cunea.fragment; \
	printf '==> Checking BusyBox init script compatibility (no start-stop-daemon --long-opts)...\n'; \
	for init in rootfs-overlay/etc/init.d/S*; do \
		if grep -qE 'start-stop-daemon.*--(start|stop|background|make-pidfile|pidfile|exec|quiet)' "$$init"; then \
			printf 'ERROR: BusyBox long option in %s\n' "$$init" >&2; exit 1; \
		fi; \
	done; \
	printf '==> Checking Post-Quantum firmware signing script and pinned root public key...\n'; \
	node --check scripts/pqc-sign.mjs; \
	[ -f keys/cunea-release-root.pub.json ] || { printf 'ERROR: Missing keys/cunea-release-root.pub.json\n' >&2; exit 1; }; \
	[ -f rootfs-overlay/etc/cunea-ota-root.pub.json ] || { printf 'ERROR: Missing rootfs-overlay/etc/cunea-ota-root.pub.json\n' >&2; exit 1; }; \
	cmp -s keys/cunea-release-root.pub.json rootfs-overlay/etc/cunea-ota-root.pub.json || { printf 'ERROR: Pinned PQ root key mismatch between keys/cunea-release-root.pub.json and rootfs-overlay/etc/cunea-ota-root.pub.json\n' >&2; exit 1; }; \
	printf 'Overlay verification passed.\n'

fetch-upstream:
	@set -eu; \
	mkdir -p "$(BUILD_ROOT)"; \
	if [ ! -d "$(UPSTREAM_DIR)/.git" ]; then \
		git clone --no-checkout "$(UPSTREAM_REPO)" "$(UPSTREAM_DIR)"; \
	fi; \
	git -C "$(UPSTREAM_DIR)" fetch --tags origin; \
	git -C "$(UPSTREAM_DIR)" checkout --force "$(UPSTREAM_COMMIT)"; \
	git -C "$(UPSTREAM_DIR)" submodule update --init --recursive --depth 1 \
		|| git -C "$(UPSTREAM_DIR)" submodule update --init --recursive; \
	actual=$$(git -C "$(UPSTREAM_DIR)" rev-parse --short=7 HEAD); \
	case "$$actual" in \
		$(UPSTREAM_COMMIT)*) ;; \
		*) printf 'ERROR: Expected commit %s, got %s\n' "$(UPSTREAM_COMMIT)" "$$actual" >&2; exit 1 ;; \
	esac; \
	printf 'Upstream thingino-firmware pinned at %s.\n' "$$actual"

build: verify-overlay fetch-upstream
	@set -eu; \
	supported=0; \
	for b in $(SUPPORTED_BOARDS); do \
		if [ "$$b" = "$(BOARD)" ]; then supported=1; fi; \
	done; \
	[ "$$supported" -eq 1 ] || { printf 'ERROR: Unsupported BOARD=%s (supported: %s)\n' "$(BOARD)" "$(SUPPORTED_BOARDS)" >&2; exit 2; }; \
	rm -rf "$(USER_STAGE_DIR)"; \
	mkdir -p "$(USER_STAGE_DIR)/common" "$(BR2_DL_DIR)" "$(BUILD_ROOT)/output/$(BOARD)" "$(OUT_DIR)"; \
	sed \
		-e 's|\$$(BR2_EXTERNAL_CUNEA_SLIM_THINGINO_PATH)|$(FIRMWARE_DIR)|g' \
		"$(FIRMWARE_DIR)/configs/slim-cunea.fragment" >"$(USER_STAGE_DIR)/common/local.fragment"; \
	TZ=UTC TERM=linux $(MAKE) -C "$(UPSTREAM_DIR)" \
		WORKFLOW=1 \
		CAMERA="$(BOARD)" \
		THINGINO_USER_DIR="$(USER_STAGE_DIR)" \
		THINGINO_OUTPUT_DIR="$(BUILD_ROOT)/output/$(BOARD)" \
		BR2_DL_DIR="$(BR2_DL_DIR)" \
		SOURCE_DATE_EPOCH="$(SOURCE_DATE_EPOCH)" \
		fast; \
	image="$(BUILD_ROOT)/output/$(BOARD)/images/thingino-$(BOARD).bin"; \
	if [ ! -f "$$image" ]; then \
		image=$$(find "$(BUILD_ROOT)/output" "$(UPSTREAM_DIR)/output" -type f -name "thingino-$(BOARD).bin" ! -name "*-update.bin" 2>/dev/null | head -n 1); \
	fi; \
	if [ -z "$$image" ] || [ ! -f "$$image" ]; then \
		printf 'ERROR: Firmware image thingino-%s.bin not found after build.\n' "$(BOARD)" >&2; \
		find "$(BUILD_ROOT)/output" "$(UPSTREAM_DIR)/output" -maxdepth 4 -name '*.bin' 2>/dev/null >&2 || true; \
		exit 1; \
	fi; \
	cp -f "$$image" "$(OUT_DIR)/cunea-slim-$(BOARD).bin"; \
	printf 'Built firmware image: %s\n' "$(OUT_DIR)/cunea-slim-$(BOARD).bin"

docker-image:
	docker build \
		--build-arg BUILDER_UID="$(BUILDER_UID)" \
		--build-arg BUILDER_GID="$(BUILDER_GID)" \
		-t "$(DOCKER_IMAGE)" \
		-f "$(FIRMWARE_DIR)/Dockerfile" \
		"$(FIRMWARE_DIR)"

docker-build: verify-overlay docker-image
	@mkdir -p "$(BUILD_ROOT)" "$(OUT_DIR)"
	docker run --rm \
		--user "$(BUILDER_UID):$(BUILDER_GID)" \
		-e HOME=/tmp/builder \
		-e USER=builder \
		-e LOGNAME=builder \
		-e BOARD="$(BOARD)" \
		-e SOURCE_DATE_EPOCH="$(SOURCE_DATE_EPOCH)" \
		-v "$(FIRMWARE_DIR):/work" \
		-w /work \
		"$(DOCKER_IMAGE)" \
		sh -c 'mkdir -p "$$HOME" && exec make BOARD="$(BOARD)" build'

convert-camera: verify-overlay
	./scripts/convert-camera.sh "$(HOST)"

clean:
	rm -rf "$(BUILD_ROOT)" "$(OUT_DIR)"
