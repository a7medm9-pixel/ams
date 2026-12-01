#!/bin/sh
# Start command of the hosted trial (render.yaml): web server + background worker in ONE service (fits a free plan).
# For a real production system use docker-compose.yml (separate web and worker) instead — see docs/DEPLOYMENT.md.
set -e
# the public address Render gives the service (https://<name>.onrender.com) unless APP_URL is set explicitly
export APP_URL="${APP_URL:-$RENDER_EXTERNAL_URL}"
node_modules/.bin/tsx scripts/demo-bootstrap.ts
node_modules/.bin/tsx scripts/worker.ts &
exec node_modules/.bin/next start
