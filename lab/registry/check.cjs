'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { filesIn } = require('./inventory.cjs');
const { discover } = require('./manifest.cjs');

function inspect(root, files, suites) {
  const missing = new Set(files),
    owners = new Map(),
    errors = [];
  for (const s of suites) {
    if (s.tier === 'inventory') continue;
    for (const file of s.registeredFiles || s.files) {
      const location = path.relative(root, path.resolve(s.base, file));
      if (location.startsWith('..' + path.sep) || path.isAbsolute(location)) continue;
      const relative = location.split(path.sep).join('/');
      if (owners.has(relative))
        errors.push('Duplicate ' + relative + ' in ' + owners.get(relative) + ' and ' + s.id);
      owners.set(relative, s.id);
      missing.delete(relative);
      if (
        !fs.existsSync(path.resolve(root, relative)) &&
        !(s.report && relative === 'lab/suites/browser/frames/trace.json')
      )
        errors.push('Missing ' + relative + ' in ' + s.id);
    }
  }
  for (const f of missing) errors.push('Unregistered ' + f);
  return errors;
}
function check(
  root,
  sdkRoot = process.env.MIA_LAB_SDK_ROOT || path.join(require('node:os').homedir(), 'Documents/mia-sdk'),
) {
  const suites = discover({ root, sdkRoot }),
    ids = new Set(),
    errors = [];
  // Optional checkouts may sit beneath the product root. Count their
  // registrations only against their own Git index, even when absent.
  const external = new Set([sdkRoot, path.join(sdkRoot, 'mia-browser-use')]);
  let total = 0;
  for (const s of suites) {
    if (ids.has(s.id)) errors.push('Duplicate suite ID ' + s.id);
    ids.add(s.id);
  }
  for (const dir of [root, path.join(sdkRoot, 'mia_platform_sdk'), path.join(sdkRoot, 'mia-browser-use')]) {
    if (dir !== root && !fs.existsSync(path.join(dir, '.git'))) continue;
    const files = filesIn(dir);
    if (!files.length) errors.push('Test discovery returned no files in ' + path.basename(dir));
    total += files.length;
    const owned = suites.filter((s) =>
      dir === root ? !external.has(s.base) || s.base === root : external.has(s.base),
    );
    errors.push(...inspect(dir, files, owned));
  }
  if (errors.length) throw Error(errors.join('\n'));
  return total;
}
module.exports = { check, inspect };
