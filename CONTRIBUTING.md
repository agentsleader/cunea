# Contributing to Cunea

Thank you for your interest in contributing to **Cunea**!

## Development Setup

Requirements:
- Node.js `24.12+`
- FFmpeg (`ffmpeg` and `ffprobe`) on `PATH`

```sh
npm install
npm run typecheck
npm test
```

## Guidelines

1. **Keep tests deterministic and offline** — unit and integration tests must run on loopback / synthetic fixtures without touching real LAN cameras or external network services.
2. **Preserve privacy and security boundaries** — Cunea is local-first by design:
   - Never log or serialize camera passwords, API keys, RTSP credentials, or guest tokens.
   - Maintain loopback / private-LAN SSRF checks and `0600`/`0700` permissions on local state files.
   - Keep external network calls opt-in and explicitly documented.
3. **Keep shared contracts additive** — breaking changes to `packages/shared/` or HTTP/SSE payloads should be discussed in an issue first.
4. **No personal or device identifiers** — do not commit real camera IPs, MAC addresses, SSIDs, local home paths, or personal media.
5. **Use Conventional Commits** — commit messages and pull request titles must follow [Conventional Commits](https://www.conventionalcommits.org/) (for example: `feat: ...`, `fix(audio): ...`, `docs: ...`, `refactor: ...`, `test: ...`, `ci: ...`, `chore: ...`).

## Contributor License Agreement (CLA)

Cunea is licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**, and the project maintainers may also offer Cunea under separate commercial licenses.

By submitting a pull request or other contribution to this repository, you certify that:

1. You have the legal right to submit the contribution (either as original work or with permission from your employer / rights holder).
2. You grant the Cunea project maintainers a perpetual, worldwide, non-exclusive, royalty-free, irrevocable copyright and patent license to use, reproduce, modify, display, perform, sublicense, and distribute your contribution and derivative works under both **AGPL-3.0-only** and any other open-source or commercial license offered by the maintainers.
3. You retain ownership of your original copyright and may use your own contribution however you wish.

If you do not wish to grant these rights, please do not submit a pull request.
