#!/usr/bin/env bash
# Create the web-to-epub app on DigitalOcean App Platform.
#
#   ./deploy-do.sh create      first deploy: generates an API token, creates the app
#   ./deploy-do.sh redeploy    rebuild from GitHub (pushes to main also redeploy automatically)
#   ./deploy-do.sh url         print the app's URL
#
# Needs: doctl (authenticated), gh (repo pushed to GitHub), openssl.
# The API token is saved to .env (git-ignored) so you can find it again for the Shortcut.
set -euo pipefail
cd "$(dirname "$0")"

app_id() { doctl apps list --format ID,Spec.Name,DefaultIngress --no-header | awk '$2=="web-to-epub" || $3 ~ /web-to-epub/ {print $1; exit}'; }

case "${1:-}" in
  create)
    if [ -n "$(app_id)" ]; then echo "App 'web-to-epub' already exists ($(app_id)). Use: $0 redeploy"; exit 1; fi
    REPO="${GITHUB_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
    if [ -f .env ] && grep -q '^API_TOKEN=' .env; then
      TOKEN="$(grep '^API_TOKEN=' .env | cut -d= -f2-)"
    else
      TOKEN="$(openssl rand -hex 24)"
      echo "API_TOKEN=$TOKEN" >> .env
      chmod 600 .env
    fi
    SPEC="$(mktemp)"; trap 'rm -f "$SPEC"' EXIT
    sed -e "s#__GITHUB_REPO__#$REPO#" -e "s#__API_TOKEN__#$TOKEN#" do-app.yaml > "$SPEC"
    echo "Creating app from $REPO (first build takes a few minutes)…"
    doctl apps create --spec "$SPEC" --wait --format ID,DefaultIngress
    echo
    echo "Endpoint:  $(doctl apps get "$(app_id)" --format DefaultIngress --no-header)/epub"
    echo "API token: saved in $(pwd)/.env"
    ;;
  redeploy)
    doctl apps create-deployment "$(app_id)" --wait
    ;;
  url)
    echo "$(doctl apps get "$(app_id)" --format DefaultIngress --no-header)/epub"
    ;;
  *)
    sed -n '2,10p' "$0"; exit 1
    ;;
esac
