#!/usr/bin/env node
/**
 * 下载 CJK 字体并生成 fontconfig 配置。
 *
 * 为什么需要这个脚本：
 *   headless chrome 缺 CJK 字体时，截图里的中文变方块、日文更明显。
 *   但把字体内置进包会让体积从 <2MB 涨到 60MB+（npx 安装会很难受），
 *   所以改成「需要时一条命令补齐」——主包保持轻，字体按需落盘。
 *
 * 为什么不放 lib/core：
 *   本文件只依赖 node 内置（fs/https/path/crypto），拷到任何 Node 项目都能跑，
 *   正合 lib/shared 的判据（复制级复用）。
 *
 * 用法：
 *   node lib/shared/fetch-cjk-fonts.mjs                 # 默认下载简中，输出到 <MCP_BROWSER_FONTS 或 ./fonts>
 *   node lib/shared/fetch-cjk-fonts.mjs --langs sc,jp   # 简中 + 日文
 *   node lib/shared/fetch-cjk-fonts.mjs --emoji         # 额外下彩色 emoji（22MB，非必需）
 *   node lib/shared/fetch-cjk-fonts.mjs --dry-run       # 只报告计划与体积，不下载
 *
 * 落盘后用法：
 *   export FONTCONFIG_FILE=<dir>/fonts.conf
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { get } from 'node:https';
import { join, resolve } from 'node:path';

// ── 字体清单：族名与 fontconfig 的 family 必须对应，否则配置写了也没用 ──
const FONT_SOURCES = {
  sc: {
    file: 'NotoSansCJKsc-Regular.otf',
    family: 'Noto Sans CJK SC',
    urls: [
      'https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf',
      'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf',
    ],
  },
  jp: {
    file: 'NotoSansCJKjp-Regular.otf',
    family: 'Noto Sans CJK JP',
    urls: [
      'https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf',
      'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf',
    ],
  },
  kr: {
    file: 'NotoSansCJKkr-Regular.otf',
    family: 'Noto Sans CJK KR',
    urls: [
      'https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTF/Korean/NotoSansCJKkr-Regular.otf',
      'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/Korean/NotoSansCJKkr-Regular.otf',
    ],
  },
  // Pan-CJK 集合版：一个 ttc 内含简中/繁中/日/韩四套变体，fontconfig 会注册全部 face。
  // 只有 19MB 却能一次覆盖四种语言，比三份区域子集（各 15.7MB）更省，且能解决
  // 「页面 lang=ja 但 sans-serif 首选是 SC 子集 ⇒ 缺日文字形变方块」的问题。
  pan: {
    file: 'NotoSansCJK-Regular.ttc',
    family: 'Noto Sans CJK JP',
    urls: [
      'https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTC/NotoSansCJK-Regular.ttc',
      'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTC/NotoSansCJK-Regular.ttc',
    ],
  },
};

const EMOJI_SOURCE = {
  file: 'NotoColorEmoji.ttf',
  family: 'Noto Color Emoji',
  urls: [
    'https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@main/fonts/NotoColorEmoji.ttf',
    'https://raw.githubusercontent.com/googlefonts/noto-emoji/main/fonts/NotoColorEmoji.ttf',
  ],
};

// 下载要跟随重定向；上限防止被异常大的响应打爆
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 60_000;

/** 解析命令行参数（只认本脚本用到的几个，避免引入参数库）。 */
function parseArgs(argv) {
  const options = { langs: ['sc'], emoji: false, dryRun: false, dir: '', noConfig: false, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--emoji') options.emoji = true;
    else if (arg === '--no-config') options.noConfig = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--langs') options.langs = String(argv[++index] ?? 'sc').split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--dir') options.dir = String(argv[++index] ?? '');
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

/** 目标目录：命令行 > 环境变量 > 当前目录下的 fonts/。 */
function resolveTargetDir(cliDir) {
  if (cliDir) return resolve(cliDir);
  if (process.env.MCP_BROWSER_FONTS) return resolve(process.env.MCP_BROWSER_FONTS);
  return resolve('fonts');
}

/** 跟随重定向下载到目标文件；先写 .part 再改名，避免半截文件被当成已下载。 */
function download(url, targetPath, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = get(url, { timeout: REQUEST_TIMEOUT_MS }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirectsLeft <= 0) {
          rejectPromise(new Error(`重定向次数过多：${url}`));
          return;
        }
        download(response.headers.location, targetPath, redirectsLeft - 1).then(resolvePromise, rejectPromise);
        return;
      }
      if (status !== 200) {
        response.resume();
        rejectPromise(new Error(`HTTP ${status}：${url}`));
        return;
      }
      const expectedBytes = Number(response.headers['content-length'] ?? 0);
      const hash = createHash('sha256');
      const partialPath = `${targetPath}.part`;
      const chunks = [];
      response.on('data', (chunk) => {
        chunks.push(chunk);
        hash.update(chunk);
      });
      response.on('end', () => {
        const buffer = Buffer.concat(chunks);
        if (expectedBytes > 0 && buffer.length !== expectedBytes) {
          rejectPromise(new Error(`大小不符：期望 ${expectedBytes}，实得 ${buffer.length}`));
          return;
        }
        writeFileSync(partialPath, buffer);
        renameSync(partialPath, targetPath);
        resolvePromise({ bytes: buffer.length, sha256: hash.digest('hex') });
      });
    });
    request.on('timeout', () => request.destroy(new Error(`请求超时（${REQUEST_TIMEOUT_MS}ms）：${url}`)));
    request.on('error', (error) => {
      if (existsSync(`${targetPath}.part`)) unlinkSync(`${targetPath}.part`);
      rejectPromise(error);
    });
  });
}

/** 依次尝试主源与备用源，任一成功即返回。 */
async function downloadWithFallback(source, targetPath) {
  const failures = [];
  for (const url of source.urls) {
    try {
      return await download(url, targetPath);
    } catch (error) {
      failures.push(`${url} → ${error.message}`);
    }
  }
  throw new Error(`所有源都失败：\n  ${failures.join('\n  ')}`);
}

/** 生成 fontconfig 配置：把已落盘的字体目录与各语言族都声明进去。 */
function buildFontconfig(families) {
  const aliasBlocks = families
    .map((family) => `    <alias><family>${family}</family><prefer><family>${family}</family></prefer></alias>`)
    .join('\n');
  const preferList = families.map((family) => `<family>${family}</family>`).join('');
  return `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<!-- 由 lib/shared/fetch-cjk-fonts.mjs 生成；字体目录指向本文件同目录 -->
<fontconfig>
  <dir prefix="relative">.</dir>
  <cachedir prefix="relative">.cache</cachedir>

  <!-- sans-serif / serif / monospace 都优先走已下载的 CJK 字体 -->
  <alias><family>sans-serif</family><prefer>${preferList}</prefer></alias>
  <alias><family>serif</family><prefer>${preferList}</prefer></alias>
  <alias><family>monospace</family><prefer>${preferList}</prefer></alias>

  <!-- 任一族被请求时都接受，避免 lang=ja 匹配不到而回退成方块 -->
  <match target="pattern">
    <test name="family"><string>sans-serif</string></test>
    <edit name="family" mode="append"><string>${families[0] ?? 'sans-serif'}</string></edit>
  </match>

${aliasBlocks}
</fontconfig>
`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    writeFileSync(1, 'node lib/shared/fetch-cjk-fonts.mjs [--langs sc,jp,kr] [--emoji] [--dir <目录>] [--dry-run]\n');
    return;
  }

  const unknown = options.langs.filter((lang) => !FONT_SOURCES[lang]);
  if (unknown.length > 0) {
    throw new Error(`不认识的 --langs：${unknown.join(',')}（可用：${Object.keys(FONT_SOURCES).join(',')}）`);
  }

  const targetDir = resolveTargetDir(options.dir);
  const plan = options.langs.map((lang) => ({ ...FONT_SOURCES[lang], lang }));
  if (options.emoji) plan.push({ ...EMOJI_SOURCE, lang: 'emoji' });

  // 先报计划：dry-run 与被跳过项都靠这段输出
  const pending = [];
  for (const item of plan) {
    const targetPath = join(targetDir, item.file);
    if (existsSync(targetPath)) {
      const sizeMb = (statSync(targetPath).size / 1048576).toFixed(1);
      writeFileSync(1, `跳过（已存在 ${sizeMb}MB）：${item.file}\n`);
      continue;
    }
    pending.push({ ...item, targetPath });
  }

  writeFileSync(1, `目标目录：${targetDir}\n待下载：${pending.length} 个\n`);
  if (options.dryRun) {
    for (const item of pending) writeFileSync(1, `  将下载 ${item.file}（${item.family}）\n`);
    writeFileSync(1, 'dry-run：未下载任何文件\n');
    return;
  }
  if (pending.length === 0) {
    writeFileSync(1, '全部已存在，无需下载\n');
  } else {
    mkdirSync(targetDir, { recursive: true });
    for (const item of pending) {
      writeFileSync(1, `下载 ${item.file} …\n`);
      const result = await downloadWithFallback(item, item.targetPath);
      writeFileSync(1, `  完成 ${(result.bytes / 1048576).toFixed(1)}MB sha256=${result.sha256.slice(0, 16)}…\n`);
    }
  }

  // 配置只声明目录里真实存在的族，避免指向不存在的字体
  const families = [];
  for (const item of plan) {
    if (existsSync(join(targetDir, item.file))) families.push(item.family);
  }
  if (families.length === 0) throw new Error('目标目录里没有任何字体，拒绝生成配置');

  const configPath = join(targetDir, 'fonts.conf');
  if (options.noConfig) {
    writeFileSync(1, `\n--no-config：只下字体，未改动 ${configPath}\n用起来：\n  export FONTCONFIG_FILE=${configPath}（若已有配置，请自行把字体目录加进 <dir>）\n`);
    return;
  }
  // 保护已有的手工配置：不是本脚本生成的就不覆盖，除非显式 --force
  if (existsSync(configPath) && !options.force) {
    const existing = readFileSync(configPath, 'utf8');
    if (!existing.includes('由 lib/shared/fetch-cjk-fonts.mjs 生成')) {
      throw new Error(
        `${configPath} 已存在且不是本脚本生成的，未覆盖。\n`
        + '  想保留它：用 --no-config 只下字体，再手动把字体目录加进 <dir>\n'
        + '  想替换它：加 --force（会覆盖原配置，建议先备份）',
      );
    }
  }
  writeFileSync(configPath, buildFontconfig(families), { mode: 0o644 });
  writeFileSync(1, `\n已生成 ${configPath}\n族：${families.join(' / ')}\n\n用起来：\n  export FONTCONFIG_FILE=${configPath}\n`);
}

main().catch((error) => {
  writeFileSync(2, `失败：${error.message}\n`);
  process.exitCode = 1;
});
