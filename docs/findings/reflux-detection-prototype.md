# Cunea reflux and spit-up cue prototype

The prototype evaluates recorded clips. Its only alert message is **“Possible reflux or spit-up cue. Check live view.”** It has no diagnostic role, and the evaluator does not deliver live notifications. Alert confidence describes agreement or repetition among cues. It does not estimate the probability of reflux.

## What the camera and microphone can observe

| Input | Candidate observations | Blind spots and common confounders |
| --- | --- | --- |
| Overhead 2560×1440 crib camera | A sufficiently large new milky patch near a visible mouth, cheek, or sheet. A pronounced arch or strained mouth and neck posture. Repeated samples can show that a posture is present at two times. | The face may occupy only a small part of the image. Angle, compression, motion blur, darkness, IR glare, patterned bedding, shadows, pacifiers, blankets, and face turns can hide or imitate cues. Still frames cannot resolve a brief gag or establish that an arch was continuous. |
| Mono nursery microphone | Repeated short, sharp bursts and a sudden sustained, voiced sound above the room's background level. | Mono audio cannot locate the source or reliably distinguish an infant from a caregiver, sibling, or speaker. Hiccups, ordinary coughing or crying, pacifier clicks, toys, variable white noise, gain changes, and alarms can overlap these patterns. The signal features cannot establish whether a cough was wet. |

Silent reflux with no visible residue, observable posture change, or sound leaves no signal for this setup. An overhead image cannot show movement inside the esophagus. Visible regurgitation, crying, and back arching are nonspecific even when a person can see them clearly. [NASPGHAN–ESPGHAN pediatric reflux guideline](https://pmc.ncbi.nlm.nih.gov/articles/PMC5958910/)

## Detection and false alerts

- **Video** samples source-resolution JPEGs every 2 seconds by default. The prompt compares the current sample with a frame from 10–30 seconds earlier when available, preferring an age near 20 seconds. It looks for a new milky patch when the earlier image provides a usable comparison and asks for `unclear` when the relevant view is inadequate. A single-frame reading can still describe visible residue. It cannot date its appearance. The comparison happens in Ollama's native `/api/chat` with `think: false`. [Ollama chat API](https://docs.ollama.com/api/chat)
- **Audio** analyzes 20 ms frames of 16 kHz signed 16-bit mono PCM. After 1 second of calibration, a smoothed 5-second rolling median estimates background RMS in dBFS. Two distinct 100–600 ms pulses within 6 seconds can form one cough or gag cue. The detector requires a rapid rise and fall and uses zero crossings and relative high-frequency energy to screen pulses. A sudden, mostly tonal episode sustained more than 10 dB above the floor for at least 2 seconds can form a cry cue. The floor can rise during a long loud episode, and a loud calibration segment can reduce sensitivity to later sounds.
- **Fusion** uses a 15-second window for both correlation and repeated evidence. Correlated audio and video or two consecutive visible spit-up readings can emit high confidence. Two consecutive distress-posture readings or two distinct cough or gag clusters can emit medium confidence. An ordinary, unclear, or low-confidence visual sample breaks the visual streak. The 60-second cooldown applies to both alert levels. These are engineering thresholds to tune with data.

The baseline can reject a pale mark already present on the sheet. The adaptive floor can reject a steady white-noise machine even when its absolute volume is high. Correlation can reject an isolated sound or ambiguous pose by requiring a second observation. False-alert reduction is a hypothesis. Common causes such as an ordinary cry with body movement can fool both streams, and the repeat rules can still alert on persistent confounders. The 15-second window also permits unrelated cues to coincide. Correlation and persistence can miss short or single-modality events.

## What was verified

- The 12-second `fixtures/staged-roll.mp4` contains video only. The simulated CLI sampled six frames, recorded zero acoustic cues and zero alerts, and reported the unavailable noise floor. Its visual responses are scripted `none`, so this run verifies the video-only path.
- On the same doll clip, local `qwen3-vl:8b` returned `none` at 0 and 10 seconds. The second call included the first frame as its baseline. The calls took 10.6 and 7.0 seconds on this run. At those timings, a sequential analyzer would fall behind a 2-second live sampling cadence. The fixture exercises the native Ollama call and baseline input but provides no positive reflux cue examples.
- Seeded PCM tests exercised stationary white noise and a large noise step, isolated clicks and hiccup-like pulses, repeated cough-like pulses, a sustained tonal cry, and audio discontinuity. In a separate in-memory FFmpeg check, synthetic audio started at 900 ms. The CLI placed the cry onset at 2300 ms and the confirmation at 4300 ms, in order between the 4000 ms and 6000 ms video samples.
- Fusion tests cover both modality orders, repeat rules, streak resets, correlation expiry, and cooldown. The CLI reports per-sample inference time, total offline runtime, and clip-time span from the first supporting evidence to each alert. Real-world sensitivity, false alerts per hour, and live delivery latency remain unmeasured.

## Staged validation before live alerts

1. **Make labeled recordings with a doll and an empty crib.** Use measured milk-like wet spots on spare bedding near doll face positions and angle the doll for staged posture changes. Include pre-existing spots, dry lookalikes, normal rolls and stretches, shadows, pacifiers, covered regions, and empty frames. Record daylight, dim light, and IR at the intended mounting angle and 2560×1440 settings. Use adult reenactments and permissioned, pre-existing nursery recordings for realistic cough, gag, cry, and hiccup audio. Never induce reflux, gagging, or distress in an infant for a test.
2. **Vary timing and signal quality.** Mix positives and negatives at several microphone levels and distances. Include steady and modulated white noise, its on/off transitions, ordinary crying with normal movement, audio-only and video-only events, offset tracks, and unrelated cues just inside and outside the correlation window. Label visible and audible cue onsets, ends, and unobservable intervals independently of the model. Keep longer negative clips for a false-alert rate.
3. **Measure on held-out recordings.** Compare current-frame-only vision, baseline-comparison vision, volume-only audio, adaptive-floor audio, and the full fusion rules on the same clips. Tune thresholds on a separate set split by recording session or room. Report per-cue recall, alert precision, false alerts per hour, misses, duplicates, and median and 95th-percentile latency from labeled onset. Break out daylight, IR, audio level, confidence, and missing modalities. Measure wall-clock model time and sampling backlog separately.
4. **Review failures and agree on acceptance limits before live delivery.** Inspect false alerts and misses by confounder. If staged results meet those limits, collect opt-in shadow-mode data with no notifications, then repeat the review. Keep footage local and use existing supervision practices throughout.

## Run the evaluator

Run from the `cunea` root with Node 24.12+ and FFmpeg's `ffmpeg` and `ffprobe` commands on `PATH`. For model runs, make `qwen3-vl:8b` available in a local Ollama instance. The default URL is `http://127.0.0.1:11434`. Set `VLM_BASE_URL` for a different loopback instance. With `--out`, use a new output path. Omit it to print the report.

```sh
node services/monitor/src/reflux-cli.ts --clip fixtures/staged-roll.mp4 --simulated
node services/monitor/src/reflux-cli.ts --clip fixtures/staged-roll.mp4 --model qwen3-vl:8b --sample-ms 10000
node services/monitor/src/reflux-cli.ts --clip /path/to/staged-reflux.mp4 --model qwen3-vl:8b --sample-ms 2000 --out /tmp/cunea-reflux-eval.md
```
