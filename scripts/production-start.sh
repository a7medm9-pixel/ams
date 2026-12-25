#!/bin/sh
# Start command of the REAL system on a host that runs one container (render.production.yaml): prepares the database, then runs the
# web server and the background worker (task rules, message queue, daily backup) together. docker-compose.yml runs them separately.
set -e
# the public address Render gives the service, until APP_URL is set to the company's own domain
export APP_URL="${APP_URL:-$RENDER_EXTERNAL_URL}"
node_modules/.bin/tsx scripts/production-bootstrap.ts
# the backups depend on the worker, so it is started again if it ever stops
(
  while :; do
    node_modules/.bin/tsx scripts/worker.ts || true
    echo '[start] the background worker ended: starting it again in 15 seconds'
    sleep 15
  done
) &
exec node_modules/.bin/next start
