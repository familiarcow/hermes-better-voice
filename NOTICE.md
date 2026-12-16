# Third-party notices

Nothing below is bundled in this repository. `setup_runtime.py` installs the packages into plugin-owned virtualenvs
and downloads the models into the runtime directory (or, for faster-whisper, the Hugging Face cache) when you run it.

## Code

- `vendor/local_stt.py`: offline faster-whisper loader from the `smart-dictation` Hermes plugin
  (MIT, Copyright (c) 2026 metamindedu). Licence text: `vendor/LICENSE-smart-dictation`.
- sherpa-onnx (`sherpa-onnx`, `sherpa-onnx-core` packages): Apache License 2.0, Copyright Xiaomi Corporation and the
  k2-fsa / Next-gen Kaldi contributors. https://github.com/k2-fsa/sherpa-onnx
- mlx-whisper: MIT, Copyright © 2023 Apple Inc. (part of `ml-explore/mlx-examples`). MLX (`mlx`, `mlx-metal`):
  MIT, Copyright © 2023 Apple Inc. https://github.com/ml-explore/mlx
- Moonshine (`moonshine-voice` package): MIT, Copyright Moonshine AI. https://github.com/moonshine-ai/moonshine
- faster-whisper (MIT, SYSTRAN) and CTranslate2 (MIT, OpenNMT), used from the Hermes environment.

## Models

- **NVIDIA NeMo FastConformer streaming transducer (English, 80 ms)**, used for the live preview via the sherpa-onnx
  export `sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8`
  (https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models). Licensed under
  **Creative Commons Attribution 4.0 International (CC-BY-4.0)**, https://creativecommons.org/licenses/by/4.0/.
  Attribution: model by NVIDIA Corporation (NeMo `stt_en_fastconformer_hybrid_large_streaming_80ms`,
  https://catalog.ngc.nvidia.com/orgs/nvidia/teams/nemo/models/stt_en_fastconformer_hybrid_large_streaming_80ms);
  transducer branch exported to ONNX and quantized to int8 by the sherpa-onnx project
  (`scripts/nemo/fast-conformer-hybrid-transducer-ctc`). Better Voice uses the converted files unmodified.
- **Whisper large-v3-turbo** (OpenAI, MIT): via `mlx-community/whisper-large-v3-turbo` (MLX conversion; also
  `mlx-community/whisper-large-v3-turbo-q4`) for mlx-whisper, and `mobiuslabsgmbh/faster-whisper-large-v3-turbo`
  (CTranslate2 conversion) for faster-whisper.
- Moonshine English streaming models: MIT, Copyright Moonshine AI. (Only Moonshine's non-English legacy models are
  non-commercial; this plugin uses English streaming models only.)
