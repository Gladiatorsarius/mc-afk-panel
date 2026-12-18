'use strict'

const registry = require('prismarine-registry')
const chunk = require('prismarine-chunk/src/pc/1.18/chunk')

// The one advertised Java version uses the 1.18+ Java column format. Do not
// pull in Bedrock or older formats (or their binary protocol parsers).
module.exports = version => chunk(registry(version))
