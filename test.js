const test = require('brittle')
const suspend = require('test-suspend')
const UDX = require('udx-native')
const Table = require('kademlia-routing-table')
const sodium = require('sodium-universal')
const b4a = require('b4a')
const DHT = require('./')
const peer = require('./lib/peer.js')
const ClientTable = require('./lib/client-table.js')
const { DOWN_HINT } = require('./lib/commands.js')

test('bootstrapper', async function (t) {
  const port = await freePort()

  const node = createBootstrapper(port)

  await node.fullyBootstrapped()

  if (node.address().family === 4) {
    t.is(node.address().host, '127.0.0.1')
    t.is(node.address().family, 4)
  } else {
    t.is(node.address().host, '::')
    t.is(node.address().family, 6)
  }
  t.is(node.address().port, port)

  await node.destroy()
})

test('bootstrapper - bind host', async function (t) {
  const port = await freePort()

  const node = createBootstrapper(port)

  await node.fullyBootstrapped()
  t.is(node.address().host, '127.0.0.1')
  t.is(node.address().family, 4)
  t.is(node.address().port, port)

  await node.destroy()
})

test('bootstrapper - opts.bootstrap', async function (t) {
  const port1 = await freePort()
  let port2 = await freePort()

  // Ensure they don't pick the same port
  while (port1 === port2) {
    port2 = await freePort()
  }

  const node1 = createBootstrapper(port1)
  await node1.fullyBootstrapped()

  const bootstrap = [{ host: '127.0.0.1', port: node1.address().port }]
  const node2 = createBootstrapper(port2, { bootstrap })
  await node2.fullyBootstrapped()

  t.is(node1.bootstrapNodes.length, 0)
  t.alike(node2.bootstrapNodes, bootstrap)

  await node1.destroy()
  await node2.destroy()
})

test('bootstrapper - port and host are required', function (t) {
  t.plan(3)

  try {
    DHT.bootstrapper()
  } catch (error) {
    t.is(error.message, 'Port is required')
  }

  try {
    DHT.bootstrapper(0)
  } catch (error) {
    t.is(error.message, 'Port is required')
  }

  try {
    DHT.bootstrapper(49737)
  } catch (error) {
    t.is(error.message, 'Host is required')
  }
})

test('make tiny swarm', async function (t) {
  await makeSwarm(2, t)
  t.pass('could make swarm')
})

test('metrics', async function (t) {
  const [swarm1, swarm2] = await makeSwarm(2, t)

  const pingProm = swarm1.ping({ host: swarm2.host, port: swarm2.port })
  t.alike(swarm1.stats.commands.ping, { tx: 1, rx: 0 }, 'ping sent')
  await pingProm
  t.alike(swarm1.stats.commands.ping, { tx: 1, rx: 1 }, 'ping resp')
})

test('metrics - query requests', async function (t) {
  const swarm = await makeSwarm(10, t)
  const node = swarm[9]
  const { queries } = node.stats

  const closed = []
  node.on('query-close', (q) => closed.push(q))

  // a self lookup may still be running, so look at what the background queries don't account for
  const foreground = () => ({
    total: queries.total - queries.background.total,
    requests: queries.requests - queries.background.requests
  })

  t.alike(foreground(), { total: 0, requests: 0 }, 'bootstrapping only ran background queries')
  t.ok(queries.background.requests > 0, 'bootstrapping sent requests')

  const q = node.findNode(swarm[0].table.id)
  await q.finished()

  t.ok(q.requests >= q.closestReplies.length, 'at least one request per closest reply')
  t.alike(foreground(), { total: 1, requests: q.requests }, 'query and its requests counted')

  const bg = node._backgroundQuery(node.table.id)
  await bg.finished()

  t.ok(bg.requests > 0, 'background query sent requests')
  t.alike(foreground(), { total: 1, requests: q.requests }, 'background query counted apart')

  t.ok(closed.includes(q) && closed.includes(bg), 'query-close emitted for both queries')
  t.is(q.background, false, 'query is not flagged as background')
  t.is(bg.background, true, 'background query is flagged')

  const destroyed = node.findNode(swarm[0].table.id)
  destroyed.destroy()
  await new Promise((resolve) => destroyed.once('close', resolve))
  t.is(closed[closed.length - 1], destroyed, 'query-close emitted for a destroyed query')
})

test('delayed ping', async function (t) {
  const [swarm1, swarm2] = await makeSwarm(2, t)
  let delayed = false
  const timer = setTimeout(() => {
    delayed = true
  }, 1_100)

  await swarm1.delayedPing({ host: swarm2.host, port: swarm2.port }, 1_100)
  clearTimeout(timer)
  t.ok(delayed, 'ping delayed for at least 1.1 seconds')
})

test('delayed ping - rejects when delay exceeds client cap', async function (t) {
  const [swarm1, swarm2] = await makeSwarm(2, t)
  t.exception(
    async () => await swarm1.delayedPing({ host: swarm2.host, port: swarm2.port }, 10_001),
    /Delay exceeds max delay: 10000ms/
  )
})

test('delayed ping - server times out when exceeding delay', async function (t) {
  const swarmServer = createDHT({ ephemeral: false, firewalled: false, maxPingDelay: 1_000 })
  await swarmServer.fullyBootstrapped()
  t.teardown(async function () {
    await swarmServer.destroy()
  })

  const swarmClient = createDHT({
    ephemeral: false,
    firewalled: false,
    bootstrap: [`localhost:${swarmServer.address().port}`]
  })
  await swarmClient.fullyBootstrapped()
  t.teardown(async function () {
    await swarmClient.destroy()
  })

  await t.exception(
    () => swarmClient.delayedPing({ host: swarmServer.host, port: swarmServer.port }, 1_001),
    /REQUEST_TIMEOUT/
  )
})

test('make bigger swarm', { timeout: 120000 }, async function (t) {
  const swarm = await makeSwarm(500, t)

  const targetNode = swarm[25]
  const target = targetNode.id

  let q = swarm[499].findNode(target)
  let messages = 0
  let found = false

  for await (const data of q) {
    messages++
    if (data.from.id && data.from.id.equals(target)) {
      found = true
      break
    }
  }

  const replies = q.closestReplies
  t.ok(found, 'found target in ' + messages + ' message(s)')

  q = swarm[490].findNode(target, { nodes: q.closestNodes })
  messages = 0
  found = false

  for await (const data of q) {
    messages++
    if (data.from.id && data.from.id.equals(target)) {
      found = true
      break
    }
  }

  t.ok(found, 'found target again in ' + messages + ' message(s)')

  q = swarm[470].findNode(target, { replies })
  messages = 0
  found = false

  for await (const data of q) {
    messages++
    if (data.from.id && data.from.id.equals(target)) {
      found = true
      break
    }
  }

  t.ok(found, 'found target again in ' + messages + ' message(s) with original replies')

  const { firewalled, host, port } = swarm[490]

  t.is(firewalled, false)
  t.is(port, swarm[490].address().port)
  t.ok(host)

  // Sanity check: nobody timed out, so there should be no down hints sent
  let downRx = 0
  let downTx = 0
  for (const x of swarm) {
    downRx += x.stats.commands.downHint.rx
    downTx += x.stats.commands.downHint.tx
  }
  t.is(downRx, 0, 'no down hints received')
  t.is(downTx, 0, 'no down hints sent')
})

test('commit after query', async function (t) {
  const swarm = await makeSwarm(100, t)
  const BEFORE = 0
  const AFTER = 1

  let commits = 0

  for (const node of swarm) {
    node.on('request', function (req) {
      if (req.command === BEFORE) {
        return req.reply(null)
      }
      if (req.command === AFTER && req.token) {
        commits++
        return req.reply(null)
      }
    })
  }

  const q = swarm[42].query(
    { command: BEFORE, target: swarm[0].table.id },
    {
      commit(m, dht, query) {
        return dht.request({ command: AFTER, target: query.target, token: m.token }, m.from)
      }
    }
  )

  await q.finished()

  t.is(commits, swarm[42].table.k)
})

test('map query stream', async function (t) {
  const swarm = await makeSwarm(10, t)

  const expected = []
  const q = swarm[0].findNode(swarm[0].table.id, {
    map(data) {
      if (expected.length > 3) return null
      expected.push(data.from.id)
      return data.from.id
    }
  })

  const buf = []
  q.on('data', (data) => buf.push(data))

  await q.finished()

  t.ok(expected.length > 0)
  t.alike(buf, expected)
})

test('timeouts', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  let tries = 0
  const NOPE = 52

  t.plan(8)

  b.on('request', function (req) {
    if (req.command === NOPE) {
      tries++
      t.pass('ignoring request')
    }
  })

  const q = a.query({ command: NOPE, target: Buffer.alloc(32) })
  await q.finished()

  t.is(tries, 6)
  t.is(a.stats.commands.downHint.tx, 1, 'a sent a down-hint message')
})

test('timeouts - downhints disabled', async function (t) {
  const [, a, b] = await makeSwarm(3, t, { sendDownHints: false })
  let tries = 0
  // Set to same command as DOWN_HINT but not internal to prove only DOWN_HINT is not sent
  const LOOKUP = DOWN_HINT // Command used in hyperdht
  const NOPE = LOOKUP

  t.plan(8)

  b.on('request', function (req) {
    if (req.command === NOPE) {
      tries++
      t.pass('ignoring request')
    }
  })

  const q = a.query({ command: NOPE, target: Buffer.alloc(32) })
  await q.finished()

  t.is(tries, 6)
  t.is(a.stats.commands.downHint.tx, 0, 'didnt send a down-hint message')
})

test('request with/without retries', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  let tries = 0
  const NOPE = 442

  b.on('request', function (req) {
    if (req.command === NOPE) {
      tries++
      t.pass('ignoring request')
    }
  })

  try {
    await a.request({ command: NOPE }, { host: '127.0.0.1', port: b.address().port })
  } catch {
    // do nothing
  }

  t.is(tries, 4)
  t.is(a.stats.requests.retries, 4 - 1, 'retried n - 1 times')

  try {
    await a.request(
      { command: NOPE },
      { host: '127.0.0.1', port: b.address().port },
      { retry: false }
    )
  } catch {
    // do nothing
  }

  t.is(tries, 5)
  t.is(a.stats.requests.retries, 4 - 1, 'didnt retry')
})

test('ratelimit downhint commands', async function (t) {
  const [, a, b, c] = await makeSwarm(4, t, { downHintsRateLimit: 1 })
  let tries = 0
  const NOPE = 52

  t.plan(3 + 4)

  b.on('request', function (req) {
    if (req.command === NOPE) {
      tries++
      t.pass('ignoring request')
    }
  })

  const queryOpts = { retries: 0 }
  const q = a.query({ command: NOPE, target: b.id }, queryOpts)
  await q.finished()

  const q2 = a.query({ command: NOPE, target: b.id }, queryOpts)
  await q2.finished()

  t.is(tries, 2)
  t.is(a.stats.commands.downHint.tx, 1, 'didnt send more than ratelimit')

  if ((a._tick + 1) % 8 === 0) a._tick++ // ensure ontick doesn't make requests
  if (a._refreshTicks <= 1) a._refreshTicks = 60
  a._ontick() // Simulate waiting for tick

  const q3 = a.query({ command: NOPE, target: b.id }, queryOpts)
  await q3.finished()

  t.is(tries, 3)
  t.is(a.stats.commands.downHint.tx, 2, 'rate limit was reset on tick')
})

test('ratelimit downhint can be 0', async function (t) {
  const [, a, b, c] = await makeSwarm(4, t, { downHintsRateLimit: 0 })
  let tries = 0
  const NOPE = 52

  t.plan(3 + 4)

  b.on('request', function (req) {
    if (req.command === NOPE) {
      tries++
      t.pass('ignoring request')
    }
  })

  const queryOpts = { retries: 0 }
  const q = a.query({ command: NOPE, target: b.id }, queryOpts)
  await q.finished()

  const q2 = a.query({ command: NOPE, target: b.id }, queryOpts)
  await q2.finished()

  t.is(tries, 2)
  t.is(a.stats.commands.downHint.tx, 0, 'didnt send down hint')

  if ((a._tick + 1) % 8 === 0) a._tick++ // ensure ontick doesn't make requests
  if (a._refreshTicks <= 1) a._refreshTicks = 60
  a._ontick() // Simulate waiting for tick

  const q3 = a.query({ command: NOPE, target: b.id }, queryOpts)
  await q3.finished()

  t.is(tries, 3)
  t.is(a.stats.commands.downHint.tx, 0, 'didnt send down hint after tick')
})

test('shorthand commit', async function (t) {
  const swarm = await makeSwarm(40, t)

  let tokens = 0
  let notTokens = 0

  for (const node of swarm) {
    node.on('request', function (req) {
      if (req.token) tokens++
      else notTokens++
      req.reply(null)
    })
  }

  const q = swarm[0].query({ command: 42, target: Buffer.alloc(32) }, { commit: true })

  await q.finished()

  t.is(tokens, 20)
  t.ok(notTokens >= tokens)
})

test('commit fails when the closest nodes reply without a token', async function (t) {
  const swarm = await makeSwarm(20, t)

  for (const node of swarm) {
    node.on('request', function (req) {
      req.reply(null, { token: false })
    })
  }

  const q = swarm[0].query({ command: 42, target: Buffer.alloc(32) }, { commit: true })

  let error = null

  try {
    await q.finished()
  } catch (err) {
    error = err
  }

  t.ok(q.closestReplies.length > 0, 'the query itself succeeded')
  t.ok(
    q.closestReplies.every((reply) => reply.token === null),
    'no closest reply carried a token'
  )
  t.is(error?.message, 'No token received for closest node', 'autoCommit rejected every reply')
})

test('findNode with commit: true can never commit', async function (t) {
  const swarm = await makeSwarm(10, t)

  // The internal FIND_NODE handler always replies with sendReply(0, null, false, true),
  // ie token = false, so autoCommit has nothing to commit with.
  const q = swarm[0].findNode(Buffer.alloc(32), { commit: true })

  let error = null

  try {
    await q.finished()
  } catch (err) {
    error = err
  }

  t.ok(q.closestReplies.length > 0, 'the query itself succeeded')
  t.ok(
    q.closestReplies.every((reply) => reply.token === null),
    'internal FIND_NODE replies never carry a token'
  )
  t.is(error?.message, 'No token received for closest node', 'autoCommit rejected every reply')
})

test('forward commit replies to the stream', async function (t) {
  const swarm = await makeSwarm(40, t)

  for (const node of swarm) {
    node.on('request', function (req) {
      req.reply(req.token ? Buffer.from('commit') : Buffer.from('query'))
    })
  }

  const q = swarm[0].query(
    { command: 42, target: Buffer.alloc(32) },
    { commit: true, forwardCommit: true }
  )

  let commits = 0
  let queries = 0

  for await (const data of q) {
    if (data.value.toString() === 'commit') {
      t.ok(data.token, 'commit replies carry a token')
      commits++
    } else {
      queries++
    }
  }

  t.is(commits, 20)
  t.ok(queries >= commits)
})

test('after fullyBootstrapped it is always bound', async function (t) {
  t.plan(2)

  const node = createDHT()

  node.on('listening', function () {
    t.pass('is listening')
  })

  await node.fullyBootstrapped()
  const addr = node.address()

  t.ok(typeof addr.port, 'is number')

  await node.destroy()
})

test('timeouts when commiting', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  let tries = 0
  const NOPE = 41

  b.on('request', function (req) {
    if (req.command === NOPE) {
      tries++
      t.pass('ignoring request')
    }
  })

  const q = a.query({ command: NOPE, target: Buffer.alloc(32) }, { commit: true })
  let error = null

  try {
    await q.finished()
  } catch (err) {
    error = err
  }

  t.ok(error, 'commit should fail')
  t.is(tries, 6)
})

test('toArray', async function (t) {
  const [bootstrap, a, b] = await makeSwarm(3, t)

  t.alike(a.toArray(), [{ host: '127.0.0.1', port: b.address().port }])
  t.alike(b.toArray(), [{ host: '127.0.0.1', port: a.address().port }])
  t.alike(
    bootstrap.toArray().sort(cmpNodes),
    [
      { host: '127.0.0.1', port: a.address().port },
      { host: '127.0.0.1', port: b.address().port }
    ].sort(cmpNodes)
  )

  t.alike(bootstrap.toArray({ limit: 0 }), [])
  t.alike(bootstrap.toArray({ limit: 1 }), [{ host: '127.0.0.1', port: b.address().port }])
  t.alike(
    bootstrap.toArray({ limit: 2 }).sort(cmpNodes),
    [
      { host: '127.0.0.1', port: a.address().port },
      { host: '127.0.0.1', port: b.address().port }
    ].sort(cmpNodes)
  )
  t.alike(
    bootstrap.toArray({ limit: 10 }).sort(cmpNodes),
    [
      { host: '127.0.0.1', port: a.address().port },
      { host: '127.0.0.1', port: b.address().port }
    ].sort(cmpNodes)
  )
})

test('addNode / nodes option', async function (t) {
  const [bootstrap, a] = await makeSwarm(2, t)

  a.on('request', function (req) {
    t.is(req.value, null, 'expected data')
    req.reply(Buffer.from('world'))
  })

  await bootstrap.fullyBootstrapped()
  await a.fullyBootstrapped()

  const b = createDHT({
    ephemeral: false,
    nodes: [{ host: '127.0.0.1', port: a.address().port }]
  })
  await b.fullyBootstrapped()

  const bNodes = b.toArray()

  t.alike(bNodes, [{ host: '127.0.0.1', port: a.address().port }])

  const responses = []
  for await (const data of b.query({ command: 52, target: a.id })) {
    responses.push(data)
  }

  t.is(responses.length, 1, 'one response')
  t.alike(responses[0].value, Buffer.from('world'), 'responded')

  const aNodes = a.toArray()

  t.alike(aNodes, [{ host: '127.0.0.1', port: b.address().port }])

  await b.destroy()
})

test('set bind', async function (t) {
  const port = await freePort()

  const a = createDHT({ port, firewalled: false })
  await a.fullyBootstrapped()

  t.alike(a.address().port, port, 'bound to explicit port')

  const b = createDHT({ port })
  await b.fullyBootstrapped()

  t.not(b.address().port, port, 'bound to different port as explicit one is taken')

  await a.destroy()
  await b.destroy()
})

test('destroy after the bind fails on a taken port', async function (t) {
  t.plan(3)

  const udx = new UDX()
  const taken = udx.createSocket()
  taken.bind(0, '127.0.0.1')
  t.teardown(() => taken.close())

  const node = createDHT({ port: taken.address().port, anyPort: false })

  node.io.networkInterfaces.once('close', function () {
    t.pass('network interfaces watcher closed')
  })

  await t.exception(node.fullyBootstrapped(), { code: 'EADDRINUSE' })
  await node.destroy()
  t.pass('destroyed')
})

test('passing in a port gets translated into a 5-port range', async function (t) {
  const port = await freePort()
  const a = createDHT({ port, firewalled: false })
  t.alike(a.io.portRange, [port, port + 5])

  await a.fullyBootstrapped()
  t.alike(a.address().port, port, 'passed-in port gets precedence')

  await a.destroy()
})

test.skip('bind with port range', async function (t) {
  // WARNING: flaky tests (assumes the entire port range is free)
  // So best to skip when run in CI's
  const port = await freePort()
  const portRange = [port, port + 3]

  const a = createDHT({ port: portRange, firewalled: false })
  await a.fullyBootstrapped()
  t.alike(a.address().port, port, 'bound to explicit port')

  const b = createDHT({ port: portRange, firewalled: false })
  await b.fullyBootstrapped()
  t.is(b.address().port, port + 1, 'bound to next port')

  const c = createDHT({ port: portRange, firewalled: false })
  await c.fullyBootstrapped()
  t.is(c.address().port, port + 2, 'bound to next port')

  const d = createDHT({ port: portRange, firewalled: false })
  await d.fullyBootstrapped()
  // Note: flaky, since it could still bind to that port randomly
  t.not(d.address().port, port + 3, 'not bound to next port')

  await a.destroy()
  await b.destroy()
  await c.destroy()
  await d.destroy()
})

test('relay', async function (t) {
  const [, a, b, c] = await makeSwarm(4, t)

  const ROUTE = 1

  b.on('request', function (req) {
    t.is(req.command, ROUTE, 'b got request')
    const value = Buffer.concat([req.value, Buffer.from('b')])

    if (req.from.port === a.address().port) {
      req.relay(value, { host: '127.0.0.1', port: c.address().port })
      return
    }

    t.is(req.from.port, c.address().port, 'relayed back from c')
    req.reply(value, { to: { host: '127.0.0.1', port: a.address().port } })
  })

  c.on('request', function (req) {
    t.is(req.command, ROUTE, 'c got request')
    t.is(req.from.port, b.address().port, 'from b')
    const value = Buffer.concat([req.value, Buffer.from('c')])
    req.relay(value, req.from)
  })

  const res = await a.request(
    { command: ROUTE, value: Buffer.from('a') },
    { host: '127.0.0.1', port: b.address().port }
  )

  t.alike(res.value, Buffer.from('abcb'))
  t.is(res.from.port, b.address().port, 'reply comes from the node a sent to')
  t.is(res.to.port, a.address().port)
})

test('tids are not sequential', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  const NOPE = 442

  b.on('request', function () {
    // never reply, so the requests stay in flight
  })

  const s = a.session()
  const to = { host: '127.0.0.1', port: b.address().port }
  const p = []

  for (let i = 0; i < 200; i++) p.push(s.request({ command: NOPE }, to))

  const tids = s.inflight.map((req) => req.tid)

  s.destroy()
  await Promise.allSettled(p)

  let sequential = 0
  for (let i = 1; i < tids.length; i++) {
    if (tids[i] === ((tids[i - 1] + 1) & 0xffff)) sequential++
  }

  // ~200 / 65536 expected for random tids
  t.ok(sequential < 5, `${sequential} of ${tids.length - 1} tids followed the previous one`)
})

test('a reply does not settle a request that was not sent yet', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  const ECHO = 443
  const received = []

  b.on('request', function (req) {
    if (req.command !== ECHO) return
    received.push(b4a.toString(req.value))
    req.reply(req.value)
  })

  const to = { host: '127.0.0.1', port: b.address().port }

  // y waits behind a full congestion window while x is sent, with the same tid
  const randomTid = a.io._randomTid
  const isFull = a.io.congestion.isFull
  a.io._randomTid = () => 4242
  a.io.congestion.isFull = () => true
  const y = a.request({ command: ECHO, value: b4a.from('y') }, to)
  a.io.congestion.isFull = isFull
  const x = a.request({ command: ECHO, value: b4a.from('x') }, to)
  a.io._randomTid = randomTid

  const [ry, rx] = await Promise.all([y, x])
  t.is(b4a.toString(ry.value), 'y')
  t.is(b4a.toString(rx.value), 'x')

  // the queue drains again: nothing more goes out
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.alike(received.sort(), ['x', 'y'])
})

test('a request settled while its retry waits to be sent is not sent again', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  const SLOW = 444
  let received = 0

  b.on('request', function (req) {
    if (req.command !== SLOW) return
    received++
    // after the retry is due, at 1 s
    setTimeout(() => req.reply(req.value), 1500)
  })

  const to = { host: '127.0.0.1', port: b.address().port }
  const slow = a.request({ command: SLOW, value: b4a.from('slow') }, to)

  // the retry finds the congestion window full and waits in the queue
  const isFull = a.io.congestion.isFull
  a.io.congestion.isFull = () => true
  const res = await slow
  a.io.congestion.isFull = isFull
  t.is(b4a.toString(res.value), 'slow')

  // the queue drains: the settled request doesn't go out again
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.is(received, 1)
})

test('relay - reply sent straight from the relay target is ignored', async function (t) {
  const [, a, b, c] = await makeSwarm(4, t)

  const ROUTE = 1

  b.on('request', function (req) {
    req.relay(req.value, { host: '127.0.0.1', port: c.address().port })
  })

  c.on('request', function (req) {
    req.reply(req.value, { to: { host: '127.0.0.1', port: a.address().port } })
  })

  await t.exception(
    a.request(
      { command: ROUTE, value: Buffer.from('a') },
      { host: '127.0.0.1', port: b.address().port },
      { retry: false }
    ),
    /REQUEST_TIMEOUT/
  )
})

test('reply from a node the request was not sent to is ignored', async function (t) {
  const [, a, b, m] = await makeSwarm(4, t)
  const NOPE = 442
  const ECHO = 443

  b.on('request', function () {
    // never reply, so the request to b stays in flight
  })

  const timeout = t.exception(
    a.request({ command: NOPE }, { host: '127.0.0.1', port: b.address().port }, { retry: false }),
    /REQUEST_TIMEOUT/,
    'request to b is not resolved by the reply from m'
  )
  const toB = a.io.inflight.find((req) => req.command === NOPE)

  // m first sends a reply for the request a sent to b, then answers its own request
  m.on('request', function (req) {
    const tid = req.tid
    req.tid = toB.tid
    req.reply(Buffer.from('m'))
    req.tid = tid
    req.reply(Buffer.from('echo'))
  })

  const res = await a.request({ command: ECHO }, { host: '127.0.0.1', port: m.address().port })

  t.alike(res.value, Buffer.from('echo'))
  t.ok(a.io.inflight.includes(toB), 'request to b is still in flight')

  await timeout
})

test('requests to a hostname are rejected', async function (t) {
  const [, a, b] = await makeSwarm(3, t)

  // replies are matched by comparing their source with the destination, so destinations have to be
  // ip literals. hostnames are rejected before anything is sent
  const err = await a.ping({ host: 'localhost', port: b.address().port }).catch((err) => err)

  t.ok(err instanceof Error, 'ping rejected')
  t.not(err.code, 'REQUEST_TIMEOUT', 'rejected up front, not timed out')
})

test('filter nodes from routing table', async function (t) {
  const [a, b, c] = await makeSwarm(3, t)

  const node = createDHT({
    ephemeral: false,
    bootstrap: [a],
    filterNode(from) {
      return from.port !== b.port
    }
  })

  t.teardown(() => node.destroy())

  const q = node.findNode(c.id)
  await q.finished()

  t.absent(node.table.has(b.id), 'should not have b')
})

test('request session, destroy all', async function (t) {
  const [, a, b] = await makeSwarm(3, t)

  const s = b.session()
  const p = [s.request({ command: 42 }, a), s.request({ command: 42 }, a)]

  const err = new Error('destroyed')

  s.destroy(err)

  for (const { status, reason } of await Promise.allSettled(p)) {
    t.is(status, 'rejected')
    t.is(reason, err)
  }
})

test('request session, destroy releases each request from the congestion window once', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  const NOPE = 442

  b.on('request', function () {
    // never reply, so requests stay in flight
  })

  const to = { host: '127.0.0.1', port: b.address().port }
  const congestion = a.io.congestion
  const before = congestion._total

  a.request({ command: NOPE }, to).catch(() => {})
  const s = a.session()
  const p = [
    s.request({ command: NOPE }, to),
    s.request({ command: NOPE }, to),
    s.request({ command: NOPE }, to)
  ]

  t.is(congestion._total, before + 4, 'four requests in flight')

  s.destroy(new Error('destroyed'))
  await Promise.allSettled(p)

  t.is(congestion._total, before + 1, 'the request outside the session is still counted')
})

test('close event', async function (t) {
  t.plan(1)

  const node = createDHT()

  node.once('close', function () {
    t.pass('node closed')
  })

  await node.destroy()
})

test('close event is only emitted once', async function (t) {
  t.plan(2)

  const node = createDHT()
  let count = 0

  node.on('close', function () {
    if (++count >= 2) t.fail('close was emitted more than once')
    else t.pass('node closed')
  })

  await Promise.all([node.destroy(), node.destroy()])

  await node.destroy()
  await node.destroy()

  t.pass()
})

test('local address', async function (t) {
  t.plan(4)

  const node = createDHT()
  t.is(node.localAddress(), null)

  await node.fullyBootstrapped()
  t.comment('Local address (host): ' + node.localAddress().host)
  t.ok(node.localAddress().host.match(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/))
  t.is(node.localAddress().port, node.io.serverSocket.address().port)

  await node.destroy()

  t.pass()
})

test('remote address without peers', async function (t) {
  t.plan(3)

  const node = createDHT()
  t.is(node.remoteAddress(), null)

  await node.fullyBootstrapped()
  t.is(node.remoteAddress(), null)

  await node.destroy()

  t.pass()
})

test('remote address with peers', async function (t) {
  t.plan(6)

  const a = createDHT({ ephemeral: false, firewalled: false })
  t.is(a.remoteAddress(), null)
  await a.fullyBootstrapped()
  t.is(a.remoteAddress(), null)

  const bootstrap = ['localhost:' + a.address().port]
  const b = createDHT({ ephemeral: false, bootstrap })
  t.is(b.remoteAddress(), null)
  await b.fullyBootstrapped()
  t.is(b.remoteAddress().host, '127.0.0.1')

  t.is(a.remoteAddress().host, '127.0.0.1')

  await a.destroy()
  await b.destroy()

  t.pass()
})

test('nat update event', async function (t) {
  t.plan(4)

  const a = createDHT({ ephemeral: false, firewalled: false })
  await a.fullyBootstrapped()

  const bootstrap = ['localhost:' + a.address().port]
  const b = createDHT({ ephemeral: false, bootstrap })

  b.once('nat-update', function (host, port) {
    t.is(host, '127.0.0.1')
    t.is(port, b.io.clientSocket.address().port)

    b.once('nat-update', function (host, port) {
      t.is(host, '127.0.0.1')
      t.is(port, b.io.serverSocket.address().port)
    })
  })

  await b.fullyBootstrapped()

  await a.destroy()
  await b.destroy()
})

// Fraction of the k closest nodes that must learn about a node from its self-lookup. A lookup can
// miss a few of the true k closest: routing tables return the closest rows, but not the closest
// nodes within the farthest row they return (on average ~k/2 nodes, so the misses scale with k).
const MIN_ANNOUNCED = 0.75

test('adaptive node announces itself to its closest nodes when it turns persistent', async function (t) {
  const swarm = await makeSwarm(100, t)

  const bootstrap = ['localhost:' + swarm[0].address().port]
  const node = createDHT({ bootstrap, quickFirewall: false })
  t.teardown(() => node.destroy())

  await node.fullyBootstrapped()
  t.ok(node.ephemeral, 'ephemeral after bootstrap')
  t.ok(node.firewalled, 'firewalled after bootstrap')

  // a refresh looks up a random peer, which only reaches our neighbourhood by luck
  node.refresh = {}

  t.ok(await node._updateNetworkState(), 'network state updated')
  t.absent(node.ephemeral, 'turned persistent')

  await backgroundQueriesDone(node)

  const closest = closestNodes(node.id, swarm, node.table.k)
  const known = knownBy(node, closest)
  t.ok(
    known >= MIN_ANNOUNCED * node.table.k,
    known + '/' + closest.length + ' closest nodes have it in their table'
  )
})

test('persistent node periodically looks up its own id', async function (t) {
  const swarm = await makeSwarm(100, t)
  const node = swarm[swarm.length - 1]
  const closest = closestNodes(
    node.id,
    swarm.filter((n) => n !== node),
    node.table.k
  )

  for (const n of closest) {
    const entry = n.table.get(node.id)
    if (entry) n._removeNode(entry)
  }
  t.is(knownBy(node, closest), 0, 'closest nodes forgot about it')

  if ((node._tick + 1) % 8 === 0) node._tick++ // ensure ontick doesn't ping
  if (node._refreshTicks <= 1) node._refreshTicks = 60 // or refresh
  const refreshTicks = node._refreshTicks

  node._selfLookupTicks = 1
  node._ontick()
  t.is(node._refreshTicks, refreshTicks - 1, 'self-lookup does not postpone the regular refresh')

  await backgroundQueriesDone(node)

  const known = knownBy(node, closest)
  t.ok(
    known >= MIN_ANNOUNCED * node.table.k,
    known + '/' + closest.length + ' closest nodes have it in their table again'
  )
})

test('suspend - random port', async function (t) {
  const a = createDHT({ ephemeral: false, firewalled: false })
  await a.fullyBootstrapped()
  const bootstrap = ['localhost:' + a.address().port]

  const serverPortBefore = a.io.serverSocket.address().port
  const clientPortBefore = a.io.clientSocket.address().port

  await a.suspend()
  await a.resume()

  const serverPortAfter = a.io.serverSocket.address().port
  const clientPortAfter = a.io.clientSocket.address().port

  t.is(serverPortBefore, serverPortAfter)
  t.is(clientPortBefore, clientPortAfter)

  // Very basic check that the rebinded node still works
  const c = createDHT({ ephemeral: false, bootstrap })
  t.is(c.remoteAddress(), null)
  await c.fullyBootstrapped()
  t.is(c.remoteAddress().host, '127.0.0.1')
  await c.destroy()

  await a.destroy()
})

test('suspend - custom port', async function (t) {
  const port = await freePort()

  const a = createDHT({
    ephemeral: false,
    firewalled: false,
    port,
    anyPort: false
  })
  await a.fullyBootstrapped()

  const b = createDHT({ ephemeral: false, firewalled: false, port })
  await b.fullyBootstrapped()
  const bootstrap = ['localhost:' + b.address().port]

  await a.destroy()

  const serverPortBefore = b.io.serverSocket.address().port
  const clientPortBefore = b.io.clientSocket.address().port

  await a.suspend()
  await a.resume()

  const serverPortAfter = b.io.serverSocket.address().port
  const clientPortAfter = b.io.clientSocket.address().port

  t.is(serverPortBefore, serverPortAfter)
  t.is(clientPortBefore, clientPortAfter)

  t.not(serverPortBefore, port)

  // Very basic check that the rebinded node still works
  const c = createDHT({ ephemeral: false, bootstrap })
  t.is(c.remoteAddress(), null)
  await c.fullyBootstrapped()
  t.is(c.remoteAddress().host, '127.0.0.1')
  await c.destroy()

  await b.destroy()
})

test('suspend - fully suspends I/O', { deadlock: false }, async function (t) {
  const dht = createDHT({ ephemeral: false, firewalled: false })
  await dht.fullyBootstrapped()

  const s = await suspend()
  await dht.suspend()
  t.pass('suspended')

  await s.idle()
  t.pass('became idle')

  await s.resume()
  await dht.resume()
  t.pass('resumed')

  await dht.destroy()
})

test('response includes roundtrip time', async function (t) {
  const [, a, b] = await makeSwarm(3, t)
  const NOPE = 442
  const response = await a.request({ command: NOPE }, { host: '127.0.0.1', port: b.address().port })
  t.ok(response.rtt !== undefined)
})

test('hinted query does not fall back to bootstrap nodes when the table can fill k', async function (t) {
  const swarm = await makeSwarm(40, t)
  const node = swarm[swarm.length - 1]
  const target = swarm[0].table.id

  t.ok(node.table.size >= node.table.k, 'routing table can fill k')

  let resolved = false
  node._resolveBootstrapNodes = async function* () {
    resolved = true
  }

  const nodes = node.table.closest(target, 3)
  await node.findNode(target, { nodes }).finished()

  t.absent(resolved, 'did not fall back to the bootstrap nodes')
})

test('closest peers cache', async function (t) {
  const entries = new Map()
  const gets = []
  const cache = {
    getClosestPeers(target) {
      gets.push(target)
      return Promise.resolve(entries.get(b4a.toString(target, 'hex')) || null)
    },
    setClosestPeers(target, peers) {
      entries.set(b4a.toString(target, 'hex'), peers)
      return Promise.resolve()
    }
  }

  const swarm = await makeSwarm(40, t)
  const [bootstrapper] = swarm
  const node = createDHT({
    ephemeral: true,
    bootstrap: ['localhost:' + bootstrapper.address().port],
    cache
  })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()
  await backgroundQueriesDone(node)

  t.is(gets.length, 0, 'background queries bypass the cache')

  const target = swarm[20].table.id
  const key = b4a.toString(target, 'hex')

  const q = node.findNode(target)
  await q.finished()

  t.is(gets.length, 1, 'read the cache')
  t.alike(starts(q), { seeded: false, cached: false, fromTable: true }, 'cold query')
  t.ok(q.closestNodes.length > 0)
  t.alike(entries.get(key), q.closestNodes, 'cache is written when the query finishes')

  const visited = []
  const request = node._request
  node._request = function (to, ...args) {
    visited.push(to.host + ':' + to.port)
    return request.call(this, to, ...args)
  }

  const cached = entries.get(key).slice(0, 3)
  entries.set(key, cached)

  const warm = node.findNode(target)
  await warm.finished()

  t.is(gets.length, 2)
  t.alike(
    starts(warm),
    { seeded: false, cached: true, fromTable: true },
    'topped up from the table'
  )
  for (const { host, port } of cached) {
    t.ok(visited.includes(host + ':' + port), 'visited cached node')
  }

  entries.delete(key)
  const seeded = node.findNode(target, { nodes: cached })
  await seeded.finished()
  t.is(gets.length, 2, 'explicit nodes skip the cache read')
  t.ok(entries.has(key), 'but still write')
  t.alike(starts(seeded), { seeded: true, cached: false, fromTable: true }, 'seeded query')

  entries.set(key, q.closestNodes)
  const full = node.findNode(target)
  await full.finished()
  t.is(gets.length, 3)
  t.alike(starts(full), { seeded: false, cached: true, fromTable: false }, 'cache gave k nodes')

  entries.delete(key)
  await node.findNode(target, { cache: false }).finished()
  t.is(gets.length, 3, 'cache: false skips the read')
  t.absent(entries.has(key), 'and the write')

  cache.getClosestPeers = () => Promise.reject(new Error('get failed'))
  cache.setClosestPeers = () => Promise.reject(new Error('set failed'))

  const failing = node.findNode(target)
  await failing.finished()
  t.ok(failing.closestNodes.length > 0, 'cache errors do not fail the query')
})

test('client table - closest is in XOR order', function (t) {
  const table = new ClientTable()
  const nodes = new Map()

  for (let i = 0; i < 5000; i++) {
    const node = randomNode()
    table.seen(node.id, node.host, node.port, i)
    nodes.set(addr(node), node)
  }

  t.is(table.size, nodes.size)
  t.ok(table.bits >= 7, 'grew past 64 buckets of 64')
  t.ok(closestMatchesSort(table, nodes), 'same order as sorting every node')
  t.is(table.closest(randomBytes(32)).length, 20, 'k defaults to 20')

  let i = 0
  let removed = 0
  for (const [key, node] of nodes) {
    if (i++ % 2 === 0) continue
    if (table.remove(node.id) && table.get(node.id) === null && !table.remove(node.id)) removed++
    nodes.delete(key)
  }

  t.is(removed, i >> 1, 'remove finds each node once')
  t.is(table.size, nodes.size)
  t.ok(closestMatchesSort(table, nodes), 'still in order after removals')

  const [node] = nodes.values()
  const before = table.get(node.id)
  table.seen(node.id, node.host, node.port, 10000)
  const after = table.get(node.id)

  t.alike([after.host, after.port, after.id], [node.host, node.port, node.id])
  t.is(after.firstSeen, before.firstSeen, 'first seen is kept')
  t.is(after.lastSeen, 10000, 'last seen is updated')
  t.is(table.size, nodes.size, 'seen again does not add')
})

test('client table - at max size, a full bucket drops new nodes until one is removed', function (t) {
  const table = new ClientTable({ maxSize: 2048 })
  const nodes = []

  for (let i = 0; i < 5000; i++) {
    const node = randomNode()
    table.seen(node.id, node.host, node.port, i)
    nodes.push(node)
  }

  t.is(table.bits, 5, 'stopped growing at 32 buckets of 64')
  t.is(table.size, 2048)
  t.is(nodes.slice(0, 64).filter((n) => table.get(n.id) !== null).length, 64, 'kept the first')
  t.is(nodes.slice(-64).filter((n) => table.get(n.id) !== null).length, 0, 'dropped the last')

  const [first] = nodes
  const dropped = nodes.findLast((n) => n.id[0] >>> 3 === first.id[0] >>> 3) // same bucket

  table.remove(first.id)
  table.seen(dropped.id, dropped.host, dropped.port, 5000)

  t.is(table.get(dropped.id).firstSeen, 5000, 'added once a node was removed')
  t.is(table.size, 2048)
})

test('client table - shrinks once every bucket is at most a third full', function (t) {
  const table = new ClientTable()
  const minBits = table.bits
  const third = Math.floor(64 / 3)
  const nodes = new Map()

  for (let i = 0; i < 3000; i++) {
    const node = randomNode()
    table.seen(node.id, node.host, node.port, i)
    nodes.set(addr(node), node)
  }

  t.ok(table.bits >= minBits + 2, 'grew')

  let missed = 0 // removals that left a table it could have shrunk
  let overfull = 0 // shrinks that left a bucket more than two thirds full

  for (const [key, node] of nodes) {
    if (nodes.size === 100) break

    const bits = table.bits
    table.remove(node.id)
    nodes.delete(key)

    const fullest = Math.max(...table.counts)
    if (table.bits < bits && fullest > 2 * third) overfull++
    if (table.bits > minBits && fullest <= third) missed++
  }

  t.is(table.bits, minBits, 'back to the smallest table')
  t.is(missed, 0, 'shrank as soon as every bucket was a third full')
  t.is(overfull, 0, 'merged buckets are at most two thirds full')
  t.is(table.size, nodes.size)
  t.ok(
    [...nodes.values()].every((n) => table.get(n.id) !== null),
    'every remaining node is found'
  )
  t.ok(closestMatchesSort(table, nodes), 'still in order')

  for (let i = 0; i < 3000; i++) {
    const node = randomNode()
    table.seen(node.id, node.host, node.port, i)
    nodes.set(addr(node), node)
  }

  t.ok(table.bits >= minBits + 2, 'grows again')
  t.ok(closestMatchesSort(table, nodes), 'still in order after growing again')
})

test('client table - seeds queries with the closest nodes that answered', async function (t) {
  const swarm = await makeSwarm(40, t)
  const bootstrap = ['localhost:' + swarm[0].address().port]

  t.is(swarm[0].clientTable, null, 'off by default')

  const node = createDHT({ ephemeral: true, bootstrap, clientTable: true })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()
  await backgroundQueriesDone(node)

  const persistent = new Set(
    swarm.filter((n) => n.id !== null).map((n) => b4a.toString(n.id, 'hex'))
  )
  const known = node.clientTable.closest(b4a.alloc(32), Infinity)

  t.ok(known.length >= node.table.k, 'learned the nodes that answered')
  t.ok(
    known.every((n) => persistent.has(b4a.toString(n.id, 'hex'))),
    'only nodes with an id'
  )

  const target = randomBytes(32)
  const seeds = node.clientTable.closest(target, node.table.k)

  const visited = []
  const request = node._request
  node._request = function (to, ...args) {
    visited.push(addr(to))
    return request.call(this, to, ...args)
  }

  const q = node.findNode(target)
  await q.finished()

  t.alike(
    visited.slice(0, node.concurrency),
    seeds.slice(0, node.concurrency).map(addr),
    'first round goes to the closest known nodes, closest first'
  )
  t.ok(
    q.closestNodes.every((n) => node.clientTable.get(n.id) !== null),
    'every node in the result is in the table'
  )
})

test('client table - a timeout removes the node only if another node answered since', async function (t) {
  const [a] = await makeSwarm(1, t)
  const bootstrap = ['localhost:' + a.address().port]
  const b = createDHT({ ephemeral: false, bootstrap })
  const c = createDHT({ ephemeral: false, bootstrap })
  t.teardown(() => b.destroy())
  t.teardown(() => c.destroy())
  await b.fullyBootstrapped()
  await c.fullyBootstrapped()

  const node = createDHT({ ephemeral: true, bootstrap, clientTable: true })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()
  await backgroundQueriesDone(node)
  clearInterval(node._tickInterval) // no background requests from here on

  const bAddr = { host: '127.0.0.1', port: b.address().port }
  const cAddr = { host: '127.0.0.1', port: c.address().port }
  await node.ping(bAddr)
  await node.ping(cAddr)
  t.ok(node.clientTable.get(b.id) && node.clientTable.get(c.id), 'both answered')

  await b.destroy()
  await c.destroy()

  // sent right after a's reply, often in the same millisecond. That reply came first, so it doesn't count
  const unanswered = node.ping(a.address()).then(() => node.ping(bAddr, { retry: false }))
  await t.exception(unanswered)
  t.ok(node.clientTable.get(b.id), 'kept when nothing answered after it was sent')

  const dead = node.ping(cAddr, { retry: false })
  await node.ping(a.address())
  await t.exception(dead)
  t.is(node.clientTable.get(c.id), null, 'removed when another node answered meanwhile')
})

test('client table - a query drops a seed after one missed timeout', async function (t) {
  const swarm = await makeSwarm(30, t)
  const bootstrap = ['localhost:' + swarm[0].address().port]
  const gone = createDHT({ ephemeral: false, bootstrap })
  t.teardown(() => gone.destroy())
  await gone.fullyBootstrapped()

  const node = createDHT({ ephemeral: true, bootstrap, clientTable: true })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()
  await backgroundQueriesDone(node)

  await node.ping({ host: '127.0.0.1', port: gone.address().port })
  t.ok(node.clientTable.get(gone.id), 'learned it')
  await gone.destroy()

  // it is the closest seed for its own id. With 100 retries its request would only
  // time out after minutes, so the query ends first and cancels it
  await node.findNode(gone.id, { retries: 100 }).finished()

  t.is(node.clientTable.get(gone.id), null, 'removed before its request was cancelled')
})

test('client table - a node that answers without an id is removed', async function (t) {
  const [a, b] = await makeSwarm(2, t)
  const bootstrap = ['localhost:' + a.address().port]

  const node = createDHT({ ephemeral: true, bootstrap, clientTable: true })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()

  const bAddr = { host: '127.0.0.1', port: b.address().port }
  await node.ping(bAddr)
  t.ok(node.clientTable.get(b.id), 'learned it')

  b.io.ephemeral = true // replies leave out the id, as after turning ephemeral
  await node.ping(bAddr)
  t.is(node.clientTable.get(b.id), null, 'removed')

  b.io.ephemeral = false
  await node.ping(bAddr)
  t.ok(node.clientTable.get(b.id), 'added back once it answers with its id again')
})

test('client table - does not add our own node', async function (t) {
  const [a] = await makeSwarm(1, t)
  const bootstrap = ['localhost:' + a.address().port]

  const node = createDHT({ ephemeral: false, bootstrap, clientTable: true })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()

  // as when our own address is in the bootstrap list
  const res = await node.ping(node.address())

  t.alike(res.from.id, node.id, 'answered with our own id')
  t.is(node.clientTable.get(node.id), null, 'not added')
})

test('hinted query falls back to bootstrap nodes when the table cannot fill k', async function (t) {
  const swarm = await makeSwarm(4, t)
  const node = swarm[swarm.length - 1]
  const target = swarm[0].table.id

  t.ok(node.table.size < node.table.k, 'routing table cannot fill k')

  let resolved = false
  node._resolveBootstrapNodes = async function* () {
    resolved = true
  }

  const nodes = node.table.closest(target, 3)
  await node.findNode(target, { nodes }).finished()

  t.ok(resolved, 'fell back to the bootstrap nodes')
})

test('closest commits only to the closest nodes', async function (t) {
  const STORE = 1
  const swarm = await makeSwarm(40, t)

  const cached = new Map()
  const cache = {
    getClosestPeers() {
      return Promise.resolve(null)
    },
    setClosestPeers(target, peers) {
      cached.set(b4a.toString(target, 'hex'), peers)
      return Promise.resolve()
    }
  }

  const client = createDHT({
    ephemeral: true,
    bootstrap: ['localhost:' + swarm[0].address().port],
    cache
  })
  t.teardown(() => client.destroy())
  await client.fullyBootstrapped()

  const committed = []
  for (const node of swarm) {
    node.on('request', function (req) {
      if (req.token) committed.push(node)
      req.reply(null)
    })
  }

  const target = swarm[20].table.id
  const expected = hexIds(closestNodes(target, swarm, 5))

  const q = client.query({ target, command: STORE }, { closest: 5, commit: true })
  await q.finished()

  t.alike(hexIds(q.closestNodes), expected, 'resolved the 5 closest nodes')
  t.alike(hexIds(committed), expected, 'committed to them only')
  t.alike(cached.get(b4a.toString(target, 'hex')), q.closestNodes, 'cached them only')
})

test('closest seeded with enough nodes skips the routing table', async function (t) {
  const STORE = 1
  const swarm = await makeSwarm(40, t)
  const decoys = await makeSwarm(3, t)

  // the client only knows the decoys, so a request to a decoy comes from its routing table
  const client = createDHT({
    ephemeral: true,
    bootstrap: ['localhost:' + decoys[0].address().port]
  })
  t.teardown(() => client.destroy())
  await client.fullyBootstrapped()

  let walked = 0
  const committed = []
  for (const node of swarm) {
    node.on('request', function (req) {
      if (req.token) committed.push(node)
      else walked++
      req.reply(null)
    })
  }

  let decoyRequests = 0
  for (const node of decoys) {
    node.on('request', function (req) {
      decoyRequests++
      req.reply(null)
    })
  }

  const target = swarm[20].table.id
  const seeds = closestNodes(target, swarm, 5)
  const nodes = seeds.map((node) => ({ host: '127.0.0.1', port: node.address().port }))

  const q = client.query({ target, command: STORE }, { nodes, closest: 5, commit: true })
  await q.finished()

  t.is(decoyRequests, 0, 'did not query the routing table or the bootstrap nodes')
  t.ok(walked < client.table.k, 'visited fewer than k nodes')
  t.alike(hexIds(committed), hexIds(seeds), 'committed to the seeds')
})

test('closest seeded with fewer nodes tops up from the routing table', async function (t) {
  const swarm = await makeSwarm(40, t)
  const node = swarm[swarm.length - 1]
  const target = swarm[0].table.id

  const nodes = node.table.closest(target, 3)
  const q = node.findNode(target, { nodes, closest: 5 })
  await q.finished()

  t.ok(q.fromTable, 'topped up from the routing table')
})

test('closest replaces a silent seed without waiting for it to time out', async function (t) {
  const STORE = 1
  const swarm = await makeSwarm(40, t)

  const client = createDHT({
    ephemeral: true,
    bootstrap: ['localhost:' + swarm[0].address().port]
  })
  t.teardown(() => client.destroy())
  await client.fullyBootstrapped()

  const committed = []
  for (const node of swarm) {
    node.on('request', function (req) {
      if (req.token) committed.push(node)
      req.reply(null)
    })
  }

  // a bound socket that never replies stands in for a seed that left
  let sends = 0
  const udx = new UDX()
  const socket = udx.createSocket()
  socket.on('message', () => sends++)
  socket.bind(0, '127.0.0.1')
  t.teardown(() => socket.close())

  const target = swarm[20].table.id
  const expected = closestNodes(target, swarm, 5)
  const nodes = expected
    .slice(0, 4)
    .map((node) => ({ host: '127.0.0.1', port: node.address().port }))
  nodes.push({ host: '127.0.0.1', port: socket.address().port })

  const q = client.query({ target, command: STORE }, { nodes, closest: 5, commit: true })
  await q.finished()

  t.alike(hexIds(committed), hexIds(expected), 'committed to the 5 closest live nodes')
  // a request that times out is sent 6 times (5 retries)
  t.ok(sends < 6, 'did not wait for the silent seed to time out')
})

test('closest falls back to the routing table when the seeds time out', async function (t) {
  const STORE = 1
  const swarm = await makeSwarm(40, t)

  const client = createDHT({
    ephemeral: true,
    bootstrap: ['localhost:' + swarm[0].address().port]
  })
  t.teardown(() => client.destroy())
  await client.fullyBootstrapped()

  const committed = []
  for (const node of swarm) {
    node.on('request', function (req) {
      if (req.token) committed.push(node)
      req.reply(null)
    })
  }

  // bound sockets that never reply, so requests time out instead of failing fast
  const udx = new UDX()
  const nodes = []
  for (let i = 0; i < 5; i++) {
    const socket = udx.createSocket()
    socket.bind(0, '127.0.0.1')
    t.teardown(() => socket.close())
    nodes.push({ host: '127.0.0.1', port: socket.address().port })
  }

  const target = swarm[20].table.id
  const q = client.query(
    { target, command: STORE },
    { nodes, closest: 5, retries: 0, commit: true }
  )
  await q.finished()

  t.alike(hexIds(committed), hexIds(closestNodes(target, swarm, 5)), 'committed to the 5 closest')
})

test('closest out of range uses k', async function (t) {
  const swarm = await makeSwarm(40, t)
  const node = swarm[swarm.length - 1]
  const target = swarm[0].table.id

  for (const closest of [0, -1, 2.5, '5', 50]) {
    const q = node.findNode(target, { closest })
    await q.finished()
    t.is(q.closestNodes.length, node.table.k, 'closest: ' + JSON.stringify(closest))
  }
})

test('closest larger than the network completes', async function (t) {
  const swarm = await makeSwarm(4, t)
  const node = swarm[swarm.length - 1]
  const others = swarm.filter((other) => other !== node)
  const target = swarm[0].table.id

  const q = node.findNode(target, { closest: 5 })
  await q.finished()

  t.alike(hexIds(q.closestNodes), hexIds(closestNodes(target, others, 5)), 'resolved every node')
})

test('onlyClosestNodes does not resolve bootstrap nodes', async function (t) {
  const swarm = await makeSwarm(10, t)
  const node = swarm[swarm.length - 1]
  const target = swarm[0].table.id

  let resolved = false
  node._resolveBootstrapNodes = async function* () {
    resolved = true
  }

  const nodes = node.table.closest(target, 5)
  const q = node.findNode(target, { nodes, onlyClosestNodes: true })
  await q.finished()

  t.is(q.closestNodes.length, 5)
  t.absent(resolved, 'did not resolve the bootstrap nodes')
})

test('bootstrap with reachable suggested-IP and skip DNS', async function (t) {
  const ip = '127.0.0.1'
  const domain = 'invalid'
  const port = await freePort()
  const bootstrapSyntax = [ip + '@' + domain + ':' + port]

  const bootstrap = createDHT({ port, ephemeral: false, firewalled: false })
  await bootstrap.fullyBootstrapped()

  const a = createDHT({ bootstrap: bootstrapSyntax, ephemeral: false })
  await a.fullyBootstrapped()

  const b = createDHT({ bootstrap: bootstrapSyntax, ephemeral: false })
  await b.fullyBootstrapped()

  const host = '127.0.0.1'
  t.alike(a.toArray(), [{ host, port: b.address().port }])
  t.alike(b.toArray(), [{ host, port: a.address().port }])
  t.alike(
    bootstrap.toArray().sort(cmpNodes),
    [
      { host, port: a.address().port },
      { host, port: b.address().port }
    ].sort(cmpNodes)
  )

  bootstrap.destroy()
  a.destroy()
  b.destroy()
})

test('bootstrap with unreachable suggested-IP and fallback to DNS (reachable)', async function (t) {
  const ip = '127.0.0.255'
  const domain = 'localhost'
  const port = await freePort()
  const bootstrapSyntax = [ip + '@' + domain + ':' + port]

  const bootstrap = createDHT({ port, ephemeral: false, firewalled: false })
  await bootstrap.fullyBootstrapped()

  const a = createDHT({ bootstrap: bootstrapSyntax, ephemeral: false })
  await a.fullyBootstrapped()

  const b = createDHT({ bootstrap: bootstrapSyntax, ephemeral: false })
  await b.fullyBootstrapped()

  const host = '127.0.0.1'
  t.alike(a.toArray(), [{ host, port: b.address().port }])
  t.alike(b.toArray(), [{ host, port: a.address().port }])
  t.alike(
    bootstrap.toArray().sort(cmpNodes),
    [
      { host, port: a.address().port },
      { host, port: b.address().port }
    ].sort(cmpNodes)
  )

  bootstrap.destroy()
  a.destroy()
  b.destroy()
})

test('Populate DHT with options.nodes', async function (t) {
  const a = createDHT({ bootstrap: [] })
  await a.fullyBootstrapped()

  const b = createDHT({ bootstrap: [] })
  await b.fullyBootstrapped()

  const nodes = [
    { host: '127.0.0.1', port: a.address().port },
    { host: '127.0.0.1', port: b.address().port }
  ]

  const c = createDHT({ nodes, bootstrap: [] })
  await c.fullyBootstrapped()

  t.alike(c.toArray(), nodes)

  a.destroy()
  b.destroy()
  c.destroy()
})

test('peer ids do not retain a slab', async function (t) {
  const swarm = await makeSwarm(2, t)
  t.is(swarm[1].id.buffer.byteLength, 32)
})

test('health - window wraps around', async (t) => {
  const dht = createDHT()

  t.alike(dht.health._window, [])

  fillHealthWindow(dht)

  t.alike(dht.health._window, [
    { responses: 0, timeouts: 0 }, // tail
    { responses: 0, timeouts: 0 },
    { responses: 0, timeouts: 0 },
    { responses: 0, timeouts: 0 } // head
  ])

  dht.stats.requests.responses++
  dht.health.update()

  t.alike(dht.health._window, [
    { responses: 1, timeouts: 0 }, // head
    { responses: 0, timeouts: 0 },
    { responses: 0, timeouts: 0 },
    { responses: 0, timeouts: 0 } // tail
  ])

  dht.destroy()
})

test('health - online', async (t) => {
  const dht = createDHT()

  t.is(dht.online, true, 'online initially')

  fillHealthWindow(dht)

  t.is(dht.online, true, 'online after initially idle')

  dht.health.online = false

  dht.stats.requests.responses += 10
  dht.health.update()

  t.is(dht.online, true, 'online after offline')
  t.is(dht.degraded, false)

  dht.destroy()
})

test('health - degraded', async (t) => {
  const dht = createDHT()

  t.is(dht.degraded, false, 'not degraded initially')

  fillHealthWindow(dht)

  dht.stats.requests.responses += 10
  dht.stats.requests.timeouts += 30
  dht.health.update()

  t.is(dht.degraded, false, 'not degraded when not all ticks degraded')

  dht.stats.requests.responses += 10
  dht.stats.requests.timeouts += 30
  dht.health.update()

  dht.stats.requests.responses += 10
  dht.stats.requests.timeouts += 30
  dht.health.update()

  dht.stats.requests.responses += 10
  dht.stats.requests.timeouts += 30
  dht.health.update()

  t.is(dht.degraded, true, 'degraded when all ticks have timeout rate > 50%')

  dht.stats.requests.responses += 40
  dht.health.update()

  dht.stats.requests.responses += 40
  dht.health.update()

  dht.stats.requests.responses += 40
  dht.health.update()

  dht.stats.requests.responses += 40
  dht.health.update()

  t.is(dht.degraded, false, 'not degraded when all ticks have timeout rate < 50%')

  dht.destroy()
})

test('health - offline', async (t) => {
  const dht = createDHT()

  t.alike(
    dht.health.stats,
    {
      online: true,
      degraded: false,
      cold: true,
      idle: true,
      responses: 0,
      timeouts: 0,
      timeoutsRate: 0
    },
    'has starting health stats'
  )

  fillHealthWindow(dht)

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.online, true, 'still online after 1 offline tick')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.online, false, 'offline after 2 offline ticks')

  dht.stats.requests.responses += 20
  dht.health.update()

  t.is(dht.online, true, 'back online after 1 online tick')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.online, true, 'still online after 1 offline tick')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.online, false, 'offline after 2 offline ticks')

  t.alike(
    dht.health.stats,
    {
      online: false,
      degraded: false,
      cold: false,
      idle: false,
      responses: 0,
      timeouts: 20,
      timeoutsRate: 1
    },
    'has offline health stats'
  )

  dht.health.degraded = true

  dht.health.update()

  t.is(dht.degraded, false, 'not degraded when offline')

  dht.health.reset()
  fillHealthWindow(dht)

  dht.stats.requests.timeouts += 10
  dht.health.update()

  dht.stats.requests.timeouts += 10
  dht.health.update()

  t.is(dht.online, false, 'offline after timeouts')

  dht.stats.requests.responses += 3
  dht.health.update()

  t.is(dht.online, false, 'should stay offline when responses < idle threshold')

  dht.stats.requests.responses += 4
  dht.health.update()

  t.is(dht.online, true, 'back online after 1 online tick')

  dht.destroy()
})

test('health - resume', async (t) => {
  const dht = createDHT()

  t.is(dht.health.cold, true)

  fillHealthWindow(dht)

  t.is(dht.health.cold, false, 'not cold when window full')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  dht.stats.requests.timeouts += 20
  dht.health.update()
  t.is(dht.online, false, 'offline before suspend')

  await dht.suspend()
  await dht.resume()

  t.is(dht.health._window.length, 0, 'window is empty after resume')
  t.is(dht.health.cold, true, 'cold after resume')
  t.is(dht.online, true, 'online after resume')
  t.is(dht.degraded, false, 'not degrade after resume')

  dht.stats.requests.responses += 10
  dht.health.update()

  t.is(dht.health.cold, true, 'still cold')
  t.is(dht.online, true, 'still online when cold')

  dht.health.update()
  dht.health.update()

  dht.stats.requests.responses += 10
  dht.health.update()

  t.is(dht.health.cold, false, 'not cold after window full')
  t.is(dht.online, true, 'online after responses and window full')

  dht.stats.requests.timeouts += 10
  dht.health.update()

  dht.stats.requests.timeouts += 10
  dht.health.update()

  t.is(dht.online, false, 'offline after timeouts and not cold')

  dht.health.update()

  t.is(dht.health.idle, true, 'idle since no new responses or timeouts')
  t.is(dht.online, false, 'still offline since idle')

  dht.stats.requests.responses += 10
  dht.health.update()

  t.is(dht.health.idle, false, 'not idle after new responses')
  t.is(dht.online, true, 'back online')

  dht.destroy()
})

test('health - wakeup', async (t) => {
  const dht = createDHT()

  fillHealthWindow(dht)

  dht.stats.requests.timeouts += 20
  dht.health.update()

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.online, false, 'offline before wakeup')
  t.is(dht.health.cold, false, 'not cold before wakeup')

  dht._onwakeup()

  t.is(dht.health._window.length, 0, 'window is empty after wakeup')
  t.is(dht.health.cold, true, 'cold after wakeup')
  t.is(dht.online, true, 'online after wakeup')
  t.is(dht.degraded, false, 'online after wakeup')

  fillHealthWindow(dht)

  dht.stats.requests.responses += 20
  dht.health.update()

  t.is(dht.online, true, 'online before wakeup')
  t.is(dht.health.cold, false, 'not cold before wakeup')

  dht._onwakeup()

  t.is(dht.health._window.length, 0, 'window is empty after wakeup')
  t.is(dht.health.cold, true, 'cold after wakeup')
  t.is(dht.online, true, 'still online after wakeup')

  dht.destroy()
})

test('health - flickers', async (t) => {
  const dht = createDHT()

  t.alike(
    dht.health.stats,
    {
      online: true,
      degraded: false,
      cold: true,
      idle: true,
      responses: 0,
      timeouts: 0,
      timeoutsRate: 0
    },
    'has starting health stats'
  )

  fillHealthWindow(dht)

  // prime for flickering

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.health._offlineTicks, 1, 'added offline tick')
  t.is(dht.online, true, 'still online after 1 offline tick')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.health._offlineTicks, 2, 'added offline tick')
  t.is(dht.online, false, 'now offline')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.health._offlineTicks, 3, 'added offline tick')
  t.is(dht.online, false, 'still offline')

  // do not flicker

  dht.stats.requests.responses += 20
  dht.health.update()

  t.is(dht.health._offlineTicks, 0, 'offline tick reset after online')
  t.is(dht.online, true, 'back online')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.health._offlineTicks, 1, 'added offline tick')
  t.is(dht.online, true, 'still online after 1 offline tick')

  dht.stats.requests.timeouts += 20
  dht.health.update()

  t.is(dht.health._offlineTicks, 2, 'added offline tick')
  t.is(dht.online, false, 'back offline')

  dht.destroy()
})

test('debug - configuration', async (t) => {
  const dht = createDHT()

  t.alike(dht.config, {
    concurrency: 10,
    maxWindow: 80,
    randomPunchInterval: undefined,
    connectionKeepAlive: undefined,
    sendDownHints: true,
    downHintsRateLimit: 50
  })

  dht.destroy()
})

test('debug - stats - default', async (t) => {
  const dht = createDHT()

  t.alike(dht.health.stats, {
    online: true,
    degraded: false,
    cold: true,
    idle: true,
    responses: 0,
    timeouts: 0,
    timeoutsRate: 0
  })

  dht.destroy()
})

test('debug - rtt stats', async (t) => {
  const [swarm1] = await makeSwarm(10, t)

  const res = await swarm1.rttStats()

  t.is(res.successes, 9)
  t.is(res.responses.errors, 0)
  t.is(res.closestReplies.errors, 0)
})

test('randomIdInRow - id lands in the requested row', function (t) {
  const ids = [
    Buffer.alloc(32, 0x00),
    Buffer.alloc(32, 0xff),
    peer.id('127.0.0.1', 10000),
    peer.id('10.0.0.1', 49737)
  ]

  for (const id of ids) {
    const table = new Table(id)
    const wrong = []

    for (let i = 0; i < table.rows.length; i++) {
      const row = table._diff(peer.randomIdInRow(id, i))
      if (row !== i) wrong.push({ expected: i, actual: row })
    }

    t.alike(wrong, [], 'all rows for ' + id.toString('hex'))
  }
})

test('refresh - targets the least recently refreshed row that is not full', async function (t) {
  const node = createDHT({ bootstrap: [] })
  t.teardown(() => node.destroy())
  await node.fullyBootstrapped()

  const { table } = node
  const targets = []
  node._backgroundQuery = (target) => {
    targets.push(target)
    return { on() {} }
  }
  const refresh = (n) => {
    const rows = []
    for (let i = 0; i < n; i++) {
      node.refresh()
      rows.push(table._diff(targets.pop()))
    }
    return rows
  }

  node.refresh()
  t.alike(targets.pop(), table.id, 'empty table looks up our own id')

  // only row 0, and it is full
  for (let i = 0; i < table.k; i++) table.add({ id: peer.randomIdInRow(table.id, 0) })

  node.refresh()
  t.alike(targets.pop(), table.id, 'every row we know is full, looks up our own id')

  // rows 1 and 3 partially filled, row 2 empty
  for (let i = 0; i < 3; i++) table.add({ id: peer.randomIdInRow(table.id, 1) })
  table.add({ id: peer.randomIdInRow(table.id, 3) })

  // shallowest first on ties
  t.alike(refresh(5), [1, 2, 3, 1, 2], 'up to the deepest non-empty row, skips full row 0')

  // row 1 becomes full, and a node shows up in row 6
  while (table.rows[1].nodes.length < table.k) table.add({ id: peer.randomIdInRow(table.id, 1) })
  table.add({ id: peer.randomIdInRow(table.id, 6) })

  // rows 4, 5 and 6 were never refreshed, then rows 3 and 2
  t.alike(refresh(5), [4, 5, 6, 3, 2], 'least recently refreshed first, skips full row 1')
})

test(
  'refresh - fills rows outside the region the table was seeded with',
  { timeout: 60000 },
  async function (t) {
    const swarm = await makeSwarm(200, t)
    // the first node has no bootstrap so it never becomes persistent, and has no id
    const persistent = swarm.filter((node) => node.id !== null)

    const node = createDHT({ bootstrap: [] })
    t.teardown(() => node.destroy())
    await node.fullyBootstrapped()

    const { table } = node

    // only know peers in row 0
    for (const other of persistent) {
      if (table._diff(other.id) === 0 && table.size < table.k) node.addNode(other)
    }
    t.is(table.size, table.k, 'seeded a full row 0')

    const queries = []
    const backgroundQuery = node._backgroundQuery
    node._backgroundQuery = function (target) {
      const q = backgroundQuery.call(this, target)
      queries.push(q)
      return q
    }

    for (let i = 0; i < 5; i++) {
      node.refresh()
      await queries[queries.length - 1].finished()
    }

    const rows = new Set(persistent.map((other) => table._diff(other.id)))
    const empty = [...rows].filter((i) => !table.rows[i] || table.rows[i].nodes.length === 0)

    t.alike(empty, [], 'every row with nodes in the swarm has nodes in the table')
  }
)

test('rows created when the id changes get a full handler', async function (t) {
  const dht = createDHT({ firewalled: false, bootstrap: [] })
  t.teardown(() => dht.destroy())
  await dht.fullyBootstrapped()

  for (let i = 0; i < 100; i++) {
    const id = b4a.alloc(32)
    sodium.randombytes_buf(id)
    dht._addNode({
      id,
      host: '127.0.0.1',
      port: 10000 + i,
      to: null,
      sampled: 0,
      added: 0,
      pinged: 0,
      seen: 0,
      downHints: 0,
      prev: null,
      next: null
    })
  }

  const oldTable = dht.table
  dht._nat.add('127.0.0.1', dht.address().port)
  t.ok(await dht._updateNetworkState(), 'became persistent')
  t.not(dht.table, oldTable, 'table was rebuilt for the new id')

  const rows = dht.table.rows.filter(Boolean)
  t.ok(rows.length > 0)
  t.ok(
    rows.every((row) => row.listenerCount('full') > 0),
    'every row has a full handler'
  )
})

function fillHealthWindow(dht) {
  for (let i = 0; i < 4; i++) {
    dht.health.update()
  }
}

async function freePort() {
  const udx = new UDX()
  const sock = udx.createSocket()
  sock.bind(0, '127.0.0.1')
  const port = sock.address().port
  await sock.close()
  return port
}

async function makeSwarm(n, t, opts = {}) {
  const node = createDHT({ ...opts, ephemeral: false, firewalled: false })
  await node.fullyBootstrapped()
  const all = [node]
  const bootstrap = ['localhost:' + node.address().port]
  while (all.length < n) {
    const node = createDHT({ ...opts, ephemeral: false, bootstrap })
    await node.fullyBootstrapped()
    all.push(node)
  }
  t.teardown(async function () {
    for (const node of all) await node.destroy()
  })
  return all
}

function starts(q) {
  return { seeded: q.seeded, cached: q.cached, fromTable: q.fromTable }
}

function cmpNodes(a, b) {
  return a.port - b.port
}

// the k persistent nodes closest to target by XOR distance
function closestNodes(target, nodes, k) {
  return nodes
    .filter((node) => node.id !== null)
    .sort((a, b) => cmpDistance(target, a.id, b.id))
    .slice(0, k)
}

function hexIds(nodes) {
  return nodes.map((node) => b4a.toString(node.id, 'hex')).sort()
}

function cmpDistance(target, a, b) {
  for (let i = 0; i < target.length; i++) {
    const d = (a[i] ^ target[i]) - (b[i] ^ target[i])
    if (d !== 0) return d
  }
  return 0
}

function knownBy(node, nodes) {
  return nodes.filter((n) => n.table.get(node.id)).length
}

async function backgroundQueriesDone(node) {
  while (node.stats.queries.active > 0) await new Promise((resolve) => setTimeout(resolve, 50))
}

function createDHT(opts) {
  return new DHT({ ...opts, host: '127.0.0.1' })
}

function randomBytes(n) {
  const buf = b4a.alloc(n)
  sodium.randombytes_buf(buf)
  return buf
}

function randomNode() {
  const [a, b, c, d, p1, p2] = randomBytes(6)
  const host = a + '.' + b + '.' + c + '.' + d
  const port = (p1 << 8) | p2 || 1
  return { id: peer.id(host, port), host, port }
}

function addr(node) {
  return node.host + ':' + node.port
}

// whether table.closest(target, 20) matches sorting every node by distance, for 50 random targets
function closestMatchesSort(table, nodes) {
  const all = [...nodes.values()]
  for (let i = 0; i < 50; i++) {
    const target = randomBytes(32)
    const got = table.closest(target, 20).map(addr).join()
    const want = closestNodes(target, all, 20).map(addr).join()
    if (got !== want) return false
  }
  return true
}

function createBootstrapper(port, opts) {
  return DHT.bootstrapper(port, '127.0.0.1', { ...opts, host: '127.0.0.1' })
}
