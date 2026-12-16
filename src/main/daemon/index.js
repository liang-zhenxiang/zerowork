// 必须排在最前：代理 dispatcher 要在任何内核代码发起网络请求之前装好。
// 用静态 import + 模块体首行调用，保证它先于下面的会话/资源初始化执行。
import { installProxyDispatcher } from "./network.js";
import { ensureUserMemoryFiles } from "./memory.js";
import { RunLedger } from "./ledger.js";
import { isDaemonRequest } from "./session-state.js";
import {
	appendRule,
	backgroundJobs,
	dispatch,
	eventLog,
	observability,
	parentPort,
	runLedgerDir,
	start,
	stop,
	teamMessaging,
} from "./session-files.js";

installProxyDispatcher();

ensureUserMemoryFiles();

RunLedger.sealOrphans(runLedgerDir, (file, message) => {
  eventLog.append({ kind: "run_ledger_error", file, message });
});

observability.replayLedgerDir(runLedgerDir, (message) => {
  eventLog.append({ kind: "run_ledger_error", message });
});

parentPort.on("message", (message) => {
  const frame = message.data;
  if (!isDaemonRequest(frame)) {
    console.error(`收到无法识别的帧：${JSON.stringify(frame)}`);
    return;
  }
  void dispatch(frame);
});

process.on("exit", () => {
  /*
   * 同步停掉常驻调度与目录监视：watcher 的句柄不限时释放，进程退出时会挂着它们。
   * stop() 不能 await，也不等待运行中的会话（那些由各自的收尾路径负责）。
   */
  stop();
  void backgroundJobs.killAll();
});

process.on("uncaughtException", (error) => {
  eventLog.append({
    kind: "fatal",
    why: "uncaughtException",
    message: error.message,
    stack: error.stack
  });
  console.error(error.stack ?? error.message);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  eventLog.append({
    kind: "fatal",
    why: "unhandledRejection",
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : void 0
  });
  console.error(reason);
});

try {
  start();
} catch (error) {
  console.error("daemon 启动失败");
  console.error(
    error instanceof Error ? error.stack ?? error.message : String(error)
  );
  eventLog.append({
    kind: "fatal",
    why: "startup",
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : void 0
  });
  process.exit(1);
}

export {
  appendRule,
  teamMessaging
};