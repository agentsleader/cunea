# Thingino button pairing

Stock Thingino supports one-time pairing with the admin password in Cunea. To pair from the Wyze Cam v4 SETUP button, install this optional add-on from the repo root using your camera’s root SSH access. SSH keys work for installation.

```sh
./camera/cunea-pairing/install.sh root@camera.local
```

Hold SETUP for two seconds, then release at the second chime. Read `GET /api/camera/pair?id=<camera-id>` for the claim status. Claim the camera with `POST` to the same route and a JSON body of `{"mode":"button"}`. Send the `X-Cunea-Client: 1` header and `Content-Type: application/json`. The camera allows one claim in the next 30 seconds. Release before five seconds to avoid Thingino’s existing Wi-Fi reset action.

During that window, the first requester on a private IPv4 LAN can claim the camera’s admin API key. Use a trusted LAN without port forwarding to the camera. Select HTTPS in Cunea with a trusted camera certificate to protect the handoff and later requests in transit.

Cunea saves the key in `~/.cunea/camera-secrets.json` with mode `0600`. **Unpair** removes Cunea’s saved copy. To revoke access for every client using the key, delete or regenerate it in Thingino’s web UI.

```sh
./camera/cunea-pairing/uninstall.sh root@camera.local
```

Installation can be repeated and keeps the first button configuration backup at `/etc/thingino-button.conf.cunea-pair.bak`. Uninstall removes the pairing action and leaves the camera API key available to existing clients.
