/* Copyright (C) 2026 Chris Piker
 *
 * This file is part of das3js, das stream utilities for browsers.
 * See the LICENSE file in the repository root for terms.
 *
 * das3js statically links das2C, which is LGPL 2.1; distributions of the
 * compiled WebAssembly module carry das2C's terms as well as these.
 */

#ifndef _das_render_h_
#define _das_render_h_

/** @file render.h Paint a raster from a das stream while it downloads.
 *
 * Paints pixels, not plots.  No axes, ticks, labels or color bar; the
 * output is an RGBA8 buffer for a canvas to blit.  Its job is to make
 * a performance test show the data arriving instead of a byte count.
 *
 * The renderer is a DasIOProc riding on a DasWasmRdr, after the reader's
 * own processor.  It never feeds, owns or clears data; it reads what the
 * reader keeps.
 *
 * Kind of picture, decided once from the FIRST dataset header:
 *
 *   - Spectrogram: a coordinate dimension has axis "y".  Time across, the
 *     coordinate up, the data value colored.  Overlapping records keep
 *     the peak.  Each y bin is stretched over the pixel rows halfway to
 *     its neighbors, measured in axis space, so log axes get uniform
 *     spans.  Stretching is capped at a few pixels so real gaps stay
 *     black.
 *   - Density: no y coordinate.  Time across, the data value up, the
 *     color is log(count) of samples per pixel.  No fill-in.
 *
 * Later datasets are painted only if they have the same physical
 * dimensions as the first (DasDim_physDim names, coordinate and data).
 * Others are counted in DasRender_skipped() and otherwise ignored.
 *
 * Ranges:
 *
 *   - X: always from the caller, see DasRender_setX(), before any data
 *     arrive.  It's the time range the request asked for, so the picture
 *     fills left to right and never slides while a stream paints.
 *     Between streams DasRender_pan() moves it.
 *   - Spectrogram Y: the union of the y coordinates seen in dataset
 *     headers.  A header that widens it repaints everything retained.
 *   - Data values (spectrogram Z, density Y): always auto-ranged.  Stream
 *     range properties are ignored; most were never tuned because the
 *     desktop tools autorange anyway.
 *       1. The first painted data set the range.
 *       2. When more than 5% of the points since the last rescale fall
 *          outside it, the range is refit.
 *       3. Once the paint has crossed 10% of the time range, the range
 *          is refit once more, which may narrow it.
 *     A refit takes the 0.1 to 99.9 percentile span, padded.  Spectrogram
 *     pixels hold raw values, so a Z refit only changes the colorize pass.
 *     A density refit moves points between rows, so everything retained
 *     is repainted.
 *   - Log or linear per axis from the dimension's "scaleType" property,
 *     else the stream's "<axis>ScaleType" (das3 streams keep it there;
 *     the das2 upconverter moves it onto the dimension).  A spectrogram
 *     y axis that neither marks follows its bins' spacing, and a color
 *     axis its values' range, see DasRender_yGuessed() and
 *     DasRender_zGuessed().
 *
 * Fill values and NaN are never painted and never count toward range
 * decisions; neither do values <= 0 on a log axis.
 *
 * Lifetime rules, all hazards found in the browser:
 *
 *   - The renderer touches datasets only inside stream callbacks.
 *     Colorize and the read-out calls work from its own grid, so they're
 *     safe after the stream is freed.
 *   - The reader holds a pointer into the renderer.  Free the reader
 *     first (or at least stop feeding it) before del_DasRender().
 *   - DasRender_colorize() lends a pointer into the wasm heap.  A later
 *     feed may grow the heap and detach any JS view of it, so make a new
 *     view each frame; never cache it.
 */

#include "wasm.h"

#ifdef __cplusplus
extern "C" {
#endif

/** @addtogroup wasm
 * @{
 */

/** Renderer kinds reported by DasRender_kind() */
#define DASRENDER_NONE     0   /**< No dataset header seen yet */
#define DASRENDER_SPECTRO  1   /**< Colored values over time and a y coord */
#define DASRENDER_DENSITY  2   /**< Sample counts over time and value */
#define DASRENDER_UNUSABLE -1  /**< First dataset can't be painted, see
                                    DasRender_note() */

/** Y bin spacings reported by DasRender_ySpacing() */
#define DASRENDER_SPACING_UNKNOWN 0   /**< Not a spectrogram, or can't tell */
#define DASRENDER_SPACING_LINEAR  1   /**< Bins step evenly in linear */
#define DASRENDER_SPACING_LOG     2   /**< Bins step evenly in log, or span decades */

/** Paints an RGBA raster from datasets as they arrive.
 * @class DasRender
 */
typedef struct das_render DasRender;

/** Create a renderer with a blank (opaque black) image.
 *
 * The pixel grid and the RGBA output are allocated here, once.  Painting
 * never allocates image memory afterwards.
 *
 * @param nWidth  Image width in pixels, 16 to 8192
 * @param nHeight Image height in pixels, 16 to 8192
 * @returns a new renderer, or NULL (see daswasm_lastError)
 * @memberof DasRender
 */
DAS_WASM_API DasRender* new_DasRender(int nWidth, int nHeight);

/** Set the time range the image covers.
 *
 * Call before the first data packet is fed; afterwards it's refused.
 * Without a range nothing is painted.
 *
 * @param sBeg Start time, any form das2C parses, normally ISO 8601 UTC
 * @param sEnd End time, exclusive
 * @returns 0 or a positive error code
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_setX(DasRender* pThis, const char* sBeg, const char* sEnd);

/** Slide the picture sideways between streams.
 *
 * Moves the painted grid nPx columns and the time range with it, by
 * whole pixels: positive moves the data right and exposes earlier time on
 * the left.  Vacated columns are empty.  To fill them, request the
 * exposed span and DasRender_attach() its reader as usual; a record that
 * also appears in the kept part lands in the column it already holds.
 *
 * Call only after the attached reader is freed (or will never be fed
 * again): the renderer forgets that stream's datasets here.  It keeps
 * everything they decided: the picture kind, the dimensions a later
 * stream must match, and the vertical and color ranges.  From the first
 * pan on those ranges are locked, no widening and no refit, so old and
 * new columns share one scale.  A later stream's values outside them are
 * clipped or not painted.  DasRender_setX() is refused after a pan.
 *
 * @param nPx Columns to move, any size; |nPx| >= width clears the grid
 * @returns 0 or a positive error code (no time range set yet)
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_pan(DasRender* pThis, int nPx);

/** Start over on a new time range, and optionally a new size, keeping
 * the scales.
 *
 * For zooming, and for resizing a plot: the grid is cleared, the image
 * is nWidth x nHeight, and the time range is the one given.  What the
 * earlier streams decided stays, as after DasRender_pan(): the picture
 * kind, the dimensions a later stream must match, the vertical and color
 * ranges and log flags, the color map and the gap fill.  The ranges are
 * locked from here on, so a zoomed picture shares the scale of the one
 * it came from.  A renderer that has seen no dataset header yet has
 * nothing to keep, and simply starts over on the new range.
 *
 * Fetch the new range and DasRender_attach() its reader as usual.  The
 * same rule as DasRender_pan(): only after the attached reader is freed.
 * Unlike setX, allowed after data and after a pan.
 *
 * @param nWidth  Image width in pixels, 16 to 8192
 * @param nHeight Image height in pixels, 16 to 8192
 * @param sBeg Start time, any form das2C parses
 * @param sEnd End time, exclusive
 * @returns 0 or a positive error code; on an error nothing changed
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_reframe(
	DasRender* pThis, int nWidth, int nHeight, const char* sBeg, const char* sEnd
);

/** Replace the color map.
 *
 * Built in default: sampled from the color bar of the das2 desktop
 * spectrogram tools, deep blue for low through white to dark red for
 * high.  Index 0 is the lowest value; empty pixels are always opaque
 * black and don't use the map.
 *
 * @param pRgba 256 entries of 4 bytes each, R G B A; copied
 * @returns 0 or a positive error code
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_setMap(DasRender* pThis, const uint8_t* pRgba);

/** Fill the gaps between painted columns of a spectrogram image.
 *
 * A record paints one column.  When records are further apart than a
 * column, as on a zoomed in or popped out plot, the picture is striped
 * ("jail bars").  With a fill, DasRender_colorize() copies each painted
 * pixel sideways into the empty pixels of its row, up to nCols away.  The
 * nearer painted pixel wins; on an odd gap the middle pixel goes to the
 * left one.  A gap wider than 2 * nCols keeps a black middle, so real
 * holes in the data still show, and a deep zoom still shows bars.
 *
 * Display only: the grid is untouched, so later data, pans and the
 * range logic see only what was painted, and changing or removing the
 * fill is exact.  Density pictures are never filled; sideways copies
 * there would look like samples.
 *
 * A caller can leave the fill off while a stream arrives and set it at
 * the end, so the viewer sees which columns are real and which are fill.
 *
 * @param nCols Reach in columns each way, 0 (the default, no fill) to 64
 * @returns 0 or a positive error code.  A change marks a spectrogram
 *          image dirty.
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_setFill(DasRender* pThis, int nCols);

/** Start painting what this reader reads.
 *
 * Call before the first DasWasmRdr_feed(), since the renderer must see
 * the dataset headers.  One reader per renderer.
 *
 * @returns 0 or a positive error code
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_attach(DasRender* pThis, DasWasmRdr* pRdr);

/** What kind of picture this is, one of the DASRENDER_ values */
DAS_WASM_API int DasRender_kind(const DasRender* pThis);

/** Build the RGBA image from the current grid.
 *
 * Meant for a display timer, not every chunk.  Density needs this pass
 * anyway because the log(count) scale moves as counts climb.  Cheap: one
 * pass over width x height.
 *
 * @returns pointer to width * height * 4 bytes, row 0 at the TOP, owned
 *          by the renderer.  Re-view each frame, see the file notes.
 * @memberof DasRender
 */
DAS_WASM_API const uint8_t* DasRender_colorize(DasRender* pThis);

/** Nonzero if anything was painted since the last colorize.  Lets the
 * display timer skip a frame with nothing new. */
DAS_WASM_API int DasRender_dirty(const DasRender* pThis);

/** Milliseconds spent painting, including repaints, since creation.
 *
 * A sum of one interval per packet.  Browsers coarsen their clocks (to
 * 1 ms in some configurations) and a packet often paints faster than
 * that, so single intervals are mostly rounding; the sum over thousands of
 * packets averages out, a sum over a handful does not. */
DAS_WASM_API double DasRender_paintMs(const DasRender* pThis);

/** Values painted since creation, repaints included, so that
 * values / paintMs is the painter's rate.  Fill, values outside the time
 * range and values a log axis can't show are not counted.  A double
 * because a long waveform day passes 2^32. */
DAS_WASM_API double DasRender_values(const DasRender* pThis);

/** Number of times auto-ranging or a widened y coordinate forced a
 * repaint. */
DAS_WASM_API int DasRender_rescales(const DasRender* pThis);

/** Datasets ignored because their dimensions didn't match the first */
DAS_WASM_API int DasRender_skipped(const DasRender* pThis);

/** Why the picture is unusable or the last dataset was skipped, for the
 * page to show; "" if nothing went wrong.
 *
 * Renderer trouble never fails the stream read: the callbacks always let
 * parsing continue, and the reason lands here instead of in the das2C
 * error log. */
DAS_WASM_API const char* DasRender_note(const DasRender* pThis);

/** Current range of the vertical axis or the color axis.
 *
 * For a page caption ("10 Hz to 40 MHz, log"); this is not an axis
 * labeler.
 *
 * @param bColor 0 for vertical, 1 for color (spectrograms only)
 * @param bMax   0 for the minimum, 1 for the maximum
 * @returns the value in the dimension's units, or NaN if not yet known
 * @memberof DasRender
 */
DAS_WASM_API double DasRender_range(const DasRender* pThis, int bColor, int bMax);

/** What the spectrogram's y bins look like.
 *
 * A stream that marks its y scale gets that scale, whatever this says; a
 * page can compare the two with DasRender_isLog(pThis, 0) and point out a
 * likely mis-marking.  A stream that marks nothing gets the scale this
 * gives, see DasRender_yGuessed().
 *
 * Log if some header's bins step more evenly in log than in linear, or
 * if all bins seen are positive and together span two decades or more
 * (multi-band instruments whose bands are each linear).  Otherwise
 * linear if some header's bins could tell, or include a zero bin.
 * Updated as headers arrive.
 *
 * @returns one of the DASRENDER_SPACING_ values
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_ySpacing(const DasRender* pThis);

/** Nonzero if the vertical axis is log only because the bins look log.
 *
 * Old das2 writers often left the y scale out of log spaced spectra, and
 * no scale means linear.  So a spectrogram whose stream marks no y scale
 * (no dimension scaleType, no stream yScaleType) takes the one
 * DasRender_ySpacing() gives, re-decided as headers arrive, up to the
 * first pan or reframe.  A turn to log mid stream repaints what was
 * painted.  A stream that says "linear" is never overruled.
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_yGuessed(const DasRender* pThis);

/** Nonzero if the color axis is log only because the values look it.
 *
 * Like the vertical axis, see DasRender_yGuessed(): a spectrogram whose
 * stream marks no color scale gets log if nearly all its painted values
 * (99% or more) are positive and those span three decades or more
 * between their 0.1 and 99.9 percentiles.  Decided once, at the first
 * color fit; a stream that says "linear" is never overruled.
 * @memberof DasRender
 */
DAS_WASM_API int DasRender_zGuessed(const DasRender* pThis);

/** Nonzero if the vertical (bColor 0) or color (bColor 1) axis is log */
DAS_WASM_API int DasRender_isLog(const DasRender* pThis, int bColor);

/** Units string for the vertical or color axis, "" if not yet known */
DAS_WASM_API const char* DasRender_units(const DasRender* pThis, int bColor);

/** Free the renderer.  Free or stop feeding the attached reader first. */
DAS_WASM_API void del_DasRender(DasRender* pThis);

/** @} */

#ifdef __cplusplus
}
#endif

#endif /* _das_render_h_ */
