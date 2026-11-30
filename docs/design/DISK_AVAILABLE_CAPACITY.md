# Remaining filesystem capacity

The root-filesystem metric explicitly displays available capacity beneath its used/total summary. The storage table displays available capacity as the primary number and total capacity below it, with used capacity and usage percentage in the existing Used column. Preserve the original table ID, column order and saved widths. Values are sourced from the existing filesystem telemetry `available` field (df), not total minus used, because reserved blocks can differ. Missing/invalid data is displayed as an em dash, not zero. The capacity label follows the active locale. Both docked and detached monitor windows use the same components.

## Monitor fill colors

Use dedicated normal, warning and danger fill tokens for monitoring progress bars across the seven existing themes. Following visual feedback, tone down the previously brightened fills by approximately 6% per RGB channel where contrast permits. Dark-theme warning/danger colors are individually constrained to maintain a contrast ratio of at least 3 against the existing track. Light-theme fills are also subtly darkened, including soft-white, for clearer separation from the track. No changes to the underlying theme text/status colors, bar tracks, geometry, warning thresholds, chart colors or sampling. The existing theme regression test checks actual computed fill and track colors.
