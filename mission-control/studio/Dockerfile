# Mission Control Studio: songs (ACE-Step in ComfyUI, on the graphics card), stems (Hybrid
# Demucs: on the graphics card through ComfyUI's Mission Control stems node, or here on the
# CPU), practice tracks, karaoke, sheet music (basic-pitch + MuseScore 3) and DAW exports.
# Built once with internet: about 2 GB of packages and the Demucs weights.
FROM python:3.12-slim

# ffmpeg: decoding, mixing, encoding, video · rubberband: speed and key · MuseScore 3: MIDI to PDF
# Inkscape + Inter: title cards, slides and thumbnails for the video workflows
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg rubberband-cli musescore3 inkscape fonts-inter fonts-dejavu-core libsndfile1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# CPU builds of PyTorch (the graphics card is used through ComfyUI on Windows, not from here)
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu "torch>=2.4,<3" "torchaudio>=2.4,<3"
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && pip install --no-cache-dir --no-deps "basic-pitch==0.4.0"

# The Demucs weights (about 320 MB), downloaded now while the build has internet
ENV TORCH_HOME=/models/torch
RUN python -c "import torchaudio; torchaudio.pipelines.HDEMUCS_HIGH_MUSDB_PLUS.get_model(); print('Demucs ready')"

# pypdf: text from PDFs for audiobooks (its own layer, so adding it keeps the cached ones above)
RUN pip install --no-cache-dir "pypdf>=4,<6"

# yt-dlp: captions and short stretches of YouTube videos for marketing packs. It needs a
# JavaScript runtime (deno). YouTube changes often: if it stops working, rebuild without the
# cache for this layer (raise the number)
RUN echo 1 && pip install --no-cache-dir "yt-dlp[default]" deno

COPY server.py ./
COPY mcstudio ./mcstudio
COPY tests ./tests
RUN useradd -u 1000 -m mcstudio && chown -R mcstudio /models
# Starts as root only to give the data folder (created by Docker) to the studio user, then
# drops to that user (server.py, drop_root)
# NUMBA_CACHE_DIR: librosa compiles with numba, which caches in site-packages unless told
# otherwise, and the studio user can't write there ("cannot cache function ... no locator")
ENV DENO_DIR=/tmp/deno PORT=3050 PYTHONUNBUFFERED=1 NUMBA_CACHE_DIR=/tmp/numba-cache QT_QPA_PLATFORM=offscreen STUDIO_DATA=/data STUDIO_UID=1000
EXPOSE 3050
CMD ["python", "server.py"]
