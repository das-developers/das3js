/** @file TestRender.c Exercise of the raster painter in src/render.h
 *
 * Paints das2C example streams the way the perf page does: a reader with a
 * renderer attached, fed in chunks.  Checks are structural (picture kind,
 * what got painted where) plus consistency checks: a spectrogram painted
 * in small chunks must match one painted in large chunks, and a panned
 * one painted again from the same stream must match the moved image.
 *
 * Run from the das2C checkout so the example paths resolve.  Give a
 * directory as the first argument to also write each image there as a
 * PPM for eyeballing.  Add a stream file and its begin and end times to
 * paint just that one instead of the checks:
 *
 *   TestRender.js OUT_DIR FILE BEGIN END
 */

/* Author: Chris Piker <chris-piker@uiowa.edu>
 *
 * This file is intended to demonstrate an interface.  This is free
 * and unencumbered software released into the public domain.
 *
 * For more information, please refer to <http://unlicense.org/>
 */

#define _POSIX_C_SOURCE 200112L

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

#include <das3/core.h>
#include "wasm.h"
#include "render.h"

#define CHECK(COND, MSG) \
	if(!(COND)){ printf("ERROR: %s (%s:%d)\n", MSG, __FILE__, __LINE__); return 1; }

#define WIDTH  800
#define HEIGHT 232

static const char* g_sOutDir = NULL;
static bool g_bLenient = false;   /* a truncated file is fine, see main */

/* Read a whole file through a new reader attached to pRen, then free the
 * reader, as render.h asks.  Returns false on a parse failure. */
static bool feedFile(DasRender* pRen, const char* sPath, size_t uChunk)
{
	FILE* pFile = fopen(sPath, "rb");
	if(pFile == NULL){
		printf("ERROR: Couldn't open %s\n", sPath);
		return false;
	}
	DasWasmRdr* pRdr = new_DasWasmRdr();
	DasRender_attach(pRen, pRdr);

	static uint8_t aBuf[65536];
	if(uChunk > sizeof(aBuf)) uChunk = sizeof(aBuf);
	size_t uRead;
	int nRet = 0;
	while((uRead = fread(aBuf, 1, uChunk, pFile)) > 0){
		if((nRet = DasWasmRdr_feed(pRdr, aBuf, (int)uRead)) != 0) break;
	}
	fclose(pFile);
	if(nRet == 0) nRet = DasWasmRdr_end(pRdr);
	del_DasWasmRdr(pRdr);

	/* The head of a big download ends mid-packet; that's expected */
	if((nRet != 0) && g_bLenient){
		printf("WARNING: %s: %s\n", sPath, daswasm_lastError());
		nRet = 0;
	}

	if(nRet != 0){
		printf("ERROR: %s failed to parse: %s\n", sPath, daswasm_lastError());
		return false;
	}
	return true;
}

/* A tiny das2 stream with five linearly spaced bins, 100 to 500 Hz,
 * and the y scale marked as given ("" for none), through a new renderer.
 * None of the example files has linear bins, so this stands in. */
static DasRender* paintLinear(const char* sScale)
{
	char sStrm[512], sPkt[512], sBuf[2048];
	char sProp[128] = "";
	if(sScale[0]) snprintf(sProp, sizeof(sProp), "<properties String:yScaleType=\"%s\"/>", sScale);
	snprintf(sStrm, sizeof(sStrm), "<stream version=\"2.2\">%s</stream>\n", sProp);
	snprintf(sPkt, sizeof(sPkt),
		"<packet><x type=\"time24\" units=\"us2000\"/><yscan name=\"s\" type=\"ascii10\" "
		"yUnits=\"Hz\" zUnits=\"V\" nitems=\"5\" yTags=\"100,200,300,400,500\"/></packet>\n");
	int n = snprintf(sBuf, sizeof(sBuf), "[00]%06zu%s[01]%06zu%s", strlen(sStrm), sStrm, strlen(sPkt), sPkt);
	for(int i = 0; i < 10; ++i)   /* ten records, a second apart */
		n += snprintf(sBuf + n, sizeof(sBuf) - n,
			":01:2017-01-01T00:00:%02d.000 %9.3e %9.3e %9.3e %9.3e %9.3e\n",
			i, 1.0 + i, 2.0, 3.0, 4.0, 5.0);

	DasRender* pRen = new_DasRender(WIDTH, HEIGHT);
	DasRender_setX(pRen, "2017-01-01T00:00", "2017-01-01T00:00:10");
	DasWasmRdr* pRdr = new_DasWasmRdr();
	DasRender_attach(pRen, pRdr);
	int nRet = DasWasmRdr_feed(pRdr, (const uint8_t*)sBuf, n);
	if(nRet == 0) nRet = DasWasmRdr_end(pRdr);
	del_DasWasmRdr(pRdr);
	if(nRet != 0){
		printf("ERROR: linear test stream: %s\n", daswasm_lastError());
		del_DasRender(pRen);
		return NULL;
	}
	return pRen;
}

/* A new renderer over [sBeg, sEnd) with the whole file painted */
static DasRender* paintFile(
	const char* sPath, const char* sBeg, const char* sEnd, size_t uChunk
){
	DasRender* pRen = new_DasRender(WIDTH, HEIGHT);
	DasRender_setX(pRen, sBeg, sEnd);
	if(!feedFile(pRen, sPath, uChunk)){
		del_DasRender(pRen);
		return NULL;
	}
	return pRen;
}

/* Pixels of image B that differ from image A moved nPx columns, counting
 * columns A has no counterpart for as "should be black" */
static size_t shiftDiffs(const uint8_t* pA, const uint8_t* pB, int nPx)
{
	static const uint8_t aBlack[4] = {0, 0, 0, 255};
	size_t uBad = 0;
	for(int r = 0; r < HEIGHT; ++r){
		for(int c = 0; c < WIDTH; ++c){
			int cA = c - nPx;
			const uint8_t* pExp = ((cA < 0)||(cA >= WIDTH)) ? aBlack : pA + ((size_t)r*WIDTH + cA)*4;
			if(memcmp(pExp, pB + ((size_t)r*WIDTH + c)*4, 4) != 0) ++uBad;
		}
	}
	return uBad;
}

/* Count of columns with at least one non-black pixel, and the last one */
static int paintedCols(const uint8_t* pRgba, int* pLast)
{
	int nCols = 0;
	*pLast = -1;
	for(int c = 0; c < WIDTH; ++c){
		for(int r = 0; r < HEIGHT; ++r){
			const uint8_t* p = pRgba + ((size_t)r*WIDTH + c)*4;
			if(p[0] | p[1] | p[2]){ ++nCols; *pLast = c; break; }
		}
	}
	return nCols;
}

/* What a gap fill of n should make of unfilled image pA, by brute force:
 * each black pixel searches its row both ways for the nearest lit pixel
 * of pA within n, the left one winning a tie.  Deliberately not the
 * renderer's run-based method, so the two check each other. */
static void expectFill(const uint8_t* pA, uint8_t* pOut, int n)
{
	memcpy(pOut, pA, (size_t)WIDTH*HEIGHT*4);
	for(int r = 0; r < HEIGHT; ++r){
		const uint8_t* pRow = pA + (size_t)r*WIDTH*4;
		for(int c = 0; c < WIDTH; ++c){
			const uint8_t* p = pRow + c*4;
			if(p[0] | p[1] | p[2]) continue;
			for(int d = 1; d <= n; ++d){
				int cL = c - d, cR = c + d;
				const uint8_t* pL = (cL >= 0) ? pRow + cL*4 : NULL;
				const uint8_t* pR = (cR < WIDTH) ? pRow + cR*4 : NULL;
				const uint8_t* pSrc = NULL;
				if(pL && (pL[0] | pL[1] | pL[2])) pSrc = pL;
				else if(pR && (pR[0] | pR[1] | pR[2])) pSrc = pR;
				if(pSrc){ memcpy(pOut + ((size_t)r*WIDTH + c)*4, pSrc, 4); break; }
			}
		}
	}
}

static void writePpm(const char* sName, const uint8_t* pRgba)
{
	if(g_sOutDir == NULL) return;
	char sPath[512];
	snprintf(sPath, sizeof(sPath), "%s/%s.ppm", g_sOutDir, sName);
	FILE* pOut = fopen(sPath, "wb");
	if(pOut == NULL){ printf("WARNING: can't write %s\n", sPath); return; }
	fprintf(pOut, "P6\n%d %d\n255\n", WIDTH, HEIGHT);
	for(size_t u = 0; u < (size_t)WIDTH*HEIGHT; ++u) fwrite(pRgba + u*4, 1, 3, pOut);
	fclose(pOut);
	printf("INFO: wrote %s\n", sPath);
}

static void describe(const char* sName, const DasRender* pRen)
{
	static const char* aSpacing[] = {"?", "linear", "log"};
	printf("INFO: %s: kind %d, y %g to %g %s%s (bins look %s), color %g to %g %s%s, "
		"rescales %d, skipped %d, paint %.1f ms%s%s\n", sName,
		DasRender_kind(pRen),
		DasRender_range(pRen, 0, 0), DasRender_range(pRen, 0, 1),
		DasRender_units(pRen, 0), DasRender_isLog(pRen, 0) ? " log" : "",
		aSpacing[DasRender_ySpacing(pRen)],
		DasRender_range(pRen, 1, 0), DasRender_range(pRen, 1, 1),
		DasRender_units(pRen, 1), DasRender_isLog(pRen, 1) ? " log" : "",
		DasRender_rescales(pRen), DasRender_skipped(pRen), DasRender_paintMs(pRen),
		DasRender_note(pRen)[0] ? ", note: " : "", DasRender_note(pRen)
	);
}

int main(int argc, char** argv)
{
	daswasm_init(argv[0]);
	if(argc > 1) g_sOutDir = argv[1];

	if(argc > 4){
		g_bLenient = true;
		DasRender* pRen = paintFile(argv[2], argv[3], argv[4], 65536);
		CHECK(pRen != NULL, "read");
		const uint8_t* pRgba = DasRender_colorize(pRen);
		describe(argv[2], pRen);
		writePpm("extra", pRgba);
		del_DasRender(pRen);
		return 0;
	}

	/* 1. Juno survey: four frequency bands, log y and log z */
	const char* sSurvey = "examples/ex09_juno_waves_survey.d2t";
	const char* sSBeg = "2017-01-01T00:00", *sSEnd = "2017-01-01T00:05";
	DasRender* pRen = paintFile(sSurvey, sSBeg, sSEnd, 997);
	CHECK(pRen != NULL, "survey read");
	describe("survey", pRen);
	CHECK(DasRender_kind(pRen) == DASRENDER_SPECTRO, "survey is a spectrogram");
	CHECK(DasRender_isLog(pRen, 0) && DasRender_isLog(pRen, 1), "survey axes are log");
	CHECK(DasRender_skipped(pRen) == 0, "survey bands all match");
	/* The first band tops out near 20 kHz; the union must reach the HF bands */
	CHECK(DasRender_range(pRen, 0, 1) > 1e6, "survey y range covers every band");
	CHECK(DasRender_range(pRen, 0, 0) < 48.83, "survey y range covers the lowest bin");

	const uint8_t* pRgba = DasRender_colorize(pRen);
	int nLast;
	int nCols = paintedCols(pRgba, &nLast);
	printf("INFO: survey: %d of %d columns painted, last %d\n", nCols, WIDTH, nLast);
	/* about 1 record per second per band against 2.7 px per second: columns
	 * between records stay black, there is no x stretching */
	CHECK(nCols > WIDTH * 0.8, "survey fills most columns");
	writePpm("survey", pRgba);

	/* Peak-hold doesn't care how the records were batched: big chunks
	 * deliver many packets per feed, small ones split packets */
	uint8_t* pFirst = (uint8_t*)malloc((size_t)WIDTH*HEIGHT*4);
	memcpy(pFirst, pRgba, (size_t)WIDTH*HEIGHT*4);
	del_DasRender(pRen);
	pRen = paintFile(sSurvey, sSBeg, sSEnd, 65536);
	CHECK(pRen != NULL, "survey re-read");
	pRgba = DasRender_colorize(pRen);
	CHECK(memcmp(pFirst, pRgba, (size_t)WIDTH*HEIGHT*4) == 0,
		"survey painted in small chunks matches large chunks");

	/* Gap fill: at 2.7 px per second the survey's records leave black
	 * columns between them.  The fill must match the brute force version
	 * exactly, and leave the painted pixels alone. */
	CHECK(!DasRender_dirty(pRen), "clean after colorize");
	CHECK(DasRender_setFill(pRen, 5) == 0, "fill 5");
	CHECK(DasRender_dirty(pRen), "a fill change marks the image dirty");
	pRgba = DasRender_colorize(pRen);
	uint8_t* pExp = (uint8_t*)malloc((size_t)WIDTH*HEIGHT*4);
	expectFill(pFirst, pExp, 5);
	CHECK(memcmp(pExp, pRgba, (size_t)WIDTH*HEIGHT*4) == 0, "fill matches the brute force fill");
	int nFilled = paintedCols(pRgba, &nLast);
	printf("INFO: survey fill 5: %d of %d columns lit, %d unfilled\n", nFilled, WIDTH, nCols);
	CHECK(nFilled > nCols, "fill lights more columns");
	writePpm("survey_fill", pRgba);

	/* Display only: taking the fill away restores the bars exactly */
	CHECK(DasRender_setFill(pRen, 0) == 0, "fill 0");
	pRgba = DasRender_colorize(pRen);
	CHECK(memcmp(pFirst, pRgba, (size_t)WIDTH*HEIGHT*4) == 0, "fill 0 restores the unfilled image");
	CHECK(DasRender_setFill(pRen, -1) != 0, "negative fill refused");
	CHECK(DasRender_setFill(pRen, 65) != 0, "fill past the limit refused");
	free(pExp);
	free(pFirst);
	del_DasRender(pRen);

	/* The fixture holds 5 minutes; a 10 minute window paints the left half
	 * and nothing past the last record */
	pRen = paintFile(sSurvey, sSBeg, "2017-01-01T00:10", 997);
	CHECK(pRen != NULL, "survey wide window read");
	pRgba = DasRender_colorize(pRen);
	nCols = paintedCols(pRgba, &nLast);
	CHECK((nLast > WIDTH/2 - 4)&&(nLast < WIDTH/2 + 1), "no paint past the last record");
	/* A fill reaches past the last record by its reach and no further */
	int nLastBare = nLast;
	DasRender_setFill(pRen, 5);
	paintedCols(DasRender_colorize(pRen), &nLast);
	CHECK(nLast == nLastBare + 5, "fill reaches 5 columns past the last record");
	del_DasRender(pRen);

	/* Pan: the grid moves whole columns and the time range with it, so
	 * painting the same stream again after a pan must land every record
	 * in the column it was moved to.  200 px of 800 is 75 s exactly. */
	pRen = paintFile(sSurvey, sSBeg, sSEnd, 997);
	CHECK(pRen != NULL, "pan survey read");
	size_t uImg = (size_t)WIDTH*HEIGHT*4;
	uint8_t* pBefore = (uint8_t*)malloc(uImg);
	memcpy(pBefore, DasRender_colorize(pRen), uImg);
	double rZMin = DasRender_range(pRen, 1, 0), rZMax = DasRender_range(pRen, 1, 1);

	CHECK(DasRender_pan(pRen, 200) == 0, "pan right");
	CHECK(DasRender_dirty(pRen), "pan marks the image dirty");
	pRgba = DasRender_colorize(pRen);
	CHECK(shiftDiffs(pBefore, pRgba, 200) == 0, "pan right moves the image 200 columns");
	CHECK(DasRender_range(pRen, 1, 0) == rZMin && DasRender_range(pRen, 1, 1) == rZMax,
		"pan keeps the color range");
	CHECK(DasRender_setX(pRen, sSBeg, sSEnd) != 0, "x range refused after a pan");

	/* The new window starts 75 s before the data, so the re-feed adds
	 * nothing to the left 200 columns and repeats the rest */
	CHECK(feedFile(pRen, sSurvey, 4093), "pan survey re-feed");
	CHECK(DasRender_skipped(pRen) == 0, "re-fed datasets match the first stream's");
	pRgba = DasRender_colorize(pRen);
	size_t uBad = shiftDiffs(pBefore, pRgba, 200);
	printf("INFO: pan: %zu pixels differ after the re-feed\n", uBad);
	CHECK(uBad == 0, "re-fed records land where the pan moved them");
	writePpm("survey_pan", pRgba);

	/* Back the other way, further: the right 400 columns come up empty,
	 * not with what the first pan pushed off the edge */
	memcpy(pBefore, pRgba, uImg);
	CHECK(DasRender_pan(pRen, -400) == 0, "pan left");
	pRgba = DasRender_colorize(pRen);
	CHECK(shiftDiffs(pBefore, pRgba, -400) == 0, "pan left moves the image 400 columns");
	CHECK(DasRender_pan(pRen, WIDTH * 3) == 0, "pan far");
	pRgba = DasRender_colorize(pRen);
	CHECK(paintedCols(pRgba, &nLast) == 0, "a pan wider than the image clears it");
	free(pBefore);
	del_DasRender(pRen);

	/* Reframe: the zoom and resize call.  Back onto the same window and
	 * size, a re-feed must give the very same image: the kept ranges are
	 * the ones the first paint ended with, and spectrogram colors are
	 * worked out from those at colorize time. */
	pRen = paintFile(sSurvey, sSBeg, sSEnd, 997);
	CHECK(pRen != NULL, "reframe survey read");
	pBefore = (uint8_t*)malloc(uImg);
	memcpy(pBefore, DasRender_colorize(pRen), uImg);
	double rYMin = DasRender_range(pRen, 0, 0), rYMax = DasRender_range(pRen, 0, 1);
	rZMin = DasRender_range(pRen, 1, 0); rZMax = DasRender_range(pRen, 1, 1);

	CHECK(DasRender_reframe(pRen, WIDTH, HEIGHT, sSBeg, sSEnd) == 0, "reframe same window");
	CHECK(DasRender_dirty(pRen), "reframe marks the image dirty");
	CHECK(paintedCols(DasRender_colorize(pRen), &nLast) == 0, "reframe clears the image");
	CHECK(feedFile(pRen, sSurvey, 4093), "reframe re-feed");
	CHECK(memcmp(pBefore, DasRender_colorize(pRen), uImg) == 0,
		"same window after a reframe paints the same image");

	/* Zoom in 2x on the first half: records land twice as far apart, the
	 * scales hold */
	CHECK(DasRender_reframe(pRen, WIDTH, HEIGHT, sSBeg, "2017-01-01T00:02:30") == 0, "reframe zoom");
	CHECK(feedFile(pRen, sSurvey, 4093), "zoom re-feed");
	pRgba = DasRender_colorize(pRen);
	nCols = paintedCols(pRgba, &nLast);
	printf("INFO: zoom 2x: %d of %d columns painted, last %d\n", nCols, WIDTH, nLast);
	CHECK(nLast >= WIDTH - 6, "zoomed data reach the right edge");   /* 5.3 px a second */
	CHECK(nCols < WIDTH * 0.8, "zoomed in, records leave gaps");
	CHECK(DasRender_range(pRen, 0, 0) == rYMin && DasRender_range(pRen, 0, 1) == rYMax,
		"zoom keeps the y range");
	CHECK(DasRender_range(pRen, 1, 0) == rZMin && DasRender_range(pRen, 1, 1) == rZMax,
		"zoom keeps the color range");
	writePpm("survey_zoom", pRgba);

	/* A new size: half each way, the whole window again */
	CHECK(DasRender_reframe(pRen, WIDTH/2, HEIGHT/2, sSBeg, sSEnd) == 0, "reframe resize");
	CHECK(feedFile(pRen, sSurvey, 4093), "resize re-feed");
	pRgba = DasRender_colorize(pRen);
	size_t uLit = 0;
	for(size_t u = 0; u < (size_t)(WIDTH/2)*(HEIGHT/2); ++u)
		if(pRgba[u*4] | pRgba[u*4+1] | pRgba[u*4+2]) ++uLit;
	printf("INFO: resize: %zu of %d pixels lit\n", uLit, (WIDTH/2)*(HEIGHT/2));
	CHECK(uLit > (size_t)(WIDTH/2)*(HEIGHT/2) / 2, "resized picture painted");

	/* Refusals change nothing */
	CHECK(DasRender_reframe(pRen, 8, HEIGHT, sSBeg, sSEnd) != 0, "reframe too small refused");
	CHECK(DasRender_reframe(pRen, WIDTH, HEIGHT, sSEnd, sSBeg) != 0, "reframe backwards refused");
	CHECK(!DasRender_dirty(pRen), "a refused reframe leaves the image alone");
	free(pBefore);
	del_DasRender(pRen);

	/* Before any data a reframe is a plain setX and resize */
	pRen = new_DasRender(WIDTH/2, HEIGHT/2);
	CHECK(DasRender_reframe(pRen, WIDTH, HEIGHT, sSBeg, sSEnd) == 0, "reframe a fresh renderer");
	CHECK(feedFile(pRen, sSurvey, 4093), "fresh reframe feed");
	CHECK(DasRender_rescales(pRen) > 0, "nothing locked: the y range still widens");
	del_DasRender(pRen);

	/* Y spacing advice: the survey is marked log and its bins agree */
	pRen = paintFile(sSurvey, sSBeg, sSEnd, 65536);
	CHECK(pRen != NULL, "spacing survey read");
	CHECK(DasRender_ySpacing(pRen) == DASRENDER_SPACING_LOG, "survey bins look log");
	CHECK(!DasRender_yGuessed(pRen) && !DasRender_zGuessed(pRen), "survey marks log itself, nothing guessed");
	del_DasRender(pRen);

	/* Linear bins: marked linear agrees, marked log is a mismatch a page
	 * can report, and either way the axis stays as marked */
	pRen = paintLinear("linear");
	CHECK(pRen != NULL, "linear stream read");
	describe("linear bins", pRen);
	CHECK(DasRender_kind(pRen) == DASRENDER_SPECTRO, "linear stream is a spectrogram");
	CHECK(DasRender_ySpacing(pRen) == DASRENDER_SPACING_LINEAR, "linear bins look linear");
	CHECK(!DasRender_isLog(pRen, 0), "marked linear, drawn linear");
	del_DasRender(pRen);
	pRen = paintLinear("log");
	CHECK(pRen != NULL, "log marked linear stream read");
	CHECK(DasRender_ySpacing(pRen) == DASRENDER_SPACING_LINEAR, "linear bins marked log still look linear");
	CHECK(DasRender_isLog(pRen, 0), "marked log, drawn log: advice never overrides");
	del_DasRender(pRen);
	pRen = paintLinear("");
	CHECK(pRen != NULL, "unmarked linear stream read");
	CHECK(!DasRender_isLog(pRen, 0) && !DasRender_yGuessed(pRen), "unmarked linear bins stay linear");
	del_DasRender(pRen);

	/* 2. Voyager peaks: spectrogram with no scaleType, so linear axes */
	pRen = paintFile("examples/ex05_vgr_pws_sa_peaks.d2s", "2014-04-02", "2014-04-12", 4096);
	CHECK(pRen != NULL, "voyager read");
	describe("voyager", pRen);
	CHECK(DasRender_kind(pRen) == DASRENDER_SPECTRO, "voyager is a spectrogram");
	CHECK(DasRender_isLog(pRen, 0) && DasRender_yGuessed(pRen),
		"voyager marks no y scale, its bins look log, so log");
	pRgba = DasRender_colorize(pRen);
	nCols = paintedCols(pRgba, &nLast);
	printf("INFO: voyager: %d of %d columns painted\n", nCols, WIDTH);
	CHECK(nCols > 0, "voyager painted something");
	writePpm("voyager", pRgba);
	del_DasRender(pRen);

	/* Cassini survey: later band headers arrive after over a thousand data
	 * packets, so the y range widens with records already painted and the
	 * renderer must repaint them under the new range */
	pRen = paintFile("examples/ex08_cassini_rpws_survey.d2t", "2017-01-01T02:40", "2017-01-01T06:00", 4093);
	CHECK(pRen != NULL, "cassini read");
	describe("cassini", pRen);
	CHECK(DasRender_kind(pRen) == DASRENDER_SPECTRO, "cassini is a spectrogram");
	CHECK(DasRender_rescales(pRen) > 0, "cassini late headers forced a repaint");
	/* The first band alone is linear; the bands together span 8 decades */
	CHECK(DasRender_ySpacing(pRen) == DASRENDER_SPACING_LOG, "cassini bands together look log");
	/* ...so the silent stream turned log mid stream, and was repainted */
	CHECK(DasRender_isLog(pRen, 0) && DasRender_yGuessed(pRen), "cassini turned log");
	pRgba = DasRender_colorize(pRen);
	nCols = paintedCols(pRgba, &nLast);
	printf("INFO: cassini: %d of %d columns painted\n", nCols, WIDTH);
	/* Its color is silent too, decided at that first colorize */
	describe("cassini colored", pRen);
	CHECK(DasRender_isLog(pRen, 1) && DasRender_zGuessed(pRen), "cassini color went log");
	CHECK(nCols > WIDTH / 2, "cassini painted most columns");
	writePpm("cassini", pRgba);
	del_DasRender(pRen);

	/* 3. Juno waveforms, das3 binary: density from REF + OFFSET times */
	pRen = paintFile("examples/ex18_juno_waves_wfrm.d3b",
		"2013-10-09T15:30:59.875", "2013-10-09T15:33:00.124", 997);
	CHECK(pRen != NULL, "waveform read");
	describe("waveform", pRen);
	CHECK(DasRender_kind(pRen) == DASRENDER_DENSITY, "waveform is a density plot");
	CHECK(!DasRender_isLog(pRen, 0), "waveform amplitude is linear");
	CHECK(isnan(DasRender_range(pRen, 1, 0)), "density has no color range");
	CHECK(DasRender_ySpacing(pRen) == DASRENDER_SPACING_UNKNOWN, "density has no y bins to judge");
	pRgba = DasRender_colorize(pRen);
	nCols = paintedCols(pRgba, &nLast);
	printf("INFO: waveform: %d of %d columns painted\n", nCols, WIDTH);
	CHECK(nCols > 0, "waveform painted something");
	writePpm("waveform", pRgba);
	/* Density is never filled: sideways copies would look like samples */
	uint8_t* pDens = (uint8_t*)malloc((size_t)WIDTH*HEIGHT*4);
	memcpy(pDens, pRgba, (size_t)WIDTH*HEIGHT*4);
	CHECK(DasRender_setFill(pRen, 5) == 0, "fill on a density plot accepted");
	CHECK(!DasRender_dirty(pRen), "fill doesn't dirty a density image");
	CHECK(memcmp(pDens, DasRender_colorize(pRen), (size_t)WIDTH*HEIGHT*4) == 0,
		"fill leaves a density image alone");
	free(pDens);
	del_DasRender(pRen);

	/* Density pan: counts move too, and the color scale follows the
	 * counts that are left */
	pRen = paintFile("examples/ex18_juno_waves_wfrm.d3b",
		"2013-10-09T15:30:59.875", "2013-10-09T15:33:00.124", 997);
	CHECK(pRen != NULL, "waveform pan read");
	DasRender_colorize(pRen);
	int nBefore = paintedCols(DasRender_colorize(pRen), &nLast);
	CHECK(DasRender_pan(pRen, -WIDTH/2) == 0, "waveform pan");
	nCols = paintedCols(DasRender_colorize(pRen), &nLast);
	printf("INFO: waveform pan: %d columns painted, %d before\n", nCols, nBefore);
	CHECK((nCols > 0)&&(nCols < nBefore)&&(nLast < WIDTH/2), "waveform pan moved the counts left");
	del_DasRender(pRen);

	/* 4. Ragged Cassini waveforms: a different length per record */
	pRen = paintFile("examples/ex19_cassini_ragged_wfrm.d3t", "2004-03-28T03:00", "2004-03-28T03:20", 997);
	CHECK(pRen != NULL, "ragged read");
	describe("ragged", pRen);
	CHECK(DasRender_kind(pRen) == DASRENDER_DENSITY, "ragged waveform is a density plot");
	del_DasRender(pRen);

	/* 5. No x range: nothing painted, and nothing breaks */
	DasWasmRdr* pRdr = new_DasWasmRdr();
	pRen = new_DasRender(WIDTH, HEIGHT);
	DasRender_attach(pRen, pRdr);
	FILE* pFile = fopen(sSurvey, "rb");
	CHECK(pFile != NULL, "survey open");
	static uint8_t aBuf[4096];
	size_t uRead;
	while((uRead = fread(aBuf, 1, sizeof(aBuf), pFile)) > 0)
		CHECK(DasWasmRdr_feed(pRdr, aBuf, (int)uRead) == 0, "feed without x range");
	fclose(pFile);
	CHECK(DasWasmRdr_end(pRdr) == 0, "end without x range");
	del_DasWasmRdr(pRdr);
	pRgba = DasRender_colorize(pRen);
	CHECK(paintedCols(pRgba, &nLast) == 0, "nothing painted without an x range");
	CHECK(DasRender_setX(pRen, sSBeg, sSEnd) != 0, "x range refused after data");
	del_DasRender(pRen);

	printf("INFO: All render checks passed\n");
	return 0;
}
