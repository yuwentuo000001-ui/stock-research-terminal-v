#!/usr/bin/env bash
# 部署到 GitHub Pages，并在「刚上传的 github-pages 产物暂时查不到」时等待后重试。
# 直接运行官方 actions/deploy-pages@v4 的代码（与 uses: actions/deploy-pages@v4 相同），
# 只在其输出明确是「No artifacts named "github-pages" were found」时重试；
# 权限错误、多产物冲突、部署超时或其他任何错误都立即失败，不做重试，也不会假装成功。
# 重试次数用尽后仍然失败。
set -uo pipefail

MAX_ATTEMPTS=${DEPLOY_MAX_ATTEMPTS:-6}      # 首次 + 最多 5 次重试
DELAYS=(5 10 20 30 45)                     # 每次重试前等待的秒数
# [FIX-H12] 原先拉取可变 tag "v4" 且使用 /tmp 下固定路径、未校验 ACTION_REF；改为锁定 v4 对应 40 位 commit SHA、使用 mktemp 隔离目录并校验 ref 格式防选项注入
ACTION_REF=${DEPLOY_PAGES_REF:-d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e}
if [[ ! "$ACTION_REF" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]]; then
  echo "::error::非法的 DEPLOY_PAGES_REF 格式：$ACTION_REF"
  exit 1
fi
WORK_TMP=$(mktemp -d "${RUNNER_TEMP:-/tmp}/deploy-pages.XXXXXX") || { echo "::error::无法创建临时目录" >&2; exit 1; }
trap 'rm -rf "$WORK_TMP"' EXIT
SRC_DIR="$WORK_TMP/action"
LOG="$WORK_TMP/attempt.log"
NOT_FOUND_RE='No artifacts named "[^"]*" were found for this workflow run'

# 取得官方 deploy-pages 的代码：按锁定的 commit SHA / ref 拉取到隔离临时目录
find_action() {
  local i
  for i in 1 2 3; do
    rm -rf "$SRC_DIR"
    mkdir -p "$SRC_DIR"
    if git -C "$SRC_DIR" init -q >/dev/null 2>&1 \
      && git -C "$SRC_DIR" remote add origin https://github.com/actions/deploy-pages.git >/dev/null 2>&1 \
      && git -C "$SRC_DIR" fetch -q --depth 1 origin -- "$ACTION_REF" >&2 \
      && git -C "$SRC_DIR" checkout -q --detach FETCH_HEAD >/dev/null 2>&1; then
      break
    fi
    echo "下载 actions/deploy-pages@$ACTION_REF 失败（第 $i 次）" >&2
    sleep 5
  done
  if [ -f "$SRC_DIR/dist/index.js" ]; then echo "$SRC_DIR"; return 0; fi
  return 1
}

ACTION_DIR=$(find_action) || { echo "::error::无法获取 actions/deploy-pages@$ACTION_REF 的代码，部署未执行。"; exit 1; }
echo "使用 actions/deploy-pages 代码目录：$ACTION_DIR"

# 与 uses: actions/deploy-pages@v4 的默认输入一致
export INPUT_TIMEOUT="${INPUT_TIMEOUT:-600000}"
export INPUT_ERROR_COUNT="${INPUT_ERROR_COUNT:-10}"
export INPUT_REPORTING_INTERVAL="${INPUT_REPORTING_INTERVAL:-5000}"
export INPUT_ARTIFACT_NAME="${INPUT_ARTIFACT_NAME:-github-pages}"
export INPUT_PREVIEW="${INPUT_PREVIEW:-false}"

attempt=1
while :; do
  echo "::group::部署到 GitHub Pages（第 $attempt / $MAX_ATTEMPTS 次尝试）"
  node "$ACTION_DIR/dist/index.js" 2>&1 | tee "$LOG"
  code=${PIPESTATUS[0]}
  echo "::endgroup::"
  if [ "$code" -eq 0 ]; then
    echo "部署成功（第 $attempt 次尝试）。"
    exit 0
  fi
  if grep -Eq "$NOT_FOUND_RE" "$LOG"; then
    if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
      echo "::error::部署失败：连续 $MAX_ATTEMPTS 次都查不到本次运行的 github-pages 产物，已停止重试。"
      exit 1
    fi
    delay=${DELAYS[$((attempt - 1))]:-45}
    echo "::warning::第 $attempt 次部署时暂未查到刚上传的 github-pages 产物（可能是产物列表尚未同步），等待 ${delay} 秒后重试。"
    sleep "$delay"
    attempt=$((attempt + 1))
    continue
  fi
  echo "::error::部署失败（第 $attempt 次尝试，退出码 $code），错误不属于「产物暂时查不到」，不重试。"
  exit "$code"
done
