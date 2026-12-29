// A stand-in for a Bravia TV, speaking Simple IP: 24-byte messages of *S, a type, a function and 16 parameters
import net from 'node:net'
import { once } from 'node:events'

const ERROR = 'F'.repeat(16)
const DONE = '0'.repeat(16)
const pad = (value) => String(value).padStart(16, '0')

export async function fakeBravia({ port = 0, ...state } = {}) {
	const tv = {
		state: { POWR: 1, VOLU: 10, AMUT: 0, PMUT: 0, INPT: '0000000100000001', ...state },
		/** Every message received, without its newline */
		received: [],
		sockets: new Set(),
		/** Commands to refuse, e.g. AMUT */
		refuse: new Set(),
		silent: false,
		/** On, but not ready to handle anything except power */
		startingUp: false,
	}
	const param = (name) => pad(tv.state[name])

	function answer(message) {
		const [type, name, value] = [message.slice(2, 3), message.slice(3, 7), message.slice(7)]
		if (message.length !== 23 || !message.startsWith('*S')) return ERROR
		// In standby the TV only handles power
		if ((tv.state.POWR === 0 || tv.startingUp) && name !== 'POWR' && name !== 'TPOW') return ERROR
		if (tv.refuse.has(name) && type === 'C') return ERROR
		if (type === 'E') return name in tv.state ? param(name) : ERROR
		if (name === 'TPOW') tv.state.POWR = tv.state.POWR ? 0 : 1
		else if (name === 'TPMU') tv.state.PMUT = tv.state.PMUT ? 0 : 1
		else if (name === 'INPT') tv.state.INPT = value
		else if (name in tv.state) tv.state[name] = Number(value)
		else if (name !== 'IRCC') return ERROR
		// A real TV unmutes when the volume changes, and only reports that when asked
		if (name === 'VOLU') tv.state.AMUT = 0
		return DONE
	}

	const server = net.createServer((socket) => {
		tv.sockets.add(socket)
		socket.on('close', () => tv.sockets.delete(socket))
		socket.on('error', () => {})
		let buffer = ''
		socket.on('data', (data) => {
			buffer += data.toString('latin1')
			const messages = buffer.split('\n')
			buffer = messages.pop()
			for (const message of messages) {
				tv.received.push(message)
				if (!tv.silent) socket.write(`*SA${message.slice(3, 7)}${answer(message)}\n`)
			}
		})
	})
	server.listen(port, '127.0.0.1')
	await once(server, 'listening')
	tv.port = server.address().port

	/** Change something with the TV's own remote, which the TV announces to every controller */
	tv.remote = (name, value) => {
		tv.state[name] = value
		tv.write(`*SN${name}${param(name)}\n`)
	}
	tv.write = (data) => tv.sockets.forEach((socket) => socket.write(data))
	tv.commands = () => tv.received.filter((message) => message[2] === 'C')
	tv.dropConnections = () => tv.sockets.forEach((socket) => socket.destroy())
	tv.close = async () => {
		tv.dropConnections()
		server.close()
		await once(server, 'close')
	}
	return tv
}
