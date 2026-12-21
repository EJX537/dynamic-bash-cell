/**
 * The height governor for a bash cell: the cell grows the moment its render does, and a shrink
 * waits for the next beat, so a cell that ends and re-renders shortly after does not move
 * everything below it twice.
 *
 * No pi imports: the caller passes the clock, the blank row and the invalidate callback, so tests
 * control the time.
 */

/** The beat a cell's drawn height may shrink at most once per. */
export const BEAT_MS = 700;

/**
 * Governs a cell's drawn height. A taller render draws at once: new output is never held back. A
 * shorter render draws at once only when a beat has passed since the last change; otherwise the
 * old height draws, padded with blank rows, and one timer re-renders at the beat's end. A finished
 * cell's final height follows the same rule.
 */
export class HeightBeat {
	/** The height last drawn; undefined before the first render. */
	private drawn?: number;
	/** The time the drawn height last changed. */
	private changedAt = 0;
	/** The one timer a held-back change may have; undefined when none. */
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** True while a change waits for its beat to end. */
	private waiting = false;

	constructor(private readonly invalidate: () => void) {}

	/**
	 * The lines to draw for `lines` (the cell's true render) at time `now`. `blank` is the
	 * frame's blank row: a shrink held back is padded with it, so the cell's rail and background
	 * continue at the old height.
	 */
	render(lines: string[], now: number, blank: string): string[] {
		const height = lines.length;
		if (this.drawn === undefined) return this.accept(height, now, lines);
		if (height === this.drawn) {
			// Nothing waits, so no timer may exist.
			this.clear();
			return lines;
		}
		if (height > this.drawn) return this.accept(height, now, lines);
		if (now - this.changedAt >= BEAT_MS) return this.accept(height, now, lines);
		this.wait(now);
		return this.fit(lines, this.drawn, blank);
	}

	/** Draw `lines` at once for a reader action, and restart the beat's clock. */
	applyNow(lines: string[], now: number): string[] {
		return this.accept(lines.length, now, lines);
	}

	/** True while a change waits for its beat to end. */
	get pending(): boolean {
		return this.waiting;
	}

	/** Forget the drawn height and clear the timer. Call on a width change. */
	reset(): void {
		this.clear();
		this.drawn = undefined;
		this.changedAt = 0;
	}

	/** Clear the timer. */
	dispose(): void {
		this.clear();
	}

	private accept(height: number, now: number, lines: string[]): string[] {
		this.drawn = height;
		this.changedAt = now;
		this.clear();
		return lines;
	}

	/** Schedule the one timer, for the moment this beat ends. */
	private wait(now: number): void {
		if (this.timer !== undefined) return;
		this.waiting = true;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.waiting = false;
			this.invalidate();
		}, this.changedAt + BEAT_MS - now);
	}

	private clear(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.waiting = false;
	}

	/**
	 * The old height: the shorter render's body padded with blank rows, then the blank row, so the
	 * frame's bottom blank row still ends the cell.
	 */
	private fit(lines: string[], height: number, blank: string): string[] {
		const body = lines.slice(0, -1);
		while (body.length < height - 1) body.push(blank);
		return [...body, blank];
	}
}
