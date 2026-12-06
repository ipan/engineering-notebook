// Both timed legacy transcripts and date-stamped transcripts use this header.
export const TRANSCRIPT_MESSAGE =
  /^\*\*(?<speaker>[^()]+?)\s*\((?:(?<date>\d{4}-\d{2}-\d{2})\s+)?(?<time>\d{2}:\d{2})\):\*\*\s*(?<body>.+)$/;
