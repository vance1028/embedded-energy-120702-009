// 示波表 DMA 双缓冲 / 屏注 / 导出交付模拟的公共入口。
// 用法：
//   import { spawnBoard, ScopeEngine, loadFixture, runShiftScenario, verifyScenario } from './lib/index.mjs'
//   const board = await spawnBoard({ dataDir: 'data' })
//   const { contract, shift } = await loadFixture('data')
//   const engine = new ScopeEngine({ board: board.client, contract })
//   await engine.init()
//   const result = await runShiftScenario(engine, shift)
//   const report = verifyScenario({ engine, result, initialBytes: await readFile('data/initial.bin') })
//   const claim = await engine.resolveMark(41)
export { BoardClient, BoardError, spawnBoard, REPO_ROOT } from './board-client.mjs'
export { ScopeEngine, ConsentRequiredError } from './scope-engine.mjs'
export { Ledger } from './ledger.mjs'
export { BufferPool, LeaseConflict, NoFreeBuffer } from './buffer-pool.mjs'
export { parseDescriptor, completedFromRemaining, descriptorViewFromHalf, DescriptorError } from './descriptors.mjs'
export { createDisplayFrame, resolveTouch, frameSummary, DEFAULT_TOUCH_PIXEL_WIDTH } from './screen.mjs'
export {
  generateLoadSamples,
  partitionRanges,
  bucketsFromRanges,
  summarize,
  mergeRanges,
  mulberry32,
} from './samples.mjs'
export {
  loadFixture,
  buildTimeline,
  runShiftScenario,
  verifyScenario,
} from './scenario.mjs'
export { createScopeHttpServer } from '../bench/server.mjs'
export { runReplay } from '../bench/replay.mjs'
