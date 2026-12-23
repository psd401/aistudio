#!/usr/bin/env bash
# Pause every source of agent work for a release, and resume exactly those.
#
#   scripts/agent-workspace/agent-pause.sh pause  <dev|prod> <state-folder>
#   scripts/agent-workspace/agent-pause.sh resume <dev|prod> <state-folder>
#
# `pause` stops new chats and scheduled runs, then waits until the work under
# way has finished and saved, which takes at least 32 minutes. Chat messages
# wait in SQS for up to four days. A scheduled run that comes due is skipped.
#
# <state-folder> records what was on. `resume` reads it, so keep it until then.
# Both can be run again if they stop partway. See "Dev workspace-generation
# cutover" in docs/operations/agent-platform-setup.md.
set -euo pipefail

usage() {
  sed -n '4,5s/^# *//p' "$0" >&2
  exit 2
}

[ $# -eq 3 ] || usage
ACTION="$1" ENVIRONMENT="$2" STATE="$3"
case "$ACTION" in pause | resume) ;; *) usage ;; esac
case "$ENVIRONMENT" in dev | prod) ;; *) usage ;; esac
export AWS_REGION="${AWS_REGION:-us-east-1}" AWS_PAGER=""

SCHEDULE_GROUP="psd-agent-$ENVIRONMENT"
JOB_CLUSTER="psd-agent-jobs-$ENVIRONMENT"
SCHEDULES="$STATE/enabled-schedules"
# Router and Cron each stop after 15 minutes.
DRAIN_SECONDS="${DRAIN_SECONDS:-960}"
POLL_SECONDS="${POLL_SECONDS:-5}"

say() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }

# The function's only event source. More than one means this script is out of date.
event_source() {
  local found
  found="$(aws lambda list-event-source-mappings \
    --function-name "psd-agent-$1-$ENVIRONMENT" \
    --query 'EventSourceMappings[].UUID' --output text)"
  if [ -z "$found" ] || [ "$(wc -w <<<"$found")" -ne 1 ]; then
    echo "psd-agent-$1-$ENVIRONMENT should have exactly one event source" >&2
    return 1
  fi
  printf '%s\n' "$found"
}

event_source_state() {
  aws lambda get-event-source-mapping --uuid "$1" --query State --output text
}

set_event_source() {
  local uuid="$1" flag="$2" wanted="$3"
  if [ "$(event_source_state "$uuid")" != "$wanted" ]; then
    aws lambda update-event-source-mapping --uuid "$uuid" "$flag" >/dev/null
  fi
  while [ "$(event_source_state "$uuid")" != "$wanted" ]; do
    sleep "$POLL_SECONDS"
  done
}

enabled_schedules() {
  aws scheduler list-schedules --group-name "$SCHEDULE_GROUP" --state ENABLED \
    --query 'Schedules[].Name' --output text | tr '\t' '\n' |
    sed '/^$/d; /^None$/d'
}

set_schedule() {
  aws scheduler get-schedule --group-name "$SCHEDULE_GROUP" --name "$1" \
    --output json |
    jq --arg state "$2" \
      'del(.Arn, .CreationDate, .LastModificationDate) | .State = $state' \
      >"$STATE/schedule.json"
  aws scheduler update-schedule \
    --cli-input-json "file://$STATE/schedule.json" >/dev/null
}

# Recorded before it is turned off, so a run that stops partway loses nothing.
pause_schedules() {
  local names name
  names="$(enabled_schedules)"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    grep -Fqx -- "$name" "$SCHEDULES" || printf '%s\n' "$name" >>"$SCHEDULES"
    set_schedule "$name" DISABLED
  done <<<"$names"
}

wait_for_running_work() {
  local running
  say "Waiting $((DRAIN_SECONDS / 60)) minutes for chats and scheduled runs under way."
  sleep "$DRAIN_SECONDS"
  while :; do
    running="$(aws ecs list-tasks --cluster "$JOB_CLUSTER" \
      --desired-status RUNNING --query 'length(taskArns)' --output text)"
    [ "$running" != 0 ] || return 0
    say "$running background job(s) still running. They can take two hours."
    sleep "$((POLL_SECONDS * 6))"
  done
}

pause() {
  mkdir -p "$STATE"
  touch "$SCHEDULES"
  local router cron
  router="$(event_source router)"
  cron="$(event_source cron)"
  # A second run must not record the pause itself as the earlier state.
  [ -s "$STATE/router" ] || event_source_state "$router" >"$STATE/router"
  [ -s "$STATE/cron" ] || event_source_state "$cron" >"$STATE/cron"
  set_event_source "$router" --no-enabled Disabled
  set_event_source "$cron" --no-enabled Disabled
  say "New chats now wait in the queue. Turning schedules off."
  pause_schedules
  wait_for_running_work
  # A chat that was still running could have made a schedule.
  pause_schedules
  wait_for_running_work
  if [ -n "$(enabled_schedules)" ]; then
    say "A schedule was turned on during the pause. Run this again."
    exit 1
  fi
  say "Paused: $(wc -l <"$SCHEDULES" | tr -d ' ') schedules. Nothing is running."
}

resume() {
  if [ ! -s "$STATE/router" ] || [ ! -s "$STATE/cron" ]; then
    echo "$STATE has no record of a pause" >&2
    exit 1
  fi
  local router cron name
  router="$(event_source router)"
  cron="$(event_source cron)"
  if [ "$(<"$STATE/cron")" = Enabled ]; then
    set_event_source "$cron" --enabled Enabled
  fi
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    # Its owner can delete one during the pause. Chats must still come back.
    set_schedule "$name" ENABLED || say "Could not turn on schedule $name."
  done <"$SCHEDULES"
  # Last, so waiting chats don't overtake the rest.
  if [ "$(<"$STATE/router")" = Enabled ]; then
    set_event_source "$router" --enabled Enabled
  fi
  say "Resumed: $(wc -l <"$SCHEDULES" | tr -d ' ') schedules, and chats."
}

"$ACTION"
