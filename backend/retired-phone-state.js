'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The retired phone link stored a traffic secret beside the local database.
// Unlink only that exact entry; never read it or follow a symbolic link.
function removeRetiredPhoneState(dataDirectory) {
  const file = path.join(dataDirectory, 'remote-link.json');
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

module.exports = { removeRetiredPhoneState };
