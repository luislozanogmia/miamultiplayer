'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// The manual installer writes into this fresh directory. Bind its marker to
// the directory inode so copying it to a different profile cannot opt it in.
const prefix = 'mia-lab-install-';
function identity(home) {
  const st = fs.lstatSync(home);
  return [st.uid, st.dev, st.ino, home].join(':');
}
function createHome() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  fs.writeFileSync(path.join(home, '.mia-lab-disposable'), identity(home), { flag: 'wx', mode: 0o600 });
  return home;
}
function verifyHome(home) {
  const invalid = () => { throw Error('Use a private disposable home created with npm run lab -- create-home.'); };
  if (!process.getuid || path.dirname(home) !== fs.realpathSync(os.tmpdir()) ||
      !/^mia-lab-install-[A-Za-z0-9]{6}$/.test(path.basename(home)) || fs.realpathSync(home) !== home) invalid();
  for (const current of [os.homedir(), os.userInfo().homedir]) {
    const real = fs.realpathSync(current);
    if (home === real || home.startsWith(real + path.sep)) invalid();
  }
  const marker = path.join(home, '.mia-lab-disposable');
  for (const file of [home, marker]) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.uid !== process.getuid() || (st.mode & 0o077) ||
        (file === home ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) invalid();
  }
  if (fs.readFileSync(marker, 'utf8') !== identity(home)) invalid();
  for (const relative of ['.miaos/install-manifest.json', '.local/share/miaos/app/backend',
    '.local/share/miaos/hermes', '.local/share/miaos/bin/hermes', '.local/bin/miaos-bot',
    '.local/bin/miaos-desktop', '.local/bin/ghost-cli', '.miaos/ghost-cli']) {
    const file = path.join(home, relative);
    if (fs.realpathSync(file) !== file) invalid();
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(home, '.miaos/install-manifest.json'), 'utf8'));
  if (manifest.miaosInstall !== path.join(home, '.local/share/miaos/app')) invalid();
}

// A loopback address alone could select the operator's live server. Verify
// that the installed miaos-local process owns this exact listener on Linux.
function verifyServer(home, port, pid) {
  const invalid = () => { throw Error('Select the disposable miaos-local listener using MIA_LAB_SERVER_PID.'); };
  if (process.platform !== 'linux' || !/^[1-9][0-9]*$/.test(pid || '')) invalid();
  const proc = '/proc/' + pid;
  if (fs.statSync(proc).uid !== process.getuid() ||
      fs.realpathSync(proc + '/cwd') !== path.join(home, '.local/share/miaos/app/backend')) invalid();
  const env = fs.readFileSync(proc + '/environ', 'utf8').split('\0');
  if (!env.includes('HOME=' + home) || !env.includes('DB_PATH=' + home + '/.miaos/mia-os.db') ||
      !env.includes('DATA_DIR=' + home + '/.miaos/data')) invalid();
  const address = '0100007F:' + Number(port).toString(16).padStart(4, '0').toUpperCase();
  const listeners = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n')
    .map(line => line.trim().split(/\s+/)).filter(fields => fields[1] === address && fields[3] === '0A');
  if (listeners.length !== 1 || !fs.readdirSync(proc + '/fd').some(fd => {
    try { return fs.readlinkSync(proc + '/fd/' + fd) === 'socket:[' + listeners[0][9] + ']'; }
    catch { return false; }
  })) invalid();
}
module.exports = { createHome, verifyHome, verifyServer };
