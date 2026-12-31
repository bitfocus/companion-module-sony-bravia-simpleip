const { InstanceBase, Regex, TCPHelper, InstanceStatus } = require('@companion-module/base')
const UpdateActions = require('./actions.js')
const UpdateFeedbacks = require('./feedbacks.js')
const UpdateVariableDefinitions = require('./variables.js')
const UpdatePresets = require('./presets.js')

// endpoints whose state is read back from the TV on connect
const STATE_ENDPOINTS = ['POWR', 'VOLU', 'INPT', 'AMUT', 'PMUT']

// the TV does not always send a notification after a command, so re-read what each command can change
const REFRESH_AFTER = {
	POWR: ['POWR'],
	TPOW: ['POWR'],
	VOLU: ['VOLU'],
	AMUT: ['AMUT'],
	PMUT: ['PMUT'],
	TPMU: ['PMUT'],
	INPT: ['INPT'],
	IRCC: STATE_ENDPOINTS,
}
const REFRESH_DELAY_MS = 1000
// after turning on, the TV can refuse messages for a while, so keep asking for its state this long
const START_UP_MS = 30000
const DEFAULT_POLL_INTERVAL_S = 10
const MAX_POLL_INTERVAL_S = 3600
// a message with no answer after this long will never get one
const STALE_MESSAGE_MS = 5000
// A lost connection can stay open without any error, so the TV has to answer to count as connected
const TIMING = {
	// ask for the power state, which the TV reports even in standby, when it has been silent this long
	probe: 5000,
	// then reconnect if it still hasn't answered after this much longer
	reply: 5000,
	// give up on a connection attempt after this long and start a new one
	connect: 10000,
}

const REGEX_IP_OR_HOST =
	'/^((25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)(.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)){3})$|^((([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]).)*([A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9-]*[A-Za-z0-9]))$/'

module.exports = class BraviaSimpleIPInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
	}

	async init(config) {
		this.config = config
		this.updateStatus(InstanceStatus.Connecting)

		// unknown until the TV reports them
		this.power = undefined
		this.volume = undefined
		this.input = undefined
		this.mute = undefined
		this.picture_mute = undefined
		this.sentQueue = []
		this.receiveBuffer = ''
		// connection errors already logged since the TV last answered
		this.loggedErrors = new Set()

		await this.configUpdated(config)
	}

	async configUpdated(config) {
		this.unresponsive = false
		this.loggedErrors.clear()
		if (this.socket) {
			this.socket.destroy()
			delete this.socket
		}

		this.config = config

		this.init_tcp()

		this.updateActions() // export actions
		this.updateFeedbacks() // export feedbacks
		this.updateVariableDefinitions() // export variable definitions
		this.updatePresets() // export presets
	}

	async destroy() {
		this.cancelRefresh()
		this.stopPolling()
		this.stopWatchdog()
		if (this.socket) {
			this.socket.destroy()
			delete this.socket
		} else {
			this.updateStatus(InstanceStatus.Disconnected)
		}
	}

	clamp(num, min, max) {
		return Math.min(Math.max(num, min), max)
	}

	// Return config fields for web config
	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'host',
				label: 'Target Host name or IP',
				width: 8,
				regex: REGEX_IP_OR_HOST,
			},
			{
				type: 'textinput',
				id: 'port',
				label: 'Target Port',
				width: 4,
				default: 20060,
				regex: Regex.PORT,
			},
			{
				type: 'number',
				id: 'poll_interval',
				label: 'Poll Interval (seconds, 0 to disable)',
				tooltip:
					'How often to re-read the TV state, to catch changes the TV does not report on its own. Not needed when Companion is the only Simple IP controller on a stable network; set to 0 to disable.',
				width: 4,
				default: DEFAULT_POLL_INTERVAL_S,
				min: 0,
				max: MAX_POLL_INTERVAL_S,
			},
		]
	}

	updateActions() {
		UpdateActions(this)
	}

	updateFeedbacks() {
		UpdateFeedbacks(this)
	}

	updateVariableDefinitions() {
		UpdateVariableDefinitions(this)
	}

	updatePresets() {
		UpdatePresets(this)
	}

	init_tcp() {
		if (this.socket) {
			this.socket.destroy()
			delete this.socket
		}

		if (!this.unresponsive) this.updateStatus(InstanceStatus.Connecting)
		this.cancelRefresh()
		this.stopPolling()
		this.stopWatchdog()
		this.sentQueue = []
		this.receiveBuffer = ''

		const host = (this.config.host || '').trim()
		const port = parseInt(this.config.port, 10)

		if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
			this.socket = new TCPHelper(host, port)
			this.startWatchdog(TIMING.connect, () => this.notResponding())

			this.socket.on('status_change', (status, message) => {
				this.stopWatchdog()
				if (status === InstanceStatus.Connecting) {
					this.startWatchdog(TIMING.connect, () => this.notResponding())
				}
				// after an outage, wait for an answer before showing the TV as connected again
				if (this.unresponsive && (status === InstanceStatus.Connecting || status === InstanceStatus.Ok)) return
				this.updateStatus(status, message)
			})

			this.socket.on('connect', () => {
				// anything sent before a drop will never be answered
				this.sentQueue = []
				this.queryState()
			})

			this.socket.on('error', (err) => {
				this.updateStatus(InstanceStatus.ConnectionFailure, err.message)
				// every retry fails the same way while the TV is unreachable, so only the first one is an error
				this.log(this.loggedErrors.has(err.message) ? 'debug' : 'error', 'Network error: ' + err.message)
				this.loggedErrors.add(err.message)
			})

			this.socket.on('data', (data) => {
				this.receive(data)
			})

			this.startPolling()
		} else {
			this.updateStatus(InstanceStatus.BadConfig)
		}
	}

	startWatchdog(delay, callback) {
		this.stopWatchdog()
		this.watchdog = setTimeout(() => {
			this.watchdog = undefined
			callback()
		}, delay)
	}

	stopWatchdog() {
		clearTimeout(this.watchdog)
		this.watchdog = undefined
	}

	// the TV answers every message, so check on it when it stays silent, then reconnect
	expectReply() {
		if (this.watchdog) return
		this.startWatchdog(TIMING.probe, () => {
			this.startWatchdog(TIMING.reply, () => this.notResponding())
			this.send('*SEPOWR################')
		})
	}

	notResponding() {
		if (!this.unresponsive) this.log('warn', 'No response from the TV, reconnecting')
		this.unresponsive = true
		this.updateStatus(InstanceStatus.Disconnected, 'The TV is not responding')
		this.init_tcp()
	}

	// ask the TV for its current state; answers arrive as 'A' messages
	queryState() {
		for (const endpoint of STATE_ENDPOINTS) {
			this.send(`*SE${endpoint}################`)
		}
	}

	// periodically re-read the state to catch changes the TV does not notify
	startPolling() {
		const configured = parseInt(this.config.poll_interval, 10)
		const interval = Number.isInteger(configured) ? Math.min(configured, MAX_POLL_INTERVAL_S) : DEFAULT_POLL_INTERVAL_S
		if (interval <= 0) return

		this.pollTimer = setInterval(() => {
			if (!this.socket?.isConnected) return
			// drop only messages that have waited too long, so a command sent just before the poll keeps its place
			const cutoff = Date.now() - STALE_MESSAGE_MS
			const stale = this.sentQueue.filter((m) => m.sentAt < cutoff)
			if (stale.length > 0) {
				this.log('debug', 'Unanswered messages before poll: ' + stale.map((m) => m.endpoint).join(', '))
				this.sentQueue = this.sentQueue.filter((m) => m.sentAt >= cutoff)
			}
			this.queryState()
		}, interval * 1000)
	}

	stopPolling() {
		clearInterval(this.pollTimer)
		this.pollTimer = undefined
	}

	// re-read the given endpoints shortly after a command, batching commands sent close together
	scheduleRefresh(endpoints) {
		if (!endpoints) return
		if (!this.refreshEndpoints) this.refreshEndpoints = new Set()
		for (const endpoint of endpoints) this.refreshEndpoints.add(endpoint)

		if (!this.refreshTimer) {
			this.refreshTimer = setTimeout(() => {
				const toRefresh = this.refreshEndpoints
				this.refreshTimer = undefined
				this.refreshEndpoints = undefined
				for (const endpoint of toRefresh) {
					this.send(`*SE${endpoint}################`)
				}
			}, REFRESH_DELAY_MS)
		}
	}

	cancelRefresh() {
		clearTimeout(this.refreshTimer)
		this.refreshTimer = undefined
		this.refreshEndpoints = undefined
	}

	receive(data) {
		this.stopWatchdog()
		this.loggedErrors.clear()
		if (this.unresponsive) {
			this.unresponsive = false
			this.log('info', 'The TV is responding again')
			this.updateStatus(InstanceStatus.Ok)
		}
		// messages can be split across TCP reads, so keep the incomplete tail for the next read
		this.receiveBuffer += data.toString('latin1')
		const commands = this.receiveBuffer.split('\n')
		this.receiveBuffer = commands.pop()
		for (let cmd of commands) {
			if (cmd.length > 0) {
				const dataResponse = cmd
				this.log('debug', 'received data: ' + dataResponse)

				// get response type and endpoint
				const resType = dataResponse.substr(2, 1)
				const resEndpoint = dataResponse.substr(3, 4)
				const resParameters = dataResponse.substr(7, 16)
				this.log('debug', 'response type: ' + resType + ' endpoint: ' + resEndpoint + ' parameters: ' + resParameters)

				if (resType == 'A') {
					// answers come back in the order messages were sent, so match against the oldest outstanding one;
					// an accepted command and an "off" answer look the same, so the message type decides
					const sentIndex = this.sentQueue.findIndex((m) => m.endpoint === resEndpoint)
					const sent = sentIndex === -1 ? undefined : this.sentQueue[sentIndex]
					if (sentIndex !== -1) {
						// anything older than the match was never answered
						this.sentQueue.splice(0, sentIndex + 1)
					}
					const isEnquiryAnswer = sent?.type === 'E'

					if (resParameters == 'FFFFFFFFFFFFFFFF' && isEnquiryAnswer) {
						// in standby the TV refuses volume, input and mute enquiries
						this.log('debug', 'TV could not report ' + resEndpoint + ' (it may be in standby)')
						if (this.isStartingUp()) this.scheduleRefresh([resEndpoint])
					} else if (resParameters == 'FFFFFFFFFFFFFFFF' && sent) {
						// in standby the TV refuses mute, volume and input changes, so that isn't worth an error
						if (this.power === 0) {
							this.log('debug', 'TV refused ' + resEndpoint + ' (it is in standby)')
						} else if (this.isStartingUp()) {
							this.log('debug', 'TV refused ' + resEndpoint + ' (it is starting up)')
						} else {
							this.log('error', 'Error response received from TV for ' + resEndpoint)
						}
						if ('previousMute' in sent) this.restoreMute(sent.previousMute)
						// read back what the TV really has; power too, in case the module thought it was on
						this.scheduleRefresh([...(REFRESH_AFTER[resEndpoint] || []), 'POWR'])
					} else if (resParameters == 'FFFFFFFFFFFFFFFF') {
						// no matching message, e.g. a reply that came back after its entry was dropped as stale
						this.log('debug', 'Unmatched error response for ' + resEndpoint)
					} else if (resParameters == 'NNNNNNNNNNNNNNNN') {
						this.log('debug', 'TV has no value for ' + resEndpoint)
					} else if (isEnquiryAnswer) {
						this.updateState(resEndpoint, resParameters)
					} else if (resParameters == '0000000000000000') {
						this.log('info', 'Command processed successfully: ' + resEndpoint)
						// show the new power state as soon as the TV takes a power command, instead of waiting for
						// the re-read, so mute buttons pressed straight after Power On already treat the TV as on
						if (sent?.endpoint === 'POWR' && /^0{15}[01]$/.test(sent.param)) {
							this.updateState('POWR', sent.param)
						} else if (sent?.endpoint === 'TPOW' && this.power !== undefined) {
							this.updateState('POWR', this.power ? '0000000000000000' : '0000000000000001')
						}
						this.scheduleRefresh(REFRESH_AFTER[resEndpoint])
					}
				} else if (resType == 'N') {
					this.updateState(resEndpoint, resParameters)
				}
			}
		}
	}

	// undo an instant mute update the TV rejected. Mute commands still waiting for a reply were
	// based on the rejected value, so they now restore to the same value
	restoreMute(previous) {
		for (const m of this.sentQueue) {
			if ('previousMute' in m) m.previousMute = previous
		}
		if (previous === undefined) {
			this.mute = undefined
			this.setVariableValues({ mute: undefined, mute_text: undefined })
			this.checkFeedbacks('mute')
		} else {
			this.updateState('AMUT', String(previous).padStart(16, '0'))
		}
	}

	isStartingUp() {
		return this.power === 1 && Date.now() - this.poweredOnAt < START_UP_MS
	}

	updateState(endpoint, parameters) {
		switch (endpoint) {
			case 'POWR': {
				const wasOff = this.power === 0
				this.power = parseInt(parameters)
				if (wasOff && this.power === 1) {
					// in standby the TV did not report anything else
					this.poweredOnAt = Date.now()
					this.scheduleRefresh(STATE_ENDPOINTS)
				}
				this.setVariableValues({ power: this.power, power_text: this.power ? 'On' : 'Off' })
				this.checkFeedbacks('power')
				break
			}
			case 'VOLU':
				this.volume = parseInt(parameters)
				// changing the volume also unmutes the TV, without it saying so
				if (this.mute === 1 && this.volume > 0) this.scheduleRefresh(['AMUT'])
				this.setVariableValues({ volume: this.volume })
				this.checkFeedbacks('volume')
				break
			case 'INPT': {
				const inputType = parseInt(parameters.substr(7, 1))
				const inputNum = parseInt(parameters.substr(12, 4))
				// convert type to string
				let inputTypeStr = ''
				switch (inputType) {
					case 1:
						inputTypeStr = 'HDMI'
						break
					case 3:
						inputTypeStr = 'Composite'
						break
					case 4:
						inputTypeStr = 'Component'
						break
					case 5:
						inputTypeStr = 'Screen Mirroring'
						break
				}
				this.input = inputTypeStr + inputNum
				this.setVariableValues({ input: this.input })
				this.checkFeedbacks('input')
				break
			}
			case 'AMUT':
				this.mute = parseInt(parameters)
				this.setVariableValues({ mute: this.mute, mute_text: this.mute ? 'Muted' : 'Unmuted' })
				this.checkFeedbacks('mute')
				break
			case 'PMUT':
				this.picture_mute = parseInt(parameters)
				this.setVariableValues({
					picture_mute: this.picture_mute,
					picture_mute_text: this.picture_mute ? 'Muted' : 'Unmuted',
				})
				this.checkFeedbacks('picture_mute')
				break
			default:
				this.log('debug', 'No variable mapping for endpoint: ' + endpoint)
		}
	}

	// returns true when the message was written to the socket
	send(cmd) {
		if (typeof cmd === 'string' && cmd != '') {
			/*
			 * create a binary buffer pre-encoded 'latin1' (8bit no change bytes)
			 * sending a string assumes 'utf8' encoding
			 * which then escapes character values over 0x7F
			 * and destroys the 'binary' content
			 */
			const sendBuf = Buffer.from(cmd + '\n', 'latin1')
			this.log('debug', 'sending to ' + this.config.host + ': ' + sendBuf.toString())

			if (this.socket !== undefined && this.socket.isConnected) {
				this.socket.send(sendBuf)
				// remember what was sent so the TV's answer can be matched to it
				this.sentQueue.push({
					type: cmd.substr(2, 1),
					endpoint: cmd.substr(3, 4),
					param: cmd.substr(7, 16),
					sentAt: Date.now(),
				})
				this.expectReply()
				return true
			} else {
				this.log('debug', 'Socket not connected')
			}
		}
		return false
	}
}

module.exports.TIMING = TIMING
