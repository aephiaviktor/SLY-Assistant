const { ipcMain, session, app, BrowserWindow, powerSaveBlocker, safeStorage } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const os = require('node:os')
const { performance } = require('node:perf_hooks')

// SLYA is a 24/7 automation process. Chromium otherwise throttles timers when
// its window is covered, minimized, or inactive on Windows.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

const APP_ROOT = __dirname
const SECRET_KEY_PATH = path.join(APP_ROOT, 'data', 'wallet-secret-key.enc')
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

function parseWalletSecretKey(value)
{
	const parsed = typeof value === 'string' ? JSON.parse(value) : value
	if (!Array.isArray(parsed) || parsed.length !== 64 || parsed.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
		throw new Error('Secret key must be a JSON array containing exactly 64 bytes')
	}
	const secretKey = Buffer.from(parsed)
	const privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, secretKey.subarray(0, 32)]), format: 'der', type: 'pkcs8' })
	const derivedPublicKey = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32)
	if (!crypto.timingSafeEqual(derivedPublicKey, secretKey.subarray(32))) throw new Error('Secret key public key does not match its private seed')
	return { secretKey, privateKey, publicKey: derivedPublicKey }
}

function readEncryptedWalletSecretKey()
{
	if (!safeStorage.isEncryptionAvailable()) throw new Error('Operating-system encryption is not available')
	const encrypted = fs.readFileSync(SECRET_KEY_PATH)
	return parseWalletSecretKey(safeStorage.decryptString(encrypted))
}

function getWalletSecretStatus()
{
	const configured = fs.existsSync(SECRET_KEY_PATH)
	if (!configured) return { configured: false, encryptionAvailable: safeStorage.isEncryptionAvailable() }
	try {
		const { publicKey } = readEncryptedWalletSecretKey()
		return { configured: true, encryptionAvailable: true, publicKey: Array.from(publicKey) }
	} catch (error) {
		return { configured: true, encryptionAvailable: safeStorage.isEncryptionAvailable(), error: String(error?.message || error) }
	}
}

function getInstallInstanceName()
{
	const baseName = path.basename(APP_ROOT)
	const match = baseName.match(/^SLYA\s*-\s*(.+)$/i)
	return match ? match[1].trim() : ''
}

function readInstanceConfig()
{
	const configPath = path.join(APP_ROOT, 'instance-config.json')
	try {
		if (!fs.existsSync(configPath)) return {}
		return JSON.parse(fs.readFileSync(configPath, 'utf8'))
	} catch (error) {
		console.error('Failed to read instance-config.json:', error)
		return {}
	}
}

const instanceConfig = readInstanceConfig()
const MAIN_PROCESS_DIAGNOSTICS_ENABLED = instanceConfig.mainProcessDiagnostics === true
const MAIN_PROCESS_DIAGNOSTICS_INTERVAL_MS = 5 * 60 * 1000
const LEVELDB_SNAPSHOT_MIN_INTERVAL_MS = 30 * 1000
const MAIN_PROCESS_DIAGNOSTICS_PATH = path.join(APP_ROOT, 'analysis', 'main-process-diagnostics.jsonl')
const APP_INSTANCE_NAME = String(instanceConfig.instanceName || getInstallInstanceName()).replace(/[<>]/g, '').trim()
const APP_NAME = APP_INSTANCE_NAME ? `SLYA - ${APP_INSTANCE_NAME}` : 'SLYA'
const APP_ID = APP_INSTANCE_NAME ? `slya.${APP_INSTANCE_NAME.toLowerCase().replace(/[^a-z0-9]+/g, '')}` : 'slya'

const TRAVEL_SQLITE_VENDOR_DIR = 'vendor/node-sqlite3-wasm-0.8.61'
const TRAVEL_SQLITE_VENDOR_FILES = {
	'LICENSE': '9759019dbfadea5c126a4e3c70fb5a316bfc22894f7d4c4c24d0b17e3a53f4b6',
	'node-sqlite3-wasm.js': 'c69e2d5015a19ba98a073cda9a4c01a112064fc4bcb3d220f9dd1f53b96b1998',
	'node-sqlite3-wasm.wasm': '5ce628dcb9bbb6cf7d22a5ed44685607c657e56eeeb51635e1c8ba18df1e22d4'
}

async function getTravelSqliteBinding()
{
	try {
		require('node:sqlite')
		return null
	} catch (error) {
		if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
	}
	// Older in-app updaters replace the wrapper files first. Install its pinned assets on first use.
	const root = path.join(APP_ROOT, TRAVEL_SQLITE_VENDOR_DIR)
	const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
	for (const [name, expected] of Object.entries(TRAVEL_SQLITE_VENDOR_FILES)) {
		const filename = path.join(root, name)
		const local = await fs.promises.readFile(filename).catch(error => {
			if (error.code !== 'ENOENT') throw error
			return null
		})
		if (local && hash(local) === expected) continue
		const url = AEP_UPDATE_BASE_URL + '/electron-app/' + TRAVEL_SQLITE_VENDOR_DIR + '/' + name
		const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
		if (!response.ok) throw new Error('SQLite asset download returned HTTP ' + response.status)
		const bytes = Buffer.from(await response.arrayBuffer())
		if (hash(bytes) !== expected) throw new Error('SQLite asset checksum does not match: ' + name)
		await fs.promises.mkdir(root, { recursive: true })
		const temporary = filename + '.' + crypto.randomUUID() + '.tmp'
		try {
			await fs.promises.writeFile(temporary, bytes, { flag: 'wx' })
			await fs.promises.rename(temporary, filename)
		} finally {
			await fs.promises.rm(temporary, { force: true }).catch(() => {})
		}
	}
	return path.join(root, 'node-sqlite3-wasm.js')
}

function runTravelDiagnosticsWorker()
{
	const { parentPort, workerData } = require('node:worker_threads')
	const { gzipSync } = require('node:zlib')
	const { databasePath, bindingPath, instance, maxStorageBytes } = workerData
	const Database = bindingPath ? require(bindingPath).Database : require('node:sqlite').DatabaseSync
	const db = new Database(databasePath)
	db.exec([
		'PRAGMA busy_timeout = 2000;',
		'CREATE TABLE IF NOT EXISTS automated_travel_diagnostics (',
		'id INTEGER PRIMARY KEY, instance_name TEXT NOT NULL, fleet TEXT NOT NULL,',
		'recorded_at TEXT NOT NULL, run_id TEXT, event_type TEXT NOT NULL,',
		'move_type TEXT, payload TEXT NOT NULL CHECK (json_valid(payload)), forecast_gzip BLOB);',
		'CREATE INDEX IF NOT EXISTS fleet_history ON automated_travel_diagnostics (instance_name, fleet, recorded_at);',
		'CREATE INDEX IF NOT EXISTS forecast_history ON automated_travel_diagnostics (run_id, recorded_at);'
	].join('\n'))

	const statements = []
	const prepare = sql => {
		const statement = db.prepare(sql)
		statements.push(statement)
		return statement
	}
	const query = (statement, method, ...values) => {
		if (!bindingPath) return statement[method](...values)
		// Exhaust single-row queries on the bundled driver so their cursors cannot block VACUUM.
		return method === 'get' ? statement.all(values)[0] : statement[method](values)
	}
	function transaction(operation) {
		db.exec('BEGIN IMMEDIATE')
		try {
			const result = operation()
			db.exec('COMMIT')
			return result
		} catch (error) {
			try { db.exec('ROLLBACK') } catch {}
			throw error
		}
	}

	function encode(record, line) {
		if (record.type !== 'forecast' || !record.forecast) return [line, null]
		const { nowMs, estimated, routeOnly, requestingFleet, search } = record.forecast
		const summary = { ...record, forecast: { nowMs, estimated, routeOnly, requestingFleet, search } }
		return [JSON.stringify(summary), gzipSync(JSON.stringify(record.forecast))]
	}

	const migrated = transaction(() => {
		const columns = query(prepare('PRAGMA table_info(automated_travel_diagnostics)'), 'all')
		if (!columns.some(column => column.name === 'forecast_gzip')) {
			db.exec('ALTER TABLE automated_travel_diagnostics ADD COLUMN forecast_gzip BLOB')
		}
		const next = prepare(`SELECT id, payload FROM automated_travel_diagnostics
			WHERE id > ? AND forecast_gzip IS NULL AND event_type = 'forecast'
			AND json_type(payload, '$.forecast') = 'object' ORDER BY id LIMIT 1`)
		const update = prepare('UPDATE automated_travel_diagnostics SET payload = ?, forecast_gzip = ? WHERE id = ?')
		let lastId = 0
		for (let row; (row = query(next, 'get', lastId)); lastId = row.id) {
			query(update, 'run', ...encode(JSON.parse(row.payload), row.payload), row.id)
		}
		return lastId > 0
	})

	const pageSize = query(prepare('PRAGMA page_size'), 'get').page_size
	const maxPages = Math.floor(maxStorageBytes / pageSize)
	const targetPages = Math.floor(maxPages * 0.75)
	const pageCount = prepare('PRAGMA page_count')
	const freeCount = prepare('PRAGMA freelist_count')
	const rowCount = prepare('SELECT COUNT(*) AS count FROM automated_travel_diagnostics')
	const removeOldest = prepare(`DELETE FROM automated_travel_diagnostics WHERE id IN (
		SELECT id FROM automated_travel_diagnostics ORDER BY id LIMIT ?)`)
	const pages = () => query(pageCount, 'get').page_count
	const freePages = () => query(freeCount, 'get').freelist_count
	function maintainStorage() {
		const allocated = pages()
		if (allocated <= maxPages) return
		transaction(() => {
			let used = pages() - freePages()
			while (used > targetPages) {
				const { count } = query(rowCount, 'get')
				if (count <= 1) break
				const remove = Math.min(count - 1, Math.ceil(count * (used - targetPages) / used))
				query(removeOldest, 'run', remove)
				used = pages() - freePages()
			}
		})
		db.exec('VACUUM')
	}
	// Compact older databases immediately and recover space if an earlier compaction was interrupted.
	if (pages() > maxPages) maintainStorage()
	else if (migrated || freePages() > pages() / 2) db.exec('VACUUM')

	const insertSql = 'INSERT INTO automated_travel_diagnostics ' +
		'(instance_name, fleet, recorded_at, run_id, event_type, move_type, payload, forecast_gzip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
	const insert = prepare(insertSql)
	parentPort.on('message', ({ id, line }) => {
		try {
			if (line === null) {
				if (bindingPath) for (const statement of statements) statement.finalize()
				db.close()
				parentPort.postMessage({ id, ok: true })
				parentPort.close()
				return
			}
			const record = JSON.parse(line)
			if (record?.schema !== 'slya.automated-travel.v1' || typeof record.fleet !== 'string' ||
				typeof record.timestamp !== 'string' || !['forecast', 'movement_selected', 'fuel_preflight'].includes(record.type)) {
				throw new Error('Invalid automated travel diagnostic')
			}
			query(insert, 'run', instance, record.fleet, record.timestamp, record.runId ?? null, record.type, record.moveType ?? null,
				...encode(record, line))
			// A temporary reader lock can defer maintenance. The inserted diagnostic is already committed.
			try { maintainStorage() } catch (error) {
				console.warn('[SLYA] Travel diagnostics compaction deferred:', error.message)
			}
			parentPort.postMessage({ id, ok: true })
		} catch (error) {
			parentPort.postMessage({ id, ok: false, error: error.message })
		}
	})
}

function createTravelDiagnosticsWriter({ databasePath, instance, resolveBinding = getTravelSqliteBinding, maxStorageBytes = 32 * 1024 * 1024 })
{
	const { Worker } = require('node:worker_threads')
	let connection
	let nextId = 0
	let queuedBytes = 0

	function getConnection() {
		if (!connection) {
			const opening = (async () => {
				const bindingPath = await resolveBinding()
				await fs.promises.mkdir(path.dirname(databasePath), { recursive: true })
				const worker = new Worker('(' + runTravelDiagnosticsWorker.toString() + ')()', {
					eval: true, workerData: { databasePath, bindingPath, instance, maxStorageBytes }
				})
				const pending = new Map()
				const fail = error => {
					if (connection === opening) connection = null
					for (const respond of pending.values()) respond({ ok: false, error: error.message })
					pending.clear()
				}
				worker.on('message', ({ id, ok, error }) => {
					pending.get(id)?.({ ok, error })
					pending.delete(id)
					if (!pending.size) worker.unref()
				})
				worker.on('error', fail)
				worker.on('exit', code => fail(new Error('SQLite worker exited with code ' + code)))
				worker.unref()
				return { worker, pending }
			})().catch(error => {
				connection = null
				throw error
			})
			connection = opening
		}
		return connection
	}

	function submit({ worker, pending }, line) {
		const id = ++nextId
		return new Promise((resolve, reject) => {
			pending.set(id, resolve)
			worker.ref()
			try {
				worker.postMessage({ id, line })
			} catch (error) {
				pending.delete(id)
				if (!pending.size) worker.unref()
				reject(error)
			}
		})
	}

	async function write(line) {
		const bytes = typeof line === 'string' ? Buffer.byteLength(line, 'utf8') : 0
		if (!bytes || bytes > 16 * 1024 * 1024) return { ok: false, error: 'Invalid automated travel diagnostic size' }
		if (queuedBytes + bytes > 64 * 1024 * 1024) return { ok: false, error: 'Automated travel diagnostics queue is full' }
		queuedBytes += bytes
		try {
			return await submit(await getConnection(), line)
		} catch (error) {
			return { ok: false, error: error.message }
		} finally {
			queuedBytes -= bytes
		}
	}

	async function close() {
		if (connection) return submit(await connection, null)
	}

	return { write, close }
}

function startTravelDiagnostics()
{
	const writer = createTravelDiagnosticsWriter({
		databasePath: path.join(APP_ROOT, 'data', 'automated-travel.sqlite'),
		instance: APP_INSTANCE_NAME || 'SLYA'
	})
	ipcMain.handle('automatedTravelDiagnostics:enabled', () => true)
	ipcMain.handle('automatedTravelDiagnostics:enqueue', (_event, line) => writer.write(line))
	app.once('will-quit', () => writer.close().catch(() => {}))
}

function createMainProcessDiagnostics(options)
{
	if (!options.enabled) {
		return {
			increment() {},
			begin() { return null },
			finish() {},
			start() { return null },
			report() { return false }
		}
	}

	const counters = {}
	const sessionId = options.crypto.randomUUID()
	const logicalCpuCount = Math.max(1, options.os.cpus().length)
	let started = false
	let previousWallMs = 0
	let previousCpuUsage = null
	let previousEventLoopUtilization = null

	function round(value)
	{
		return Number(Math.max(0, Number(value) || 0).toFixed(3))
	}

	function append(record)
	{
		try {
			options.fs.mkdirSync(options.path.dirname(options.outputPath), { recursive: true })
			options.fs.appendFileSync(options.outputPath, `${JSON.stringify(record)}\n`, 'utf8')
			return true
		} catch (error) {
			options.logError(error)
			return false
		}
	}

	function increment(name, amount = 1)
	{
		if (!Number.isFinite(amount)) return
		counters[name] = Number(counters[name] || 0) + amount
	}

	function begin()
	{
		return options.process.hrtime.bigint()
	}

	function finish(name, operationStarted, success, extra = {})
	{
		if (typeof operationStarted !== 'bigint') return
		const durationMs = Number(options.process.hrtime.bigint() - operationStarted) / 1e6
		const current = counters[name] && typeof counters[name] === 'object' ? counters[name] : {
			calls: 0,
			successes: 0,
			failures: 0,
			totalMs: 0,
			maxMs: 0
		}
		current.calls += 1
		if (success) current.successes += 1
		else current.failures += 1
		current.totalMs += durationMs
		current.maxMs = Math.max(current.maxMs, durationMs)
		for (const [key, value] of Object.entries(extra)) {
			if (Number.isFinite(value)) current[key] = Number(current[key] || 0) + value
		}
		counters[name] = current
	}

	function report()
	{
		if (!started) return false
		const currentWallMs = options.now()
		const wallMs = Math.max(0, currentWallMs - previousWallMs)
		const cpuDelta = options.process.cpuUsage(previousCpuUsage)
		const eventLoopDelta = options.performance.eventLoopUtilization(previousEventLoopUtilization)
		const userMs = Number(cpuDelta.user || 0) / 1000
		const systemMs = Number(cpuDelta.system || 0) / 1000
		const totalMs = userMs + systemMs
		const coresUsed = wallMs > 0 ? totalMs / wallMs : 0
		const roundedCounters = {}
		for (const [name, value] of Object.entries(counters)) {
			if (typeof value === 'number') {
				roundedCounters[name] = value
				continue
			}
			roundedCounters[name] = {}
			for (const [key, entry] of Object.entries(value)) {
				roundedCounters[name][key] = key.endsWith('Ms') ? round(entry) : entry
			}
		}
		const record = {
			type: 'interval',
			timestamp: options.isoNow(),
			sessionId,
			app: options.appName,
			instance: options.instanceName || null,
			pid: options.process.pid,
			wallMs: round(wallMs),
			logicalCpuCount,
			processCpu: {
				userMs: round(userMs),
				systemMs: round(systemMs),
				totalMs: round(totalMs),
				coresUsed: round(coresUsed),
				machinePercent: round((coresUsed / logicalCpuCount) * 100)
			},
			eventLoop: {
				activeMs: round(eventLoopDelta.active),
				idleMs: round(eventLoopDelta.idle),
				utilization: round(eventLoopDelta.utilization)
			},
			counters: roundedCounters
		}
		if (!append(record)) return false
		for (const name of Object.keys(counters)) delete counters[name]
		previousWallMs = currentWallMs
		previousCpuUsage = options.process.cpuUsage()
		previousEventLoopUtilization = options.performance.eventLoopUtilization()
		return true
	}

	function start()
	{
		if (started) return null
		started = true
		previousWallMs = options.now()
		previousCpuUsage = options.process.cpuUsage()
		previousEventLoopUtilization = options.performance.eventLoopUtilization()
		append({
			type: 'start',
			timestamp: options.isoNow(),
			sessionId,
			app: options.appName,
			instance: options.instanceName || null,
			pid: options.process.pid
		})
		const timer = options.setInterval(report, options.intervalMs)
		timer.unref()
		return timer
	}

	return { increment, begin, finish, start, report }
}

async function runMainProcessDiagnosticOperation(diagnostics, name, operation, extraFromResult = null)
{
	const operationStarted = diagnostics.begin()
	try {
		const result = await operation()
		const success = !(result && typeof result === 'object' && result.ok === false)
		const extra = typeof extraFromResult === 'function' ? extraFromResult(result) : {}
		diagnostics.finish(name, operationStarted, success, extra)
		return result
	} catch (error) {
		diagnostics.finish(name, operationStarted, false)
		throw error
	}
}

function createLeveldbSnapshotCoordinator(options)
{
	let currentSnapshotPromise = null
	let lastPhysicalSnapshotStartedAt = Number.NEGATIVE_INFINITY
	let trailingSnapshotRequired = false
	let trailingTimer = null
	let trailingPromise = null
	let resolveTrailingPromise = null
	let rejectTrailingPromise = null

	function ensureTrailingPromise()
	{
		if (!trailingPromise) {
			trailingPromise = new Promise((resolve, reject) => {
				resolveTrailingPromise = resolve
				rejectTrailingPromise = reject
			})
		}
		return trailingPromise
	}

	function settleTrailingPromise(error, result)
	{
		const resolve = resolveTrailingPromise
		const reject = rejectTrailingPromise
		trailingPromise = null
		resolveTrailingPromise = null
		rejectTrailingPromise = null
		if (error) reject(error)
		else if (resolve) resolve(result)
	}

	function scheduleTrailingSnapshot()
	{
		if (!trailingSnapshotRequired || currentSnapshotPromise || trailingTimer) return
		const delayMs = Math.max(0, lastPhysicalSnapshotStartedAt + options.minIntervalMs - options.now())
		trailingTimer = options.setTimeout(() => {
			trailingTimer = null
			if (!trailingSnapshotRequired || currentSnapshotPromise) {
				scheduleTrailingSnapshot()
				return
			}
			trailingSnapshotRequired = false
			startPhysicalSnapshot(true).then(
				result => settleTrailingPromise(null, result),
				error => settleTrailingPromise(error),
			)
		}, delayMs)
		trailingTimer.unref()
	}

	function startPhysicalSnapshot(isTrailing = false)
	{
		lastPhysicalSnapshotStartedAt = options.now()
		if (isTrailing) options.diagnostics.increment('snapshotLeveldbTrailingRuns')
		const promise = Promise.resolve().then(options.performSnapshot)
		currentSnapshotPromise = promise
		promise.finally(() => {
			if (currentSnapshotPromise === promise) currentSnapshotPromise = null
			scheduleTrailingSnapshot()
		}).catch(() => {})
		return promise
	}

	function requestImmediateSnapshot()
	{
		if (!currentSnapshotPromise) return startPhysicalSnapshot(false)
		return currentSnapshotPromise.catch(() => {}).then(requestImmediateSnapshot)
	}

	function request({ immediate = false } = {})
	{
		options.diagnostics.increment('snapshotLeveldbRequests')
		if (immediate) return requestImmediateSnapshot()
		if (!currentSnapshotPromise && options.now() - lastPhysicalSnapshotStartedAt >= options.minIntervalMs) {
			return startPhysicalSnapshot(false)
		}
		options.diagnostics.increment('snapshotLeveldbCoalesced')
		trailingSnapshotRequired = true
		const promise = ensureTrailingPromise()
		scheduleTrailingSnapshot()
		return promise
	}

	return { request }
}

const mainProcessDiagnostics = createMainProcessDiagnostics({
	enabled: MAIN_PROCESS_DIAGNOSTICS_ENABLED,
	appRoot: APP_ROOT,
	outputPath: MAIN_PROCESS_DIAGNOSTICS_PATH,
	appName: APP_NAME,
	instanceName: APP_INSTANCE_NAME,
	intervalMs: MAIN_PROCESS_DIAGNOSTICS_INTERVAL_MS,
	fs,
	path,
	os,
	performance,
	process,
	crypto,
	now: () => Date.now(),
	isoNow: () => new Date().toISOString(),
	setInterval,
	logError: error => console.error('[SLYA] failed to write main-process diagnostics:', String(error?.message || error))
})


const ORIGINAL_UPDATE_URL = 'https://raw.githubusercontent.com/Swift42/SLY-Assistant/refs/heads/patch-collection-for-0.7.0/SLY_Assistant.user.js'
const AEP_UPDATE_BASE_URL = 'https://raw.githubusercontent.com/aephiaviktor/SLY-Assistant/refs/heads/aep-release'
const AEP_UPDATE_URL = `${AEP_UPDATE_BASE_URL}/SLY_Assistant.user.js`
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const UPDATE_CHECK_STATE_PATH = path.join(APP_ROOT, 'data', 'update-check-state.json')
const AEP_WRAPPER_UPDATE_FILES = [
	{ url: `${AEP_UPDATE_BASE_URL}/electron-app/main.js`, target: 'main.js', transform: preserveElectronMainIdentity },
	{ url: `${AEP_UPDATE_BASE_URL}/electron-app/preload.js`, target: 'preload.js' },
	{ url: `${AEP_UPDATE_BASE_URL}/electron-app/app/index.html`, target: path.join('app', 'index.html'), transform: preserveElectronIndexIdentity }
]
app.setName(APP_NAME)
app.setAppUserModelId(APP_ID)
app.setPath('userData', path.join(APP_ROOT, 'data'))

const UPDATE_ZOOM_MARKER_PATH = path.join(APP_ROOT, 'data', 'update-zoom-pending.json')
const UPDATE_RELAUNCH_ZOOM_ARG = '--slya-update-zoom'

function consumeUpdateZoomMarker()
{
	try {
		if (!fs.existsSync(UPDATE_ZOOM_MARKER_PATH)) return false
		fs.unlinkSync(UPDATE_ZOOM_MARKER_PATH)
		return true
	} catch (error) {
		console.error('[SLYA] failed to consume update zoom marker:', error)
		return false
	}
}

const UPDATE_RELAUNCH_ZOOM_PENDING = process.argv.includes(UPDATE_RELAUNCH_ZOOM_ARG) || consumeUpdateZoomMarker()

function applyUpdateRelaunchZoom(win)
{
	if (!UPDATE_RELAUNCH_ZOOM_PENDING) return
	win.webContents.once('did-finish-load', () => {
		setTimeout(() => {
			// Two manual Chromium zoom-in steps from 100% reach 125%.
			// Ordinary reloads still preserve any zoom the user chooses afterward.
			win.webContents.setZoomFactor(1.25)
		}, 250)
	})
}

const loadApp = (win, version, aephiaVersion) => {
	win.loadFile(path.join(APP_ROOT, 'app', 'index.html'), { query: { version: version, aephiaVersion: aephiaVersion, appInstanceName: APP_INSTANCE_NAME } } )
}

function serializeCrashValue(value)
{
	if (value instanceof Error) {
		return {
			name: value.name,
			message: value.message,
			stack: value.stack,
			code: value.code
		}
	}
	if (value && typeof value === 'object') {
		try {
			return JSON.parse(JSON.stringify(value))
		} catch {
			return String(value)
		}
	}
	return value
}

function logCrashEvent(type, details = {})
{
	const logPath = path.join(APP_ROOT, 'analysis', 'crash-events.jsonl')
	const event = {
		timestamp: new Date().toISOString(),
		app: APP_NAME,
		appId: APP_ID,
		instance: APP_INSTANCE_NAME || null,
		pid: process.pid,
		ppid: process.ppid,
		platform: process.platform,
		versions: {
			electron: process.versions.electron,
			chrome: process.versions.chrome,
			node: process.versions.node
		},
		type,
		details: serializeCrashValue(details)
	}
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true })
		fs.appendFileSync(logPath, `${JSON.stringify(event)}\n`, 'utf8')
	} catch (error) {
		console.error('[SLYA] failed to write crash event:', error)
	}
	console.error('[SLYA] crash event:', JSON.stringify({ type, details: event.details }))
}

function attachWindowCrashLogging(win)
{
	if (!win || !win.webContents) return
	win.webContents.on('render-process-gone', (_event, details) => {
		logCrashEvent('window-render-process-gone', {
			title: win.getTitle(),
			url: win.webContents.getURL(),
			details
		})
	})
	win.webContents.on('unresponsive', () => {
		logCrashEvent('window-unresponsive', {
			title: win.getTitle(),
			url: win.webContents.getURL()
		})
	})
}

function installCrashEventLogging()
{
	process.on('uncaughtExceptionMonitor', (error) => {
		logCrashEvent('uncaughtExceptionMonitor', error)
	})
	process.on('unhandledRejection', (reason) => {
		logCrashEvent('unhandledRejection', reason)
	})
	process.on('exit', (code) => {
		logCrashEvent('process-exit', { code })
	})
	app.on('render-process-gone', (_event, webContents, details) => {
		logCrashEvent('app-render-process-gone', {
			id: webContents?.id,
			url: typeof webContents?.getURL === 'function' ? webContents.getURL() : '',
			details
		})
	})
	app.on('child-process-gone', (_event, details) => {
		logCrashEvent('child-process-gone', details)
	})
	app.on('gpu-process-crashed', (_event, killed) => {
		logCrashEvent('gpu-process-crashed', { killed })
	})
}

const createWindow = (version, aephiaVersion) => {
  const win = new BrowserWindow({
    title: APP_NAME,
    width: 800,
    height: 600,
    icon: path.join(APP_ROOT, 'app/icons/128.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_ROOT, 'preload.js'),
      backgroundThrottling: false
    }    
  })
  win.maximize()
  //win.webContents.openDevTools()  
  win.setTitle(APP_NAME + (version ? ` v${version}` : ''))
  attachWindowCrashLogging(win)
  applyUpdateRelaunchZoom(win)
  loadApp(win, version, aephiaVersion)
  return win
}

function readUserscriptMeta(file, key)
{
	const metaPrefix = `@${key}`
	const line = file.split(/\r?\n/).find((entry) => entry.includes(metaPrefix))
	if (!line) return 'unknown'
	const value = line.slice(line.indexOf(metaPrefix) + metaPrefix.length).trim()
	return value || 'unknown'
}

function readInstalledSLYAMeta()
{
	const file = fs.readFileSync(path.join(APP_ROOT, 'app', 'SLY_Assistant.user.js')).toString()
	return {
		file,
		version: readUserscriptMeta(file, 'version'),
		aephiaVersion: readUserscriptMeta(file, 'aephia-version')
	}
}

async function fetchRawText(sourceUrl)
{
	const rawUrl = new URL(sourceUrl)
	rawUrl.searchParams.set('_slyaUpdateCheck', Date.now().toString())
	const response = await fetch(rawUrl, {
		cache: 'no-store',
		headers: { 'Cache-Control': 'no-cache' }
	})
	if (!response.ok) throw new Error(`Failed to fetch update file (${response.status}) from ${sourceUrl}`)
	return await response.text()
}

async function fetchText(sourceUrl)
{
	// AEP files go through the GitHub Contents API (base64, blob-SHA-keyed cache)
	// to bypass the raw.githubusercontent.com CDN staleness on force-push. If the
	// unauthenticated API is rate-limited or unavailable, fall back to raw GitHub
	// rather than falsely reporting the AEP release as unavailable.
	if (sourceUrl.startsWith(AEP_UPDATE_BASE_URL)) {
		const relativePath = sourceUrl.slice(AEP_UPDATE_BASE_URL.length + 1)
		try {
			const apiUrl = new URL(`https://api.github.com/repos/aephiaviktor/SLY-Assistant/contents/${relativePath}`)
			apiUrl.searchParams.set('ref', 'aep-release')
			apiUrl.searchParams.set('_slyaUpdateCheck', Date.now().toString())
			const response = await fetch(apiUrl, {
				cache: 'no-store',
				headers: { 'Cache-Control': 'no-cache', Accept: 'application/vnd.github+json' }
			})
			if (!response.ok) throw new Error(`Failed to fetch AEP ${relativePath} via Contents API (${response.status})`)
			const payload = await response.json()
			if (!payload || !payload.sha) {
				throw new Error(`AEP Contents API returned no metadata for ${relativePath}`)
			}
			// Files ≤1MB return content inline; larger files omit it (encoding='none').
			// For large files, fall back to the Git Blob API by SHA — content-addressed,
			// fresh on first request, no raw-CDN dependency.
			if (typeof payload.content === 'string' && payload.content.length > 0) {
				return Buffer.from(payload.content, 'base64').toString('utf8')
			}
			const blobUrl = `https://api.github.com/repos/aephiaviktor/SLY-Assistant/git/blobs/${payload.sha}`
			const blobResponse = await fetch(blobUrl, {
				cache: 'no-store',
				headers: { 'Cache-Control': 'no-cache', Accept: 'application/vnd.github+json' }
			})
			if (!blobResponse.ok) throw new Error(`Failed to fetch AEP ${relativePath} blob (${blobResponse.status})`)
			const blobPayload = await blobResponse.json()
			if (!blobPayload || typeof blobPayload.content !== 'string' || blobPayload.content.length === 0) {
				throw new Error(`AEP Blob API returned no content for ${relativePath}`)
			}
			return Buffer.from(blobPayload.content, 'base64').toString('utf8')
		} catch (error) {
			console.warn(`[AEP UPDATE] GitHub API unavailable for ${relativePath}; falling back to raw`, error)
			return await fetchRawText(sourceUrl)
		}
	}
	return await fetchRawText(sourceUrl)
}

async function fetchSLYA(sourceUrl)
{
	const file = await fetchText(sourceUrl)
	const version = readUserscriptMeta(file, 'version')
	const aephiaVersion = readUserscriptMeta(file, 'aephia-version')
	return { file, version, aephiaVersion }
}

function compareVersionParts(left, right)
{
	const leftParts = String(left || '').match(/\d+/g)?.map(Number) || []
	const rightParts = String(right || '').match(/\d+/g)?.map(Number) || []
	for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i++) {
		const delta = (leftParts[i] || 0) - (rightParts[i] || 0)
		if (delta !== 0) return Math.sign(delta)
	}
	return 0
}

function readUpdateCheckState()
{
	try {
		return JSON.parse(fs.readFileSync(UPDATE_CHECK_STATE_PATH, 'utf8'))
	} catch {
		return {}
	}
}

function writeUpdateCheckState(state)
{
	fs.mkdirSync(path.dirname(UPDATE_CHECK_STATE_PATH), { recursive: true })
	fs.writeFileSync(UPDATE_CHECK_STATE_PATH, JSON.stringify(state), 'utf8')
}

function sendUpdateAvailability(win, latestVersion, currentVersion)
{
	if (!win || win.isDestroyed()) return
	win.webContents.send('updateAvailability', {
		available: compareVersionParts(latestVersion, currentVersion) > 0,
		version: latestVersion
	})
}

async function checkAepUpdateAvailability(win, currentVersion, force = false)
{
	const state = readUpdateCheckState()
	const now = Date.now()
	if (!force && now - Number(state.checkedAt || 0) < UPDATE_CHECK_INTERVAL_MS) {
		if (state.latestVersion) sendUpdateAvailability(win, state.latestVersion, currentVersion)
		return state.latestVersion || ''
	}
	const latest = await fetchSLYA(AEP_UPDATE_URL)
	const latestVersion = latest.aephiaVersion !== 'unknown' ? latest.aephiaVersion : latest.version
	writeUpdateCheckState({ checkedAt: now, latestVersion })
	sendUpdateAvailability(win, latestVersion, currentVersion)
	return latestVersion
}

function scheduleDailyAepUpdateCheck(win, currentVersion)
{
	const state = readUpdateCheckState()
	const ageMs = Date.now() - Number(state.checkedAt || 0)
	const firstDelayMs = Math.max(5000, UPDATE_CHECK_INTERVAL_MS - Math.max(0, ageMs))
	setTimeout(async () => {
		try { await checkAepUpdateAvailability(win, currentVersion) }
		catch (error) { console.error('Daily AEP update check failed:', error) }
		setInterval(async () => {
			try { await checkAepUpdateAvailability(win, currentVersion) }
			catch (error) { console.error('Daily AEP update check failed:', error) }
		}, UPDATE_CHECK_INTERVAL_MS)
	}, firstDelayMs)
	if (state.latestVersion) {
		win.webContents.once('did-finish-load', () => sendUpdateAvailability(win, state.latestVersion, currentVersion))
	}
}

function preserveElectronMainIdentity(file)
{
	return file
}

function preserveElectronIndexIdentity(file)
{
	return file
		.replace(/<title>[^<]+<\/title>/, `<title>${APP_NAME}</title>`)
		.replace(/appInstanceName'\) \|\| '[^']*'/, `appInstanceName') || '${APP_INSTANCE_NAME.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
		.replace(/This SLYA(?:\s*-\s*[^<]+)? standalone version/g, `This ${APP_NAME} standalone version`)
}

function writeUpdateFile(target, file)
{
	const targetPath = path.join(__dirname, target)
	fs.mkdirSync(path.dirname(targetPath), { recursive: true })
	fs.writeFileSync(targetPath, file)
}

async function updateSLYA(sourceUrl = AEP_UPDATE_URL)
{
	const latest = await fetchSLYA(sourceUrl)
	writeUpdateFile(path.join('app', 'SLY_Assistant.user.js'), latest.file)
	return latest
}

async function updateAepFromGitHub()
{
	preserveLeveldbBeforeUpdate()
	const latest = await updateSLYA(AEP_UPDATE_URL)
	for (const updateFile of AEP_WRAPPER_UPDATE_FILES) {
		let file = await fetchText(updateFile.url)
		if (updateFile.transform) file = updateFile.transform(file)
		writeUpdateFile(updateFile.target, file)
	}
	return latest
}

function restartApp()
{
	setTimeout(function() {
		fs.mkdirSync(path.dirname(UPDATE_ZOOM_MARKER_PATH), { recursive: true })
		fs.writeFileSync(UPDATE_ZOOM_MARKER_PATH, JSON.stringify({ requestedAt: new Date().toISOString() }), 'utf8')
		const relaunchArgs = process.argv.slice(1).filter(arg => arg !== UPDATE_RELAUNCH_ZOOM_ARG)
		relaunchArgs.push(UPDATE_RELAUNCH_ZOOM_ARG)
		app.relaunch({ args: relaunchArgs })
		app.exit(0)
	}, 2000)
}

function wait(ms) {	return new Promise(resolve => {	setTimeout(resolve, ms); }); }


const LEVELDB_DIR = path.join(APP_ROOT, 'data', 'Local Storage', 'leveldb')
const LEVELDB_BAK_DIR = path.join(APP_ROOT, 'data', 'Local Storage', 'leveldb.bak')
const LEVELDB_PREV_BAK_DIR = path.join(APP_ROOT, 'data', 'Local Storage', 'leveldb.bak.prev')
const SLYA_STATE_BACKUP_DIR = path.join(APP_ROOT, 'data', 'slya-state-backups')
const SLYA_STATE_BACKUP_CURRENT = path.join(SLYA_STATE_BACKUP_DIR, 'slya-state-current.json')
const SLYA_STATE_BACKUP_PREV = path.join(SLYA_STATE_BACKUP_DIR, 'slya-state-prev.json')
const SLYA_STATE_BACKUP_META = path.join(SLYA_STATE_BACKUP_DIR, 'slya-state-meta.json')

function leveldbTimestamp()
{
	return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
}

const upgradeLogPath = path.join(APP_ROOT, 'data', 'upgrade-automation.log')

function appendBoundedUpgradeLog(file, line, limit = 10 * 1024 * 1024)
{
	const stamped = Buffer.from(`[${new Date().toISOString()}] ${String(line || '')}\n`, 'utf8')
	const record = stamped.length <= limit ? stamped : Buffer.from(`[${new Date().toISOString()}] Oversized log entry omitted (${stamped.length} bytes)\n`)
	const size = fs.statSync(file, { throwIfNoEntry: false })?.size || 0
	if (size > limit) {
		// Move legacy files on the same volume without reading gigabytes at startup.
		fs.renameSync(file, file + '.legacy-' + Date.now())
	} else if (size + record.length > limit) {
		for (let index = 4; index >= 1; index--) {
			const source = index === 1 ? file : file + '.' + (index - 1)
			if (fs.existsSync(source)) fs.renameSync(source, file + '.' + index)
		}
	}
	fs.appendFileSync(file, record)
	return record.length
}

function logToUpgradeLog(line)
{
	const diagnosticStarted = mainProcessDiagnostics.begin()
	let diagnosticSuccess = false
	let diagnosticBytes = 0
	try {
		diagnosticBytes = appendBoundedUpgradeLog(upgradeLogPath, line)
		diagnosticSuccess = true
	} catch (e) {
	} finally {
		mainProcessDiagnostics.finish('upgradeLogWrite', diagnosticStarted, diagnosticSuccess, { bytes: diagnosticBytes })
	}
}

function atomicWriteJson(targetPath, payload)
{
	fs.mkdirSync(path.dirname(targetPath), { recursive: true })
	const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
	fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
	fs.renameSync(tmpPath, targetPath)
}

function readJsonFileIfExists(filePath)
{
	try {
		if (!fs.existsSync(filePath)) return null
		return JSON.parse(fs.readFileSync(filePath, 'utf8'))
	} catch (error) {
		return { error: String(error?.message || error), path: filePath }
	}
}

function writeSlyaStateBackup(payload)
{
	try {
		if (!payload || typeof payload !== 'object') return { ok: false, error: 'missing payload' }
		fs.mkdirSync(SLYA_STATE_BACKUP_DIR, { recursive: true })
		if (fs.existsSync(SLYA_STATE_BACKUP_CURRENT)) {
			try { fs.copyFileSync(SLYA_STATE_BACKUP_CURRENT, SLYA_STATE_BACKUP_PREV) } catch (e) {}
		}
		const backup = {
			...payload,
			wrapper: {
				appName: APP_NAME,
				instanceName: APP_INSTANCE_NAME,
				writtenAt: new Date().toISOString(),
				appRoot: APP_ROOT
			}
		}
		atomicWriteJson(SLYA_STATE_BACKUP_CURRENT, backup)
		const bytes = fs.statSync(SLYA_STATE_BACKUP_CURRENT).size
		const metadata = {
			...(payload.metadata || {}),
			reason: String(payload.reason || payload.metadata?.reason || 'unknown'),
			aephiaVersion: payload.aephiaVersion || null,
			writtenAt: backup.writtenAt || null,
			bytes,
			path: SLYA_STATE_BACKUP_CURRENT,
			previousPath: fs.existsSync(SLYA_STATE_BACKUP_PREV) ? SLYA_STATE_BACKUP_PREV : null,
			wrapper: backup.wrapper
		}
		atomicWriteJson(SLYA_STATE_BACKUP_META, metadata)
		logToUpgradeLog(`[ELECTRON][SLYA-STATE-BAK] snapshot ok reason=${metadata.reason} bytes=${bytes} settingsKeys=${Number(metadata.settingsKeyCount || 0)} fleets=${Number(metadata.fleetConfigCount || 0)} crafts=${Number(metadata.craftConfigCount || 0)} activeCrafts=${Number(metadata.activeCraftingCount || 0)} path=${SLYA_STATE_BACKUP_CURRENT}`)
		return { ok: true, path: SLYA_STATE_BACKUP_CURRENT, metaPath: SLYA_STATE_BACKUP_META, bytes, metadata }
	} catch (error) {
		logToUpgradeLog(`[ELECTRON][SLYA-STATE-BAK] snapshot error=${String(error?.message || error)}`)
		return { ok: false, error: String(error?.message || error) }
	}
}

function readSlyaStateBackup()
{
	const current = readJsonFileIfExists(SLYA_STATE_BACKUP_CURRENT)
	const previous = readJsonFileIfExists(SLYA_STATE_BACKUP_PREV)
	const metadata = readJsonFileIfExists(SLYA_STATE_BACKUP_META)
	const best = current && !current.error ? current : previous && !previous.error ? previous : null
	const currentAgeMs = current && !current.error && current.writtenAt ? Date.now() - Date.parse(current.writtenAt) : null
	const previousAgeMs = previous && !previous.error && previous.writtenAt ? Date.now() - Date.parse(previous.writtenAt) : null
	logToUpgradeLog(`[ELECTRON][SLYA-STATE-BAK] read currentOk=${!!(current && !current.error)} currentAgeMin=${Number.isFinite(currentAgeMs) ? Math.round(currentAgeMs / 60000) : 'na'} previousOk=${!!(previous && !previous.error)} previousAgeMin=${Number.isFinite(previousAgeMs) ? Math.round(previousAgeMs / 60000) : 'na'} selected=${best === current ? 'current' : best === previous ? 'previous' : 'none'}`)
	return {
		ok: !!best,
		current,
		previous,
		metadata,
		best,
		paths: {
			current: SLYA_STATE_BACKUP_CURRENT,
			previous: SLYA_STATE_BACKUP_PREV,
			metadata: SLYA_STATE_BACKUP_META
		}
	}
}

function auditLeveldb(targetDir)
{
	const dir = targetDir || LEVELDB_DIR
	try {
		if (!fs.existsSync(dir)) return { exists: false, files: [], totalSize: 0 }
		const entries = fs.readdirSync(dir, { withFileTypes: true })
			.filter(e => e.isFile())
			.map(e => {
				try {
					const stat = fs.statSync(path.join(dir, e.name))
					return { name: e.name, size: stat.size, mtime: stat.mtimeMs }
				} catch (e) { return { name: e.name, size: 0, mtime: 0 } }
			})
			.sort((a, b) => a.name.localeCompare(b.name))
		const totalSize = entries.reduce((sum, f) => sum + f.size, 0)
		const lastModified = entries.reduce((max, f) => Math.max(max, Number(f.mtime || 0)), 0)
		return { exists: true, dir, files: entries, totalSize, count: entries.length, lastModified }
	} catch (e) {
		return { exists: false, files: [], totalSize: 0, lastModified: 0, error: String(e?.message || e) }
	}
}

function extractJsonObjectsContaining(text, marker)
{
	const objects = []
	let markerIndex = -1
	while ((markerIndex = text.indexOf(marker, markerIndex + 1)) !== -1) {
		const start = text.lastIndexOf('{', markerIndex)
		if (start === -1) continue
		let depth = 0
		let inString = false
		let escaped = false
		for (let i = start; i < text.length; i++) {
			const ch = text[i]
			if (inString) {
				if (escaped) escaped = false
				else if (ch === '\\') escaped = true
				else if (ch === '"') inString = false
				continue
			}
			if (ch === '"') {
				inString = true
				continue
			}
			if (ch === '{') depth++
			else if (ch === '}') {
				depth--
				if (depth === 0) {
					try { objects.push(JSON.parse(text.slice(start, i + 1))) } catch (e) {}
					break
				}
			}
		}
	}
	return objects
}

function getLeveldbSettingsHealth(targetDir)
{
	const result = {
		hasConfiguredSettings: false,
		hasAnySettings: false,
		keyCount: 0,
		hasSecret: false,
		hasInstanceName: false,
		hasRpc: false,
		hasInflux: false,
		saveProfile: false,
		savedProfileLength: 0,
		craftingJobs: 0,
		upgradeAutomationEnabled: false,
		fleetConfigCount: 0,
		craftConfigCount: 0,
		hasParsedSettings: false,
		hasUsableSettings: false
	}
	try {
		if (!fs.existsSync(targetDir)) return result
		const settingsObjects = []
		let combinedText = ''
		for (const name of fs.readdirSync(targetDir)) {
			if (!/\.(ldb|log)$/i.test(name)) continue
			const filePath = path.join(targetDir, name)
			let text = ''
			try { text = fs.readFileSync(filePath).toString('latin1') } catch (e) { continue }
			combinedText += '\n' + text
			settingsObjects.push(...extractJsonObjectsContaining(text, '"priorityFee"')
				.filter(settings => settings && typeof settings === 'object' && Object.prototype.hasOwnProperty.call(settings, 'mySecretKey')))
		}
		result.fleetConfigCount = (combinedText.match(/"moveType"\s*:/g) || []).length
		result.craftConfigCount = (combinedText.match(/"label"\s*:\s*"craft\d+"/g) || []).length
		if (!settingsObjects.length) {
			result.hasAnySettings = combinedText.includes('globalSettings') || combinedText.includes('"priorityFee"') || combinedText.includes('"mySecretKey"')
			result.hasSecret = /"mySecretKey"\s*:\s*"[^"]{10,}"/.test(combinedText)
			result.hasInstanceName = /"slyInstanceName"\s*:\s*"[^"]+"/.test(combinedText)
			result.hasRpc = /"heliusRpcURL"\s*:\s*"[^"]{10,}"/.test(combinedText)
			result.hasInflux = /"influxURL"\s*:\s*"[^"]{10,}"/.test(combinedText) && /"influxAuth"\s*:\s*"[^"]{10,}"/.test(combinedText)
			const savedProfileMatch = combinedText.match(/"savedProfile"\s*:\s*\[([^\]]*)\]/)
			result.savedProfileLength = savedProfileMatch && savedProfileMatch[1].trim() ? savedProfileMatch[1].split(',').length : 0
			result.saveProfile = /"saveProfile"\s*:\s*true/.test(combinedText)
			const craftingJobsMatch = combinedText.match(/"craftingJobs"\s*:\s*(\d+)/)
			result.craftingJobs = craftingJobsMatch ? Number(craftingJobsMatch[1]) : 0
			result.upgradeAutomationEnabled = /"upgradeAutomationEnabled"\s*:\s*true/.test(combinedText)
			result.hasUsableSettings = !!(result.hasAnySettings && result.hasInstanceName)
			result.hasConfiguredSettings = result.hasUsableSettings
			return result
		}
		const settings = settingsObjects[settingsObjects.length - 1]
		const savedProfile = Array.isArray(settings.savedProfile) ? settings.savedProfile : []
		result.hasParsedSettings = true
		result.hasAnySettings = true
		result.keyCount = Object.keys(settings || {}).length
		result.hasSecret = !!String(settings.mySecretKey || '').trim()
		result.hasInstanceName = !!String(settings.slyInstanceName || '').trim()
		result.hasRpc = !!String(settings.heliusRpcURL || '').trim()
		result.hasInflux = !!String(settings.influxURL || '').trim() && !!String(settings.influxAuth || '').trim() && !!String(settings.influxDB || '').trim()
		result.saveProfile = !!settings.saveProfile
		result.savedProfileLength = savedProfile.length
		result.craftingJobs = Number(settings.craftingJobs || 0)
		result.upgradeAutomationEnabled = !!settings.upgradeAutomationEnabled
		result.hasUsableSettings = true
		result.hasConfiguredSettings = result.hasUsableSettings
		return result
	} catch (e) {
		result.error = String(e?.message || e)
		return result
	}
}

function formatSettingsHealth(health)
{
	return `configured=${!!health.hasConfiguredSettings} usable=${!!health.hasUsableSettings} any=${!!health.hasAnySettings} parsed=${!!health.hasParsedSettings} keys=${Number(health.keyCount || 0)} secret=${!!health.hasSecret} instance=${!!health.hasInstanceName} rpc=${!!health.hasRpc} influx=${!!health.hasInflux} saveProfile=${!!health.saveProfile} savedProfileLen=${Number(health.savedProfileLength || 0)} craftingJobs=${Number(health.craftingJobs || 0)} lpEnabled=${!!health.upgradeAutomationEnabled} fleetConfigs=${Number(health.fleetConfigCount || 0)} craftConfigs=${Number(health.craftConfigCount || 0)}`
}

function copyLeveldbSnapshot(targetDir, label, sourceDir = LEVELDB_DIR)
{
	try {
		const source = auditLeveldb(sourceDir)
		if (!source.exists || source.totalSize === 0) return { ok: false, skipped: true, error: 'source leveldb is empty', source }
		try { fs.rmSync(targetDir, { recursive: true, force: true }) } catch (e) {}
		fs.mkdirSync(path.dirname(targetDir), { recursive: true })
		fs.cpSync(sourceDir, targetDir, { recursive: true, force: true })
		const copy = auditLeveldb(targetDir)
		logToUpgradeLog(`[ELECTRON][LEVELDB-${label}] copied sourceFiles=${source.count} sourceSize=${source.totalSize} copyFiles=${copy.count} copySize=${copy.totalSize} source=${sourceDir} target=${targetDir}`)
		return { ok: true, source, copy, target: targetDir, sourceDir }
	} catch (e) {
		logToUpgradeLog(`[ELECTRON][LEVELDB-${label}] error=${String(e?.message || e)} target=${targetDir}`)
		return { ok: false, error: String(e?.message || e), target: targetDir }
	}
}

function getBackupCandidates()
{
	const candidates = [
		{ label: 'bak', dir: LEVELDB_BAK_DIR },
		{ label: 'bak.prev', dir: LEVELDB_PREV_BAK_DIR }
	]
	try {
		const parent = path.dirname(LEVELDB_DIR)
		for (const name of fs.readdirSync(parent)) {
			if (!name.startsWith('leveldb.pre-aep-update-')) continue
			candidates.push({ label: name, dir: path.join(parent, name) })
		}
	} catch (e) {}
	return candidates.map(candidate => {
		const audit = auditLeveldb(candidate.dir)
		const health = getLeveldbSettingsHealth(candidate.dir)
		return { ...candidate, audit, health }
	})
}

function findLatestUsableBackup()
{
	return getBackupCandidates()
		.filter(candidate => candidate.audit.exists && candidate.audit.totalSize >= 4096 && candidate.health.hasUsableSettings)
		.sort((a, b) => {
			const timeDiff = Number(b.audit.lastModified || 0) - Number(a.audit.lastModified || 0)
			if (timeDiff) return timeDiff
			return Number(b.audit.totalSize || 0) - Number(a.audit.totalSize || 0)
		})[0] || null
}

function liveNeedsRestoreFromBackup(live, liveHealth)
{
	// Do not restore merely because the string-based health scanner failed to
	// recognize settings inside Chromium's LevelDB files. Compaction can make a
	// valid current DB look "unusable" to this scanner, and restoring then can
	// resurrect an older config. Only restore when the live DB is actually
	// missing/tiny; userscript-level JSON fallback handles truly missing
	// settings after startup.
	return !live?.exists || Number(live.totalSize || 0) < 4096
}

function seedInitialLeveldbBackup()
{
	try {
		const live = auditLeveldb(LEVELDB_DIR)
		const bak = auditLeveldb(LEVELDB_BAK_DIR)
		const liveHealth = getLeveldbSettingsHealth(LEVELDB_DIR)
		if (!live.exists || live.totalSize < 4096 || bak.exists) {
			return { ok: false, skipped: true, live, bak, liveHealth }
		}
		if (!liveHealth.hasUsableSettings) {
			logToUpgradeLog(`[ELECTRON][LEVELDB-SEED-BAK] skipped unhealthy live ${formatSettingsHealth(liveHealth)}`)
			return { ok: false, skipped: true, live, bak, liveHealth }
		}
		const result = copyLeveldbSnapshot(LEVELDB_BAK_DIR, 'SEED-BAK')
		logToUpgradeLog(`[ELECTRON][LEVELDB-SEED-BAK] ${result.ok ? 'ok' : 'fail'} liveHealth=[${formatSettingsHealth(liveHealth)}]`)
		return { ...result, liveHealth }
	} catch (e) {
		logToUpgradeLog(`[ELECTRON][LEVELDB-SEED-BAK] error=${String(e?.message || e)}`)
		return { ok: false, error: String(e?.message || e) }
	}
}

function preserveLeveldbBeforeUpdate()
{
	try {
		const live = auditLeveldb(LEVELDB_DIR)
		if (!live.exists || live.totalSize < 4096) {
			logToUpgradeLog(`[ELECTRON][LEVELDB-PRE-UPDATE] skipped liveSize=${live.totalSize || 0}`)
			return { ok: false, skipped: true, live }
		}
		const timestampedDir = path.join(APP_ROOT, 'data', 'Local Storage', `leveldb.pre-aep-update-${leveldbTimestamp()}`)
		const preUpdate = copyLeveldbSnapshot(timestampedDir, 'PRE-UPDATE')
		const bak = auditLeveldb(LEVELDB_BAK_DIR)
		const liveHealth = getLeveldbSettingsHealth(LEVELDB_DIR)
		let seededBak = { ok: false, skipped: true }
		if ((!bak.exists || bak.totalSize === 0) && liveHealth.hasUsableSettings) {
			seededBak = copyLeveldbSnapshot(LEVELDB_BAK_DIR, 'PRE-UPDATE-BAK')
		}
		return { ok: preUpdate.ok, preUpdate, seededBak }
	} catch (e) {
		logToUpgradeLog(`[ELECTRON][LEVELDB-PRE-UPDATE] error=${String(e?.message || e)}`)
		return { ok: false, error: String(e?.message || e) }
	}
}

function performLeveldbSnapshotNow()
{
	try {
		if (!fs.existsSync(LEVELDB_DIR)) return { ok: false, error: 'leveldb dir missing' }
		const live = auditLeveldb(LEVELDB_DIR)
		if (!live.exists || live.totalSize === 0) return { ok: false, error: 'live leveldb is empty, skipping snapshot' }
		const liveHealth = getLeveldbSettingsHealth(LEVELDB_DIR)
		if (!liveHealth.hasUsableSettings) {
			logToUpgradeLog(`[ELECTRON][LEVELDB-BAK] snapshot continuing despite scanner-unverified live ${formatSettingsHealth(liveHealth)}`)
		}
		if (fs.existsSync(LEVELDB_BAK_DIR)) {
			try { fs.rmSync(LEVELDB_PREV_BAK_DIR, { recursive: true, force: true }) } catch (e) {}
			try { fs.cpSync(LEVELDB_BAK_DIR, LEVELDB_PREV_BAK_DIR, { recursive: true, force: true }) } catch (e) {}
		}
		// Remove old backup then copy live -> bak (synchronous, simple)
		try { fs.rmSync(LEVELDB_BAK_DIR, { recursive: true, force: true }) } catch (e) {}
		fs.cpSync(LEVELDB_DIR, LEVELDB_BAK_DIR, { recursive: true, force: true })
		const bak = auditLeveldb(LEVELDB_BAK_DIR)
		const bakHealth = getLeveldbSettingsHealth(LEVELDB_BAK_DIR)
		logToUpgradeLog(`[ELECTRON][LEVELDB-BAK] snapshot ok liveFiles=${live.count} liveSize=${live.totalSize} bakFiles=${bak.count} bakSize=${bak.totalSize} ${formatSettingsHealth(bakHealth)}`)
		return { ok: true, live, bak, liveHealth, bakHealth }
	} catch (e) {
		logToUpgradeLog(`[ELECTRON][LEVELDB-BAK] snapshot error=${String(e?.message || e)}`)
		return { ok: false, error: String(e?.message || e) }
	}
}

const leveldbSnapshotCoordinator = createLeveldbSnapshotCoordinator({
	minIntervalMs: LEVELDB_SNAPSHOT_MIN_INTERVAL_MS,
	now: () => Date.now(),
	setTimeout,
	diagnostics: mainProcessDiagnostics,
	performSnapshot: () => runMainProcessDiagnosticOperation(mainProcessDiagnostics, 'snapshotLeveldbToBackup', performLeveldbSnapshotNow)
})

function requestLeveldbSnapshot(options)
{
	return leveldbSnapshotCoordinator.request(options)
}

function restoreLeveldbFromBackup(sourceDir = null, sourceLabel = 'backup')
{
	try {
		let source = sourceDir ? { label: sourceLabel, dir: sourceDir, audit: auditLeveldb(sourceDir), health: getLeveldbSettingsHealth(sourceDir) } : findLatestUsableBackup()
		if (!source) return { ok: false, error: 'no configured backup leveldb to restore from' }
		if (!source.audit.exists || source.audit.totalSize === 0) return { ok: false, error: 'no backup leveldb to restore from' }
		if (!source.health.hasUsableSettings) return { ok: false, error: `backup is not usable enough to restore: ${formatSettingsHealth(source.health)}` }
		const beforeDir = path.join(path.dirname(LEVELDB_DIR), `leveldb.before-restore-${leveldbTimestamp()}`)
		try {
			const live = auditLeveldb(LEVELDB_DIR)
			if (live.exists && live.totalSize > 0) copyLeveldbSnapshot(beforeDir, 'BEFORE-RESTORE')
		} catch (e) {}
		// Overwrite live with bak contents
		try { fs.rmSync(LEVELDB_DIR, { recursive: true, force: true }) } catch (e) {}
		fs.mkdirSync(LEVELDB_DIR, { recursive: true })
		fs.cpSync(source.dir, LEVELDB_DIR, { recursive: true, force: true })
		const live = auditLeveldb(LEVELDB_DIR)
		const liveHealth = getLeveldbSettingsHealth(LEVELDB_DIR)
		logToUpgradeLog(`[ELECTRON][LEVELDB-RESTORE] restored from ${source.label} sourceFiles=${source.audit.count} sourceSize=${source.audit.totalSize} sourceHealth=[${formatSettingsHealth(source.health)}] liveFiles=${live.count} liveSize=${live.totalSize} liveHealth=[${formatSettingsHealth(liveHealth)}]`)
		return { ok: true, source, live, liveHealth, beforeDir }
	} catch (e) {
		logToUpgradeLog(`[ELECTRON][LEVELDB-RESTORE] error=${String(e?.message || e)}`)
		return { ok: false, error: String(e?.message || e) }
	}
}

function maybeAutoRestoreLeveldb()
{
	try {
		const live = auditLeveldb(LEVELDB_DIR)
		const liveHealth = getLeveldbSettingsHealth(LEVELDB_DIR)
		const latestBackup = findLatestUsableBackup()
		const bak = latestBackup?.audit || auditLeveldb(LEVELDB_BAK_DIR)
		const bakHealth = latestBackup?.health || getLeveldbSettingsHealth(LEVELDB_BAK_DIR)
		const liveNeedsRestore = liveNeedsRestoreFromBackup(live, liveHealth)
		const bakHasContent = !!latestBackup
		if (liveNeedsRestore && bakHasContent) {
			const result = restoreLeveldbFromBackup(latestBackup.dir, latestBackup.label)
			logToUpgradeLog(`[ELECTRON][LEVELDB-AUTO-RESTORE] triggered liveSize=${live.totalSize} backup=${latestBackup.label} bakSize=${bak.totalSize} liveHealth=[${formatSettingsHealth(liveHealth)}] bakHealth=[${formatSettingsHealth(bakHealth)}] result=${result.ok ? 'ok' : 'fail:' + result.error}`)
			return result
		} else {
			logToUpgradeLog(`[ELECTRON][LEVELDB-AUTO-RESTORE] skipped liveSize=${live.totalSize} latestBackup=${latestBackup?.label || 'none'} bakSize=${bak.totalSize} liveNeedsRestore=${liveNeedsRestore} liveMtime=${Number(live.lastModified || 0)} bakMtime=${Number(bak.lastModified || 0)} liveHealth=[${formatSettingsHealth(liveHealth)}] bakHasContent=${bakHasContent} bakHealth=[${formatSettingsHealth(bakHealth)}]`)
			return { ok: false, skipped: true, live, bak, liveHealth, bakHealth }
		}
	} catch (e) {
		logToUpgradeLog(`[ELECTRON][LEVELDB-AUTO-RESTORE] error=${String(e?.message || e)}`)
		return { ok: false, error: String(e?.message || e) }
	}
}


installCrashEventLogging()

app.whenReady().then(async () => {
startTravelDiagnostics()
const powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
logToUpgradeLog(`[ELECTRON][POWER] prevent-app-suspension blocker=${powerSaveBlockerId} active=${powerSaveBlocker.isStarted(powerSaveBlockerId)}`)
// Wrapper-level leveldb audit and auto-restore (before any SLYA save could overwrite evidence)
try {
  const liveAudit = auditLeveldb(LEVELDB_DIR);
  const bakAudit = auditLeveldb(LEVELDB_BAK_DIR);
  const liveNames = liveAudit.files.map(f => f.name).join(',');
  const bakNames = bakAudit.files.map(f => f.name).join(',');
  logToUpgradeLog(`[ELECTRON][LEVELDB-AUDIT] liveCount=${liveAudit.count} liveSize=${liveAudit.totalSize} liveFiles=[${liveNames}] bakCount=${bakAudit.count} bakSize=${bakAudit.totalSize} bakFiles=[${bakNames}]`);
  seedInitialLeveldbBackup();
  // Auto-restore if live is suspiciously fresh/empty and bak has content
  maybeAutoRestoreLeveldb();
} catch (e) {
  logToUpgradeLog(`[ELECTRON][LEVELDB-AUDIT] error=${String(e?.message || e)}`);
}
logToUpgradeLog('[ELECTRON] main startup')
const filter = {
  urls: ['https://rpc.ironforge.network/*', 'https://mainnet-rpc.staratlas.com/*']
}
session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
  mainProcessDiagnostics.increment('ironforgeRequests')
  details.requestHeaders['Origin'] = 'https://based.staratlas.com'
  callback({ requestHeaders: details.requestHeaders })
})

var win
var version
var aephiaVersion

var firstinit=false;
if(!fs.existsSync(path.join(APP_ROOT, 'app', 'SLY_Assistant.user.js')))
{
	win = createWindow(version, aephiaVersion)
	await wait(500);
	const latest = await updateSLYA();
	version = latest.version;
	aephiaVersion = latest.aephiaVersion;
	await wait(3000);
	win.webContents.send('firstinitdone','');
	await wait(3000);
	firstinit=true;
}
const installedMeta = readInstalledSLYAMeta();
file = installedMeta.file;
version = installedMeta.version;
aephiaVersion = installedMeta.aephiaVersion;

if(firstinit)
{
	loadApp(win, version, aephiaVersion)
}
else
{
	win = createWindow(version, aephiaVersion)
}

scheduleDailyAepUpdateCheck(win, aephiaVersion !== 'unknown' ? aephiaVersion : version)

  ipcMain.on('openDevTools', function() { win.openDevTools() })
  ipcMain.on('openUpdate', async function() {
	win.webContents.send('update', '<div style="position:absolute;left:50%;margin-left:-230px;top:30vh;width:460px;text-align:center;background-color:white;padding:10px;color:black">UPDATE<br>Checking for the latest versions…<br><small>Please wait</small><br></div>');
	let originalVersion = 'unknown'
	let viktorVersion = 'unknown'
	let currentVersion = version
	let currentLabel = `SLYA v${version}`
	const [originalResult, viktorResult] = await Promise.allSettled([
		fetchSLYA(ORIGINAL_UPDATE_URL),
		fetchSLYA(AEP_UPDATE_URL)
	])
	if (originalResult.status === 'fulfilled') originalVersion = originalResult.value.version
	else originalVersion = 'unavailable'
	if (viktorResult.status === 'fulfilled') {
		const viktorLatest = viktorResult.value
		viktorVersion = viktorLatest.aephiaVersion !== 'unknown' ? viktorLatest.aephiaVersion : viktorLatest.version
		writeUpdateCheckState({ checkedAt: Date.now(), latestVersion: viktorVersion })
		sendUpdateAvailability(win, viktorVersion, aephiaVersion !== 'unknown' ? aephiaVersion : version)
	} else viktorVersion = 'unavailable'
	try {
		const currentFile = fs.readFileSync(path.join(APP_ROOT, 'app', 'SLY_Assistant.user.js')).toString()
		const currentAephiaVersion = readUserscriptMeta(currentFile, 'aephia-version')
		currentVersion = currentAephiaVersion !== 'unknown' ? currentAephiaVersion : readUserscriptMeta(currentFile, 'version')
		currentLabel = currentAephiaVersion !== 'unknown' ? `AEP v${currentVersion}` : `SLYA v${currentVersion}`
	} catch (error) {}
	  
	win.webContents.send('update', '<div style="position:absolute;left:50%;margin-left:-230px;top:30vh;width:460px;text-align:center;background-color:white;padding:10px;color:black">UPDATE<br>Current version: '+currentLabel+'<br><button onClick="window.electronAPI.updateToLatestSwift()">Update to SLYA v'+originalVersion+'</button><br><button onClick="window.electronAPI.updateToLatestAep()">Update to AEP v'+viktorVersion+'</button><br><small>(The app will automatically restart after the update)</small><br><button onClick="document.getElementById(\'updateOverlay\').remove()">Cancel</button><br></div>');
  })
  ipcMain.on('updateToLatestSwift', async function() {
	const latest = await updateSLYA(ORIGINAL_UPDATE_URL);
	version = latest.version;
	aephiaVersion = latest.aephiaVersion;
	win.webContents.send('update', '<div style="position:absolute;left:50%;margin-left:-200px;top:40vh;width:400px;text-align:center;background-color:#eee;color:black">SLYA CODE UPDATED<br>Restarting app ...<br></div>');
	restartApp()
  })
  ipcMain.on('updateToLatestAep', async function() {
	const latest = await updateAepFromGitHub();
	version = latest.version;
	aephiaVersion = latest.aephiaVersion;
	win.webContents.send('update', '<div style="position:absolute;left:50%;margin-left:-200px;top:40vh;width:400px;text-align:center;background-color:#eee;color:black">AEP CODE UPDATED<br>Restarting app ...<br></div>');
	restartApp()
  })

  ipcMain.handle('appendUpgradeAutomationLogFile', async (event, line) => {
	const diagnosticStarted = mainProcessDiagnostics.begin()
	let diagnosticBytes = 0
	try {
		diagnosticBytes = appendBoundedUpgradeLog(upgradeLogPath, line)
		mainProcessDiagnostics.finish('appendUpgradeLogIpc', diagnosticStarted, true, { bytes: diagnosticBytes });
		return { ok: true, path: upgradeLogPath };
	} catch (error) {
		mainProcessDiagnostics.finish('appendUpgradeLogIpc', diagnosticStarted, false, { bytes: diagnosticBytes });
		return { ok: false, error: String(error?.message || error) };
	}
  })

  ipcMain.handle('walletSecret:getStatus', async () => getWalletSecretStatus())

  ipcMain.handle('walletSecret:set', async (_event, plaintext) => {
	try {
		if (!safeStorage.isEncryptionAvailable()) throw new Error('Operating-system encryption is not available')
		const { publicKey } = parseWalletSecretKey(plaintext)
		fs.mkdirSync(path.dirname(SECRET_KEY_PATH), { recursive: true })
		fs.writeFileSync(SECRET_KEY_PATH, safeStorage.encryptString(String(plaintext)), { mode: 0o600 })
		return { ok: true, configured: true, publicKey: Array.from(publicKey) }
	} catch (error) {
		return { ok: false, error: String(error?.message || error) }
	}
  })

  ipcMain.handle('walletSecret:remove', async () => {
	try {
		if (fs.existsSync(SECRET_KEY_PATH)) fs.unlinkSync(SECRET_KEY_PATH)
		return { ok: true, configured: false }
	} catch (error) {
		return { ok: false, error: String(error?.message || error) }
	}
  })

  ipcMain.handle('walletSecret:sign', async (_event, messageBytes) => {
	const diagnosticStarted = mainProcessDiagnostics.begin()
	const diagnosticMessageBytes = Array.isArray(messageBytes) ? messageBytes.length : 0
	try {
		if (!Array.isArray(messageBytes) || messageBytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) throw new Error('Invalid transaction message')
		const { privateKey, publicKey } = readEncryptedWalletSecretKey()
		const signature = crypto.sign(null, Buffer.from(messageBytes), privateKey)
		mainProcessDiagnostics.finish('walletSign', diagnosticStarted, true, { messageBytes: diagnosticMessageBytes })
		return { ok: true, publicKey: Array.from(publicKey), signature: Array.from(signature) }
	} catch (error) {
		mainProcessDiagnostics.finish('walletSign', diagnosticStarted, false, { messageBytes: diagnosticMessageBytes })
		return { ok: false, error: String(error?.message || error) }
	}
  })

  ipcMain.handle('snapshotLeveldbToBackup', async () => {
	return requestLeveldbSnapshot();
  })

  ipcMain.handle('writeSlyaStateBackup', async (event, payload) => {
	return runMainProcessDiagnosticOperation(mainProcessDiagnostics, 'writeSlyaStateBackup', () => writeSlyaStateBackup(payload), result => ({ bytes: Number(result?.bytes || 0) }));
  })

  ipcMain.handle('readSlyaStateBackup', async () => {
	return runMainProcessDiagnosticOperation(mainProcessDiagnostics, 'readSlyaStateBackup', () => readSlyaStateBackup());
  })

  ipcMain.handle('restoreLeveldbFromBackup', async () => {
	return runMainProcessDiagnosticOperation(mainProcessDiagnostics, 'restoreLeveldbFromBackup', () => restoreLeveldbFromBackup());
  })

  ipcMain.handle('auditLeveldb', async () => {
	return runMainProcessDiagnosticOperation(mainProcessDiagnostics, 'auditLeveldb', () => {
		const live = auditLeveldb(LEVELDB_DIR);
		const bak = auditLeveldb(LEVELDB_BAK_DIR);
		const prev = auditLeveldb(LEVELDB_PREV_BAK_DIR);
		const liveHealth = getLeveldbSettingsHealth(LEVELDB_DIR);
		const bakHealth = getLeveldbSettingsHealth(LEVELDB_BAK_DIR);
		const prevHealth = getLeveldbSettingsHealth(LEVELDB_PREV_BAK_DIR);
		return { live, bak, prev, liveHealth, bakHealth, prevHealth, latestBackup: findLatestUsableBackup()?.label || null };
	});
  })

  mainProcessDiagnostics.start()
  
})
