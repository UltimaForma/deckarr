FROM python:3.12-slim

# Optional CUDA support: pass --build-arg PYTORCH_INDEX=https://download.pytorch.org/whl/cu124
# for NVIDIA GPUs (e.g. RTX 2060). Defaults to CPU-only so every server works out of the box.
ARG PYTORCH_INDEX=https://download.pytorch.org/whl/cpu

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    COMPILARR_HOST=0.0.0.0 \
    COMPILARR_PORT=8687 \
    COMPILARR_CONFIG_DIR=/config \
    COMPILARR_MUSIC_DIR=/music \
    COMPILARR_DOWNLOADS_DIR=/downloads \
    HF_HOME=/config/ai_models/hf \
    TORCH_HOME=/config/ai_models/torch \
    XDG_CACHE_HOME=/config/ai_models/cache \
    MPLCONFIGDIR=/tmp/matplotlib \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libchromaprint-tools libsndfile1 git \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Install PyTorch (CPU by default, or CUDA via --build-arg PYTORCH_INDEX=...) & all-in-one-infer
RUN pip install --no-cache-dir torch torchvision torchaudio --index-url ${PYTORCH_INDEX} \
    && (pip install --no-cache-dir all-in-one-infer || pip install --no-cache-dir "all-in-one-infer @ git+https://github.com/openmirlab/all-in-one-infer.git")

ENV HOME=/config/ai_models

COPY app ./app

RUN mkdir -p /config /config/ai_models /music /downloads /app/demix /app/spec /tmp/deckarr_ai \
    && chmod -R 777 /config/ai_models /app/demix /app/spec /tmp/deckarr_ai

EXPOSE 8687

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8687/health')" || exit 1

CMD ["python", "-m", "app"]
