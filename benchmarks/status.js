import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { connectionStatus, connectionStatusIndex } from "../core/onebot.js"

const sizes = process.argv.slice(2).map(Number)
if (sizes.some(size => !Number.isInteger(size) || size < 1 || size > 20000))
  throw new Error("账号数量必须是 1～20000 的整数")

function sample(action, iterations) {
  let checksum = 0
  const start = performance.now()
  for (let i = 0; i < iterations; i++) checksum += action()
  assert.ok(checksum > 0)
  return (performance.now() - start) / iterations
}

function median(values) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

console.log(`Node ${process.version}；比较状态查询 CPU 耗时，含索引构建，不含 HTTP/消息发送`)
const results = []
for (const size of sizes.length ? sizes : [100, 1000, 5000]) {
  const accounts = Array.from({ length: size }, (_, i) => ({
    instanceId: `instance-${i}`,
    state: "connected",
    connected: true,
  }))
  const connection = { instanceId: "*", name: "Yunzai-Tong", status: { accounts } }
  const connections = [connection]
  const rows = accounts.map(account => ({ id: account.instanceId }))
  const oldQuery = () =>
    rows.map(row =>
      connectionStatus(
        connections.find(
          item => item.instanceId === "*" && item.name.toLowerCase() === "yunzai-tong",
        ),
        row.id,
      ),
    )
  const newQuery = () => {
    const target = connections.find(
      item => item.instanceId === "*" && item.name.toLowerCase() === "yunzai-tong",
    )
    const statusFor = connectionStatusIndex(target)
    return rows.map(row => statusFor(row.id))
  }
  assert.deepEqual(newQuery(), oldQuery())
  const oldAction = () => oldQuery().reduce((sum, status) => sum + Number(status.connected), 0)
  const newAction = () => newQuery().reduce((sum, status) => sum + Number(status.connected), 0)
  const iterations = Math.max(1, Math.min(100, Math.floor(100000 / size)))
  for (let i = 0; i < 3; i++) {
    oldAction()
    newAction()
  }
  const before = [],
    after = []
  for (let i = 0; i < 7; i++) {
    // 交替顺序，减少 JIT 与运行顺序对结果的偏向。
    if (i % 2) {
      after.push(sample(newAction, iterations))
      before.push(sample(oldAction, iterations))
    } else {
      before.push(sample(oldAction, iterations))
      after.push(sample(newAction, iterations))
    }
  }
  const oldMs = median(before),
    newMs = median(after)
  results.push({
    accounts: size,
    oldMs: oldMs.toFixed(3),
    newMs: newMs.toFixed(3),
    speedup: `${(oldMs / newMs).toFixed(1)}x`,
  })
}
console.table(results)
console.log("这是局部算法基准，不代表扫码、网络或整插件获得相同倍数的提升。")
