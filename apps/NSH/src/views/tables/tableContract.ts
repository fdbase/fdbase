/**
 * tableContract.ts — Barrel re-exporting all cross-platform `core.tables` contract modules:
 * - `./tableFieldTypes.ts`: field kinds, icons, palette, canonical `options_json` read/write
 * - `./tableCellCodecs.ts`: `multi_select`, `date_range`, `member`, `relation` codecs & safe formatters
 * - `./tableViewContract.ts`: unified `normalizeSavedView` (`dashboard` first-class) & RFC 4180 CSV/JSON import/export
 */
export * from "./tableFieldTypes";
export * from "./tableFeishuCodecs";
export * from "./tableCellCodecs";
export * from "./tableViewContract";
