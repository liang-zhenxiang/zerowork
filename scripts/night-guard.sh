#!/bin/bash
# night-guard.sh —— 夜间轮的互斥闸与心跳自动化
#
# 用法：bash scripts/night-guard.sh
# 流程（第四十六轮教训固化）：
#   1. acquire；SKIP 直接退出
#   2. GO 后**立即**启动后台心跳循环（30 分钟间隔）——acquire 之后
#      建 issue/切分支期间没有心跳会把自己的锁挡住（48 轮内自锁事故）
#   3. 主流程结束（无论成败）release 并 kill 心跳
#
# 注意：本脚本只做闸与心跳；主开发流程由调用方（定时任务的 prompt）驱动。
set -u
cd "$(dirname "$0")/.."

ACQUIRE_OUT=$(node scripts/next-feature-guard.mjs acquire 2>&1 | tail -1)
echo "acquire: $ACQUIRE_OUT"
case "$ACQUIRE_OUT" in
  GO*) : ;;
  *) echo "SKIP——不启动心跳，直接退出"; exit 3 ;;
esac

# 立即心跳一次，然后后台循环
node scripts/next-feature-guard.mjs heartbeat > /dev/null 2>&1
(
  while true; do
    sleep 1800
    node scripts/next-feature-guard.mjs heartbeat > /dev/null 2>&1
  done
) &
HB_PID=$!
echo "$HB_PID" > /tmp/night-guard-hb.pid
echo "心跳循环已启动（pid $HB_PID，30 分钟间隔）。收尾时：release 后 kill $HB_PID"
