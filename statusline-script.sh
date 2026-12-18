#!/bin/bash

# statusline-script.sh: Statusline showing model, project, branch, context usage, plan usage limits, and cost
# statusline-script.sh: Parses Claude Code JSON input via jq for reliable field extraction

# Read Claude Code JSON input
input=$(cat)

# Check for jq availability
if ! command -v jq &>/dev/null; then
    # Fallback: minimal statusline without JSON parsing
    project_name=$(basename "$PWD")
    printf "%s | no jq" "$project_name"
    exit 0
fi

# Extract fields via jq
model_info=$(echo "$input" | jq -r '.model.display_name // .model.id // "Unknown"')
used_pct=$(echo "$input" | jq -r '.context_window.used_percentage // empty')
five_hour_pct=$(echo "$input" | jq -r '.rate_limits.five_hour.used_percentage // empty')
five_hour_reset=$(echo "$input" | jq -r '.rate_limits.five_hour.resets_at // empty')
week_pct=$(echo "$input" | jq -r '.rate_limits.seven_day.used_percentage // empty')
week_reset=$(echo "$input" | jq -r '.rate_limits.seven_day.resets_at // empty')
cost_usd=$(echo "$input" | jq -r '.cost.total_cost_usd // empty')

# Extract project name from current directory
project_name=$(basename "$PWD")

# Git branch
if git rev-parse --git-dir > /dev/null 2>&1; then
    git_branch=$(git --no-optional-locks branch --show-current 2>/dev/null || echo "detached")
    [ -z "$git_branch" ] && git_branch="detached"
else
    git_branch="no-git"
fi

# ANSI colours: all text is bright white, and only the percentages change colour.
white=$'\e[97m'
green=$'\e[32m'
yellow=$'\e[33m'
red=$'\e[31m'
no_colour=$'\e[0m'

# Format a percentage as "<pct>%": green below 50, yellow from 50, red from 80.
format_pct() {
    local pct
    pct=$(printf '%.0f' "$1")
    local colour="$green"
    if [ "$pct" -ge 80 ]; then
        colour="$red"
    elif [ "$pct" -ge 50 ]; then
        colour="$yellow"
    fi
    printf '%s%s%%%s' "$colour" "$pct" "$white"
}

# used_percentage is relative to the auto-compact point, not to the full context window.
if [ -n "$used_pct" ]; then
    context_segment="session context $(format_pct "$used_pct")"
else
    context_segment="session context --%"
fi

# Format a reset time given in Unix epoch seconds: "1:40 PM" for today, "Sun 1:00 AM" for a later day.
format_reset() {
    local epoch="$1"
    if [ "$(date -d "@$epoch" '+%F')" = "$(date '+%F')" ]; then
        date -d "@$epoch" '+%-I:%M %p'
    else
        date -d "@$epoch" '+%a %-I:%M %p'
    fi
}

# Format one usage limit as "<label> <pct>% (<reset>)". Prints nothing when the limit is absent.
format_limit() {
    local label="$1" pct="$2" reset="$3"
    [ -z "$pct" ] && return
    if [ -n "$reset" ]; then
        printf ' | %s %s (%s)' "$label" "$(format_pct "$pct")" "$(format_reset "$reset")"
    else
        printf ' | %s %s' "$label" "$(format_pct "$pct")"
    fi
}

# rate_limits is present only on claude.ai subscription plans, and only after the first API response.
limits_segment="$(format_limit 5h "$five_hour_pct" "$five_hour_reset")$(format_limit week "$week_pct" "$week_reset")"

# Format cost
if [ -n "$cost_usd" ]; then
    cost_segment=$(printf '$%.2f' "$cost_usd")
else
    cost_segment='$—'
fi

# Single-line statusline
printf "%s[%s] %s | %s | %s%s | %s%s" \
    "$white" \
    "$model_info" \
    "$project_name" \
    "$git_branch" \
    "$context_segment" \
    "$limits_segment" \
    "$cost_segment" \
    "$no_colour"
