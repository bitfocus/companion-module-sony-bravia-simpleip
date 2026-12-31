import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { Module, assertDefinitionsAreValid, startModule, waitFor } from './companion-host.mjs'
import { badNetwork } from './bad-network.mjs'
import { fakeBravia } from './fake-bravia.mjs'

const cleanups = []
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()()
})

async function connect(state, config = {}) {
	const tv = await fakeBravia(state)
	cleanups.push(() => tv.close())
	const t = await startModule({ config: { host: '127.0.0.1', port: String(tv.port), poll_interval: 0, ...config } })
	cleanups.push(() => t.destroy())
	await waitFor(() => t.variables.power !== '', 'the first state')
	await sleep(50)
	/** Run something, then return the commands the TV received because of it */
	const sent = async (action) => {
		const before = tv.commands().length
		await action()
		await waitFor(() => tv.commands().length > before, 'a command')
		return tv.commands().slice(before)
	}
	return { tv, t, sent }
}

test('reads the state on connect', async () => {
	const { t } = await connect({ VOLU: 25, AMUT: 1, INPT: '0000000100000002' })
	assert.equal(t.status(), 'ok')
	assert.deepEqual(t.variables, {
		power: 1,
		power_text: 'On',
		volume: 25,
		input: 'HDMI2',
		mute: 1,
		mute_text: 'Muted',
		picture_mute: 0,
		picture_mute_text: 'Unmuted',
	})
})

test('Companion accepts every default and preset', async () => {
	const { t } = await connect()
	await assertDefinitionsAreValid(t)
})

test('an incomplete config is reported', async () => {
	const t = await startModule({ config: { host: '', port: '20060' } })
	cleanups.push(() => t.destroy())
	assert.equal(t.status(), 'bad_config')
})

test('sends the documented commands', async () => {
	const { sent, t } = await connect()
	const check = async (actionId, options, expected) =>
		assert.deepEqual(await sent(() => t.run(actionId, options)), [expected], actionId)
	await check('set_volume', { volume_level: 35 }, '*SCVOLU0000000000000035')
	await check('set_input', { input_source: 'HDMI', input_number: 3 }, '*SCINPT0000000100000003')
	await check('set_picture_mute', { picture_mute_state: 'toggle' }, '*SCTPMU################')
	await check('remote_control', { remote_code: 'home' }, '*SCIRCC0000000000000006')
	await check('send', { id_send: '*SCAMUT0000000000000001' }, '*SCAMUT0000000000000001')
	await check('set_power_status', { power_status: 'off' }, '*SCPOWR0000000000000000')
})

test('mute, input and key fields accept expressions', async () => {
	const { sent, t } = await connect()
	const check = async (actionId, field, result, expected) => {
		const options = { [field]: { isExpression: true, value: '$(custom:x)' } }
		assert.deepEqual(await sent(() => t.run(actionId, options, { '$(custom:x)': result })), [expected], result)
	}
	await check('set_mute', 'mute_state', 'on', '*SCAMUT0000000000000001')
	await check('set_picture_mute', 'picture_mute_state', 'on', '*SCPMUT0000000000000001')
	await check('set_input', 'input_source', 'HDMI', '*SCINPT0000000100000001')
	await check('remote_control', 'remote_code', 'home', '*SCIRCC0000000000000006')
	// The codes these fields used up to v1.2.0
	await check('set_input', 'input_source', '000000010000', '*SCINPT0000000100000001')
	await check('remote_control', 'remote_code', '0000000000000124', '*SCIRCC0000000000000124')
	// An expression that calculates them returns a number
	await check('set_input', 'input_source', 10000, '*SCINPT0000000100000001')
	await check('remote_control', 'remote_code', 124, '*SCIRCC0000000000000124')
})

test('a number outside its range is clamped', async () => {
	const { sent, t } = await connect()
	assert.deepEqual(await sent(() => t.run('set_volume', { volume_level: 150 })), ['*SCVOLU0000000000000100'])
})

test('buttons follow changes made with the remote', async () => {
	const { t, tv } = await connect()
	const loud = await t.feedback('volume', { volume_comparison: 'above', volume_level: 40 })
	const hdmi4 = await t.feedback('input', { input_source: 'HDMI', input_number: 4 })
	assert.deepEqual([loud(), hdmi4()], [false, false])
	tv.remote('VOLU', 50)
	tv.remote('INPT', '0000000100000004')
	await waitFor(() => loud() && hdmi4(), 'both feedbacks')
	assert.equal(t.variables.input, 'HDMI4')
})

test('a message split across packets is still read', async () => {
	const { t, tv } = await connect()
	tv.write('*SNVOLU00000000')
	await sleep(50)
	tv.write('00000042\n*SNAMUT0000000000000001\n')
	await waitFor(() => t.variables.volume === 42 && t.variables.mute === 1, 'both changes')
})

test('mute toggles quickly, and goes back if the TV refuses', async () => {
	const { sent, t, tv } = await connect()
	const commands = await sent(async () => {
		await t.run('set_mute', { mute_state: 'toggle' })
		await t.run('set_mute', { mute_state: 'toggle' })
	})
	await waitFor(() => tv.commands().length === 2, 'both toggles')
	assert.equal(commands[0], '*SCAMUT0000000000000001')
	assert.equal(tv.commands().at(-1), '*SCAMUT0000000000000000')

	tv.refuse.add('AMUT')
	await t.run('set_mute', { mute_state: 'on' })
	assert.equal(t.variables.mute, 1)
	await waitFor(() => t.variables.mute === 0, 'the mute state to go back')
})

test('changing the volume shows that the TV is not muted any more', async () => {
	const { t } = await connect({ AMUT: 1 })
	assert.equal(t.variables.mute, 1)
	await t.run('set_volume', { volume_level: 20 })
	await waitFor(() => t.variables.mute === 0, 'the mute state')
	assert.equal(t.variables.volume, 20)
})

test('standby is quiet: refused enquiries are not errors', async () => {
	const { t } = await connect({ POWR: 0 })
	assert.equal(t.status(), 'ok')
	assert.equal(t.variables.power_text, 'Off')
	assert.equal(t.variables.volume, '')
	assert.deepEqual(
		t.logs.filter(({ level }) => level === 'error'),
		[],
	)
	await t.run('set_power_status', { power_status: 'on' })
	await waitFor(() => t.variables.power === 1, 'power on')
})

test('turning the TV on reads the rest of its state, once it is ready to answer', async () => {
	const { t, tv } = await connect({ POWR: 0, VOLU: 25, INPT: '0000000100000002' })
	assert.equal(t.variables.volume, '')
	tv.startingUp = true
	await t.run('set_power_status', { power_status: 'on' })
	await waitFor(() => tv.received.filter((message) => message.startsWith('*SEVOLU')).length > 1, 'the first attempt')
	await t.run('set_mute', { mute_state: 'on' })
	await sleep(50)
	tv.startingUp = false
	await waitFor(() => t.variables.volume === 25 && t.variables.input === 'HDMI2', 'the state')
	assert.deepEqual(
		t.logs.filter(({ level }) => level === 'error'),
		[],
	)
})

test('polling catches a change the TV does not announce', async () => {
	const { t, tv } = await connect({}, { poll_interval: 1 })
	tv.state.VOLU = 77
	await waitFor(() => t.variables.volume === 77, 'the poll')
})

test('reconnects and re-reads the state after the TV drops the connection', async () => {
	const { t, tv } = await connect()
	tv.state.VOLU = 60
	tv.dropConnections()
	await waitFor(() => t.status() !== 'ok', 'the drop to show')
	await waitFor(() => t.variables.volume === 60, 'the new state', 15000)
	assert.equal(t.status(), 'ok')
})

test('logs a connection error once per outage, not on every retry', async () => {
	const first = await fakeBravia()
	const { port } = first
	const t = await startModule({ config: { host: '127.0.0.1', port: String(port), poll_interval: 0 } })
	cleanups.push(() => t.destroy())
	const refused = (wanted) =>
		t.logs.filter(({ level, message }) => level === wanted && /Network error: .*ECONNREFUSED/.test(message)).length
	await waitFor(() => t.variables.volume === 10, 'the first state')
	await first.close()
	await waitFor(() => refused('debug') >= 2, 'several failed retries', 15000)
	assert.equal(refused('error'), 1)

	// A new outage is worth a new error
	const second = await fakeBravia({ port, VOLU: 60 })
	await waitFor(() => t.variables.volume === 60, 'the new state', 15000)
	await second.close()
	await waitFor(() => refused('error') === 2, 'the second outage', 15000)
})

// Connect through a network that can fail, with short timeouts
async function connectOverBadNetwork(config) {
	const timing = { ...Module.TIMING }
	Object.assign(Module.TIMING, { probe: 300, reply: 300, connect: 300 })
	cleanups.push(() => Object.assign(Module.TIMING, timing))
	const tv = await fakeBravia()
	cleanups.push(() => tv.close())
	const network = await badNetwork(tv.port)
	cleanups.push(() => network.close())
	const t = await startModule({
		config: { host: '127.0.0.1', port: String(network.port), poll_interval: 1, ...config },
	})
	cleanups.push(() => t.destroy())
	await waitFor(() => t.variables.volume === 10, 'the first state')
	return { network, t, tv }
}

test('notices when the network fails without closing the connection, and recovers', async () => {
	const { network, t, tv } = await connectOverBadNetwork()
	network.freeze()
	tv.state.VOLU = 44
	await waitFor(() => t.status() === 'disconnected', 'the outage to show')
	const shown = t.statuses.length
	await waitFor(() => network.opened >= 4, 'several reconnect attempts')
	assert.equal(t.statuses.slice(shown).filter(({ status }) => status !== 'disconnected').length, 0)
	assert.equal(t.logs.filter(({ message }) => /No response/.test(message)).length, 1)
	network.restore()
	await waitFor(() => t.variables.volume === 44, 'the new state')
	assert.equal(t.status(), 'ok')
})

test('notices a failed network from an unanswered command when polling is off', async () => {
	const { network, t } = await connectOverBadNetwork({ poll_interval: 0 })
	network.freeze()
	await sleep(1000)
	assert.equal(t.status(), 'ok')
	await t.run('set_volume', { volume_level: 35 })
	await waitFor(() => t.status() === 'disconnected', 'the outage to show')
})

test('stays connected on a slow network, and to a TV that ignores some messages', async () => {
	const { network, t, tv } = await connectOverBadNetwork()
	network.latency = 120
	await sleep(2500)
	tv.silent = true
	setTimeout(() => (tv.silent = false), 200)
	await t.run('set_volume', { volume_level: 35 })
	await sleep(1500)
	assert.equal(t.status(), 'ok')
	assert.equal(network.opened, 1)
})

test('buttons saved by older versions still work', async () => {
	const { sent, t } = await connect()
	const check = async (actionId, options, expected, context) =>
		assert.deepEqual(await sent(() => t.runSaved(actionId, options, context)), [expected], JSON.stringify(options))
	// v1.1.0 and earlier: numbers saved as text, and protocol codes as the dropdown ids
	await check('set_volume', { volume_level: '30' }, '*SCVOLU0000000000000030')
	await check('set_input', { input_source: '000000010000', input_number: '2' }, '*SCINPT0000000100000002')
	await check('remote_control', { remote_code: '0000000000000124' }, '*SCIRCC0000000000000124')
	await check('set_volume', { volume_level: '$(custom:level)' }, '*SCVOLU0000000000000012', {
		expressions: { '$(custom:level)': 12 },
	})
	// v1.2.0: numbers, with the codes still in place
	await check('set_input', { input_source: '000000050000', input_number: 1 }, '*SCINPT0000000500000001', {
		upgradeIndex: 0,
	})
})
