/**
 * 内核启动参数（原语 launchArgs）。
 *
 * 这里**不 import playwright**：守护进程 spawn 内核只需要参数，不需要驱动。放在 driver/
 * 目录是因为「怎么起内核」属于驱动适配知识（换 CDP 客户端时这里也要一起看）。
 *
 * CDP 只绑回环（--remote-debugging-address=127.0.0.1）：本机是 host 网络，
 * 内核直接对外监听等于把浏览器完全控制权开放给同机任意进程。
 */
export function launchArgs(config, internalPort) {
  return [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${internalPort}`,
    `--user-data-dir=${config.userDataDir}`,
    `--window-size=${config.viewportWidth},${config.viewportHeight}`,
    'about:blank',
  ];
}
