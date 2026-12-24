#!/usr/bin/env node
/*
 * 交互式初始化脚本：设置登录用户名 / 密码 / 访问域名，生成 .env
 * 用法：npm run setup   （或 node scripts/setup.mjs / bun scripts/setup.mjs）
 *       Docker Compose：docker compose --profile setup run --rm --build setup
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as readline from 'node:readline/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const IS_TTY = Boolean(process.stdin.isTTY);
// 非交互场景（管道/脚本输入）一次性读完 stdin，再按行依次取用
let pipedLines = null;
let pipedIndex = 0;
if (!IS_TTY) {
  let all = '';
  try { all = fs.readFileSync(0, 'utf8'); } catch {}
  pipedLines = all.split(/\r?\n/);
}

async function askLine(question) {
  if (!IS_TTY) {
    const answer = pipedLines[pipedIndex++] || '';
    process.stdout.write(question + answer + '\n');
    return answer.trim();
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return answer.trim();
  } finally {
    rl.close();
  }
}

function askHidden(question) {
  if (!IS_TTY) {
    return new Promise((resolve) => {
      const answer = pipedLines[pipedIndex++] || '';
      process.stdout.write(question + '\n');
      resolve(answer.replace(/\r$/, ''));
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { cleanup(); process.stdout.write('\n'); process.exit(130); }
        else if (ch === '\r' || ch === '\n') { cleanup(); process.stdout.write('\n'); resolve(value); return; }
        else if (ch === '\u007f' || ch === '\b') {
          if (value) { value = value.slice(0, -1); process.stdout.write('\b \b'); }
        } else if (ch >= ' ') { value += ch; process.stdout.write('*'); }
      }
    };
    function cleanup() {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
    }
    stdin.on('data', onData);
  });
}

function scryptHash(password) {
  const N = 16384, r = 8, p = 1;
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  // 用冒号分隔（不含 $），避免被 Bun 等工具的 .env 变量展开规则误伤
  return `scrypt:${N}:${r}:${p}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function main() {
  console.log('\n=== BSP 学习计划 · 初始化登录账号 ===\n');

  let existing = {};
  if (fs.existsSync(ENV_FILE)) {
    existing = parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
    console.log('检测到已有 .env 文件。');
    const ans = (await askLine('重新设置登录账号和密码？(y/N) ')).toLowerCase();
    if (ans !== 'y' && ans !== 'yes') {
      console.log('已取消，未做任何修改。');
      return;
    }
    console.log('');
  }

  // 用户名
  const defaultUser = (existing.AUTH_USERNAME || 'admin').replace(/^"|"$/g, '');
  let username = '';
  while (!username) {
    const input = await askLine(`登录用户名 [${defaultUser}]: `);
    const candidate = input || defaultUser;
    if (!/^[^\s#"'\\$]{1,64}$/.test(candidate)) {
      console.log('用户名不能包含空白、#、引号、反斜杠或 $，且不超过 64 个字符，请重新输入。');
      continue;
    }
    username = candidate;
  }

  // 密码
  let password = '';
  for (let tries = 0; tries < 5; tries++) {
    const p1 = await askHidden('设置登录密码（至少 8 位，输入时不显示）: ');
    if (p1.length < 8) { console.log('密码太短，至少需要 8 位。\n'); continue; }
    if (p1.length > 200) { console.log('密码太长，请控制在 200 位以内。\n'); continue; }
    const p2 = await askHidden('再输入一次确认: ');
    if (p1 !== p2) { console.log('两次输入不一致，请重新设置。\n'); continue; }
    password = p1;
    break;
  }
  if (!password) { console.error('\n多次输入不一致，已退出，未做任何修改。'); process.exit(1); }

  // 访问域名（Docker Compose 里的 Caddy 用它自动申请 HTTPS 证书；直接 npm start 时用不到）
  const existingDomain = (existing.DOMAIN || '').replace(/^"|"$/g, '').toLowerCase();
  let domain = existingDomain;
  for (let tries = 0; tries < 5; tries++) {
    const hint = existingDomain || '留空';
    const input = await askLine(`访问域名（用于 Caddy 自动 HTTPS，如 study.example.com）[${hint}]: `);
    const candidate = (input || existingDomain).toLowerCase();
    if (candidate && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(candidate)) {
      console.log('域名格式不正确（只填主机名，不含 http:// 或路径），请重新输入。\n');
      continue;
    }
    domain = candidate;
    break;
  }

  const passwordHash = scryptHash(password);
  const sessionSecret = crypto.randomBytes(32).toString('hex');

  const keep = (key, fallback) => {
    const v = existing[key];
    return v !== undefined && v !== '' ? v : fallback;
  };

  const lines = [
    '# BSP 学习计划服务配置（由 setup 脚本生成）',
    '# 请妥善保管本文件，不要提交到版本库或发给他人。',
    `AUTH_USERNAME=${username}`,
    `AUTH_PASSWORD_HASH=${passwordHash}`,
    `SESSION_SECRET=${sessionSecret}`,
    '# Docker Compose + Caddy 使用的访问域名；留空时 Caddy 回退到 localhost（自签证书，仅本机测试）',
    `DOMAIN=${domain}`,
    `PORT=${keep('PORT', '3000')}`,
    `HOST=${keep('HOST', '0.0.0.0')}`,
    `DATA_DIR=${keep('DATA_DIR', './data')}`,
    `SESSION_TTL_DAYS=${keep('SESSION_TTL_DAYS', '30')}`,
    '# 通过 HTTPS 反向代理访问时保持 auto 即可（自动给 Cookie 加 Secure）',
    `COOKIE_SECURE=${keep('COOKIE_SECURE', 'auto')}`,
    '# 部署在 Nginx / Caddy 反向代理之后时改成 1，用于按真实 IP 做登录限流',
    `TRUST_PROXY=${keep('TRUST_PROXY', '0')}`,
    '',
  ];

  fs.writeFileSync(ENV_FILE, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(ENV_FILE, 0o600); } catch {}

  console.log('\n已生成 .env（登录用户名：' + username + (domain ? '，域名：' + domain : '，未设置域名') + '）');
  console.log('下一步：');
  console.log('  · Docker Compose 部署（推荐）： docker compose up -d --build');
  console.log('    然后浏览器访问  ' + (domain ? 'https://' + domain : 'https://localhost（需先设置 DOMAIN 才能用域名访问）'));
  console.log('  · 不用 Docker（需 Node 18+）： npm start');
  console.log('    然后浏览器访问  http://服务器地址:' + keep('PORT', '3000') + '\n');
  console.log('提示：');
  console.log('  - 密码只保存了 scrypt 哈希，忘记密码时重新运行 setup 即可重置（所有设备需重新登录）。');
  console.log('  - 公网部署务必通过 HTTPS（Caddy 或 Nginx）访问，否则密码和 Cookie 会被明文传输。');
}

main().catch((err) => {
  console.error('\n初始化失败：' + (err && err.message ? err.message : err));
  process.exit(1);
});
