/**
 * build.mjs —— 不用 Gradle 的手工打包流水线（纯 Java + 手写 WebSocket，无第三方依赖）
 * aapt2 编译资源 → 链接 base.apk → javac → d8 → 塞入 classes.dex → zipalign → apksigner
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TC = path.resolve(ROOT, '../../.toolchain');
const SDK = path.join(TC, 'android-sdk');
const BT = path.join(SDK, 'build-tools', '34.0.0');
const PLATFORM = path.join(SDK, 'platforms', 'android-34', 'android.jar');
const JAVA_HOME = path.join(TC, 'jdk', 'jdk-17.0.13+11');
const BUILD = path.join(ROOT, 'build');
const OUT_DIR = path.join(ROOT, 'out');
const KEYSTORE = path.join(ROOT, 'keystore', 'familyhelp.jks');
const KS_PASS = process.env.KS_PASS || 'familyhelp2026'; // 可用环境变量覆盖；默认值只对本机这份未提交的 keystore 有意义
const ALIAS = 'familyhelp';

const VERSION = '1.0.0';
const VERSION_CODE = '1';
const MIN_SDK = '26';

const ENV = {
  ...process.env,
  JAVA_HOME,
  PATH: JAVA_HOME + '\\bin;' + (process.env.PATH || ''),
};

const isBat = (p) => /\.bat$/i.test(p);

function run(cmd, args, opts = {}) {
  // Node 24 不能直接 spawn .bat（EINVAL），必须经 cmd.exe
  let realCmd = cmd;
  let realArgs = args;
  if (isBat(cmd)) {
    realCmd = process.env.ComSpec || 'cmd.exe';
    realArgs = ['/d', '/s', '/c', '"' + cmd + '"', ...args];
  }
  const r = spawnSync(realCmd, realArgs, {
    encoding: 'utf8',
    stdio: 'pipe',
    env: ENV,
    ...opts,
    windowsVerbatimArguments: isBat(cmd),
  });
  if (r.status !== 0) {
    console.error('\nFAILED:', cmd, args.join(' '));
    console.error(r.stdout || '');
    console.error(r.stderr || '');
    process.exit(1);
  }
  return (r.stdout || '') + (r.stderr || '');
}

const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true });
const mkdir = (p) => fs.mkdirSync(p, { recursive: true });

for (const d of ['classes', 'dex']) {
  rmrf(path.join(BUILD, d));
  mkdir(path.join(BUILD, d));
}
mkdir(OUT_DIR);

console.log('• aapt2 编译资源');
rmrf(path.join(BUILD, 'res.zip'));
run(path.join(BT, 'aapt2.exe'), ['compile', '--dir', path.join(ROOT, 'res'), '-o', path.join(BUILD, 'res.zip')]);

console.log('• aapt2 链接');
const baseApk = path.join(BUILD, 'base.apk');
rmrf(baseApk);
run(path.join(BT, 'aapt2.exe'), [
  'link', '-o', baseApk,
  '-I', PLATFORM,
  '--manifest', path.join(ROOT, 'AndroidManifest.xml'),
  '-R', path.join(BUILD, 'res.zip'),
  '--min-sdk-version', MIN_SDK,
  '--target-sdk-version', '34',
  '--version-code', VERSION_CODE,
  '--version-name', VERSION,
  '--auto-add-overlay',
]);

console.log('• javac');
const srcDir = path.join(ROOT, 'src');
const javaFiles = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.java')) javaFiles.push(p);
  }
})(srcDir);
run(path.join(JAVA_HOME, 'bin', 'javac.exe'), [
  '-encoding', 'UTF-8',
  '-source', '8', '-target', '8',
  '-Xlint:-options',
  '-classpath', PLATFORM,
  '-d', path.join(BUILD, 'classes'),
  ...javaFiles,
]);

console.log('• d8');
const classFiles = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.class')) classFiles.push(p);
  }
})(path.join(BUILD, 'classes'));
run(path.join(BT, 'd8.bat'), [
  '--release', '--min-api', MIN_SDK,
  '--lib', PLATFORM,
  '--output', path.join(BUILD, 'dex'),
  ...classFiles,
]);

console.log('• 合并 classes.dex');
const withDex = path.join(BUILD, 'with-dex.apk');
fs.copyFileSync(baseApk, withDex);
const zipTry = spawnSync('zip', ['-q', '-X', '-j', withDex, path.join(BUILD, 'dex', 'classes.dex')], { encoding: 'utf8' });
if (zipTry.status !== 0) {
  run(path.join(JAVA_HOME, 'bin', 'jar.exe'), [
    '--update', '--file', withDex, '-C', path.join(BUILD, 'dex'), 'classes.dex',
  ]);
}

console.log('• zipalign');
const aligned = path.join(BUILD, 'aligned.apk');
rmrf(aligned);
run(path.join(BT, 'zipalign.exe'), ['-f', '-p', '4', withDex, aligned]);

if (!fs.existsSync(KEYSTORE)) {
  console.log('• 生成签名密钥');
  mkdir(path.dirname(KEYSTORE));
  run(path.join(JAVA_HOME, 'bin', 'keytool.exe'), [
    '-genkeypair', '-keystore', KEYSTORE, '-alias', ALIAS,
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
    '-storepass', KS_PASS, '-keypass', KS_PASS,
    '-dname', 'CN=FamilyHelp, OU=Dev, O=FamilyHelp, L=Beijing, ST=Beijing, C=CN',
  ]);
}

console.log('• apksigner 签名');
const finalApk = path.join(OUT_DIR, `小帮手-${VERSION}.apk`);
rmrf(finalApk);
run(path.join(BT, 'apksigner.bat'), [
  'sign',
  '--ks', KEYSTORE,
  '--ks-key-alias', ALIAS,
  '--ks-pass', 'pass:' + KS_PASS,
  '--key-pass', 'pass:' + KS_PASS,
  '--v1-signing-enabled', 'true',
  '--v2-signing-enabled', 'true',
  '--v3-signing-enabled', 'true',
  '--min-sdk-version', MIN_SDK,
  '--out', finalApk,
  aligned,
]);

const info = run(path.join(BT, 'apksigner.bat'), ['verify', '--print-certs', finalApk]);
console.log(info.trim().split('\n').slice(0, 4).join('\n'));
console.log('✅ 完成：' + finalApk + '  (' + (fs.statSync(finalApk).size / 1024).toFixed(0) + 'KB)');
