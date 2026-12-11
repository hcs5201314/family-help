// 用本机已存的 GitHub 凭据探测身份与建仓能力（token 绝不出现在输出里）
import { execFileSync } from 'node:child_process';

function credential() {
  const out = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const kv = {};
  for (const line of out.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  return kv;
}

const c = credential();
console.log('凭据来源: 用户', c.username, '/ 有密码:', Boolean(c.password), '/ 前缀', (c.password || '').slice(0, 4) + '…');

async function api(path, init = {}) {
  const r = await fetch('https://api.github.com' + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${c.password}`,
      'User-Agent': 'family-help-upload',
      Accept: 'application/vnd.github+json',
      ...(init.headers || {}),
    },
  });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, headers: r.headers, body };
}

const user = await api('/user');
console.log('GET /user →', user.status, user.body?.login || user.body?.message);
console.log('scope 头:', user.headers.get('x-oauth-scopes') || '(无，可能是细粒度 token)');

if (user.status === 200) {
  const repos = await api('/user/repos?per_page=100&affiliation=owner');
  console.log('可见仓库数:', Array.isArray(repos.body) ? repos.body.length : repos.status);
}
