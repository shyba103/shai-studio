#!/bin/bash
# Double-click to start Shai Studio on a Mac. No installation needed: when this Mac has no recent Node.js,
# a private copy is downloaded into this folder (.runtime) on the first run.
cd "$(dirname "$0")" || exit 1
PORT="${STUDIO_PORT:-4477}"
URL="http://localhost:$PORT"

if lsof -ti "tcp:$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Shai Studio is already running — opening it."
  open "$URL"
  exit 0
fi

NODE=""
if command -v node >/dev/null 2>&1 && [ "$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)" -ge 24 ]; then
  NODE="$(command -v node)"
elif [ -x ".runtime/node/bin/node" ]; then
  NODE=".runtime/node/bin/node"
else
  echo "First run: downloading Node.js (about 50 MB, one time only) ..."
  case "$(uname -m)" in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
  BASE="https://nodejs.org/dist/latest-v24.x"
  LINE="$(curl -fsSL "$BASE/SHASUMS256.txt" | grep "darwin-$ARCH.tar.gz\$")"
  SUM="${LINE%% *}"
  FILE="${LINE##* }"
  if [ -z "$FILE" ]; then echo "Could not reach nodejs.org — check the internet connection and try again."; read -r -p "Press Enter to close."; exit 1; fi
  mkdir -p .runtime
  curl -fL --progress-bar "$BASE/$FILE" -o .runtime/node.tar.gz || { echo "Download failed."; read -r -p "Press Enter to close."; exit 1; }
  if [ "$(shasum -a 256 .runtime/node.tar.gz | cut -d' ' -f1)" != "$SUM" ]; then
    rm -f .runtime/node.tar.gz
    echo "The download was damaged — please try again."; read -r -p "Press Enter to close."; exit 1
  fi
  rm -rf .runtime/node && mkdir -p .runtime/node
  tar -xzf .runtime/node.tar.gz -C .runtime/node --strip-components 1 && rm -f .runtime/node.tar.gz
  NODE=".runtime/node/bin/node"
fi

echo "Starting Shai Studio at $URL"
echo "Keep this window open while you work. Close it to stop Shai Studio."
( for _ in $(seq 1 40); do sleep 0.5; lsof -ti "tcp:$PORT" -sTCP:LISTEN >/dev/null 2>&1 && break; done; open "$URL" ) &
"$NODE" --no-warnings server/main.ts
echo
read -r -p "Shai Studio stopped. Press Enter to close this window."
