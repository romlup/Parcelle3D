#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 est requis."
  exit 1
fi

if [ ! -d ".venv" ]; then
  echo "Création de l'environnement virtuel .venv..."
  python3 -m venv .venv
  .venv/bin/pip install --upgrade pip --quiet
  .venv/bin/pip install -r requirements.txt
fi

PORT="${PORT:-8000}"
echo "Parcelle3D lancé sur http://127.0.0.1:${PORT}"
.venv/bin/python -m uvicorn server:app --host 127.0.0.1 --port "${PORT}"
