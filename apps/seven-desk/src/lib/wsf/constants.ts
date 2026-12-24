/** Browser-safe WSF live-copy constants. Do not import node:fs here. */

export const WSF_EXPECTED_LOGIN = "149736";
export const WSF_LIVE_CONFIRM = "WSF-149736";
export const WSF_SERVER_NEEDLE = "WSF";
export const WSF_LIVE_PENDING = "wsf-live-pending";
export const WSF_LIVE_SYMBOLS = [
  "EURUSDc",
  "EURUSD",
  "DJ30.c",
  "US30",
  "NAS100",
  "USTEC",
  "XAUUSD",
  "GOLD",
] as const;
