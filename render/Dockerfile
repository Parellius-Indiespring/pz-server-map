# pzmap2dzi save-game renderer. Python 3.11: pzmap2dzi's main.py imports
# distutils, which 3.12 removed.
FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends rsync \
    && rm -rf /var/lib/apt/lists/*
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY vendor/pzmap2dzi /opt/pzmap2dzi
# pynput (stop/resume hotkey) needs a desktop and is optional upstream; skip it.
# lark: needed by pzdataspec, the save-format parser main.py downloads at render time.
RUN grep -v -E '^(pynput|backports)' /opt/pzmap2dzi/requirements.txt > /tmp/req.txt \
    && printf '\nlark\n' >> /tmp/req.txt \
    && pip install --no-cache-dir -r /tmp/req.txt && rm /tmp/req.txt
COPY render/conf.yaml /opt/pzmap2dzi/conf/conf.yaml
COPY render/run-save-render.sh /usr/local/bin/run-save-render
COPY render/render-map.sh /usr/local/bin/render-map
# 42.23 saves use a different sprite-ID numbering than pzdataspec expects.
COPY render/b42_sprite_fix.py /opt/b42_sprite_fix.py
WORKDIR /opt/pzmap2dzi
USER 1000:1000
ENTRYPOINT ["run-save-render"]
