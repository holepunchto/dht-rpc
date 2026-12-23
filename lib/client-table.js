const peer = require('./peer')

// Every node that has answered one of our requests, used to start our own
// queries from the closest known nodes to the target instead of walking there
// from the routing table, which only keeps k nodes per row around our own id.
//
// Records live in one Uint32Array split into 2^bits buckets of BUCKET_SIZE
// fixed slots. A node goes in the bucket named by the top `bits` bits of its
// id. Ids are hashes, so the buckets fill evenly, and bucket (prefix ^ i)
// holds exactly the nodes whose XOR distance to the target starts with i, so
// visiting i = 0, 1, 2... walks the nodes in distance order.

const DEFAULT_MAX_SIZE = 16384 // 256 buckets, 384 KB
const BUCKET_SIZE = 64
const MIN_BITS = 4 // 16 buckets
// Halve the table once no bucket holds more than this. Merged pairs then hold at most
// two thirds of a bucket, far enough from full that it doesn't grow straight back.
const SHRINK_AT = Math.floor(BUCKET_SIZE / 3)
const WORDS = 6 // uint32 words per record

const ID_HI = 0 // id bytes 0-3, all lookups compare the first 8 bytes only
const ID_LO = 1 // id bytes 4-7
const HOST = 2
const PORT = 3
const FIRST_SEEN = 4 // seconds, when the node was added
const LAST_SEEN = 5 // seconds, last response

module.exports = class ClientTable {
  constructor({ maxSize = DEFAULT_MAX_SIZE } = {}) {
    this.size = 0
    this.bits = MIN_BITS
    this.maxBits = Math.max(MIN_BITS, Math.ceil(Math.log2(maxSize / BUCKET_SIZE)))
    this.counts = new Uint8Array(1 << this.bits)
    this.slots = new Uint32Array((BUCKET_SIZE * WORDS) << this.bits)
  }

  seen(id, host, port, now = seconds()) {
    const hi = readUint32(id, 0)
    const lo = readUint32(id, 4)

    const o = this._find(hi, lo)
    if (o === -1) this._insert(hi, lo, encodeHost(host), port, now)
    else this.slots[o + LAST_SEEN] = now
  }

  get(id) {
    const o = this._find(readUint32(id, 0), readUint32(id, 4))
    return o === -1 ? null : this._record(o)
  }

  remove(id) {
    const o = this._find(readUint32(id, 0), readUint32(id, 4))
    if (o === -1) return false

    const s = this.slots
    const b = s[o + ID_HI] >>> (32 - this.bits)
    const last = (b * BUCKET_SIZE + --this.counts[b]) * WORDS
    if (o !== last) s.copyWithin(o, last, last + WORDS)
    this.size--

    this._maybeShrink()
    return true
  }

  closest(target, k = 20) {
    const s = this.slots
    const hi = readUint32(target, 0)
    const lo = readUint32(target, 4)
    const prefix = hi >>> (32 - this.bits)
    const offsets = []

    // the record at offset a is closer to the target than the one at b
    const closer = (a, b) => {
      const x = (s[a + ID_HI] ^ hi) >>> 0
      const y = (s[b + ID_HI] ^ hi) >>> 0
      return x !== y ? x < y : (s[a + ID_LO] ^ lo) >>> 0 < (s[b + ID_LO] ^ lo) >>> 0
    }

    for (let i = 0; i < this.counts.length && offsets.length < k; i++) {
      const b = prefix ^ i
      const start = offsets.length
      const end = (b * BUCKET_SIZE + this.counts[b]) * WORDS

      // every node in this bucket is farther than those already kept, so insertion sort
      // the bucket into the tail, dropping whatever no longer fits in k
      for (let o = b * BUCKET_SIZE * WORDS; o < end; o += WORDS) {
        let j = offsets.length
        if (j < k) offsets.push(o)
        else if (!closer(o, offsets[--j])) continue

        for (; j > start && closer(o, offsets[j - 1]); j--) offsets[j] = offsets[j - 1]
        offsets[j] = o
      }
    }

    const result = new Array(offsets.length)
    for (let i = 0; i < offsets.length; i++) result[i] = this._record(offsets[i])
    return result
  }

  _record(o) {
    const s = this.slots
    const host = decodeHost(s[o + HOST])
    const port = s[o + PORT]

    return {
      id: peer.id(host, port),
      host,
      port,
      firstSeen: s[o + FIRST_SEEN],
      lastSeen: s[o + LAST_SEEN]
    }
  }

  _find(hi, lo) {
    const s = this.slots
    const b = hi >>> (32 - this.bits)
    const start = b * BUCKET_SIZE * WORDS
    const end = start + this.counts[b] * WORDS

    // 64 bits of a hash of the address, so a match is the same address
    for (let o = start; o < end; o += WORDS) {
      if (s[o + ID_HI] === hi && s[o + ID_LO] === lo) return o
    }

    return -1
  }

  _insert(hi, lo, host, port, now) {
    let b = hi >>> (32 - this.bits)

    while (this.counts[b] === BUCKET_SIZE) {
      // At maxSize the new node is dropped. The nodes we have were never shown to be down,
      // and replacing them would let whoever answers the most push them out.
      if (this.bits === this.maxBits) return

      this._resize(this.bits + 1)
      b = hi >>> (32 - this.bits)
    }

    const o = (b * BUCKET_SIZE + this.counts[b]++) * WORDS
    const s = this.slots
    s[o + ID_HI] = hi
    s[o + ID_LO] = lo
    s[o + HOST] = host
    s[o + PORT] = port
    s[o + FIRST_SEEN] = now
    s[o + LAST_SEEN] = now
    this.size++
  }

  _maybeShrink() {
    // the size check is cheap and rules out most removals before scanning the counts
    while (this.bits > MIN_BITS && this.size <= SHRINK_AT * this.counts.length) {
      for (let b = 0; b < this.counts.length; b++) {
        if (this.counts[b] > SHRINK_AT) return
      }
      this._resize(this.bits - 1)
    }
  }

  // Moves every record to its bucket under `bits`. Growing splits each bucket in two
  // on the next id bit and shrinking merges pairs, and neither can overflow a bucket:
  // growth only splits, and _maybeShrink only merges buckets that are a third full.
  _resize(bits) {
    const old = this.slots
    const oldCounts = this.counts

    this.bits = bits
    this.counts = new Uint8Array(1 << bits)
    this.slots = new Uint32Array((BUCKET_SIZE * WORDS) << bits)

    for (let b = 0; b < oldCounts.length; b++) {
      const start = b * BUCKET_SIZE * WORDS

      for (let j = 0; j < oldCounts[b]; j++) {
        const from = start + j * WORDS
        const nb = old[from + ID_HI] >>> (32 - bits)
        const to = (nb * BUCKET_SIZE + this.counts[nb]++) * WORDS
        this.slots.set(old.subarray(from, from + WORDS), to)
      }
    }
  }
}

function seconds() {
  return Math.floor(Date.now() / 1000)
}

function readUint32(buf, i) {
  return ((buf[i] << 24) | (buf[i + 1] << 16) | (buf[i + 2] << 8) | buf[i + 3]) >>> 0
}

// '1.2.3.4' -> 0x01020304
function encodeHost(host) {
  let n = 0
  let part = 0

  for (let i = 0; i < host.length; i++) {
    const c = host.charCodeAt(i)
    if (c === 46) {
      // '.'
      n = (n << 8) | part
      part = 0
    } else {
      part = part * 10 + (c - 48) // next decimal digit, 48 is '0'
    }
  }

  return ((n << 8) | part) >>> 0
}

function decodeHost(n) {
  return (n >>> 24) + '.' + ((n >>> 16) & 255) + '.' + ((n >>> 8) & 255) + '.' + (n & 255)
}
