export type RequestSequence = {
  start: () => number;
  invalidate: () => void;
  isCurrent: (request: number) => boolean;
};

export function createRequestSequence(): RequestSequence {
  let latest = 0;
  return {
    start: () => ++latest,
    invalidate: () => { latest++; },
    isCurrent: request => request === latest,
  };
}
