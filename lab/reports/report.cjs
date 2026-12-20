'use strict';
const fs = require('node:fs');
// Both inputs are supplied by the closed registry, never by an HTTP request.
const { compare } = require(process.argv[2]);
const results = compare(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));
console.log(JSON.stringify(results));
if (results.some((row) => !row.summary.pass)) process.exitCode = 1;
