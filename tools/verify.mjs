/**
 * 一键自检：把"这个包能不能装、关键配置在不在、协议通不通"全部跑一遍。
 *
 *   node tools/verify.mjs
 *
 * 覆盖：签名 / 包名版本 / 必需权限 / 无障碍与前台服务声明 / dex 核心类 / 协议端到端
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TC = path.resolve(ROOT, '..', '.toolchain');
const BT = path.join(TC, 'android-sdk', 'build-tools', '34.0.0');
const JAVA_HOME = path.join(TC, 'jdk', 'jdk-17.0.13+11');
const APK = path.join(ROOT, 'android', 'out', '小帮手-1.0.0.apk');

const ENV = { ...process.env, JAVA_HOME, PATH: `${JAVA_HOME}\\bin;${process.env.PATH}` };
const isBat = (p) => /\.bat$/i.test(p);

function run(cmd, args, opts = {}) {
  let realCmd = cmd;
  let realArgs = args;
  if (isBat(cmd)) {
    realCmd = process.env.ComSpec || 'cmd.exe';
    realArgs = ['/d', '/s', '/c', '"' + cmd + '"', ...args];
  }
  const r = spawnSync(realCmd, realArgs, {
    encoding: 'utf8',
    env: ENV,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    ...opts,
    windowsVerbatimArguments: isBat(cmd),
  });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

let failed = 0;
function ok(cond, label, extra = '') {
  console.log(`  ${cond ? '✓' : '✗'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!cond) failed++;
}

console.log('== 1. 安装包');
ok(fs.existsSync(APK), 'APK 存在', fs.existsSync(APK) ? `${(fs.statSync(APK).size / 1024).toFixed(0)} KB` : '缺失');
if (!fs.existsSync(APK)) process.exit(1);

console.log('== 2. 签名');
const sig = run(path.join(BT, 'apksigner.bat'), ['verify', '--print-certs', APK]);
ok(sig.status === 0, 'apksigner 校验通过（未被篡改、签名有效）', sig.status === 0 ? '' : sig.out.split('\n')[0]);
ok(/certificate SHA-256 digest/.test(sig.out), '签名证书',
  (sig.out.match(/SHA-256 digest: (\w{16})/) || [])[1] || '');

console.log('== 3. 清单（badging）');
const badging = run(path.join(BT, 'aapt2.exe'), ['dump', 'badging', APK]).out;
ok(/package: name='com\.family\.help'/.test(badging), '包名 com.family.help');
ok(/versionName='1\.0\.0'/.test(badging), '版本 1.0.0');
ok(/sdkVersion:'26'/.test(badging), 'minSdk 26（Android 8 起可装）');
ok(/targetSdkVersion:'34'/.test(badging), 'targetSdk 34');
ok(/application-label:'小帮手'/.test(badging), '应用名「小帮手」');
ok(/launchable-activity: name='com\.family\.help\.MainActivity'/.test(badging), '有启动界面');
ok(/provides-component:'accessibility'/.test(badging), '对外提供无障碍服务');
for (const p of [
  'INTERNET',
  'ACCESS_NETWORK_STATE',
  'FOREGROUND_SERVICE',
  'FOREGROUND_SERVICE_MEDIA_PROJECTION',
  'POST_NOTIFICATIONS',
]) ok(badging.includes('android.permission.' + p), '权限 ' + p);

console.log('== 4. 服务声明（xmltree）');
const tree = run(path.join(BT, 'aapt2.exe'), ['dump', 'xmltree', '--file', 'AndroidManifest.xml', APK]).out;
ok(/foregroundServiceType\(0x[0-9a-f]+\)=0x0*20/.test(tree), 'ShareService 前台服务类型 = mediaProjection');
ok(/android\.accessibilityservice\.AccessibilityService/.test(tree), 'ControlService 绑定 AccessibilityService');
ok(/name\(0x[0-9a-f]+\)="android\.accessibilityservice"/.test(tree), 'meta-data 声明无障碍配置');
ok(/android:exported/.test(tree) || /exported\(0x[0-9a-f]+\)/.test(tree), '组件 exported 显式声明');

console.log('== 5. 包内容');
const entries = run(path.join(JAVA_HOME, 'bin', 'jar.exe'), ['tf', APK]).out.split(/\r?\n/).map((s) => s.trim());
ok(entries.includes('classes.dex'), 'classes.dex');
ok(entries.includes('resources.arsc'), 'resources.arsc');
ok(entries.includes('res/xml/accessibility_service_config.xml'), '无障碍配置文件已打包');
ok(entries.includes('res/drawable/icon.png'), '应用图标已打包');
ok(entries.some((e) => /^META-INF\/.*\.(RSA|SF)$/.test(e)), 'v1 签名文件');

{
  // 直接从 zip 里解出 classes.dex（不依赖外部 unzip，避免临时目录权限问题）
  const zip = fs.readFileSync(APK);
  const SIG = 0x04034b50;
  let off = 0;
  let dex = null;
  while (off + 30 < zip.length) {
    if (zip.readUInt32LE(off) !== SIG) { off++; continue; }
    const method = zip.readUInt16LE(off + 8);
    const compSize = zip.readUInt32LE(off + 18);
    const nameLen = zip.readUInt16LE(off + 26);
    const extraLen = zip.readUInt16LE(off + 28);
    const name = zip.slice(off + 30, off + 30 + nameLen).toString('latin1');
    const dataOff = off + 30 + nameLen + extraLen;
    if (name === 'classes.dex') {
      const raw = zip.slice(dataOff, dataOff + compSize);
      dex = method === 8 ? zlib.inflateRawSync(raw) : raw;
      break;
    }
    off = dataOff + compSize;
  }
  ok(!!dex, 'classes.dex 可解出', dex ? `${(dex.length / 1024).toFixed(0)} KB` : '');
  const buf = dex || Buffer.alloc(0);
  for (const cls of ['MainActivity', 'ShareService', 'ControlService', 'WsClient']) {
    ok(buf.includes(Buffer.from('Lcom/family/help/' + cls + ';', 'utf8')), '类 com.family.help.' + cls);
  }
}

console.log('== 6. 协议端到端');
const e2e = run(process.execPath, [path.join(ROOT, 'tools', 'e2e.mjs')]);
const m = e2e.out.match(/结果：(\d+) 通过, (\d+) 失败/);
ok(e2e.status === 0 && m && Number(m[2]) === 0 && Number(m[1]) >= 11, '中继 + 控制端协议',
  m ? `${m[1]} 通过 / ${m[2]} 失败` : '未取得结果');

console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项失败 ❌`);
process.exit(failed === 0 ? 0 : 1);
