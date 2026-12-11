# Changelog

One line per change, saying what is now true.  Reasons are in the commit
messages; `git log v0.2.2..` has them for Unreleased.

## Unreleased

- DasRender.reframe() starts over on a new time range and size, keeping the scales
- DasRender.setFill() spreads painted spectrogram pixels into empty columns, display only
- A spectrogram whose stream marks no y scale takes log or linear from its bin spacing
- A spectrogram whose stream marks no color scale goes log when its values span 3 decades
- DasRender.ySpacing, yGuessed and zGuessed report the bin spacing and inferred scales
- Catalog quick plot pops out over the browser viewport, with text and layout sized for phones
- Catalog quick plot zooms the time axis by wheel or pinch, asking for about one sample per column
- Catalog quick plot fills record gaps and notes inferred or contradictory scales
- make dist copies the multi-source catalog test fixture
- deploy/htaccess sends Cache-Control: no-cache

## 0.2.2 (2026-11-23)

First npm release, as @dasdevelopers/das3js.  Earlier history is in the
git log and the GitHub releases.
