/* A quick look at a das stream: painted as it downloads, with rough axes,
 * and panned by dragging.
 *
 * Test page code, a first draft of what may become a component.  The
 * painting is DasRender (src/render.h), which makes pixels and nothing
 * else; this file adds the frame around them.  The ticks are a stand-in:
 * eleven evenly spaced per axis, every other one labeled by straight
 * interpolation, no rounding to nice values yet.
 *
 * The page stays live during a download, though everything here runs on
 * one thread.  fetchStream() awaits each chunk from the network, and the
 * browser handles clicks (Stop included) and redraws while it waits.  A
 * feed() holds the thread only for one chunk's parse, a few ms.  Stop
 * aborts the fetch through an AbortSignal; the pending read rejects with
 * an AbortError and the loop unwinds through its finally blocks.
 *
 * Pan: drag the data area sideways.  While the button is down the last
 * frame slides under the pointer, a plain canvas copy.  On release the
 * renderer moves its grid by the same whole pixels (DasRender.pan) and
 * only the exposed time span is requested and painted in.  The plot
 * remembers which span it holds complete, so a gap fetch that was stopped
 * is asked for again on the next pan.
 *
 * Zoom, time only: the mouse wheel over the data area (Ctrl+wheel in the
 * page, so the page still scrolls under a plain wheel; a trackpad pinch
 * arrives as Ctrl+wheel too) or a two finger pinch.  While the gesture
 * runs the last frame is stretched, nearest pixel, no smoothing.  When it
 * settles the renderer starts over on the new window (DasRender.reframe,
 * which keeps the vertical and color scales) and the whole window is
 * fetched, with the request's time resolution set to about one sample
 * per column so a zoom out doesn't ask for the full rate.
 *
 * Gap fill: on a short window or a big screen, records land columns
 * apart and the picture is striped.  The renderer spreads each painted
 * pixel up to FILL_COLS sideways, in the image only.  It's off while a
 * window downloads and switched on at the end, so the real columns are
 * seen first.
 *
 * Pop out: the header's button (or Esc, or the browser's Back) lifts the
 * plot into an overlay over the whole viewport and returns it.  The
 * page's CSS does the lifting, see .qp-out in Catalog.html; this file
 * only sizes the picture to fit.  DasRender's size is fixed when it is
 * made, so each change of size (pop out, return, a phone rotating while
 * out) is a new renderer and a fetch of the whole window on screen.  A
 * new renderer autoranges afresh: the color scale may shift, which a pan
 * never does.  Spectrogram frequencies come from the stream's bins, so
 * the vertical axis holds.
 *
 * Usage:
 *
 *   const qp = new QuickPlot(das, someDiv);    // shown on the first start()
 *   qp.start(node.source(), form.settings, 'A title');   // a promise
 *   qp.stop();
 *
 * The plot owns the source it is given and frees it when replaced.  While
 * a fetch is going its header carries a Stop button, upper right.
 * onchange, if set, hears true when a fetch starts and false when it ends.
 */

import {DasError} from '../build/das3js.mjs';

/* Margins around the data area in CSS pixels: tick labels left and below */
const M = {l: 66, r: 14, t: 10, b: 40};

/* Data area shape, the desktop tools' 800:232 */
const ASPECT = 232 / 800;

/* Data area limits in device pixels.  The renderer keeps 12 bytes a
 * pixel in the wasm heap, plus 4 more in the ImageData copied out, so a
 * popped out 4K screen would otherwise ask for ~130 MB.  2400 x 1600 is
 * ~60 MB. */
const MAX_DW = 2400, MAX_DH = 1600;

/* Frame period while downloading.  Painting happens inside feed(); a
 * frame only copies pixels out, so 15 Hz is plenty. */
const FRAME_MS = 66;

const NTICK = 10;   /* intervals, so NTICK + 1 tick marks */

/* Gap fill reach in columns, see DasRender.setFill().  A record paints
 * one column; on a wide or short window records land several columns
 * apart and the picture is striped.  The fill spreads each painted pixel
 * up to this far sideways, display only.  Past twice this the stripes
 * stay, which is fine: only "some" zoom is promised. */
const FILL_COLS = 4;

/* Wheel zoom: the window scales by exp(WHEEL_K * deltaY) per event, deltaY
 * in pixels.  A mouse notch (~100 px in Chrome, 3 lines = 48 px in
 * Firefox) is then a 1.15 to 1.35x step.  SETTLE_MS without a wheel event
 * ends the gesture. */
const WHEEL_K = 0.003;
const SETTLE_MS = 250;

/* Zoom limits, ms.  Below a second the ms precision of the request times
 * starts to show; past fifty years no mission has data. */
const MIN_SPAN = 1e3, MAX_SPAN = 50 * 365.25 * 86400e3;

/* Axis text scale when popped out, from the viewport's short side: 1 at
 * POP_REF CSS px or less, growing in step to POP_TEXT.  A CSS pixel is
 * already about a constant viewing angle, so 11 px reads the same on a
 * phone held close as on a monitor at arm's length; what calls for
 * bigger text is a big screen seen from further off (a poster stand, a
 * projector).  So a landscape phone (~390 px) gets 1, a 1080 px desktop
 * 2.  The margins, ticks and gaps scale with the text so nothing clips. */
const POP_TEXT = 2, POP_REF = 540;

function el(tag, props = {}, ...kids)
{
	const e = Object.assign(document.createElement(tag), props);
	for(const k of kids) e.append(k);
	return e;
}

function fmtBytes(n)
{
	if(n < 1024) return `${n} bytes`;
	if(n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
	return `${(n / 1048576).toFixed(1)} MiB`;
}

/* A number for a tick label: short, exponent form outside 0.01 to 1e4 */
function fmtVal(v)
{
	if(v === 0) return '0';
	const a = Math.abs(v);
	return (a >= 1e4 || a < 1e-2) ? v.toExponential(1) : String(Number(v.toPrecision(3)));
}

/* "1.2e-7 to 3.4e-3 V/m, log" for the caption */
function rangeText(a)
{
	if(Number.isNaN(a.min)) return '?';
	return `${fmtVal(a.min)} to ${fmtVal(a.max)} ${a.units}${a.log ? ', log' : ''}`;
}

/* IDL style codes (!U, !N ...) in stream labels; drawn plain for now */
function plainUnits(s){ return (s || '').replace(/!(.)/g, (m, c) => c === '!' ? '!' : ''); }

/* Epoch ms to ISO-C, to the ms and without a zone: what das2C and the
 * servers read for a request.  Date's own format ends in Z. */
const isoMs = ms => new Date(ms).toISOString().slice(0, 23);

/* The header's range line after a pan: minutes are plenty for a span of
 * hours, seconds for a short one */
function spanText(x)
{
	const n = (x.t1 - x.t0 > 7200e3) ? 16 : 19;
	return `${isoMs(x.t0).slice(0, n)} to ${isoMs(x.t1).slice(0, n)} UTC`;
}

/* x moved n device pixels of an area dw wide; positive n is the data
 * moving right, so earlier time comes into view */
function shifted(x, n, dw)
{
	const ms = n * (x.t1 - x.t0) / dw;
	return {t0: x.t0 - ms, t1: x.t1 - ms};
}

/* A window of the given span around time `at`, which stays at fraction f
 * of the width: the point under the cursor or between the fingers holds
 * still.  The span is clamped to the zoom limits. */
function around(at, f, span)
{
	span = Math.min(MAX_SPAN, Math.max(MIN_SPAN, span));
	return {t0: at - f * span, t1: at - f * span + span};
}

const STOPPED = {state: 'stopped', kind: 'none', bytes: 0, message: ''};

export class QuickPlot {
	#das;
	#box;
	#v = null;      /* the plot on screen, see #panel() */
	#ctl = null;    /* AbortController of the fetch in progress */
	#run = null;    /* promise of the latest queued job, see #queue() */
	#seq = 0;       /* bumped by every job and by stop(), see #queue() */
	#sized = 0;     /* timer that settles a burst of resize events */
	#lastUrl = '';  /* the last request, see url */

	/** Called with true when a fetch starts and false when it ends */
	onchange = null;

	constructor(das, box)
	{
		this.#das = das;
		this.#box = box;

		/* Page wide listeners, live for the page's life (a QuickPlot is
		 * never torn down), each acting only while the plot is popped out */
		document.addEventListener('keydown', e => {
			if(e.key === 'Escape' && this.#v?.out) this.#leave();
		});
		/* Back returns from the pop out: it pushed an entry, see #popOut() */
		window.addEventListener('popstate', e => {
			const v = this.#v;
			if(v?.out && !e.state?.qpOut) this.#popOut(v, false);
		});
		/* A phone rotating, or a desktop window resized.  Phones also fire
		 * resize as the address bar slides in and out, a few percent of
		 * the height; refetching for that would be a waste. */
		window.addEventListener('resize', () => {
			clearTimeout(this.#sized);
			this.#sized = setTimeout(() => {
				const v = this.#v;
				if(!v?.out || !v.g) return;
				if(innerWidth === v.g.vw && Math.abs(innerHeight - v.g.vh) < 0.1 * v.g.vh) return;
				this.#reframe(v);
			}, 250);
		});
	}

	get running(){ return this.#ctl !== null; }

	/** The latest start's or pan's promise, see start() */
	get done(){ return this.#run; }

	/** The URL of the last request sent, '' before the first */
	get url(){ return this.#lastUrl; }

	/** The time range on screen, epoch ms {t0, t1}, or null */
	get range(){ return (this.#v && this.#v.x) ? {...this.#v.x} : null; }

	/** Abort the fetch in progress, if any, and anything queued behind
	 * it.  Its promise resolves with state 'stopped'. */
	stop()
	{
		++this.#seq;
		if(this.#ctl) this.#ctl.abort();
	}

	/** Stop, empty the box and hide it */
	clear()
	{
		this.#box.replaceChildren();
		this.#box.hidden = true;
		this.#queue(() => { this.#drop(); return null; });
	}

	/** Fetch a request and paint it, x running over its time range.
	 *
	 * @param {DasCatSource} src The source to request from, owned by the
	 *        plot from here on: pans build their requests from it after
	 *        the page has moved on to another node.  Pass a fresh copy
	 *        (DasCatNode.source()).
	 * @param {object} settings The request, keys to values as the form
	 *        gives them; the time range is replaced for each pan
	 * @param {string} [title] What is plotted, shown above it
	 * @returns {Promise<object>} never rejects: {state, kind, bytes,
	 *        message}, state 'done', 'stopped' or 'failed'
	 */
	start(src, settings, title = '')
	{
		/* The panel goes up at once, the fetch waits its turn */
		const v = this.#panel(src, title);
		return this.#queue(seq => {
			this.#drop();
			this.#v = v;
			if(seq !== this.#seq){
				v.status.textContent = 'stopped';
				v.stop.hidden = true;
				return STOPPED;
			}
			return this.#open(v, settings);
		});
	}

	/* Jobs (start, pan, clear) run one at a time, each after the last has
	 * unwound.  That's what makes it safe to move or free the renderer in
	 * a job: the previous fetch has freed its reader, which points at the
	 * renderer, by the time its promise settles.  A job queued behind
	 * another reads seq to learn whether something newer, or Stop, came
	 * along while it waited. */
	#queue(job)
	{
		if(this.#ctl) this.#ctl.abort();
		const prev = this.#run;
		const seq = ++this.#seq;
		this.#run = (async () => {
			if(prev) await prev;
			return job(seq);
		})();
		return this.#run;
	}

	/* Free what the plot on screen owns */
	#drop()
	{
		const v = this.#v;
		if(v === null) return;
		this.#v = null;
		if(v.ren) v.ren.free();
		v.src.free();
	}

	/* The elements of one plot, shown right away.  The returned object is
	 * the plot's whole state; the renderer and axis are added by #open(). */
	#panel(src, title)
	{
		const canvas = el('canvas', {className: 'qp-canvas'});
		const status = el('p', {className: 'qp-status'}, 'requesting...');
		const caption = el('p', {className: 'qp-caption'});
		/* Dim red advice when the bins and the stream's y scale disagree */
		const warn = el('p', {className: 'qp-warn', hidden: true});
		/* Stop sits in the header, upper right, and only while fetching */
		const stop = el('button', {type: 'button', className: 'qp-stop'}, 'Stop');
		stop.addEventListener('click', () => this.stop());
		/* Pop out sits rightmost so it doesn't jump as Stop comes and goes;
		 * shown once there is a picture to enlarge, see #open() */
		const pop = el('button', {type: 'button', className: 'qp-pop', hidden: true}, 'Pop out');
		const range = el('p', {className: 'qp-range'});
		const head = el('div', {className: 'qp-head'},
			el('div', {}, el('h3', {className: 'qp-title'}, title || 'Quick look'), range),
			el('div', {className: 'qp-btns'}, stop, pop));
		/* The holder is what the pop out stretches to fill the viewport;
		 * #layout() measures it, then sizes the canvas to match */
		const holder = el('div', {className: 'qp-holder'}, canvas);
		const wrap = el('div', {className: 'qp'}, head, holder, status, caption, warn);
		this.#box.replaceChildren(wrap);
		this.#box.hidden = false;
		this.#box.scrollIntoView({block: 'nearest', behavior: 'smooth'});

		const v = {
			src, wrap, holder, canvas, status, caption, warn, stop, pop, range,
			ctx: null, g: null, ren: null,
			x: null,         /* time on screen, epoch ms {t0, t1} */
			cover: null,     /* the span painted complete, [c0, c1] ms */
			base: null,      /* the settings minus the time range */
			kMin: null, kMax: null,
			view: null,      /* the window the canvas shows, = x but for previews */
			gest: null,      /* the gesture in progress, see #grab() */
			held: 0,         /* gestures released but not yet applied */
			kRes: null,      /* the time resolution's key, if the source has one */
			last: 0,         /* time of the last frame */
			out: false,      /* popped out over the page */
		};
		pop.addEventListener('click', () => {
			if(v.out) this.#leave(); else this.#popOut(v, true);
		});
		return v;
	}

	/* Lift the plot over the page, or put it back, and size the picture
	 * to its new box.  Popping out pushes a history entry so a phone's
	 * Back gesture returns to the page instead of leaving it; returning
	 * by any other way goes through #leave(), which pops that entry. */
	#popOut(v, on)
	{
		if(v.out === on) return;
		v.out = on;
		v.wrap.classList.toggle('qp-out', on);
		v.pop.textContent = on ? 'Return' : 'Pop out';
		if(on) history.pushState({qpOut: true}, '');
		else this.#box.scrollIntoView({block: 'nearest'});
		this.#reframe(v);
	}

	/* Return from the pop out the way Back would.  history.back() is
	 * asynchronous: the popstate listener does the work when it lands. */
	#leave()
	{
		if(history.state?.qpOut) history.back();
		else if(this.#v) this.#popOut(this.#v, false);
	}

	/* Size the picture to the plot's box again (pop out, return, a resize)
	 * and fetch the window on screen.  Queued like a pan: the fetch it
	 * replaces has freed its reader, which points into the renderer, by
	 * the time the renderer is reframed. */
	#reframe(v)
	{
		return this.#queue(seq => {
			if(this.#v !== v || !v.x) return STOPPED;
			return this.#restart(v, seq, null);
		});
	}

	/* Zoom to window x, released from a gesture: the stretched preview
	 * stays up until this runs */
	#zoom(v, x)
	{
		++v.held;
		return this.#queue(seq => {
			--v.held;
			if(this.#v !== v) return STOPPED;
			return this.#restart(v, seq, x);
		});
	}

	/* The renderer started over at the box's size on window x (or the one
	 * on screen), and the whole window fetched into it.  reframe() keeps
	 * the vertical and color scales, so a zoom or a pop out doesn't shift
	 * the colors.  A zoom also asks for about one sample per column. */
	#restart(v, seq, x)
	{
		v.gest = null;   /* a gesture caught mid way is dropped, not applied */
		for(const m of v.wrap.querySelectorAll('.qp-msg')) m.remove();
		v.canvas.hidden = false;
		let url;
		try{
			v.g = this.#layout(v);
			if(x){
				v.x = x;
				/* Seconds per device column, 3 digits; all the surveyed
				 * catalogs give resolution and interval in seconds */
				if(v.kRes) v.base[v.kRes] = String(Number(((x.t1 - x.t0) / 1e3 / v.g.dw).toPrecision(3)));
			}
			const beg = isoMs(v.x.t0), end = isoMs(v.x.t1);
			if(v.ren) v.ren.reframe(v.g.dw, v.g.dh, beg, end);
			else{
				v.ren = this.#das.newRender(v.g.dw, v.g.dh);
				v.ren.setX(beg, end);
			}
			url = this.#url(v, v.x.t0, v.x.t1);
		}
		catch(e){
			this.#say(v, e.message, true);
			return {state: 'failed', kind: 'none', bytes: 0, message: e.message};
		}
		v.cover = null;
		v.view = {...v.x};
		v.range.textContent = spanText(v.x);
		/* No browser page scroll from inside the overlay, so it can have
		 * every touch; in the page vertical swipes still scroll */
		v.canvas.style.touchAction = v.out ? 'none' : 'pan-y';

		/* Resizing the canvas blanked it; frame the empty picture now, the
		 * fetch paints into it */
		const {ctx, g} = v;
		ctx.fillStyle = '#000';
		ctx.fillRect(g.dl, g.dt, g.dw, g.dh);
		this.#axes(ctx, g, v.x, v.ren.axis(false));
		if(seq !== this.#seq) return STOPPED;   /* toggled again, or Stop */
		return this.#fetch(v, url, v.x.t0, v.x.t1, false);
	}

	/* The request URL for ms a to b: the original request with its time
	 * range replaced */
	#url(v, a, b)
	{
		const res = v.src.check({...v.base, [v.kMin]: isoMs(a), [v.kMax]: isoMs(b)});
		if(!res.ok) throw new DasError(`can't request ${isoMs(a)} to ${isoMs(b)}`);
		return res.url;
	}

	/* Rounded box under the plot for what the server or das2C said */
	#say(v, text, isErr)
	{
		v.holder.after(el('p', {className: isErr ? 'qp-msg qp-err' : 'qp-msg'}, text));
	}

	/* Check the request, set up the renderer and axes, and fetch */
	#open(v, settings)
	{
		let url;
		try{
			const res = v.src.check(settings);
			if(!res.ok){
				const bad = res.entries.filter(e => e.verdict === 'bad').map(e => `${e.key}: ${e.why}`);
				throw new DasError(`the request isn't complete: ${bad.join('; ')}`);
			}
			url = res.url;

			/* The x range is the one requested, read through das2C's keys: a
			 * 2018 node files it under coords.time.minimum, a current one
			 * under coords.time.min.  Pans replace it, so any spelling of it
			 * in the settings is left out of the base they start from. */
			const s = v.src;
			v.kMin = s.key('time.min');
			v.kMax = s.key('time.max');
			/* Resolution for a das2 style source, the output interval for a
			 * computed one (SPICE); zooms set it, see #restart() */
			v.kRes = s.key('time.res') ?? s.key('time.inter');
			const val = k => res.entries.find(e => e.key === k)?.value;
			const beg = val(v.kMin), end = val(v.kMax);
			v.base = {};
			for(const [k, x] of Object.entries(settings)){
				const full = s.key(k);
				if(full !== v.kMin && full !== v.kMax) v.base[k] = x;
			}

			v.x = this.#timeAxis(beg, end);
			v.view = {...v.x};
			v.range.textContent = `${beg} to ${end} UTC`;
			v.g = this.#layout(v);
			v.ctx = v.canvas.getContext('2d');
			v.ren = this.#das.newRender(v.g.dw, v.g.dh);
			v.ren.setX(beg, end);
		}
		catch(e){
			v.status.textContent = 'failed';
			v.stop.hidden = true;
			v.canvas.hidden = true;
			this.#say(v, e.message, true);
			return {state: 'failed', kind: 'none', bytes: 0, message: e.message};
		}

		const {ctx, g} = v;
		ctx.fillStyle = '#000';
		ctx.fillRect(g.dl, g.dt, g.dw, g.dh);
		this.#axes(ctx, g, v.x, v.ren.axis(false));
		this.#grab(v);
		v.pop.hidden = false;
		return this.#fetch(v, url, v.x.t0, v.x.t1, false);
	}

	/* Copy the renderer's pixels to the canvas, at most every FRAME_MS
	 * unless forced.  Not while a gesture shows its own picture, nor
	 * between a release and the pan or zoom it asked for. */
	#paint(v, force)
	{
		if(v.gest || v.held || !v.ren) return;
		v.view = v.x;
		const now = performance.now();
		if(!force && (now - v.last < FRAME_MS)) return;
		v.last = now;
		if(v.ren.dirty) v.ctx.putImageData(v.ren.imageData(), v.g.dl, v.g.dt);
		this.#axes(v.ctx, v.g, v.x, v.ren.axis(false));
		v.caption.textContent = describe(v.ren);
		const w = misMarked(v.ren);
		v.warn.textContent = w;
		v.warn.hidden = !w;
	}

	/* One fetch into the plot's renderer, covering ms a to b.  isGap marks
	 * a pan's fill-in: the server saying there is nothing there is normal
	 * for those, so it goes in the status line, not a message box. */
	async #fetch(v, url, a, b, isGap)
	{
		const ctl = new AbortController();
		this.#ctl = ctl;
		this.#lastUrl = url;
		if(this.onchange) this.onchange(true);
		v.stop.hidden = false;
		const what = isGap ? `${spanText({t0: a, t1: b})}: ` : '';
		v.status.textContent = `${what}requesting...`;

		/* A whole window downloads unfilled, so the viewer watches the real
		 * columns arrive and then sees the fill spread at the end.  A pan's
		 * gap keeps the fill on: turning it off would stripe the part of
		 * the picture that didn't change. */
		if(!isGap) v.ren.setFill(0);

		let bytes = 0, exc = '';
		const t0 = performance.now();
		try{
			const strm = await this.#das.fetchStream(url, {
				signal: ctl.signal,
				onReader: rdr => v.ren.attach(rdr),
				onChunk: (rdr, n) => {
					bytes = n;
					exc = rdr.exception;
					v.status.textContent = `${what}${fmtBytes(n)}...`;
					this.#paint(v, false);
				},
			});
			strm.free();   /* only the picture is wanted here */
			v.ren.setFill(FILL_COLS);
			this.#paint(v, true);

			/* Complete, so the span is known even if it held nothing.  Gaps
			 * touch the covered span, so the union stays one interval. */
			v.cover = v.cover ? [Math.min(v.cover[0], a), Math.max(v.cover[1], b)] : [a, b];

			const sec = ((performance.now() - t0) / 1000).toFixed(1);
			v.status.textContent = `${what}${fmtBytes(bytes)} in ${sec} s` + ((isGap && exc) ? `, ${exc}` : '');
			const kind = v.ren.kind;
			if(!isGap){
				if(exc) this.#say(v, exc, false);
				if(kind === 'none' && !exc) this.#say(v, 'The stream held no data to paint.', false);
				else if(kind === 'unusable') this.#say(v, `Can't paint this stream: ${v.ren.note}`, true);
			}
			return {state: 'done', kind, bytes, message: exc};
		}
		catch(e){
			v.ren.setFill(FILL_COLS);
			this.#paint(v, true);   /* whatever arrived stays on screen */
			const kind = v.ren.kind;
			if(e.name === 'AbortError'){
				v.status.textContent = `${what}stopped after ${fmtBytes(bytes)}`;
				return {state: 'stopped', kind, bytes, message: ''};
			}
			/* A server's own words beat ours: "No data in interval" */
			const msg = (e instanceof DasError && e.exception) ? e.exception : e.message;
			v.status.textContent = `${what}` + (bytes ? `failed after ${fmtBytes(bytes)}` : 'failed');
			if(isGap && e instanceof DasError && e.exception) v.status.textContent += `, ${msg}`;
			else{
				if(bytes === 0 && !isGap) v.canvas.hidden = true;
				this.#say(v, msg, true);
			}
			return {state: 'failed', kind, bytes, message: msg};
		}
		finally{
			v.stop.hidden = true;
			if(this.#ctl === ctl){
				this.#ctl = null;
				if(this.onchange) this.onchange(false);
			}
		}
	}

	/* Gestures: drag to pan, pinch or wheel to zoom.  Pointer events cover
	 * mouse, pen and touch alike; pointer capture keeps the moves coming
	 * when a pointer leaves the canvas mid-drag.
	 *
	 * Every gesture starts from a snapshot of the data area and the window
	 * it shows (x0), and previews its target window by stretching the
	 * snapshot (#preview).  On release a pure sideways move is a pan, which
	 * fetches only the exposed strip; anything that changed the span is a
	 * zoom, which fetches the whole window. */
	#grab(v)
	{
		/* v.g is read at each event, not captured here: a pop out replaces
		 * it with the new size */
		const {canvas} = v;
		const pts = new Map();   /* pointerId -> clientX, the pointers down */
		canvas.style.cursor = 'grab';
		canvas.style.touchAction = 'pan-y';

		canvas.addEventListener('pointerdown', e => {
			if(this.#v !== v || !v.ren) return;
			if(e.pointerType === 'mouse' && e.button !== 0) return;
			if(pts.size === 0 && this.#at(v, e) === null) return;   /* margins */
			if(pts.size >= 2) return;                             /* a third finger */
			try{ canvas.setPointerCapture(e.pointerId); }catch{ /* synthetic events have no live pointer */ }
			pts.set(e.pointerId, e.clientX);
			e.preventDefault();

			if(pts.size === 1){
				/* A wheel zoom still settling is applied first, then the drag
				 * starts from what it showed */
				if(v.gest?.kind === 'wheel') this.#settle(v);
				this.#begin(v, 'drag');
				v.gest.id = e.pointerId;
				v.gest.cx = e.clientX;
				v.gest.n = 0;
				canvas.style.cursor = 'grabbing';
			}
			else if(v.gest){
				/* Second finger: the drag so far becomes the pinch's start.
				 * The time under each finger is held from here on. */
				const g = v.gest, [a, b] = [...pts.values()];
				const fa = this.#frac(v, a), fb = this.#frac(v, b);
				if(Math.abs(fb - fa) < 0.02) return;   /* fingers too close to tell apart */
				const span = g.target.t1 - g.target.t0;
				g.kind = 'pinch';
				g.ids = [...pts.keys()];
				g.ta = g.target.t0 + fa * span;
				g.tb = g.target.t0 + fb * span;
			}
		});

		canvas.addEventListener('pointermove', e => {
			const g = v.gest;
			if(!g || !pts.has(e.pointerId)) return;
			pts.set(e.pointerId, e.clientX);
			if(g.kind === 'drag'){
				if(e.pointerId !== g.id) return;   /* a second finger that never made a pinch */
				const n = Math.round((e.clientX - g.cx) * v.g.s);   /* device px */
				if(n === g.n) return;
				g.n = n;
				this.#preview(v, shifted(g.x0, n, v.g.dw));
			}
			else if(g.kind === 'pinch'){
				/* The window that puts time ta under finger a and tb under b */
				const fa = this.#frac(v, pts.get(g.ids[0])), fb = this.#frac(v, pts.get(g.ids[1]));
				const d = fb - fa;
				if(Math.abs(d) < 0.02 || Math.sign(d) !== Math.sign(g.tb - g.ta)) return;   /* crossed */
				const span = (g.tb - g.ta) / d;
				this.#preview(v, around(g.ta, fa, span));
			}
		});

		const end = e => {
			if(!pts.delete(e.pointerId)) return;
			const g = v.gest;
			if(!g || g.kind === 'wheel') return;
			/* A pinch ends when the first of its fingers lifts; the other
			 * one is ignored until it lifts too */
			if(g.kind === 'pinch' || e.pointerId === g.id){
				canvas.style.cursor = 'grab';
				this.#settle(v);
			}
		};
		canvas.addEventListener('pointerup', end);
		canvas.addEventListener('pointercancel', end);

		/* Wheel: in the page only with Ctrl (or a trackpad pinch, which
		 * browsers send as Ctrl+wheel), so a plain wheel still scrolls the
		 * page past the plot.  Popped out there's no page to scroll.
		 * passive: false, or preventDefault() is ignored and the browser
		 * zooms or scrolls the whole page as well. */
		canvas.addEventListener('wheel', e => {
			if(this.#v !== v || !v.ren || !(v.out || e.ctrlKey)) return;
			if(v.gest && v.gest.kind !== 'wheel') return;   /* mid drag or pinch */
			const f = this.#at(v, e);
			if(f === null) return;
			e.preventDefault();
			if(!v.gest) this.#begin(v, 'wheel');
			const g = v.gest;
			const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
			const span = g.target.t1 - g.target.t0;
			this.#preview(v, around(g.target.t0 + f * span, f, span * Math.exp(WHEEL_K * dy)));
			clearTimeout(g.timer);
			g.timer = setTimeout(() => { if(v.gest === g) this.#settle(v); }, SETTLE_MS);
		}, {passive: false});
	}

	/* Start a gesture: snapshot what the data area shows now.  The
	 * snapshot goes into a canvas because drawImage() can stretch a canvas
	 * but not ImageData. */
	#begin(v, kind)
	{
		const g = v.g;
		const snap = v.snap ??= document.createElement('canvas');
		snap.width = g.dw;
		snap.height = g.dh;
		snap.getContext('2d').putImageData(v.ctx.getImageData(g.dl, g.dt, g.dw, g.dh), 0, 0);
		const x0 = {...v.view};
		v.gest = {kind, x0, target: x0, timer: 0};
	}

	/* End the gesture: nothing changed, a pan, or a zoom */
	#settle(v)
	{
		const g = v.gest;
		if(!g) return;
		clearTimeout(g.timer);
		v.gest = null;
		const {x0, target: x} = g;
		if(x.t0 === x0.t0 && x.t1 === x0.t1){ this.#paint(v, true); return; }   /* a click */
		if(g.kind === 'drag') this.#pan(v, g.n);
		else this.#zoom(v, x);
	}

	/* Show window x by stretching the gesture's snapshot, nearest pixel.
	 * Nothing is fetched until the gesture settles. */
	#preview(v, x)
	{
		const {ctx, g} = v, gs = v.gest;
		gs.target = x;
		v.view = x;
		const span = x.t1 - x.t0;
		const k = (gs.x0.t1 - gs.x0.t0) / span;           /* stretch */
		const dx = (gs.x0.t0 - x.t0) / span * g.dw;       /* old left edge, device px */
		ctx.save();
		ctx.fillStyle = '#000';
		ctx.fillRect(g.dl, g.dt, g.dw, g.dh);
		ctx.beginPath();
		ctx.rect(g.dl, g.dt, g.dw, g.dh);
		ctx.clip();
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(v.snap, g.dl + dx, g.dt, g.dw * k, g.dh);
		ctx.restore();
		this.#axes(ctx, g, x, v.ren.axis(false));
		v.range.textContent = spanText(x);
	}

	/* clientX as a fraction of the data area's width, 0 at its left edge;
	 * outside the area too, for fingers that wander */
	#frac(v, clientX)
	{
		const g = v.g, r = v.canvas.getBoundingClientRect();
		return (clientX - r.left - g.dl / g.s) / (g.dw / g.s);
	}

	/* Fraction across the data area for an event inside it, else null */
	#at(v, e)
	{
		const g = v.g, r = v.canvas.getBoundingClientRect();
		const y = e.clientY - r.top - g.dt / g.s;
		const f = this.#frac(v, e.clientX);
		return (f < 0 || f > 1 || y < 0 || y > g.dh / g.s) ? null : f;
	}

	/* Move the picture n device pixels and fetch what came into view */
	#pan(v, n)
	{
		++v.held;   /* keep the dragged picture up until the pan lands */
		return this.#queue(async seq => {
			if(this.#v !== v) return STOPPED;
			const g = v.g;

			/* Always applied, even when stale: the pixels on screen were
			 * dragged, the renderer has to follow them */
			v.ren.pan(n);
			v.x = shifted(v.x, n, g.dw);
			--v.held;
			v.range.textContent = spanText(v.x);
			for(const m of v.wrap.querySelectorAll('.qp-msg')) m.remove();
			v.canvas.hidden = false;
			this.#paint(v, true);
			if(seq !== this.#seq) return STOPPED;   /* another pan, or Stop */

			/* What's on screen and known complete, then the rest.  Under a
			 * pixel isn't worth a request. */
			const {t0, t1} = v.x;
			const px = (t1 - t0) / g.dw;
			let c = v.cover ? [Math.max(v.cover[0], t0), Math.min(v.cover[1], t1)] : null;
			if(c && (c[1] - c[0] < px)) c = null;
			v.cover = c;
			let gaps;
			if(c === null){
				/* Nothing known complete: ask for the whole window.  A
				 * spectrogram keeps the peak per pixel, so painting a record
				 * twice is harmless and the moved picture can stay.  Density
				 * counts samples, which would double, so clear it first: a
				 * full width pan out and back. */
				if(v.ren.kind === 'density'){ v.ren.pan(g.dw); v.ren.pan(-g.dw); this.#paint(v, true); }
				gaps = [[t0, t1]];
			}
			else gaps = [[t0, c[0]], [c[1], t1]].filter(([a, b]) => b - a >= px);

			let r = {state: 'done', kind: v.ren.kind, bytes: 0, message: ''};
			for(const [a, b] of gaps){
				if(seq !== this.#seq) return {...r, state: 'stopped'};
				let url;
				try{ url = this.#url(v, a, b); }
				catch(e){
					this.#say(v, e.message, true);
					return {state: 'failed', kind: v.ren.kind, bytes: 0, message: e.message};
				}
				r = await this.#fetch(v, url, a, b, true);
				if(r.state !== 'done') break;
			}
			return {...r, gaps: gaps.length};
		});
	}

	/* Size the canvas to its box in device pixels, so a big screen gets
	 * detail rather than a stretched picture.  In the page the data area
	 * keeps the desktop shape; popped out it fills the height the header
	 * and footer leave.  Returns the geometry in device pixels: data area
	 * offset (dl, dt) and size (dw, dh), the scale (s) for drawing in CSS
	 * pixels, the axis text scale (k), and the viewport it was made for
	 * (vw, vh). */
	#layout(v)
	{
		const {holder, canvas} = v;
		const s = window.devicePixelRatio || 1;

		/* Measure the holder without the canvas in it: popped out it is a
		 * flex item grown to the free height (.qp-out in the page CSS), and
		 * the old canvas would hold it open at the old size */
		canvas.style.display = 'none';
		const boxW = holder.clientWidth, boxH = holder.clientHeight;
		canvas.style.display = '';

		const k = v.out ? Math.min(POP_TEXT, Math.max(1, Math.min(innerWidth, innerHeight) / POP_REF)) : 1;
		const m = {l: M.l * k, r: M.r * k, t: M.t * k, b: M.b * k};
		const cssW = Math.max(320, boxW || 640);
		const dw = Math.min(MAX_DW, Math.round((cssW - m.l - m.r) * s));
		let dh = Math.round(dw * ASPECT);
		/* floor: the header can eat most of a landscape phone; 16 px is the
		 * renderer's minimum, 64 CSS px is about the least worth looking at */
		if(v.out)
			dh = Math.min(MAX_DH, Math.max(Math.round(64 * s), Math.floor((boxH - m.t - m.b) * s)));

		/* Built out from the data area, so a capped width leaves the canvas
		 * narrower than its box rather than blank on the right */
		const dl = Math.round(m.l * s), dt = Math.round(m.t * s);
		canvas.width = dl + dw + Math.round(m.r * s);
		canvas.height = dt + dh + Math.round(m.b * s);
		const w = canvas.width / s, h = canvas.height / s;
		canvas.style.width = `${w}px`;
		canvas.style.height = `${h}px`;
		return {s, k, dl, dt, dw, dh, w, h, vw: innerWidth, vh: innerHeight};
	}

	/* The time axis as epoch milliseconds.  das2C reads the text, so any
	 * form the form accepted works here; isoTime() returns '' if not. */
	#timeAxis(beg, end)
	{
		if(!beg || !end) throw new DasError('the request has no time range to plot against');
		const ms = text => {
			const iso = this.#das.isoTime(text, 3);
			return iso ? Date.parse(iso + 'Z') : NaN;
		};
		const t0 = ms(beg), t1 = ms(end);
		if(!(t1 > t0)) throw new DasError(`can't plot the time range '${beg}' to '${end}'`);
		return {t0, t1};
	}

	/* Frame, ticks and labels around the data area, redrawn every frame:
	 * the vertical range can change as data arrive.  Only the margins are
	 * cleared, the data area belongs to putImageData. */
	#axes(ctx, g, x, y)
	{
		const cs = getComputedStyle(this.#box);
		const ink = cs.getPropertyValue('--qp-ink').trim() || cs.color;
		const line = cs.getPropertyValue('--qp-line').trim() || ink;

		ctx.save();
		ctx.setTransform(g.s, 0, 0, g.s, 0, 0);   /* draw in CSS pixels */
		const L = g.dl / g.s, T = g.dt / g.s, W = g.dw / g.s, H = g.dh / g.s;
		const k = g.k;
		ctx.clearRect(0, 0, g.w, T);
		ctx.clearRect(0, 0, L, g.h);
		ctx.clearRect(L + W, 0, g.w - L - W, g.h);
		ctx.clearRect(0, T + H, g.w, g.h - T - H);

		ctx.strokeStyle = line;
		ctx.fillStyle = ink;
		ctx.lineWidth = 1;
		ctx.font = `${11 * k}px system-ui, sans-serif`;
		ctx.strokeRect(L - 0.5, T - 0.5, W + 1, H + 1);

		/* Time: labels on the even ticks.  Within two days, clock time with
		 * the date beneath where it changes; beyond, dates. */
		const span = x.t1 - x.t0;
		let lastDay = '';
		ctx.textBaseline = 'top';
		for(let i = 0; i <= NTICK; ++i){
			const px = L + W * i / NTICK;
			ctx.beginPath();
			ctx.moveTo(px, T + H);
			ctx.lineTo(px, T + H + 5 * k);
			ctx.stroke();
			if(i % 2) continue;
			const iso = new Date(x.t0 + span * i / NTICK).toISOString();
			const day = iso.slice(0, 10);
			let top, bot = '';
			if(span <= 2 * 86400e3){
				top = iso.slice(11, span < 600e3 ? 19 : 16);
				if(day !== lastDay) bot = day;
			}
			else top = day;
			lastDay = day;
			ctx.textAlign = (i === 0) ? 'left' : (i === NTICK) ? 'right' : 'center';
			ctx.fillText(top, px, T + H + 8 * k);
			if(bot) ctx.fillText(bot, px, T + H + 22 * k);
		}

		/* Vertical: the renderer's range, once known */
		ctx.textAlign = 'right';
		ctx.textBaseline = 'middle';
		const known = !Number.isNaN(y.min);
		const lo = y.log ? Math.log10(y.min) : y.min;
		const hi = y.log ? Math.log10(y.max) : y.max;
		for(let i = 0; i <= NTICK; ++i){
			const py = T + H - H * i / NTICK;
			ctx.beginPath();
			ctx.moveTo(L - 5 * k, py);
			ctx.lineTo(L, py);
			ctx.stroke();
			if(!known || (i % 2)) continue;
			const f = lo + (hi - lo) * i / NTICK;
			ctx.fillText(fmtVal(y.log ? 10 ** f : f), L - 8 * k, py);
		}
		if(known && y.units){
			ctx.save();
			ctx.translate(10 * k, T + H / 2);
			ctx.rotate(-Math.PI / 2);
			ctx.textAlign = 'center';
			ctx.fillText(plainUnits(y.units), 0, 0);
			ctx.restore();
		}
		ctx.restore();
	}
}

/* A stream whose y scale disagrees with its own bins: drawn as marked,
 * but said so.  A stream that marks no scale gets the one its bins
 * suggest (DasRender.yGuessed), so this is about streams that do mark
 * one. */
function misMarked(ren)
{
	const sp = ren.ySpacing, log = ren.axis(false).log;
	if(sp === 'log' && !log)
		return 'Possibly mis-marked stream: the y bins look log spaced, but the stream marks a linear y axis.';
	if(sp === 'linear' && log)
		return 'Possibly mis-marked stream: the y bins look linearly spaced, but the stream asks for a log y axis.';
	return '';
}

/* What was painted, for the line under the plot */
function describe(ren)
{
	let s = ren.kind;
	if(ren.kind === 'spectrogram') s += `, color ${rangeText(ren.axis(true))}`;
	else if(ren.kind === 'density') s += ', color is log(samples per pixel)';
	if(ren.skipped) s += `; ${ren.skipped} dataset(s) of another shape skipped`;
	if(ren.yGuessed) s += '; log y from the bin spacing, the stream marks no scale';
	if(ren.zGuessed) s += '; log color from the value range, the stream marks no scale';
	if(ren.note) s += `; ${ren.note}`;
	return s;
}
