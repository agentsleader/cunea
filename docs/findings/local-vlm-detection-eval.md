# Local VLM Detection Evaluation (Milestone 1 — Test #2 Baseline)

- **Date:** 2026-12-09
- **Hardware:** Apple M4 Max (36 GB unified RAM), Ollama `0.40.21` (`100% GPU` Metal via `llamacpp`)
- **Codebase:** `../..` (`services/monitor/src/detectors.ts`, `fixtures/staged-roll.mp4`, `fixtures/staged-roll.labels.json`)

---

## Executive Summary

1. **Critical prompting discovery (label-inversion bug):** Asking VLMs directly to output `Back` vs. `Tummy` on overhead crib footage caused **both `gemma3:4b` and `qwen3-vl:8b` to misclassify `Tummy` as `Back`**. Visually, an overhead camera sees the baby's *back* when the baby is lying on its *tummy*, causing lexical collision.
   - **Fix (applied in `../../services/monitor/src/detectors.ts`):** Ask the VLM which surface faces **UP toward the camera** (`front`, `side`, `back`, `unclear`) and map deterministically in code (`front → Back`, `side → Side`, `back → Tummy`, `unclear → Can’t tell`).
2. **Model selection:**
   - **`qwen3-vl:8b` (Winner — local baseline):** **4/4 (100%)** across `Back`, `Side`, `Tummy`, and blank/empty frames (at both 768px and 384px). Passed full end-to-end Milestone 1 Test #2 on `staged-roll.mp4` (`Back → Side → Tummy`, **0 missed rolls, 0 false alerts, 0 duplicates**, `9.19 s` warm service latency with `TUMMY_READINGS=2`).
   - **`gemma3:4b` (Disqualified):** Too brittle — collapsed to `Back` on the original prompt, hallucinated `front` under JSON mode, and emitted `{"facing_camera": "back"}` (= false tummy alert!) even after writing *"The crib is empty/blocked"* on a blank frame.
   - **`qwen2.5vl:7b` & `qwen3-vl:2b`:** Failed to load on Homebrew Ollama `0.40.21` (`unknown model architecture: 'qwen25vl'` and `missing key qwen3vl.rope.dimension_sections`).

---

## 1. Per-Frame Model & Prompt Comparison

Test frames extracted from `../../fixtures/staged-roll.mp4` (overhead IR doll: `f02.jpg` = Back, `f06.jpg` = Side, `f10.jpg` = Tummy) plus a synthetic blank gray frame (`empty.jpg` = Can't tell):

| Model | Prompt Strategy | Back (2s) | Side (6s) | Tummy (10s) | Blank/Empty | Score | Avg Warm Latency |
|---|---|---|---|---|---|---|---|
| `gemma3:4b` | Original (`Back/Side/Tummy/Can’t tell`) | Back ✅ | Back ❌ | Back ❌ | — | 1/3 | ~1.3s |
| `gemma3:4b` | Explicit supine/prone definitions | Back ✅ | Side ✅ | Back ❌ | — | 2/3 | ~1.3s |
| `gemma3:4b` | Surface-facing (`front/side/back/unclear`, 1-word, 384px) | front ✅ | back ❌ | back ✅ | back ❌ | 2/4 | ~2.0s |
| `gemma3:4b` | Surface-facing + 1-sentence desc | front ✅ | side ✅ | back ✅ | back ❌ *(false tummy!)* | 3/4 | ~1.3s |
| `qwen3-vl:8b` | Original (`Back/Side/Tummy/Can’t tell`) | Back ✅ | Side ✅ | Back ❌ | Can’t tell ✅ | 3/4 | ~5.0s |
| `qwen3-vl:8b` | Explicit supine/prone definitions | Back ✅ | Side ✅ | Back ❌ | Can’t tell ✅ | 3/4 | ~5.5s |
| **`qwen3-vl:8b`** | **Surface-facing (`front/side/back/unclear`)** | **front → Back ✅** | **side → Side ✅** | **back → Tummy ✅** | **unclear → Can’t tell ✅** | **4/4** | **~3.8s–4.5s** |

---

## 2. End-to-End Cunea Monitor Runs (`fixtures/staged-roll.mp4`)

Clip ground truth (`staged-roll.labels.json`): `Back` (0–4s), `Side` (4–8s), `Tummy` roll window `onsetMs: 8000` to `endMs: 12000`. Default confirmation hysteresis: `TUMMY_READINGS=2`, `BACK_READINGS=2`.

| Run | Model | Observed Progression | Events | Missed | False | Duplicates | Service Latency |
|---|---|---|---|---|---|---|---|
| Baseline (pre-fix) | `gemma3:4b` | `Back (0.0s)` only | 0 | 1 | 0 | 0 | — |
| Post-fix (cold load) | `qwen3-vl:8b` | `Back (0.0s) → Tummy (10.5s, 11.5s)` | 1 (`11.5s`) | **0** | **0** | **0** | `11.40 s` *(includes cold model load)* |
| **Post-fix (warm)** | **`qwen3-vl:8b`** | **`Back (0.0s) → Side (6.0s) → Tummy (10.0s, 11.5s)`** | **1 (`11.5s`)** | **0** | **0** | **0** | **`9.19 s`** *(~4–5s/frame × 2 confirmations)* |

---

## 3. Operational Takeaways & Next Evaluation Needed

- **Latency tradeoff:** `qwen3-vl:8b` averages ~4–5s per frame via Ollama `/v1/chat/completions` (Qwen3-VL's internal thinking runs unless disabled via Ollama's native `think: false`, where `prompt_eval` alone is ~3.8s). That yields ~9s detection latency with 2-frame confirmation — completely workable for live crib monitoring, though faster inference (e.g., Span-03 streaming API or a faster non-thinking MLX VLM) will bring latency closer to 1–2s.
- **Remaining Test #2 scenes to capture with a real practice doll (once camera is positioned):**
  - Complete rolls (daylight & IR night mode)
  - Partial rolls (stops on side, returns to back)
  - **Head turns while supine** (critical false-alert test for our surface-facing prompt!)
  - Empty crib (real crib sheet/slats, not synthetic solid gray)
  - Blocked view (blanket/hand/rail occlusion)
