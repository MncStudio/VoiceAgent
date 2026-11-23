FROM python:3.10-slim-bookworm
WORKDIR /app
COPY linux-wheels /wheels
RUN pip install --no-cache-dir --no-index --find-links=/wheels sherpa-onnx==2.0.1 numpy==1.26.4 scipy==1.15.3
COPY server.py .
EXPOSE 50012
USER 65534:65534
CMD ["python", "-u", "server.py"]
