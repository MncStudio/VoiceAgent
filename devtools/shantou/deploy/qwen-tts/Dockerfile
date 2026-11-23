FROM jiashidun/cosyvoice3-api:2026.11.13-vllm-stage
COPY wheels /tmp/qwen-wheels
RUN pip install --no-index --no-deps /tmp/qwen-wheels/*.whl
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 OMP_NUM_THREADS=4 TOKENIZERS_PARALLELISM=false
WORKDIR /work
ENTRYPOINT ["python"]
