# Cunea Slim-Thingino Buildroot External Tree
#
# Usage with Buildroot multi-external support:
#   BR2_EXTERNAL="<path-to-thingino-firmware>:<path-to-cunea-firmware>"

CUNEA_SLIM_THINGINO_DIR := $(BR2_EXTERNAL_CUNEA_SLIM_THINGINO_PATH)

ifneq ($(CUNEA_SLIM_THINGINO_DIR),)
include $(sort $(wildcard $(CUNEA_SLIM_THINGINO_DIR)/package/*/*.mk))
endif
