export type RandomOptions = {
  seed?: number;
  /** Override the seeded generator with a source of values in [0, 1). */
  random?: () => number;
};

/** A repeatable 32-bit generator, including a valid all-zero seed. */
export function createSeededRandom(seed = 0): () => number {
  if (!Number.isSafeInteger(seed)) throw new RangeError("The random seed must be an integer.");
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let sample = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
    sample = Math.imul(sample ^ (sample >>> 15), 0x735a2d97);
    return ((sample ^ (sample >>> 15)) >>> 0) / 0x100000000;
  };
}

export function randomSource(options: RandomOptions): () => number {
  return options.random ?? createSeededRandom(options.seed);
}
