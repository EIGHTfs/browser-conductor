/**
 * pid 身份校验：pid 会被系统复用，所以「这个 pid 还活着」不足以证明它就是状态文件登记的那个进程。
 * stop 之前必须核对命令行，否则 SIGKILL 可能落到同 uid 的无关进程上。
 *
 * 只有 Linux 有 /proc；其它平台读不到命令行，只能退化成「仅 isAlive」，并如实给出 warning。
 */
import { readdirSync, readFileSync } from 'node:fs';

/** 读 /proc/<pid>/cmdline（\0 分隔 → 空格）；读不到（非 linux / 已退出）返回 null。 */
export function pidCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  } catch {
    return null;
  }
}

/**
 * 核对状态文件里的 supervisor / browser 两个 pid 的身份。
 * @returns {{ ok: boolean, warning?: string, details: string[] }}
 */
export function verifyIdentity(state, { cliName = 'browsersvc.mjs', platform = process.platform } = {}) {
  if (platform !== 'linux') {
    return { ok: true, warning: '非 linux，没有 /proc，无法核实 pid 身份，仅按存活判断', details: [] };
  }
  const details = [];
  const supervisor = state?.supervisorPid ? pidCmdline(state.supervisorPid) : null;
  if (supervisor !== null && !supervisor.includes(cliName)) {
    details.push(`supervisor(${state.supervisorPid}) 的命令行不含 ${cliName}：${supervisor}`);
  }
  const browser = state?.browserPid ? pidCmdline(state.browserPid) : null;
  if (browser !== null && state.internalPort && !browser.includes(`--remote-debugging-port=${state.internalPort}`)) {
    details.push(`browser(${state.browserPid}) 的命令行不含 --remote-debugging-port=${state.internalPort}：${browser}`);
  }
  return { ok: details.length === 0, details };
}

/**
 * 扫出「命令行指向本 CLI、且 --root 就是这个 root」的守护进程。
 *
 * 用途：状态文件被误删（测试清理、手工 rm）时，进程还活着但 stop 找不到它——
 * 于是端口被占着、实例再也停不掉。这里按命令行识别，只认 run 子命令 + 完全一致的 --root。
 * @returns {number[]} pid 列表
 */
export function findSupervisorPids(root, { cliName = 'browsersvc.mjs', platform = process.platform } = {}) {
  if (platform !== 'linux') return [];
  let entries = [];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const wanted = `--root=${root}`;
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    const cmdline = pidCmdline(pid);
    if (!cmdline) continue;
    const isSupervisor = cmdline.includes(cliName) && /(^|\s)run(\s|$)/.test(cmdline) && cmdline.includes(wanted);
    if (isSupervisor) pids.push(pid);
  }
  return pids;
}
