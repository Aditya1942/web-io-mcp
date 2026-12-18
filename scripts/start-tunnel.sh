#!/usr/bin/env bash
# Start the local MCP HTTP server and expose it with a Cloudflare Tunnel.
#   ./scripts/start-tunnel.sh                  Quick Tunnel, random hostname each run
#   ./scripts/start-tunnel.sh mcp.example.com  named tunnel on your own (sub)domain
# The public MCP endpoint is https://<host>/mcp
# Authenticate with: Authorization: Bearer <MCP_AUTH_TOKEN from .env>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PUBLIC_HOST="${1:-}"
TUNNEL_NAME="local-coding"
if [[ -n "${PUBLIC_HOST}" && ! "${PUBLIC_HOST}" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]]; then
  echo "Invalid hostname: ${PUBLIC_HOST}. Use a lowercase name such as mcp.example.com (no https://, no path)." >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo "Missing .env. Copy .env.example to .env, then set MCP_AUTH_TOKEN and MCP_ALLOWED_ROOTS." >&2
  exit 1
fi

# Read only what this script needs, with the same parser the server uses. `source .env` would
# strip the quotes inside JSON values such as MCP_PROJECTS and hand the server broken JSON.
env_value() {
  node -e 'const v = require("dotenv").config({ path: ".env", quiet: true }).parsed?.[process.argv[1]]; if (v) process.stdout.write(v);' "$1"
}
MCP_PORT="${MCP_PORT:-$(env_value MCP_PORT)}"
MCP_HOST="${MCP_HOST:-$(env_value MCP_HOST)}"
MCP_PORT="${MCP_PORT:-3847}"
MCP_HOST="${MCP_HOST:-127.0.0.1}"

if [[ ! -f dist/index.js ]]; then
  echo "dist/ is missing; building..."
  npm run build
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "cloudflared is not installed." >&2
  echo "Install it with: brew install cloudflared" >&2
  exit 1
fi

# First run only: log in, create the tunnel, add the DNS record. Later runs reuse them.
if [[ -n "${PUBLIC_HOST}" ]]; then
  if [[ ! -f "${HOME}/.cloudflared/cert.pem" ]]; then
    echo "Log in to Cloudflare in the browser and pick the domain for ${PUBLIC_HOST}."
    cloudflared tunnel login
  fi
  existing="$(cloudflared tunnel list --name "${TUNNEL_NAME}" --output json)"
  if [[ "${existing}" != *'"id"'* ]]; then
    cloudflared tunnel create "${TUNNEL_NAME}"
  fi
  # Fails rather than overwriting if the hostname already has a different DNS record.
  route_output="$(cloudflared tunnel route dns "${TUNNEL_NAME}" "${PUBLIC_HOST}" 2>&1)" || {
    echo "${route_output}" >&2
    exit 1
  }
  echo "${route_output}"
  # If the login covers another domain, cloudflared creates mcp.example.com.other.com instead.
  if [[ "${route_output}" == *"${PUBLIC_HOST}."[a-z0-9]* ]]; then
    echo "Cloudflare login is for a different domain than ${PUBLIC_HOST}." >&2
    echo "Delete the DNS record named above and ~/.cloudflared/cert.pem, then run this again." >&2
    exit 1
  fi
  # Turns on OAuth, which web clients such as Gemini require.
  export MCP_PUBLIC_URL="https://${PUBLIC_HOST}"
fi

SERVER_PID=""
cleanup() {
  if [[ -n "${SERVER_PID}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

node dist/index.js --http --host "${MCP_HOST}" --port "${MCP_PORT}" &
SERVER_PID=$!

HEALTH_HOST="${MCP_HOST}"
if [[ "${HEALTH_HOST}" == "0.0.0.0" || "${HEALTH_HOST}" == "::" ]]; then
  HEALTH_HOST="127.0.0.1"
fi

ready=0
for _ in $(seq 1 50); do
  if curl -sf "http://${HEALTH_HOST}:${MCP_PORT}/health" >/dev/null; then
    ready=1
    break
  fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "MCP server exited before it became healthy. Check .env (MCP_AUTH_TOKEN must be a real secret)." >&2
    exit 1
  fi
  sleep 0.1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "MCP server did not become healthy on port ${MCP_PORT}." >&2
  exit 1
fi

echo "Local MCP:  http://${HEALTH_HOST}:${MCP_PORT}/mcp"
echo "Public MCP: https://${PUBLIC_HOST:-<your-tunnel>}/mcp"
echo "Header:     Authorization: Bearer <MCP_AUTH_TOKEN from .env>"

if [[ -n "${PUBLIC_HOST}" ]]; then
  echo "Starting Cloudflare named tunnel ${TUNNEL_NAME}..."
  cloudflared tunnel run --url "http://127.0.0.1:${MCP_PORT}" "${TUNNEL_NAME}"
else
  echo "Starting Cloudflare Quick Tunnel..."
  cloudflared tunnel --url "http://127.0.0.1:${MCP_PORT}"
fi
