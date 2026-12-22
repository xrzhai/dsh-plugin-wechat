/**
 * Outbound pacing for the Weixin bot API.
 *
 * The send-side lesson this module encodes is measured, not hypothetical:
 * roughly twenty messages within a few minutes trip an account-level send
 * ban that lasts at least thirty minutes. A single agent reply is chunked
 * into several `sendmessage` calls, media adds more, and a busy conversation
 * can push the burst over that line with no malice at all.
 *
 * The pacer is a floor on the interval between consecutive outbound sends
 * (token-bucket shape with a bucket of one: every send waits until
 * `minIntervalMs` has passed since the previous one) plus a cooldown after
 * consecutive failures — once the server starts rejecting sends, hammering
 * it again immediately is exactly the behaviour that escalates a temporary
 * rejection into a ban.
 *
 * A full queue explicitly rejects new work so its caller can retain it.
 *
 * @module dsh-weixin/message/rate-limit
 */

/** Default floor between two outbound sends, in milliseconds. */
export const DEFAULT_SEND_INTERVAL_MS = 1_200
/** Default cooldown after consecutive send failures. */
export const DEFAULT_COOLDOWN_MS = 30_000
/** Length of the rolling window the ban threshold is measured over. */
export const DEFAULT_WINDOW_MS = 120_000
/**
 * Sends allowed inside one window before the pacer starts delaying.
 *
 * The measured line is "about twenty messages in a few minutes". Fifteen in
 * two minutes leaves headroom for the media and progress notes a busy
 * conversation adds on top, and is still fast enough that an ordinary reply
 * never waits: fifteen chunks of the 1500-character default is 22 500
 * characters of reply text.
 */
export const DEFAULT_WINDOW_MAX = 15
/** Failures in a row that arm the cooldown. */
const FAILURE_THRESHOLD = 3

/** Bound retained callbacks (including the head) even during a long cooldown. */
export const DEFAULT_MAX_PENDING_SENDS = 32

function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', cancel)
			resolve()
		}, ms)
		function cancel() {
			clearTimeout(timer)
			reject(signal.reason)
		}
		signal.addEventListener('abort', cancel, { once: true })
	})
}

/**
 * One FIFO per account transport. Only the head can sleep or send. Hold its
 * place through the result, so a third failure can stop an already queued
 * fourth request. Each wire send takes a permit inside that slot.
 */
export class OutboundPacer {
	#queue = []
	#controller = new AbortController()
	#active

	/**
	 * @param {{ minIntervalMs?: number, cooldownMs?: number, windowMs?: number, windowMax?: number, maxPending?: number, log?: (line: string) => void, warn?: (line: string) => void, now?: () => number, sleep?: (ms: number, signal: AbortSignal) => Promise<void> }} [options]
	 */
	constructor(options = {}) {
		this.minIntervalMs = positiveOr(options.minIntervalMs, DEFAULT_SEND_INTERVAL_MS)
		this.cooldownMs = positiveOr(options.cooldownMs, DEFAULT_COOLDOWN_MS)
		this.windowMs = positiveOr(options.windowMs, DEFAULT_WINDOW_MS)
		this.windowMax = Math.ceil(positiveOr(options.windowMax, DEFAULT_WINDOW_MAX))
		this.maxPending = Math.ceil(positiveOr(options.maxPending, DEFAULT_MAX_PENDING_SENDS))
		this.warn = options.warn ?? (() => {})
		this.now = options.now ?? (() => Date.now())
		this.sleep = options.sleep ?? sleep
		this.lastSendAt = -Infinity
		this.consecutiveFailures = 0
		this.cooldownUntil = 0
		this.windowTimes = []
	}

	get pending() {
		return this.#queue.length + Number(this.#active !== undefined)
	}

	/** Standalone callers also reserve their permits in FIFO order. */
	acquire() {
		return this.run((permit) => permit())
	}

	/** @param {(permit: (send?: () => Promise<any>, prepare?: () => Promise<void>) => Promise<any>, signal: AbortSignal) => Promise<any>} operation */
	run(operation) {
		const { signal } = this.#controller
		if (signal.aborted) return Promise.reject(signal.reason)
		if (this.pending >= this.maxPending) {
			return Promise.reject(Object.assign(new Error('outbound send queue is full'), { code: 'OUTBOUND_QUEUE_FULL' }))
		}
		return new Promise((resolve, reject) => {
			this.#queue.push({ operation, resolve, reject })
			this.#next()
		})
	}

	#next() {
		if (this.#active || !this.#queue.length) return
		const { operation, resolve, reject } = this.#queue.shift()
		const { signal } = this.#controller
		const finish = (settle, value) => {
			this.#active = undefined
			settle(value)
			this.#next()
		}
		this.#active = Promise.resolve().then(() => {
			signal.throwIfAborted()
			return operation((send, prepare) => this.#permit(signal, send, prepare), signal)
		}).then(value => finish(resolve, value), error => finish(reject, error))
	}

	/** Cancel queued work and interrupt a pacing timer. An issued POST owns its outcome. */
	stop() {
		this.#controller.abort(new DOMException('outbound transport stopped', 'AbortError'))
		for (const entry of this.#queue.splice(0)) entry.reject(this.#controller.signal.reason)
		return this.#active
	}

	start() {
		if (this.#controller.signal.aborted) this.#controller = new AbortController()
	}

	async #permit(signal, send, prepare) {
		for (;;) {
			signal.throwIfAborted()
			const now = this.now()
			while (this.windowTimes.length && this.windowTimes[0] <= now - this.windowMs) this.windowTimes.shift()
			const windowEnd = this.windowTimes.length >= this.windowMax ? this.windowTimes[0] + this.windowMs : -Infinity
			const until = Math.max(this.lastSendAt + this.minIntervalMs, windowEnd, this.cooldownUntil)
			if (until <= now) {
				// Validate/upload only after pacing. Timestamp the actual POST, so a
				// slow upload can't consume the gap before the next message.
				if (prepare) {
					await prepare()
					prepare = undefined
					continue
				}
				// Do not yield between admission and starting the request. Stamp
				// after synchronous request setup, before awaiting any network I/O.
				try {
					return send?.()
				} finally {
					this.lastSendAt = this.now()
					this.windowTimes.push(this.lastSendAt)
				}
			}
			if (until === this.cooldownUntil) this.warn(`outbound send cooldown active for another ${Math.ceil((until - now) / 1000)}s`)
			else if (until === windowEnd) this.warn(`outbound send window is full; waiting ${Math.ceil((until - now) / 1000)}s`)
			// A timer can wake early or a cooldown can be extended while asleep.
			signal.throwIfAborted()
			await this.sleep(Math.min(2_147_483_647, Math.ceil(until - now)), signal)
		}
	}

	noteSuccess() {
		this.consecutiveFailures = 0
	}

	noteFailure() {
		this.consecutiveFailures += 1
		if (this.consecutiveFailures >= FAILURE_THRESHOLD) {
			this.cooldownUntil = this.now() + this.cooldownMs
			this.consecutiveFailures = 0
			this.warn(`outbound sends failed ${FAILURE_THRESHOLD} times in a row; cooling down ${this.cooldownMs}ms to avoid escalating into a send ban`)
		}
	}
}

function positiveOr(value, fallback) {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}
