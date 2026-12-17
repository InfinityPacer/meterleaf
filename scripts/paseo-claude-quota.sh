#!/bin/bash
# Paseo 的 Claude Code 启动包装：参数原样交给 claude，按需注入本机 OTEL 中继环境变量，
# 并从输出流里抄下额度事件与运行期会话归属 Span。
# Paseo 以无界面模式运行 Claude Code，状态栏命令不会执行；每次请求后 Claude Code 会在输出流里
# 发出 rate_limit_event，同时输出行带 session_id。脚本把额度写进状态栏额度缓存，并节流追加
# 会话 Span 到采集器目录，不读凭据、不发额外请求，也不改动 Paseo 收到的输出。
set -u
real="${METERLEAF_CLAUDE_BIN:-$HOME/.local/bin/claude}"

# 接到其他接口（例如 OpenCode Go、自定义 API Key / Token）或云厂商时，不属于 Claude 订阅，
# 立即原样透传，绝不注入 OTEL 环境变量，也不写会话归属 Span。
if [ -n "${ANTHROPIC_BASE_URL:-}" ] || [ -n "${ANTHROPIC_API_KEY:-}" ] ||
  [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] || [ -n "${CLAUDE_CODE_USE_BEDROCK:-}" ] ||
  [ -n "${CLAUDE_CODE_USE_VERTEX:-}" ] || [ -n "${CLAUDE_CODE_USE_FOUNDRY:-}" ]; then
  exec "$real" "$@"
fi

collector_home="${METERLEAF_COLLECTOR_HOME:-$HOME/Library/Application Support/Meterleaf Collector}"

normalize_dir() {
  local dir="$1"
  if [ -d "$dir" ]; then
    (cd "$dir" 2>/dev/null && pwd -L) && return 0
  fi
  if [[ "$dir" != /* ]]; then
    dir="$PWD/$dir"
  fi
  while [[ "$dir" != "/" && "$dir" == */ ]]; do
    dir="${dir%/}"
  done
  printf '%s\n' "$dir"
}

raw_config_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
config_dir="$(normalize_dir "$raw_config_dir")"

if [ -n "${METERLEAF_STATUSLINE_CACHE:-}" ]; then
  cache="$METERLEAF_STATUSLINE_CACHE"
elif [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  profile_name="$(basename "$config_dir")"
  if [ -n "${METERLEAF_STATUSLINE_CACHE_DIR:-}" ]; then
    cache="${METERLEAF_STATUSLINE_CACHE_DIR%/}/${profile_name}.tsv"
  else
    cache="$HOME/.cache/claude-statusline/${profile_name}.tsv"
  fi
else
  cache="${collector_home}/statusline-quota.tsv"
fi

settings_has_otel_env() {
  local settings="${config_dir}/settings.json"
  [ -r "$settings" ] || return 1
  command -v jq >/dev/null 2>&1 || return 1
  jq -e '
    (.env // {}) as $e
    | ($e | type == "object") and (
        (($e.OTEL_EXPORTER_OTLP_ENDPOINT // "") | tostring | length > 0) or
        (($e.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT // "") | tostring | length > 0) or
        (($e.OTEL_LOGS_EXPORTER // "") | tostring | length > 0) or
        (($e.CLAUDE_CODE_ENABLE_TELEMETRY // "") | tostring | length > 0)
      )
  ' "$settings" >/dev/null 2>&1
}

resolve_otel_endpoint() {
  if [ -n "${METERLEAF_OTEL_ENDPOINT:-}" ]; then
    printf '%s\n' "$METERLEAF_OTEL_ENDPOINT"
    return 0
  fi
  local port="${METERLEAF_OTEL_RELAY_PORT:-}"
  if [ -z "$port" ] && [ -r "${collector_home}/config.json" ] && command -v jq >/dev/null 2>&1; then
    port="$(jq -r '
      .otelRelay.port // empty
      | select(type == "number" and . >= 1024 and . <= 65535)
      | floor
    ' "${collector_home}/config.json" 2>/dev/null || true)"
  fi
  if [ -z "$port" ]; then
    port="4319"
  fi
  printf 'http://127.0.0.1:%s/v1/logs\n' "$port"
}

# 条件注入本机 OTEL 中继配置：尊重显式禁用、进程已有 OTEL 配置（含通用 OTLP 端点）或 settings.json 已有配置，
# 仅补齐未设置的默认项，绝不覆盖进程中已存在的任意 OTEL_* 变量。
if [ "${METERLEAF_OTEL_INJECT:-1}" != "0" ] &&
  [ "${CLAUDE_CODE_ENABLE_TELEMETRY:-}" != "0" ] &&
  [ "${DISABLE_TELEMETRY:-}" != "1" ] &&
  [ -z "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" ] &&
  [ -z "${OTEL_EXPORTER_OTLP_LOGS_ENDPOINT:-}" ] &&
  [ -z "${OTEL_LOGS_EXPORTER:-}" ] &&
  ! settings_has_otel_env; then
  : "${CLAUDE_CODE_ENABLE_TELEMETRY:=1}"
  : "${OTEL_LOGS_EXPORTER:=otlp}"
  : "${OTEL_METRICS_EXPORTER:=none}"
  : "${OTEL_EXPORTER_OTLP_LOGS_PROTOCOL:=http/json}"
  export CLAUDE_CODE_ENABLE_TELEMETRY
  export OTEL_LOGS_EXPORTER
  export OTEL_METRICS_EXPORTER
  export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL
  export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT="$(resolve_otel_endpoint)"
fi

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

record_stream() {
  local wrapper_pid="$1"
  set +e
  umask 077
  local sessions_dir="${collector_home}/claude-sessions"
  local config_dir_json
  config_dir_json="$(json_escape "$config_dir")"
  mkdir -p "$(dirname "$cache")" "$sessions_dir" 2>/dev/null || true

  local current_sid=""
  local last_span_sec=-999
  local sid_re='"session_id"[[:space:]]*:[[:space:]]*"([A-Za-z0-9._:-]+)"'

  write_span() {
    local sid="$1"
    [ -n "$sid" ] || return 0
    [ -n "$config_dir" ] || return 0
    local day ts record
    day="$(date -u +%Y-%m-%d 2>/dev/null)" || return 0
    ts="$(date -u +%s 2>/dev/null)" || return 0
    record="{\"sessionId\":\"${sid}\",\"pid\":${wrapper_pid},\"configDir\":${config_dir_json},\"ts\":${ts}000}"
    printf '%s\n' "$record" >>"${sessions_dir}/${day}.jsonl" 2>/dev/null || true
  }

  # 先用 grep -F 过滤掉不含关键字的普通大行（防止 MB 级单行阻塞 bash read），
  # 且无论 grep 何种原因退出都确保 stdin 消费到 EOF，绝不产生 SIGPIPE 中断 Paseo。
  {
    grep --line-buffered -F -e '"rate_limit_event"' -e '"session_id"' 2>/dev/null ||
      cat >/dev/null 2>&1 || true
  } | {
    local line pending
    while IFS= read -r line || [ -n "$line" ]; do
      # 锁定进程首见的非空 session_id（来自 system/init），避免被后续 tool_use.input 中的同名键覆盖。
      if [ -z "$current_sid" ]; then
        if [[ "$line" == *'"session_id"'* ]] && [[ "$line" =~ $sid_re ]]; then
          current_sid="${BASH_REMATCH[1]}"
          write_span "$current_sid"
          last_span_sec="$SECONDS"
        fi
      elif (( SECONDS - last_span_sec >= 15 )); then
        write_span "$current_sid"
        last_span_sec="$SECONDS"
      fi

      if [[ "$line" == *'"rate_limit_event"'* ]]; then
        pending="$(mktemp "$cache.tmp.XXXXXX" 2>/dev/null)" || continue
        if printf '%s\n' "$line" | jq -r '
          select(.type == "rate_limit_event")
          | (.rate_limit_info.unifiedWindows // {}) | to_entries[]
          | select(.key == "five_hour" or .key == "seven_day")
          | select(.value.utilization | type == "number")
          | select(.value.resetsAt | type == "number")
          | [.key, ((.value.utilization * 10000 | round) / 100), (.value.resetsAt | floor)]
          | @tsv
        ' >"$pending" 2>/dev/null && [ -s "$pending" ]; then
          # 临时文件 + rename，采集器不会读到半行。
          mv "$pending" "$cache" 2>/dev/null || rm -f "$pending" 2>/dev/null || true
        else
          rm -f "$pending" 2>/dev/null || true
        fi
      fi
    done

    if [ -n "$current_sid" ]; then
      write_span "$current_sid"
    fi
  }
}

wrapper_pid="$$"
# exec 之后本进程就是 claude，Paseo 的中断信号直接送达；输出经 tee 原样转交 Paseo。
exec > >(tee >(record_stream "$wrapper_pid"))
exec "$real" "$@"
