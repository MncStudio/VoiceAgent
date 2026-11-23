FROM jiashidun/cosyvoice3-api:2026.11.11-stream
COPY wheels/ /tmp/wheels/
RUN pip install --no-cache-dir --no-index --find-links=/tmp/wheels     'vllm==0.9.0' 'transformers==4.51.3' 'numpy==1.26.4' && rm -rf /tmp/wheels
COPY patch_runtime.py model-edits.json llm-edits.json /tmp/runtime-patch/
RUN python /tmp/runtime-patch/patch_runtime.py
COPY server_offline.py /opt/CosyVoice/runtime/python/fastapi/server_offline.py
ENV VLLM_USE_V1=0
