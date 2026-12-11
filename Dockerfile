FROM python:3.12-slim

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
    MPLCONFIGDIR=/tmp/matplotlib

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libchromaprint-tools libsndfile1 git \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Install CPU-only PyTorch & all-in-one-infer (pure-PyTorch AI Music Structure, Beats & Downbeats)
RUN pip install --no-cache-dir torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cpu \
    && (pip install --no-cache-dir all-in-one-infer || pip install --no-cache-dir "all-in-one-infer @ git+https://github.com/openmirlab/all-in-one-infer.git")

ENV HOME=/config/ai_models

COPY app ./app

RUN mkdir -p /config /config/ai_models /music /downloads /app/demix /app/spec /tmp/deckarr_ai \
    && chmod -R 777 /config/ai_models /app/demix /app/spec /tmp/deckarr_ai

EXPOSE 8687

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8687/health')" || exit 1

CMD ["python", "-m", "app"]
