'use strict'

// The fake Mineflayer client opens a real four-row Prismarine model. The
// fixture script uses only the public sandbox API, including a high slot.
const LARGE_WINDOW_SCRIPT = `
await bot.chat('/open-four')
const window = await bot.waitForWindow(1000)
const snapshot = (await bot.snapshot()).window
if (window.slots.length !== 72 || snapshot.slots.length !== 72 || snapshot.slots[71]?.name !== 'cobblestone') {
  throw new Error('four-row window or high slot missing from the snapshot')
}
await bot.clickSlot(window.token, 71, { button: 0, mode: 1 })
const moved = (await bot.snapshot()).window
if (moved.token !== window.token || moved.slots[71] || !moved.slots.slice(0, 36).some((item) => item?.name === 'cobblestone' && item.count === 3)) {
  throw new Error('four-row shift-click did not move the stack')
}
const paper = moved.slots.slice(0, 36).findIndex((item) => item?.name === 'paper')
if (paper !== 35) throw new Error('fixture confirmation slot missing')
await bot.clickSlot(window.token, paper, { button: 0, mode: 0 })
if ((await bot.snapshot()).window) throw new Error('fixture confirmation did not close the window')
await bot.chat('/open')
const closer = await bot.waitForWindow(1000)
await bot.closeWindow(closer.token)
if ((await bot.snapshot()).window) throw new Error('bound inventory close did not clear the window')
log('four-row fixture: shifted slot 71, confirmed paper')
`

const LARGE_WINDOW_LOG = 'four-row fixture: shifted slot 71, confirmed paper'

module.exports = { LARGE_WINDOW_SCRIPT, LARGE_WINDOW_LOG }
