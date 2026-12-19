FROM python:3.12-slim

RUN pip install --no-cache-dir hermes-agent==0.19.0 pandas==3.1.2

WORKDIR /app
COPY bridge.py /app/bridge.py
COPY skills /opt/hermes-image/skills

EXPOSE 8080
CMD ["python", "/app/bridge.py"]
