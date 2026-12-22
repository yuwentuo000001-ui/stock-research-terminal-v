// 在 JavaScript action 环境中调用重试脚本，使子进程继承 ACTIONS_RUNTIME_TOKEN 等变量。
const { spawnSync } = require("child_process");
const path = require("path");
const script = path.join(process.env.GITHUB_WORKSPACE || process.cwd(), "scripts", "deploy_pages_retry.sh");
const env = Object.assign({}, process.env);
const res = spawnSync("bash", [script], { stdio: "inherit", env });
if (res.error) {
  console.log("::error::无法启动部署重试脚本：" + res.error.message);
  process.exit(1);
}
process.exit(res.status === null ? 1 : res.status);
