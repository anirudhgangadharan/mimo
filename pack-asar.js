const fs = require('fs');
const path = require('path');
const asar = require('./node_modules/@electron/asar');

const projectRoot = __dirname;
const stagingDir = path.join(projectRoot, 'dist', 'asar-staging');
const outputAsar = path.join(projectRoot, 'dist', 'win-unpacked', 'resources', 'app.asar');

if (fs.existsSync(stagingDir)) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
}
fs.mkdirSync(stagingDir, { recursive: true });
fs.mkdirSync(path.join(stagingDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(stagingDir, 'renderer'), { recursive: true });

function copyFile(src, dest) {
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(src)) {
    const s = path.join(src, item);
    const d = path.join(dest, item);
    if (fs.statSync(s).isDirectory()) {
      copyDir(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

copyFile(path.join(projectRoot, 'main.js'), path.join(stagingDir, 'main.js'));
copyFile(path.join(projectRoot, 'preload.js'), path.join(stagingDir, 'preload.js'));
copyFile(path.join(projectRoot, 'package.json'), path.join(stagingDir, 'package.json'));
copyFile(path.join(projectRoot, 'src', 'exportHelper.js'), path.join(stagingDir, 'src', 'exportHelper.js'));
copyDir(path.join(projectRoot, 'renderer'), path.join(stagingDir, 'renderer'));

async function build() {
  await asar.createPackage(stagingDir, outputAsar);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  console.log('Successfully packed app.asar to:', outputAsar);
}

build().catch(console.error);
